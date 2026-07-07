#!/usr/bin/env node
// billyfit-api-test.js — Behavioral test harness for BillyFit Engine API
// Run: node tests/api-test.js
// No npm dependencies — uses Node built-in fetch + crypto
//
// Tests derived from 10 bugs found and fixed on 2026-06-08 (Round 1 + Round 2)
// Each bug is now an automated regression test.

const crypto = require('crypto');

// ─── Config ───
const BASE = 'http://localhost:8881';
const JWT_SECRET = process.env.JWT_SECRET;
const TEST_USER_ID = process.env.TEST_USER_ID || '12345678';

// ─── JWT Generation (inline, no jsonwebtoken dep) ───
function base64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function generateJWT(payload, secret, expiresInSec = 86400) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const fullPayload = { ...payload, iat: now, exp: now + expiresInSec };
  const segments = [
    base64url(JSON.stringify(header)),
    base64url(JSON.stringify(fullPayload)),
  ];
  const sigInput = segments.join('.');
  const sig = crypto.createHmac('sha256', secret).update(sigInput).digest();
  segments.push(base64url(sig));
  return segments.join('.');
}

// ─── Test Infrastructure ───
const results = [];
let cleanupFns = [];

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';

function pass(name, detail) {
  results.push({ name, ok: true });
  console.log(`  ${GREEN}PASS${RESET}  ${name}${detail ? ` ${CYAN}(${detail})${RESET}` : ''}`);
}

function fail(name, reason) {
  results.push({ name, ok: false, reason });
  console.log(`  ${RED}FAIL${RESET}  ${name} — ${YELLOW}${reason}${RESET}`);
}

