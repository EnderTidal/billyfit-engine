// tests/test-cascade-diagnostic.js — Cascade Diagnostic tool integration test
// Creates a test user with known Base 6 data, runs the diagnostic, validates output.
// Usage: node tests/test-cascade-diagnostic.js

const db = require('../services/db');
const { cascadeDiagnostic } = require('../services/coaching-tools');

const TEST_TELEGRAM_ID = '999999999';
const TEST_USER_ID = TEST_TELEGRAM_ID;

async function setup() {
  console.log('[Setup] Creating test user and check-in data...');

  // Create test user
  await db.query(
    `INSERT INTO coach_users (telegram_id, first_name, channel)
     VALUES ($1, 'CascadeTestUser', 'telegram')
     ON CONFLICT (telegram_id) DO UPDATE SET first_name = 'CascadeTestUser'`,
    [TEST_TELEGRAM_ID]
  );

  // Clear old test check-ins
  await db.query(
    `DELETE FROM coach_checkins WHERE telegram_id = $1`,
    [TEST_TELEGRAM_ID]
  );

  // Clear old test food logs
  await db.query(
    `DELETE FROM food_log WHERE user_id = $1`,
    [TEST_USER_ID]
  );

  // Insert 7 days of check-in data:
  // Pattern: BAD sleep (0), OK food (1-2), BAD exercise (0), OK journal, OK quiet_time, OK meditation
  // This should identify SLEEP as the broken link (position 1)
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

  for (let i = 0; i < 7; i++) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const dateStr = d.toISOString().split('T')[0];

    const sleep = i < 3 ? 0 : 1;        // Last 3 days: bad sleep
    const food = i < 2 ? 1 : 2;          // Mostly OK food
    const exercise = i === 4 ? 1 : 0;    // Only 1 exercise day in 7
    const journal = 1;                    // Consistent journaling
    const quietTime = i % 2 === 0 ? 1 : 0; // 4 of 7 days
    const meditation = i < 5 ? 0 : 1;    // Only 2 of 7 days
    const sleepHours = i < 3 ? 4.5 : 7.0; // Bad sleep hours last 3 days
    const score = sleep + food + exercise + journal + quietTime + meditation;

    await db.query(
      `INSERT INTO coach_checkins
       (telegram_id, checkin_date, sleep, food, exercise, journal, quiet_time, meditation, score, sleep_hours)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [TEST_TELEGRAM_ID, dateStr, sleep, food, exercise, journal, quietTime, meditation, score, sleepHours]
    );
  }

  // Insert food_log entries for 2 of last 3 days (one missing — correlates with bad sleep)
  const todayDate = new Date(today);
  for (let i = 0; i < 3; i++) {
    const d = new Date(todayDate);
    d.setDate(d.getDate() - i);
    const dateStr = d.toISOString().split('T')[0];
    // Skip day 1 (yesterday) to simulate missed food logging on bad sleep day
    if (i === 1) continue;
    await db.query(
      `INSERT INTO food_log (user_id, date, meal_name, items, calories, protein_g, carbs_g, fat_g)
       VALUES ($1, $2, 'Test meal', 'test food', 2100, 150, 200, 80)`,
      [TEST_USER_ID, dateStr]
    );
  }

  console.log('[Setup] Test data inserted.');
}

async function runTests() {
  let passed = 0;
  let failed = 0;

  function assert(condition, label) {
    if (condition) {
      console.log('  PASS: ' + label);
      passed++;
    } else {
      console.log('  FAIL: ' + label);
      failed++;
    }
  }

  console.log('\n[Test] Running cascade_diagnostic...');
  const result = await cascadeDiagnostic(TEST_USER_ID);

  console.log('\n[Result]');
  console.log(JSON.stringify(result, null, 2));

  console.log('\n[Assertions]');

  // Should not have an error
  assert(!result.error, 'No error returned');

  // Should identify sleep as the broken link (score 0 last 3 days)
  assert(result.broken_link === 'sleep', 'Broken link is sleep (got: ' + result.broken_link + ')');

  // Position should be 1 (first in cascade)
  assert(result.position === 1, 'Position is 1 (got: ' + result.position + ')');

  // Should have evidence mentioning hours
  assert(result.evidence && result.evidence.includes('hr'), 'Evidence mentions sleep hours');
  assert(result.evidence && result.evidence.includes('4.5'), 'Evidence has correct 4.5hr avg');

  // Should have downstream_impact mentioning food
  assert(
    result.downstream_impact && (
      result.downstream_impact.toLowerCase().includes('food') ||
      result.downstream_impact.toLowerCase().includes('downstream')
    ),
    'Downstream impact mentions food or downstream'
  );

  // Should have cascade_status for all 6 pillars
  assert(result.cascade_status !== undefined, 'cascade_status exists');
  const pillars = ['sleep', 'food', 'exercise', 'journal', 'quiet_time', 'meditation'];
  for (const p of pillars) {
    assert(
      result.cascade_status[p] !== undefined,
      'cascade_status has ' + p
    );
    assert(
      result.cascade_status[p].score !== undefined && result.cascade_status[p].trend !== undefined,
      p + ' has score and trend'
    );
  }

  // Sleep score should be low (< 1)
  assert(result.cascade_status.sleep.score < 1, 'Sleep score < 1 (got: ' + result.cascade_status.sleep.score + ')');

  // Exercise score should be low
  assert(result.cascade_status.exercise.score < 1, 'Exercise score < 1 (got: ' + result.cascade_status.exercise.score + ')');

  // Should have a recommendation
  assert(result.recommendation && result.recommendation.length > 10, 'Has a recommendation');
  assert(result.recommendation && result.recommendation.toLowerCase().includes('sleep'), 'Recommendation mentions sleep');

  console.log('\n--- Results: ' + passed + ' passed, ' + failed + ' failed ---');
  return failed;
}

async function testHealthyCascade() {
  console.log('\n[Test] Healthy cascade (all pillars OK)...');

  // Update all check-ins to be healthy
  await db.query(
    `UPDATE coach_checkins SET sleep = 2, food = 2, exercise = 1, journal = 2,
     quiet_time = 1, meditation = 1, sleep_hours = 7.5
     WHERE telegram_id = $1`,
    [TEST_TELEGRAM_ID]
  );

  const result = await cascadeDiagnostic(TEST_USER_ID);
  console.log(JSON.stringify(result, null, 2));

  let passed = 0;
  let failed = 0;

  function assert(condition, label) {
    if (condition) { console.log('  PASS: ' + label); passed++; }
    else { console.log('  FAIL: ' + label); failed++; }
  }

  assert(result.broken_link === null, 'No broken link when all healthy');
  assert(result.message && result.message.includes('strong'), 'Message says cascade is strong');
  assert(result.cascade_status !== undefined, 'Still returns cascade_status');

  console.log('\n--- Healthy test: ' + passed + ' passed, ' + failed + ' failed ---');
  return failed;
}

async function cleanup() {
  console.log('\n[Cleanup] Removing test data...');
  await db.query('DELETE FROM food_log WHERE user_id = $1', [TEST_USER_ID]);
  await db.query('DELETE FROM coach_checkins WHERE telegram_id = $1', [TEST_TELEGRAM_ID]);
  await db.query('DELETE FROM coach_users WHERE telegram_id = $1', [TEST_TELEGRAM_ID]);
  console.log('[Cleanup] Done.');
}

async function main() {
  try {
    await setup();
    const failures1 = await runTests();
    const failures2 = await testHealthyCascade();
    await cleanup();
    const totalFailures = failures1 + failures2;
    if (totalFailures > 0) {
      console.log('\nFAILED: ' + totalFailures + ' test(s) failed');
      process.exit(1);
    } else {
      console.log('\nALL TESTS PASSED');
      process.exit(0);
    }
  } catch (err) {
    console.error('Test crashed:', err);
    // Still try to clean up
    try { await cleanup(); } catch (e) {}
    process.exit(1);
  }
}

main();
