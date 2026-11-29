'use strict';

/**
 * Live flight status — real departures from the airport's own feed.
 *
 * King Fahd International publishes departures as JSON behind its own site:
 *     https://kfia.sa/api/aodb/flights?arr_dep=D
 *
 * Verified live 2026-11-22: HTTP 200, 718 departures, real gates. Records carry
 * GATE_1, CHECKIN_1/2, TERMINAL, FL_STATUS_1, SCH_TIME, EST_TIME and a remark.
 *
 * RULES
 *  1. Never invent. A null on the feed is null here.
 *  2. Never block the conversation. Failures are values, not throws.
 *  3. Cache briefly so one chat does not hammer the airport server.
 *  4. The fallback is honest: { ok:false }, never a guessed gate.
 */

const FEEDS = {
  dmm: {
    name: 'King Fahd International Airport (Dammam)',
    // Overridable only so tests can point at a fake board.
    departures: process.env.FG_DMM_FEED_URL || 'https://kfia.sa/api/aodb/flights?arr_dep=D',
    supported: true
  },
  // Riyadh and Jeddah publish the same AODB shape, but both sit behind a
  // Cloudflare bot challenge that answers every non-browser request with a
  // 403 ("Attention Required!"). Verified 2026-11-29. They are marked
  // supported so a lookup is actually attempted; when Cloudflare wins, the
  // reason returned is BOT_BLOCKED and the agent says "check the departure
  // screen" — the honest answer — instead of pretending the airport has no
  // board at all.
  ruh: {
    name: 'King Khalid International Airport (Riyadh)',
    departures: process.env.FG_RUH_FEED_URL || 'https://www.kkia.sa/api/aodb/flights?arr_dep=D',
    boardUrl: 'https://www.kkia.sa/en/flights',
    supported: true
  },
  jed: {
    name: 'King Abdulaziz International Airport (Jeddah)',
    departures: process.env.FG_JED_FEED_URL || 'https://www.kaia.sa/api/aodb/flights?arr_dep=D',
    boardUrl: 'https://www.kaia.sa/en/flights',
    supported: true
  }
};

// Cloudflare's block page is HTML with this title, served with 403. Match the
// body, not the status: Riyadh answered 403 for its own reasons long before we
// sent this User-Agent, so the status alone would blame the wrong system.
const BOT_BLOCK_RX = /Attention Required!|cf-wrapper|cf-browser-verification|Just a moment\.\.\./i;

const CACHE_TTL_MS = Number(process.env.FG_STATUS_TTL_MS || 90000);
const FETCH_TIMEOUT_MS = Number(process.env.FG_STATUS_TIMEOUT_MS || 12000);
const cache = new Map();

function log(event, detail) {
  const stamp = new Date().toISOString();
  const tail = detail === undefined ? '' : ' ' + JSON.stringify(detail);
  console.log('[status] ' + stamp + ' ' + event + tail);
}

function normalizeAirport(code) {
  const c = String(code || '').trim().toLowerCase();
  if (c === 'dmm' || c === 'dammam' || c === 'kfia') return 'dmm';
  if (c === 'ruh' || c === 'riyadh' || c === 'kkia') return 'ruh';
  if (c === 'jed' || c === 'jeddah' || c === 'kaia') return 'jed';
  return null;
}

