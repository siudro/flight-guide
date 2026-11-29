'use strict';

/**
 * The GitHub Pages demo is a separate reply engine (public/demo-static.js)
 * that runs in the browser. It shipped with two bugs that made the public
 * link look like "the app acts dumb":
 *
 *   1. it was STATELESS — "my flight is F3453" then "where is my gate?"
 *      answered "tell me your flight number and I will show you the gate",
 *      because the second message contains no number of its own;
 *   2. it matched on digits alone, so airline F3 flight 453 was unfindable
 *      (or resolved to another carrier's 453).
 *
 * These load the shim in a node context and assert the real answers.
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message.split('\n')[0]); }
}

/** Load the shim with a fake snapshot and expose its internals. */
function load(flights) {
  const src = fs.readFileSync(path.join(__dirname, '../public/demo-static.js'), 'utf8');
  const patched = src
    .replace("builtAt: '__BUILT_AT__'", "builtAt: '2026-11-29'")
    .replace('__FLIGHTS__', JSON.stringify(flights))
    // Expose the pieces under test instead of wiring up window.fetch.
    .replace(/\}\)\(\);\s*$/, 'window.__test = { answer: answer, lookup: lookup, findFlight: findFlight };})();');
  const ctx = { document: { addEventListener: () => {} }, console: { log: () => {} } };
  ctx.window = {
    fetch: () => Promise.reject(new Error('no network in test')),
    // The shim registers a DOMContentLoaded listener for its demo banner.
    addEventListener: () => {}
  };
  vm.createContext(ctx);
  vm.runInContext(patched, ctx);
  return ctx.window.__test;
}

const BOARD = [
  { flight: '453', code: 'F3', airline: 'FLYADEAL', destination: 'TAIF', gate: 'G119', terminal: 'INT/DOM Terminal', status: 'GATE CLOSED' },
  { flight: '453', code: 'XY', airline: 'NAS AIR', destination: 'JEDDAH', gate: 'G21', terminal: 'INT/DOM Terminal' },
  { flight: '1125', code: 'SV', airline: 'SAUDI ARABIAN', destination: 'JEDDAH', gate: 'G115', terminal: 'INT/DOM Terminal', delayMinutes: 18 }
];

console.log('\ndemo: the flight survives to the next message');

test('a flight named in an earlier turn is remembered', () => {
  const d = load(BOARD);
  const mem = { flight: null };
  d.answer('my flight is F3453', mem);          // turn 1 states the flight
  const out = d.answer('where is my gate?', mem).join(' ');
  assert.ok(/G119/.test(out), 'must use the gate from the remembered flight, got: ' + out);
});

test('without memory it still asks (the old broken behaviour is not reintroduced silently)', () => {
  const d = load(BOARD);
  const out = d.answer('where is my gate?', { flight: null }).join(' ');
  assert.ok(!/G119/.test(out), 'must not invent a gate out of nothing');
  assert.ok(/boarding pass|departure screen/i.test(out), 'points at the real source');
});

console.log('\ndemo: airline code + number, not digits alone');

test('F3453 resolves to gate G119, not to the other 453', () => {
  const d = load(BOARD);
  const hit = d.lookup(d.findFlight('my flight is F3453'));
  assert.ok(hit, 'F3453 must match a row');
  assert.strictEqual(hit.code, 'F3');
  assert.strictEqual(hit.gate, 'G119');
});

test('XY453 resolves to the other carrier', () => {
  const d = load(BOARD);
  const hit = d.lookup(d.findFlight('XY453'));
  assert.strictEqual(hit.code, 'XY');
  assert.strictEqual(hit.gate, 'G21');
});

test('a flight that is not in the snapshot says so, honestly', () => {
  const d = load(BOARD);
  const out = d.answer('my flight is ZZ999', { flight: null }).join(' ');
  assert.ok(/do not have ZZ999/i.test(out), 'names the flight it could not find');
  assert.ok(!/gate is/i.test(out), 'must not invent a gate');
});

console.log('\ndemo: the reply never reads as the app being dumb');

test('"where is my gate?" before any flight is a gate answer, not a contents list', () => {
  const d = load(BOARD);
  const out = d.answer('where is my gate?', { flight: null }).join(' ');
  assert.ok(!/Or ask about any step/.test(out), 'not the generic stage list');
  assert.ok(/boarding pass|departure screen|flight number/i.test(out));
});

test('"what is a gate?" is explained', () => {
  const d = load(BOARD);
  const out = d.answer('what is a gate?', { flight: null }).join(' ');
  assert.ok(/numbered door/i.test(out));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
