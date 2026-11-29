'use strict';
/**
 * Static demo shim — lets the real UI run on GitHub Pages.
 *
 * GitHub Pages serves static files only, so /api/chat and /api/ticket cannot
 * exist there. This intercepts those endpoints in the browser and answers from
 * a small deterministic engine plus a Dammam feed snapshot taken at build time.
 * The goal is to let someone click through the real interface on a public URL.
 */
(function () {
  var DEMO = { builtAt: '__BUILT_AT__', flights: __FLIGHTS__ };
  var STAGES = ['check-in and bag drop', 'security screening', 'passport control',
                'customs', 'find your gate', 'boarding'];
  function norm(s) { return String(s || '').toLowerCase(); }

  function findFlight(msg) {
    var m = norm(msg).toUpperCase().match(/\b([A-Z]{2}|[A-Z][0-9]|[0-9][A-Z])\s?-?\s?([0-9]{1,4})\b/);
    if (!m) return null;
    var STOP = ['TO','AT','IN','ON','OF','BY','OR','IS','IT','MY','NO','SO','UP','GO'];
    if (STOP.indexOf(m[1]) !== -1) return null;
    // Keep the carrier: "F3453" is airline F3, flight 453 — the same digits as
    // another airline's 453, and NOT the same flight.
    return { code: m[1], number: m[2], raw: m[1] + m[2] };
  }

  function lookup(want) {
    if (!want || !DEMO.flights) return null;
    var num = String(want.number || want).replace(/[^0-9]/g, '');
    var code = want.code ? String(want.code).toUpperCase() : null;
    var sameNumber = DEMO.flights.filter(function (f) { return String(f.flight) === num; });
    if (!sameNumber.length) return null;
    if (code) {
      var exact = sameNumber.filter(function (f) { return String(f.code || '').toUpperCase() === code; });
      if (exact.length) return exact[0];
    }
    return sameNumber[0];
  }

  function answer(message, mem) {
    var msg = norm(message), flight = findFlight(message), out = [];
    // One owner for the memory: a flight named here replaces it, anything else
    // falls back to the flight from an earlier turn. Keeping this inside
    // answer() means the fetch handler and a direct call behave the same.
    if (flight && mem) mem.flight = flight;
    if (!flight && mem && mem.flight) flight = mem.flight;
    if (flight) {
      var f = lookup(flight);
      if (f) {
        var line = 'That is flight ' + f.flight;
        if (f.destination) line += ' to ' + f.destination;
        line += '.';
        if (f.delayMinutes) line += ' It is running ' + f.delayMinutes + ' minutes late.';
        if (f.gate) line += ' The gate is ' + f.gate + '.';
        if (f.terminal) line += ' Terminal: ' + f.terminal + '.';
        if (f.checkinCounters) line += ' Check-in counters: ' + f.checkinCounters + '.';
        if (f.remark) line += ' The airport says: ' + f.remark + '.';
        out.push(line);
        out.push('Always confirm on the departure screen. Staff have the final word.');
      } else {
        out.push('I do not have ' + (flight.raw || flight) + ' in the feed snapshot this demo was built with.');
        out.push('Read the gate from the departure screen, or ask a member of staff.');
      }
      return out;
    }
    if (/gate.*chang|changed|new gate/.test(msg)) {
      out.push('If your gate changed, read the new number from the nearest departure screen.');
      out.push('Go straight there without stopping to ask directions. If boarding has started, speak to airline staff now.');
      return out;
    }
    if (/how long|minutes|hour/.test(msg)) {
      out.push('Tell me how many minutes until boarding and I will pace the six steps for you.');
      return out;
    }
    if (/bag|luggage|suitcase/.test(msg)) {
      out.push('Are you checking a bag, or carrying on only? If you are checking one, go to bag drop first.');
      return out;
    }
    // A first-timer opening with nerves deserves warmth, not a contents page.
    if (/first time|first flight|alone|nervous|scared|worried|help/.test(msg)) {
      out.push('You are in the right place, and there is nothing here you are expected to already know.');
      out.push('Start with check-in and bag drop: find the counter for your airline, show your passport and boarding pass, then put your bag on the belt.');
      out.push('Tell me your flight number and I will show you the gate and check-in counters from the feed snapshot.');
      return out;
    }
    // "where is my gate?" with no flight known yet. Answered as a gate
    // question, not with the generic contents list — this is the sentence that
    // read as the app being dumb.
    if (/where.*gate|which gate|my gate|وين بوابت|بوابتي|اين بوابتي/.test(msg)) {
      if (mem && mem.flight) {
        out.push('I have your flight ' + mem.flight.raw + ' but this demo snapshot has no gate for it yet.');
        out.push('Your gate is on your boarding pass and on the nearest departure screen.');
        return out;
      }
      out.push('Your gate is the numbered door on your boarding pass. Tell me your flight number (like F3453) and I will find the gate in this snapshot.');
      out.push('Or read it straight off the nearest departure screen — that is always the newest answer.');
      return out;
    }
    if (/what is a gate|what does gate mean|meaning of gate|وش يعني|ايش يعني|معنى/.test(msg)) {
      out.push('A gate is the numbered door your plane leaves from. Yours is printed on your boarding pass and shown on the departure screens.');
      out.push('Find the number, follow the overhead "Gates" signs, and check the nearest screen once more before you sit down.');
      return out;
    }
    out.push('Tell me your flight number and I will show you the gate from the feed snapshot.');
    out.push('Or ask about any step: ' + STAGES.join(', ') + '.');
    return out;
  }

  var realFetch = window.fetch.bind(window);
  function jsonResponse(obj) {
    return Promise.resolve(new Response(JSON.stringify(obj), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    }));
  }

  // Conversation memory. Without it the demo was stateless: "my flight is
  // SV1125" then "where is my gate?" answered "tell me your flight number",
  // because the second message carries no flight number of its own. The real
  // server keeps this on the session; the demo has to keep it too.
  var MEM = { bySession: {} };
  function sessionFor(id) {
    if (!MEM.bySession[id]) MEM.bySession[id] = { flight: null, lastAt: 0 };
    return MEM.bySession[id];
  }

  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.indexOf('/api/chat') !== -1) {
      var body = {};
      try { body = JSON.parse((init && init.body) || '{}'); } catch (_) {}
      var sid = body.sessionId || ('demo-' + Math.random().toString(36).slice(2, 10));
      var mem = sessionFor(sid);
      // A flight number typed in ANY earlier message stays known, exactly as it
      // does on the server. A new one in this message replaces it.
      var said = findFlight(body.message || '');
      if (said) mem.flight = said;
      var replies = answer(body.message || '', mem);
      return new Promise(function (resolve) {
        setTimeout(function () {
          resolve(new Response(JSON.stringify({
            sessionId: sid,
            messages: replies.map(function (t) { return { text: t }; }),
            meta: { ai: { used: false, mode: 'demo', reason: 'static-page' }, live: null }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }, 450);
      });
    }
    if (url.indexOf('/api/ticket') !== -1) {
      return jsonResponse({ ok: false, code: 'NOT_CONFIGURED',
        message: 'Ticket reading needs the AI key and a server. This static demo cannot read photos — type the details instead.' });
    }
    if (url.indexOf('/api/settings') !== -1) {
      return jsonResponse({ profilesEnabled: { nervous: true, adult: true, hurried: true },
        mapVisible: false, escalateMinutes: 60 });
    }
    if (url.indexOf('/api/history/') !== -1) {
      return jsonResponse({ ok: false, error: 'static demo has no history' });
    }
    return realFetch(input, init);
  };

  window.addEventListener('DOMContentLoaded', function () {
    var bar = document.createElement('div');
    bar.setAttribute('dir', 'ltr');
    bar.style.cssText = ['position:sticky','top:0','z-index:9999','background:#8a5a11',
      'color:#fff','font:600 13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif',
      'padding:10px 16px','text-align:center'].join(';');
    bar.innerHTML = 'DEMO BUILD &middot; The interface is real, the replies are scripted. ' +
      'Live AI and the live airport feed need the server, which GitHub Pages cannot run. ' +
      'Feed snapshot from ' + DEMO.builtAt + '.';
    document.body.insertBefore(bar, document.body.firstChild);
    console.log('[demo] static build — replies scripted, snapshot ' + DEMO.builtAt);
  });
  console.log('[demo] shim loaded; flights in snapshot:', (DEMO.flights || []).length);
})();
