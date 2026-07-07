// tests/test-coaching-v2.js — Integration test for agentic coaching handler
// Creates a test user, sends 3 messages through coaching-v2, verifies responses.
// Run: node tests/test-coaching-v2.js
// NOTE: Requires live DB + Anthropic API. Does NOT require billy-engine to be running.

const db = require('../services/db');
const coachingV2 = require('../handlers/coaching-v2');

const TEST_USER_ID = '900000050';
const TEST_USER_NAME = 'TestBot';

const TEST_MESSAGES = [
  { text: 'I feel like giving up today', expect: 'empathetic response' },
  { text: 'I only slept 4 hours', expect: 'sleep-related coaching' },
  { text: 'What should I eat for lunch?', expect: 'food suggestion' },
];

let passed = 0;
let failed = 0;

function log(status, message) {
  const icon = status === 'PASS' ? '[PASS]' : '[FAIL]';
  console.log(`${icon} ${message}`);
}

async function setup() {
  console.log('\n--- Setting up test user ---');
  // Insert test user
  await db.query(
    `INSERT INTO coach_users (telegram_id, first_name, channel, calorie_target, protein_target, goal_type, current_weight, onboarding_completed_at, day1_sent)
     VALUES ($1, $2, 'telegram', 2200, 170, 'lose_weight', 220, NOW() - interval '7 days', true)
     ON CONFLICT (telegram_id) DO UPDATE SET
       first_name = $2,
       calorie_target = 2200,
       protein_target = 170,
       goal_type = 'lose_weight',
       current_weight = 220,
       day1_sent = true`,
    [TEST_USER_ID, TEST_USER_NAME]
  );
  console.log(`Test user ${TEST_USER_ID} (${TEST_USER_NAME}) ready.\n`);
}

async function cleanup() {
  console.log('\n--- Cleaning up test user ---');
  await db.query('DELETE FROM conversation_history WHERE user_id = $1', [TEST_USER_ID]);
  await db.query('DELETE FROM coach_users WHERE telegram_id::text = $1', [TEST_USER_ID]);
  console.log(`Test user ${TEST_USER_ID} removed.`);
}

async function runTests() {
  const allToolCalls = [];

  for (let i = 0; i < TEST_MESSAGES.length; i++) {
    const test = TEST_MESSAGES[i];
    const label = `Message ${i + 1}: "${test.text}"`;

    console.log(`\n--- ${label} ---`);

    try {
      // Get fresh user from DB each time
      const user = await db.queryOne(
        'SELECT * FROM coach_users WHERE telegram_id::text = $1',
        [TEST_USER_ID]
      );

      if (!user) {
        log('FAIL', `${label} - User not found in DB`);
        failed++;
        continue;
      }

      const startTime = Date.now();
      const result = await coachingV2.handle(
        { message: test.text, extracted: test.text },
        user
      );
      const elapsed = Date.now() - startTime;

      // Check 1: Non-empty response
      if (result && result.response && result.response.length > 0) {
        log('PASS', `${label} - Got response (${result.response.length} chars, ${elapsed}ms)`);
        passed++;
      } else {
        log('FAIL', `${label} - Empty or missing response`);
        failed++;
      }

      // Track tool calls
      if (result.toolCalls && result.toolCalls.length > 0) {
        allToolCalls.push(...result.toolCalls);
        console.log(`       Tools called: ${result.toolCalls.map((t) => t.name).join(', ')}`);
      } else {
        console.log('       Tools called: none');
      }

      // Print truncated response
      console.log(`       Response: "${result.response.substring(0, 150)}${result.response.length > 150 ? '...' : ''}"`);
    } catch (err) {
      log('FAIL', `${label} - Error: ${err.message}`);
      failed++;
    }
  }

  // Check 2: At least one tool was called across all messages
  console.log('\n--- Tool Usage Check ---');
  if (allToolCalls.length > 0) {
    log('PASS', `Tool calls made: ${allToolCalls.length} total`);
    passed++;

    // Show unique tools used
    const uniqueTools = [...new Set(allToolCalls.map((t) => t.name))];
    console.log(`       Unique tools: ${uniqueTools.join(', ')}`);
  } else {
    log('FAIL', 'No tool calls made across any message (expected at least 1)');
    failed++;
  }
}

async function main() {
  console.log('=== Coaching V2 Integration Test ===');
  console.log(`Model: ${require('../config').anthropic.sonnetModel}`);
  console.log(`Test user: ${TEST_USER_ID} (${TEST_USER_NAME})`);

  try {
    await setup();
    await runTests();
  } catch (err) {
    console.error('\nFATAL ERROR:', err.message);
    console.error(err.stack);
    failed++;
  } finally {
    try {
      await cleanup();
    } catch (cleanErr) {
      console.error('Cleanup error:', cleanErr.message);
    }

    console.log(`\n=== Results: ${passed} PASS / ${failed} FAIL ===`);
    process.exit(failed > 0 ? 1 : 0);
  }
}

main();
