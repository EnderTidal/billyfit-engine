// tests/test-conversation-logger.js — Verify conversation-logger.js works end-to-end
// Run: cd /root/billy-engine && node tests/test-conversation-logger.js

const { logInbound, logOutbound } = require('../services/conversation-logger');
const { query, pool } = require('../services/db');

const TEST_USER = '900000099';
let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}`);
    failed++;
  }
}

async function run() {
  console.log('=== conversation-logger test suite ===\n');

  // Clean up any prior test data
  await query('DELETE FROM conversation_history WHERE user_id = $1', [TEST_USER]);

  // --- Test 1: logInbound ---
  console.log('Test 1: logInbound');
  const inRow = await logInbound(TEST_USER, 'Hello Billy, how are you?', {
    intent: 'coaching',
    channel: 'telegram',
  });
  assert(inRow !== null, 'logInbound returns a row');
  assert(inRow.role === 'user', 'role is "user"');
  assert(inRow.user_id === TEST_USER, 'user_id matches');

  // Verify in DB
  const inCheck = await query(
    'SELECT * FROM conversation_history WHERE user_id = $1 AND role = $2 ORDER BY id DESC LIMIT 1',
    [TEST_USER, 'user']
  );
  assert(inCheck.rows.length === 1, 'row exists in DB');
  assert(inCheck.rows[0].message === 'Hello Billy, how are you?', 'message text matches');

  // --- Test 2: logOutbound ---
  console.log('\nTest 2: logOutbound');
  const outRow = await logOutbound(TEST_USER, 'Hey! I\'m doing great. What can I help with?', {
    handler: 'coaching',
    isCoaching: true,
  });
  assert(outRow !== null, 'logOutbound returns a row');
  assert(outRow.role === 'assistant', 'role is "assistant"');

  const outCheck = await query(
    'SELECT * FROM conversation_history WHERE user_id = $1 AND role = $2 ORDER BY id DESC LIMIT 1',
    [TEST_USER, 'assistant']
  );
  assert(outCheck.rows.length === 1, 'assistant row exists in DB');

  // --- Test 3: null safety ---
  console.log('\nTest 3: null/missing param safety');
  const nullResult1 = await logInbound(null, 'test');
  assert(nullResult1 === null, 'logInbound(null userId) returns null without throwing');
  const nullResult2 = await logOutbound(TEST_USER, null);
  assert(nullResult2 === null, 'logOutbound(null text) returns null without throwing');

  // --- Test 4: ordering ---
  console.log('\nTest 4: chronological ordering');
  const allRows = await query(
    'SELECT role, id FROM conversation_history WHERE user_id = $1 ORDER BY id ASC',
    [TEST_USER]
  );
  assert(allRows.rows.length === 2, 'exactly 2 rows for test user');
  assert(allRows.rows[0].role === 'user', 'first row is user (inbound)');
  assert(allRows.rows[1].role === 'assistant', 'second row is assistant (outbound)');

  // --- Cleanup ---
  await query('DELETE FROM conversation_history WHERE user_id = $1', [TEST_USER]);
  const cleanup = await query('SELECT count(*) FROM conversation_history WHERE user_id = $1', [TEST_USER]);
  assert(parseInt(cleanup.rows[0].count) === 0, 'cleanup successful — no test rows remain');

  // --- Summary ---
  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) {
    console.error('FAIL');
    process.exitCode = 1;
  } else {
    console.log('PASS');
  }

  await pool.end();
}

run().catch(err => {
  console.error('Test crashed:', err);
  process.exitCode = 1;
  pool.end();
});
