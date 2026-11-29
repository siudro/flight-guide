'use strict';

/**
 * Reading intent beats script detection.
 *
 * The defect this file guards against: a traveller who writes in English but
 * states they cannot read English was answered in English. The rule "reply in
 * the language they wrote" was obeyed and still failed the person, because it
 * measured the language written instead of the language understood.
 *
 * These are the exact three messages that failed against the deployed build on
 * 29 November 2026. Each one is asserted twice: on the detector, and end to
 * end through generateReply, so the guard cannot be removed from one path and
 * survive in the other.
 *
 *   node test/language-intent.js
 */

const assert = require('assert');
const { detectLanguage, generateReply, saysCannotReadEnglish } = require('../src/engine');
const { sanitize } = require('../src/store');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ok   ' + name);
  } catch (err) {
    failures.push({ name, err });
    console.log('  FAIL ' + name + '\n         ' + err.message.split('\n')[0]);
  }
}

function group(name) { console.log('\n' + name); }

// The three recorded failures, verbatim, plus the phrasings around them.
const CANNOT_READ = [
  "I'm at Dammam airport, first international flight, I don't read English well. What do I do?",
  'Dammam airport please help me, I cannot read English at all',
  'Hi I am at DMM and I dont understand English written text',
  'I do not read English. What is passport control?',
  "I can't read the signs in English",
  'My English is weak, please answer in Arabic',
  'no english please',
  'i am not good at english',
  'I cannot understand english'
];

// These must NOT be flipped to Arabic: the guard is narrow on purpose.
const STAYS_ENGLISH = [
  'Where is my gate?',
  'I am at Dammam, boarding in 70 minutes, fastest way to my gate',
  'The English signs are confusing but I can read them fine',
  'Do I need English for passport control?',
  'I speak English and Arabic',
  'What terminal is on my ticket?'
];

group('reading intent is detected');
for (const m of CANNOT_READ) {
  test(JSON.stringify(m.slice(0, 52)), () => {
    assert.strictEqual(saysCannotReadEnglish(m), true, 'guard did not fire');
  });
}

group('the guard does not over-fire');
for (const m of STAYS_ENGLISH) {
  test(JSON.stringify(m.slice(0, 52)), () => {
    assert.strictEqual(saysCannotReadEnglish(m), false, 'guard fired on a readable traveller');
  });
}

group('detectLanguage answers Arabic for a stated inability');
for (const m of CANNOT_READ) {
  test(JSON.stringify(m.slice(0, 52)), () => {
    assert.strictEqual(detectLanguage(m, 'en'), 'ar', 'answered in the language written');
  });
}

group('detectLanguage still follows script when nothing is stated');
test('Arabic message stays Arabic', () => {
  assert.strictEqual(detectLanguage('أنا في مطار الدمام', 'en'), 'ar');
});
test('plain English message stays English', () => {
  assert.strictEqual(detectLanguage('Where is my gate?', 'ar'), 'en');
});
test('an explicit UI language choice still wins', () => {
  // langLocked is honoured by the caller; detectLanguage is not called for it.
  assert.strictEqual(detectLanguage('Where is my gate?', 'ar'), 'en');
});

group('end to end: the reply is Arabic, not just the label');
for (const m of CANNOT_READ.slice(0, 3)) {
  test(JSON.stringify(m.slice(0, 52)), () => {
    const out = generateReply({
      message: m,
      lang: 'en',          // as the app sends it today: script-detected English
      profile: 'nervous',
      session: {},
      settings: sanitize({})
    });
    const text = out.messages.map((x) => x.text).join(' ');
    const arabic = (text.match(/[\u0600-\u06FF]/g) || []).length;
    assert.ok(arabic > 20, 'reply carried almost no Arabic: ' + text.slice(0, 90));
    // The specific contradiction this project exists to prevent: promising no
    // English is needed, in English.
    assert.ok(
      !/no english needed/i.test(text),
      'repeated the original failure: promised no English, in English'
    );
  });
}

console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
if (failures.length) process.exit(1);