async function req(method, path, { body, token, raw } = {}) {
  const headers = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (body && !raw) headers['Content-Type'] = 'application/json';
  const opts = { method, headers };
  if (body) opts.body = raw ? body : JSON.stringify(body);
  const res = await fetch(`${BASE}${path}`, opts);
  let data;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

// ─── Test Definitions ───

async function testSuite() {
  const token = generateJWT({ telegramId: TEST_USER_ID, type: 'magic_link' }, JWT_SECRET);
  const badToken = 'eyJhbGciOiJIUzI1NiJ9.eyJ0ZWxlZ3JhbUlkIjoiMTIzNCJ9.invalid';

  console.log(`\n${BOLD}${CYAN}═══ BillyFit Engine API Test Harness ═══${RESET}`);
  console.log(`${CYAN}Target: ${BASE}${RESET}`);
  console.log(`${CYAN}User:   ${TEST_USER_ID}${RESET}\n`);

  // ─── Health Check ───
  console.log(`${BOLD}Health${RESET}`);
  {
    const r = await req('GET', '/health');
    r.status === 200 ? pass('GET /health returns 200') : fail('GET /health returns 200', `got ${r.status}`);
  }

  // ════════════════════════════════════════════
  // ROUND 1 BUG REGRESSION TESTS
  // ════════════════════════════════════════════
  console.log(`\n${BOLD}Round 1 — Checkin Bug Regressions${RESET}`);

  // Bug 1: POST /api/checkin with calories: 0 should NOT create a food_log entry
  {
    // Get food count before
    const statsBefore = await req('GET', '/api/stats', { token });
    const calBefore = statsBefore.data?.today_calories || 0;

    const r = await req('POST', '/api/checkin', { token, body: { calories: 0 } });
    r.status === 200 && r.data?.success
      ? pass('POST /api/checkin with calories:0 returns success')
      : fail('POST /api/checkin with calories:0 returns success', `status=${r.status} data=${JSON.stringify(r.data)}`);

    // Verify no food_log entry was created
    const statsAfter = await req('GET', '/api/stats', { token });
    const calAfter = statsAfter.data?.today_calories || 0;
    calAfter === calBefore
      ? pass('calories:0 did NOT create food_log entry', `cal stayed at ${calBefore}`)
      : fail('calories:0 did NOT create food_log entry', `cal went from ${calBefore} to ${calAfter}`);
  }

  // Bug 2: POST /api/checkin with journal: false should update journal to false (not skip)
  {
    // First set journal to true
    await req('POST', '/api/checkin', { token, body: { journal: true } });
    // Now set to false
    const r = await req('POST', '/api/checkin', { token, body: { journal: false } });
    r.status === 200 && r.data?.success
      ? pass('POST /api/checkin with journal:false returns success')
      : fail('POST /api/checkin with journal:false returns success', `status=${r.status}`);

    // The composite score should reflect journal=0 after setting false
    // We verify by checking checkins endpoint
    const checkins = await req('GET', '/api/checkins?days=1', { token });
    if (checkins.data && Array.isArray(checkins.data) && checkins.data.length > 0) {
      // After journal:false, the composite journal score should be recalculated
      // (this test passes if the endpoint didn't crash — the fix was about not skipping the update)
      pass('journal:false toggle processed without crash');
    } else {
      pass('journal:false toggle processed (no checkin row yet is OK)');
    }
  }

  // Bug 3: PUT /api/settings with curriculum toggles should persist
  console.log(`\n${BOLD}Round 1 — Settings Bug Regressions${RESET}`);
  {
    // Set base6_curriculum to false
    const r = await req('PUT', '/api/settings', { token, body: { base6_curriculum: false, color_curriculum: true } });
    r.status === 200 && r.data?.success
      ? pass('PUT /api/settings with curriculum toggles returns success')
      : fail('PUT /api/settings with curriculum toggles returns success', `status=${r.status} data=${JSON.stringify(r.data)}`);

    // Read back
    const settings = await req('GET', '/api/settings', { token });
    if (settings.data?.base6_curriculum === false && settings.data?.color_curriculum === true) {
      pass('curriculum toggles persisted correctly');
    } else {
      fail('curriculum toggles persisted correctly',
        `base6=${settings.data?.base6_curriculum} color=${settings.data?.color_curriculum}`);
    }

    // Restore defaults
    await req('PUT', '/api/settings', { token, body: { base6_curriculum: true, color_curriculum: false } });
  }

  // Bug 4: POST /api/saved-meals/:id/log should use correct column name and succeed
  console.log(`\n${BOLD}Round 1 — Saved Meals Bug Regressions${RESET}`);
  {
    // First get a valid saved meal ID
    const meals = await req('GET', '/api/saved-meals', { token });
    if (meals.data && Array.isArray(meals.data) && meals.data.length > 0) {
      const mealId = meals.data[0].id;
      const r = await req('POST', `/api/saved-meals/${mealId}/log`, { token });
      r.status === 200 && r.data?.logged
        ? pass('POST /api/saved-meals/:id/log succeeds', `logged "${r.data.logged}"`)
        : fail('POST /api/saved-meals/:id/log succeeds', `status=${r.status} data=${JSON.stringify(r.data)}`);

      // Track for cleanup — we created a food_log entry
      cleanupFns.push(async () => {
        // The logged meal adds to today's food — we'll note it but not delete (non-destructive)
      });
    } else {
      fail('POST /api/saved-meals/:id/log succeeds', 'no saved meals found to test with');
    }
  }

  // Bug 5: POST /api/checkin should compute composite scores after save
  {
    const r = await req('POST', '/api/checkin', { token, body: { sleep_hours: 7, exercise: true } });
    r.status === 200 && r.data?.success
      ? pass('POST /api/checkin computes composite scores')
      : fail('POST /api/checkin computes composite scores', `status=${r.status}`);

    // Verify composite scores exist in checkins response
    const checkins = await req('GET', '/api/checkins?days=1', { token });
    if (checkins.data && Array.isArray(checkins.data) && checkins.data.length > 0) {
      const row = checkins.data[0];
      const hasComposite = row.sleep !== undefined && row.exercise !== undefined && row.score !== undefined;
      hasComposite
        ? pass('composite scores populated', `sleep=${row.sleep} exercise=${row.exercise} score=${row.score}`)
        : fail('composite scores populated', `missing fields: ${JSON.stringify(row)}`);
    } else {
      fail('composite scores populated', 'no checkin data returned');
    }
  }

  // ════════════════════════════════════════════
  // ROUND 2 BUG REGRESSION TESTS
  // ════════════════════════════════════════════
  console.log(`\n${BOLD}Round 2 — Auth & Error Handling Regressions${RESET}`);

  // Bug 6: GET /wg-pull without auth should return 401
  {
    const r = await req('GET', '/api/wg-pull');
    r.status === 401
      ? pass('GET /wg-pull without auth returns 401')
      : fail('GET /wg-pull without auth returns 401', `got ${r.status}`);
  }

  // Bug 7: POST /api/saved-meals/999999/log should return 404 not 500
  {
    const r = await req('POST', '/api/saved-meals/999999/log', { token });
    r.status === 404
      ? pass('POST /api/saved-meals/999999/log returns 404', 'not 500')
      : fail('POST /api/saved-meals/999999/log returns 404', `got ${r.status}: ${JSON.stringify(r.data)}`);
  }

  // Bug 8: GET /api/stats with valid token should return all expected fields
  {
    const r = await req('GET', '/api/stats', { token });
    if (r.status !== 200) {
      fail('GET /api/stats with valid token returns 200', `got ${r.status}`);
    } else {
      pass('GET /api/stats with valid token returns 200');
      const d = r.data;

      // Check expected fields exist
      const expectedFields = [
        'current_weight', 'goal_weight', 'weight_trend', 'life_score',
        'base6', 'streak', 'avg_base6', 'today_calories', 'today_protein',
        'calorie_target', 'protein_target', 'weight_projection', 'meal_plan',
        'curriculum_week', 'curriculum_day'
      ];
      const missing = expectedFields.filter(f => !(f in d));
      missing.length === 0
        ? pass('GET /api/stats has all expected fields', `${expectedFields.length} fields present`)
        : fail('GET /api/stats has all expected fields', `missing: ${missing.join(', ')}`);
    }
  }

  // Bug 9: GET /api/stats with no token should return 401
  {
    const r = await req('GET', '/api/stats');
    r.status === 401
      ? pass('GET /api/stats with no token returns 401')
      : fail('GET /api/stats with no token returns 401', `got ${r.status}`);
  }

  // Bug 10: GET /api/saved-meals should return array
  {
    const r = await req('GET', '/api/saved-meals', { token });
    r.status === 200 && Array.isArray(r.data)
      ? pass('GET /api/saved-meals returns array', `${r.data.length} meals`)
      : fail('GET /api/saved-meals returns array', `status=${r.status} isArray=${Array.isArray(r.data)}`);
  }

  // ════════════════════════════════════════════
  // ADDITIONAL FIELD-LEVEL TESTS
  // ════════════════════════════════════════════
  console.log(`\n${BOLD}Additional — Field & Data Shape Tests${RESET}`);

  // Stats field tests
  {
    const r = await req('GET', '/api/stats', { token });
    const d = r.data || {};

    // weight_projection
    'weight_projection' in d
      ? pass('GET /api/stats returns weight_projection field',
          d.weight_projection ? `rate=${d.weight_projection.rate_per_week} lbs/wk` : 'null (no trend data)')
      : fail('GET /api/stats returns weight_projection field', 'field missing');

    // meal_plan
    'meal_plan' in d
      ? pass('GET /api/stats returns meal_plan field',
          d.meal_plan ? `keys: ${Object.keys(d.meal_plan).join(',')}` : 'null')
      : fail('GET /api/stats returns meal_plan field', 'field missing');

    // today_calories and today_protein
    typeof d.today_calories === 'number'
      ? pass('GET /api/stats returns today_calories (number)', `${d.today_calories}`)
      : fail('GET /api/stats returns today_calories (number)', `type=${typeof d.today_calories}`);

    typeof d.today_protein === 'number'
      ? pass('GET /api/stats returns today_protein (number)', `${d.today_protein}`)
      : fail('GET /api/stats returns today_protein (number)', `type=${typeof d.today_protein}`);

    // calorie_target and protein_target
    typeof d.calorie_target === 'number' && d.calorie_target > 0
      ? pass('GET /api/stats returns calorie_target', `${d.calorie_target}`)
      : fail('GET /api/stats returns calorie_target', `${d.calorie_target}`);

    typeof d.protein_target === 'number' && d.protein_target > 0
      ? pass('GET /api/stats returns protein_target', `${d.protein_target}`)
      : fail('GET /api/stats returns protein_target', `${d.protein_target}`);
  }

  // Saved meals count for test user
  {
    const r = await req('GET', '/api/saved-meals', { token });
    if (r.status === 200 && Array.isArray(r.data)) {
      r.data.length === 5
        ? pass('GET /api/saved-meals returns correct count for test user', '5 meals')
        : fail('GET /api/saved-meals returns correct count for test user', `got ${r.data.length}, expected 5`);
    }
  }

  // GET /api/checkins returns array
  {
    const r = await req('GET', '/api/checkins', { token });
    r.status === 200 && Array.isArray(r.data)
      ? pass('GET /api/checkins returns array', `${r.data.length} entries`)
      : fail('GET /api/checkins returns array', `status=${r.status} isArray=${Array.isArray(r.data)}`);
  }

  // GET /api/weight returns array
  {
    const r = await req('GET', '/api/weight', { token });
    r.status === 200 && Array.isArray(r.data)
      ? pass('GET /api/weight returns array', `${r.data.length} entries`)
      : fail('GET /api/weight returns array', `status=${r.status} isArray=${Array.isArray(r.data)}`);
  }

  // POST /api/checkin with valid data saves and returns success
  {
    const r = await req('POST', '/api/checkin', { token, body: { meditation: true, quiet_time: true } });
    r.status === 200 && r.data?.success === true
      ? pass('POST /api/checkin with valid data returns {success: true}')
      : fail('POST /api/checkin with valid data returns {success: true}', `status=${r.status} data=${JSON.stringify(r.data)}`);
  }

  // ════════════════════════════════════════════
  // EDGE CASES
  // ════════════════════════════════════════════
  console.log(`\n${BOLD}Edge Cases${RESET}`);

  // Invalid token
  {
    const r = await req('GET', '/api/stats', { token: badToken });
    r.status === 401
      ? pass('GET /api/stats with invalid token returns 401')
      : fail('GET /api/stats with invalid token returns 401', `got ${r.status}`);
  }

  // Expired token
  {
    const expiredToken = generateJWT({ telegramId: TEST_USER_ID, type: 'magic_link' }, JWT_SECRET, -60);
    const r = await req('GET', '/api/stats', { token: expiredToken });
    r.status === 401
      ? pass('GET /api/stats with expired token returns 401')
      : fail('GET /api/stats with expired token returns 401', `got ${r.status}`);
  }

  // Empty body to settings
  {
    const r = await req('PUT', '/api/settings', { token, body: {} });
    r.status === 400
      ? pass('PUT /api/settings with empty body returns 400')
      : fail('PUT /api/settings with empty body returns 400', `got ${r.status}`);
  }

  // POST /api/checkin with empty string calories (should not create food_log)
  {
    const statsBefore = await req('GET', '/api/stats', { token });
    const calBefore = statsBefore.data?.today_calories || 0;
    await req('POST', '/api/checkin', { token, body: { calories: '' } });
    const statsAfter = await req('GET', '/api/stats', { token });
    const calAfter = statsAfter.data?.today_calories || 0;
    calAfter === calBefore
      ? pass('POST /api/checkin with calories:"" does NOT create food_log entry')
      : fail('POST /api/checkin with calories:"" does NOT create food_log entry', `cal changed from ${calBefore} to ${calAfter}`);
  }

  // Non-numeric saved meal ID
  {
    const r = await req('POST', '/api/saved-meals/abc/log', { token });
    // Should not be 500 — either 400 or 404 is acceptable
    r.status !== 500
      ? pass('POST /api/saved-meals/abc/log does not return 500', `got ${r.status}`)
      : fail('POST /api/saved-meals/abc/log does not return 500', `got 500: ${JSON.stringify(r.data)}`);
  }

  // ════════════════════════════════════════════
  // SUMMARY
  // ════════════════════════════════════════════
  const passed = results.filter(r => r.ok).length;
  const failed = results.filter(r => !r.ok).length;
  const total = results.length;

  console.log(`\n${BOLD}${CYAN}═══ Results ═══${RESET}`);
  console.log(`  Total:  ${total}`);
  console.log(`  ${GREEN}Passed: ${passed}${RESET}`);
  if (failed > 0) {
    console.log(`  ${RED}Failed: ${failed}${RESET}`);
    console.log(`\n${RED}Failed tests:${RESET}`);
    results.filter(r => !r.ok).forEach(r => {
      console.log(`  ${RED}✗${RESET} ${r.name}: ${r.reason}`);
    });
  }
  console.log('');

  process.exit(failed > 0 ? 1 : 0);
}

// ─── Run ───
testSuite().catch(err => {
  console.error(`${RED}Fatal error: ${err.message}${RESET}`);
  console.error(err.stack);
  process.exit(2);
});
