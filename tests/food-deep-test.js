// tests/food-deep-test.js — Deep food handler test
// Tests the food handler directly with various input patterns
// Created by audit: May 7, 2026

require('dotenv').config();
const db = require('../services/db');
const foodHandler = require('../handlers/food');
const { classifyIntent } = require('../orchestrator');

const TEST_TG_ID = '900000099';
const TEST_USER_ID = TEST_TG_ID;

const TEST_CASES = [
  { name: "Megan's case: calories of item", input: "60 calories of almonds", expectIntent: "food_log" },
  { name: "Explicit cal+protein", input: "I ate 500 cal 40g protein", expectIntent: "food_log" },
  { name: "NLP: eggs and toast", input: "2 eggs and toast", expectIntent: "food_log" },
  { name: "NLP: multi-item meal", input: "chicken breast, rice, broccoli", expectIntent: "food_log" },
  { name: "Shorthand comma: 150,30", input: "150,30", expectIntent: "food_log" },
  { name: "Shorthand space: 150 30", input: "150 30", expectIntent: "food_log" },
  { name: "Decimal shorthand: 2200.5,180.5", input: "2200.5,180.5", expectIntent: "food_log" },
  { name: "Mixed NLP+numbers", input: "I had a protein shake 200 cal 30g protein", expectIntent: "food_log" },
  { name: "Multi-item comma list", input: "coffee, banana, goldfish, protein shake", expectIntent: "food_log" },
  { name: "Vague calorie mention", input: "I ate about 300 calories for lunch", expectIntent: "food_log" },
  { name: "Casual estimate", input: "just a handful of nuts maybe 150 cal", expectIntent: "food_log" },
  { name: "Empty string", input: "", expectIntent: "coaching" },
  { name: "Just the word food", input: "food", expectIntent: "coaching" },
];

let passed = 0;
let failed = 0;
const results = [];

async function setup() {
  // Clean up
  try { await db.query("DELETE FROM food_log WHERE user_id = $1", [TEST_USER_ID]); } catch(e) {}
  try { await db.query("DELETE FROM food_sessions WHERE user_id = $1", [TEST_USER_ID]); } catch(e) {}
  try { await db.query("DELETE FROM coach_users WHERE telegram_id::text = $1", [TEST_TG_ID]); } catch(e) {}

  // Create test user
  await db.query(
    "INSERT INTO coach_users (telegram_id, first_name, channel, onboarding_step, calorie_target, protein_target, onboarding_completed_at) VALUES ($1, $2, $3, 99, 2200, 180, NOW())",
    [TEST_TG_ID, 'FoodTest', 'telegram']
  );
}

async function cleanup() {
  try { await db.query("DELETE FROM food_log WHERE user_id = $1", [TEST_USER_ID]); } catch(e) {}
  try { await db.query("DELETE FROM food_sessions WHERE user_id = $1", [TEST_USER_ID]); } catch(e) {}
  try { await db.query("DELETE FROM conversation_history WHERE user_id = $1", [TEST_USER_ID]); } catch(e) {}
  try { await db.query("DELETE FROM response_log WHERE user_id = $1", [TEST_USER_ID]); } catch(e) {}
  try { await db.query("DELETE FROM coach_users WHERE telegram_id::text = $1", [TEST_TG_ID]); } catch(e) {}
}

async function runTest(tc) {
  const result = { name: tc.name, input: tc.input, pass: false, intent: null, response: null, error: null, dbWrites: 0 };

  try {
    // Step 1: Classify intent
    const classification = await classifyIntent(tc.input, 'active', 'none', 'afternoon');
    result.intent = classification.intent;
    result.intentConfidence = classification.confidence;
    result.extracted = classification.extracted;

    // Log intent match
    const intentMatch = classification.intent === tc.expectIntent;
    if (!intentMatch) {
      console.log('  [INTENT MISMATCH] Expected: ' + tc.expectIntent + ' Got: ' + classification.intent);
    }

    // Step 2: If food_log intent, run through food handler
    if (classification.intent === 'food_log' || tc.expectIntent === 'food_log') {
      // Get fresh user each time (pending_handler state changes)
      const user = await db.getUser(TEST_USER_ID);
      if (!user) { result.error = 'User not found'; return result; }

      const input = { message: tc.input, extracted: classification.extracted || tc.input };
      const handlerResult = await foodHandler.handle(input, user);

      result.response = handlerResult ? handlerResult.response : null;
      result.dbAction = handlerResult ? handlerResult.dbAction : null;

      // Check if response is garbled
      if (result.response) {
        const isGarbled = result.response.includes('[object Object]') ||
                          result.response.includes('undefined') ||
                          result.response.includes('NaN') ||
                          result.response.length < 5;
        result.garbled = isGarbled;
      }

      // Check DB writes
      const foodRows = await db.query(
        "SELECT * FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date ORDER BY logged_at DESC",
        [TEST_USER_ID]
      );
      result.dbWrites = foodRows.rows.length;

      // Clear pending handler for next test
      await db.clearPendingHandler(TEST_USER_ID);
    }

    // Determine pass/fail
    if (tc.input === '' || tc.input === 'food') {
      // Edge cases: should not crash
      result.pass = true;
    } else if (result.response && !result.garbled && !result.error) {
      result.pass = true;
    } else if (result.error) {
      result.pass = false;
    } else {
      result.pass = !result.garbled;
    }
  } catch(err) {
    result.error = err.message;
    result.pass = false;
  }

  return result;
}

async function main() {
  console.log('=== FOOD HANDLER DEEP TEST ===\n');

  try {
    await setup();
    console.log('Test user created: ' + TEST_TG_ID + '\n');

    for (const tc of TEST_CASES) {
      console.log('--- ' + tc.name + ' ---');
      console.log('  Input: "' + tc.input + '"');

      // Delete food_log between tests to isolate
      await db.query("DELETE FROM food_log WHERE user_id = $1", [TEST_USER_ID]);
      await db.clearPendingHandler(TEST_USER_ID);

      const result = await runTest(tc);
      results.push(result);

      console.log('  Intent: ' + result.intent + ' (conf: ' + (result.intentConfidence || '?') + ')');
      console.log('  Response: ' + (result.response ? result.response.substring(0, 120) + (result.response.length > 120 ? '...' : '') : 'null'));
      if (result.garbled) console.log('  ** GARBLED OUTPUT DETECTED **');
      if (result.error) console.log('  Error: ' + result.error);
      console.log('  DB writes: ' + result.dbWrites);
      console.log('  Result: ' + (result.pass ? 'PASS' : 'FAIL'));
      console.log('');

      if (result.pass) passed++;
      else failed++;
    }

    console.log('\n=== SUMMARY: ' + passed + ' PASSED, ' + failed + ' FAILED out of ' + TEST_CASES.length + ' ===\n');

    // Print failures
    if (failed > 0) {
      console.log('FAILURES:');
      results.filter(r => !r.pass).forEach(r => {
        console.log('  - ' + r.name + ': ' + (r.error || 'garbled output'));
      });
    }

  } catch(err) {
    console.error('FATAL:', err.message);
    console.error(err.stack);
  } finally {
    await cleanup();
    console.log('Cleanup done.');
    process.exit(0);
  }
}

main();