async function fetchJson(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || FETCH_TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; VibeFlight/1.0; +https://vibe-flight.app) ' +
          'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'en-GB,en;q=0.9,ar;q=0.8',
        Referer: 'https://www.kkia.sa/'
      },
      redirect: 'follow'
    });
    const ms = Date.now() - started;
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      const blocked = res.status === 403 && BOT_BLOCK_RX.test(bodyText);
      log(blocked ? 'feed-bot-blocked' : 'feed-http-error', { url, status: res.status, ms });
      return {
        ok: false, code: blocked ? 'BOT_BLOCKED' : 'FEED_HTTP', status: res.status, ms,
        error: blocked ? 'the airport server blocks automated requests' : 'HTTP ' + res.status
      };
    }
    const json = await res.json();
    log('feed-ok', { url, ms, flights: Array.isArray(json.FLIGHTS) ? json.FLIGHTS.length : 0 });
    return { ok: true, json, ms };
  } catch (err) {
    const aborted = err && err.name === 'AbortError';
    const ms = Date.now() - started;
    log('feed-error', { url, ms, code: aborted ? 'TIMEOUT' : 'NETWORK' });
    return { ok: false, code: aborted ? 'TIMEOUT' : 'NETWORK', ms };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Split a flight number as printed on a ticket into airline + digits.
 *
 * Real tickets and boarding passes write these inconsistently:
 *   XY811   XY-811   XY 811   EY-7450   F3-123   3O-123   MS 1234
 * The feed only stores the digits, so every one of those has to resolve to
 * the same number. Stripping only whitespace meant "XY-811" — the exact
 * format on a scanned ticket — parsed to nothing, the live lookup never ran,
 * and the agent told a traveller it could not see flight status.
 */
function flightDigits(flight) {
  const raw = String(flight || '').toUpperCase().trim();
  // Airline designator: two letters/digits (F3, 3O) optionally separated from
  // the number by a space or hyphen. Captured separately so "3O-123" is not
  // misread as airline "3O" with an empty number.
  const m = raw.match(/^([A-Z0-9]{1,2})\s*-?\s*(\d{1,4}[A-Z]?)$/);
  if (m && /[A-Z]/.test(m[1])) {
    return { airline: m[1], number: m[2].replace(/[A-Z]$/, '') };
  }
  // Bare number ("811") — no airline, still worth a lookup.
  const bare = raw.replace(/[^0-9]/g, '');
  if (/^\d{1,4}$/.test(bare)) {
    return { airline: null, number: bare };
  }
  return { airline: null, number: null };
}

function minutesBetween(a, b) {
  const ta = Date.parse(a), tb = Date.parse(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return null;
  return Math.round((tb - ta) / 60000);
}

function shapeFlight(f) {
  const delayMin = minutesBetween(f.SCH_TIME, f.EST_TIME);
  const out = {
    airline: f.AIRLINE_DESCR || f.AIRLINE || null,
    airlineCode: f.AIRLINE || null,
    flight: f.FL_NUMBER ? String(f.FL_NUMBER).trim() : null,
    international: f.INT_DOM === 'I' ? true : (f.INT_DOM === 'D' ? false : null),
    destination: f.ROUTING_ENG || f.ROUTING || null,
    destinationAr: f.ROUTING_KA || null,
    scheduled: f.SCH_TIME || null,
    estimated: f.EST_TIME || null,
    delayMinutes: delayMin != null && delayMin > 0 ? delayMin : 0,
    status: f.FL_STATUS_1 || null,
    terminal: f.TERMINAL || null,
    gate: f.GATE_1 ? String(f.GATE_1).trim() : null,
    checkinCounters: [f.CHECKIN_1, f.CHECKIN_2].filter(Boolean).join(', ') || null,
    remark: f.PUB_RMK_ENG || f.PUB_RMK || null,
    remarkAr: f.PUB_RMK_KA || null,
    via: f.VIA_ENG || null
  };
  for (const k of Object.keys(out)) {
    if (out[k] === null || out[k] === '') delete out[k];
  }
  return out;
}

async function departures(airport, opts) {
  const code = normalizeAirport(airport);
  const force = !!(opts && opts.force);
  if (!code) return { ok: false, code: 'UNKNOWN_AIRPORT', error: 'unknown airport' };

  const feed = FEEDS[code];
  if (!feed.supported) {
    log('not-supported', { airport: code });
    return {
      ok: false, code: 'NOT_SUPPORTED',
      error: feed.name + ' does not publish the same live feed',
      airport: code, airportName: feed.name
    };
  }

  const now = Date.now();
  const hit = cache.get(code);
  if (!force && hit && now - hit.at < CACHE_TTL_MS) {
    log('cache-hit', { airport: code, ageMs: now - hit.at });
    return Object.assign({}, hit.payload, { cached: true });
  }

  const res = await fetchJson(feed.departures);
  if (!res.ok) {
    if (hit) {
      log('serve-stale', { airport: code, ageMs: now - hit.at });
      return Object.assign({}, hit.payload, { cached: true, stale: true, ageMs: now - hit.at });
    }
    return { ok: false, code: res.code, error: 'live departures unreachable',
      airport: code, airportName: feed.name };
  }

  // The endpoint is asked for departures, but the board it actually returns is
  // mixed (verified 2026-11-29: 371 D and 352 A rows). Outbound code-shares
  // carry a different carrier code, so the wrong row silently wins the match
  // and the traveller is shown an ARRIVAL's gate. Filter once, here.
  const flights = (Array.isArray(res.json.FLIGHTS) ? res.json.FLIGHTS : [])
    .filter(function (f) { return f.ARR_DEP === undefined || f.ARR_DEP === null || f.ARR_DEP === 'D'; });
  const payload = {
    ok: true, airport: code, airportName: feed.name,
    currentTime: res.json.CURRENT_TIME || null,
    count: flights.length, flights, ms: res.ms
  };
  cache.set(code, { at: now, payload });
  return payload;
}

/**
 * The board carries several days at once (verified 2026-11-29: today, tomorrow,
 * and code-share rows two days out). The old rule — "any row less than 30
 * minutes in the past" — let a finished flight beat the one the traveller is
 * standing at the gate for, because a departure keeps its row for hours.
 *
 * Order, most decisive first:
 *   1. rows that have not left yet (the aircraft is still on the ground),
 *   2. rows inside today's calendar day,
 *   3. the earliest of what remains.
 * If nothing is left today, the flight has gone — say so instead of returning
 * a row from three days ago.
 */
function pickToday(rows, nowMs) {
  const now = nowMs || Date.now();
  const at = (f) => Date.parse(f.EST_TIME || f.SCH_TIME || '');
  const today = new Date(now).toISOString().slice(0, 10);
  const scored = rows.slice().sort(function (a, b) {
    const ta = at(a), tb = at(b);
    const ga = !Number.isNaN(ta) && ta < now;
    const gb = !Number.isNaN(tb) && tb < now;
    if (ga !== gb) return ga ? 1 : -1;
    const da = String(a.SCH_TIME || '').slice(0, 10) === today ? 0 : 1;
    const db = String(b.SCH_TIME || '').slice(0, 10) === today ? 0 : 1;
    if (da !== db) return da - db;
    return (ta || 0) - (tb || 0);
  });
  return scored;
}

async function findFlight(airport, flight, opts) {
  const parts = flightDigits(flight);
  if (!parts.number) return { ok: false, code: 'NO_FLIGHT_NUMBER', error: 'no flight number given' };
  const airline = parts.airline;
  const number = parts.number;

  const dep = await departures(airport, opts);
  if (!dep.ok) return dep;

  const all = dep.flights || [];
  let matches = all.filter(function (f) {
    if (String(f.FL_NUMBER || '').trim() !== number) return false;
    if (airline && String(f.AIRLINE || '').toUpperCase() !== airline) return false;
    return true;
  });

  if (matches.length > 1) matches = pickToday(matches);

  if (!matches.length) {
    log('flight-not-found', { airport: dep.airport, flight: number });
    return { ok: false, code: 'NOT_FOUND',
      error: 'flight ' + number + " is not in today's departures",
      airport: dep.airport, airportName: dep.airportName, count: dep.count };
  }

  const chosen = matches[0];
  const chosenAt = Date.parse(chosen.EST_TIME || chosen.SCH_TIME || '');
  const gone = !Number.isNaN(chosenAt) && chosenAt < Date.now() - 3 * 60 * 60 * 1000;
  log('flight-found', { airport: dep.airport, flight: chosen.FL_NUMBER,
    gate: chosen.GATE_1 || null, status: chosen.FL_STATUS_1 || null,
    matches: matches.length });

  return {
    ok: true, airport: dep.airport, airportName: dep.airportName,
    flight: shapeFlight(chosen), matches: matches.length,
    // Past the point where the board's row means anything to a traveller who
    // is still in the terminal. Server.js turns this into "you have missed it".
    gone: gone,
    cached: !!dep.cached, stale: !!dep.stale
  };
}

function summaryLine(result, lang) {
  if (!result || !result.ok || !result.flight) return null;
  const f = result.flight;
  const bits = [];
  if (lang === 'ar') {
    if (f.gate) bits.push('\u0627\u0644\u0628\u0648\u0627\u0628\u0629 ' + f.gate);
    if (f.terminal) bits.push('\u0627\u0644\u0635\u0627\u0644\u0629 ' + f.terminal);
    if (f.delayMinutes) bits.push('\u0645\u062a\u0623\u062e\u0631\u0629 ' + f.delayMinutes + ' \u062f\u0642\u064a\u0642\u0629');
    if (f.remarkAr) bits.push(f.remarkAr);
    if (f.checkinCounters) bits.push('\u062a\u0633\u062c\u064a\u0644 \u0627\u0644\u0648\u0635\u0648\u0644 ' + f.checkinCounters);
  } else {
    if (f.gate) bits.push('gate ' + f.gate);
    if (f.terminal) bits.push('terminal ' + f.terminal);
    if (f.delayMinutes) bits.push(f.delayMinutes + ' minutes late');
    if (f.remark) bits.push(f.remark);
    if (f.checkinCounters) bits.push('check-in ' + f.checkinCounters);
  }
  if (!bits.length) return null;
  return (f.flight ? 'Flight ' + f.flight + ': ' : '') + bits.join(', ') + '.';
}

module.exports = {
  FEEDS, CACHE_TTL_MS,
  normalizeAirport, departures, findFlight, summaryLine,
  _internal: { shapeFlight, flightDigits, minutesBetween, pickToday, cache }
};
