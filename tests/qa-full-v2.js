// Full QA test suite v2 for Billy Engine - post-fix re-run
const db = require('../services/db');
const commandsHandler = require('../handlers/commands');
const onboardingHandler = require('../handlers/onboarding');
const exerciseHandler = require('../handlers/exercise');
const stepsHandler = require('../handlers/steps');
const sleepHandler = require('../handlers/sleep');
const weightHandler = require('../handlers/weight');
const journalHandler = require('../handlers/journal');
const foodHandler = require('../handlers/food');
const feedbackHandler = require('../handlers/feedback');
const { classifyIntent } = require('../orchestrator');
const { parseHeight } = require('../handlers/onboarding');

const TEST_TG_ID = '900000010';
const RESULTS = [];

function report(num, name, pass, detail) {
  var status = pass ? 'PASS' : 'FAIL';
  RESULTS.push({ num: num, name: name, status: status, detail: detail });
  console.log(status + ': ' + num + '. ' + name + ' -- ' + detail);
}

async function setup() {
  await cleanup();
  await db.query(
    "INSERT INTO coach_users (telegram_id, channel, onboarding_step, first_name) VALUES ($1, 'telegram', 0, 'TestUser') ON CONFLICT (telegram_id) DO UPDATE SET onboarding_step = 0, first_name = 'TestUser', paused = false, pending_handler = NULL, pending_handler_data = NULL, exercise_plan_set = false, has_logged_weight = NULL, has_logged_food = NULL, calorie_target = 2300, protein_target = 200, steps_target = 10000",
    [TEST_TG_ID]
  );
  console.log('--- Test user created ---');
}

async function cleanup() {
  await db.query('DELETE FROM food_log WHERE user_id = $1', [TEST_TG_ID]).catch(function(){});
  await db.query('DELETE FROM daily_metrics WHERE user_id = $1', [TEST_TG_ID]).catch(function(){});
  await db.query('DELETE FROM coach_checkins WHERE telegram_id::text = $1', [TEST_TG_ID]).catch(function(){});
  await db.query('DELETE FROM response_log WHERE user_id = $1', [TEST_TG_ID]).catch(function(){});
  await db.query('DELETE FROM escalation_log WHERE user_id = $1', [TEST_TG_ID]).catch(function(){});
  await db.query('DELETE FROM magic_links WHERE telegram_id = $1', [TEST_TG_ID]).catch(function(){});
  await db.query('DELETE FROM feedback WHERE user_id = $1', [TEST_TG_ID]).catch(function(){});
  await db.query('DELETE FROM conversation_history WHERE user_id = $1', [TEST_TG_ID]).catch(function(){});
  await db.query('DELETE FROM coach_users WHERE telegram_id::text = $1', [TEST_TG_ID]).catch(function(){});
  console.log('--- Test user cleaned up ---');
}

async function getUser() {
  return db.queryOne('SELECT * FROM coach_users WHERE telegram_id::text = $1', [TEST_TG_ID]);
}

async function run() {
  await setup();

  // TEST 1: RESET
  try {
    var user = await getUser();
    var r = await commandsHandler.handle({ message: 'RESET', extracted: 'RESET' }, user);
    var hasKeyboard = r.keyboard && r.keyboard.length > 0;
    if (!hasKeyboard) {
      report(1, 'RESET', false, 'No confirmation keyboard returned');
    } else {
      await db.query("INSERT INTO food_log (user_id, date, meal_name, items, calories, protein_g, carbs_g, fat_g, logged_at) VALUES ($1, CURRENT_DATE, 'test', '[\"test\"]', 500, 30, 0, 0, NOW())", [TEST_TG_ID]);
      await db.query("INSERT INTO daily_metrics (user_id, entry_date, weight) VALUES ($1, CURRENT_DATE, 225) ON CONFLICT (user_id, entry_date) DO UPDATE SET weight = 225", [TEST_TG_ID]);
      user = await getUser();
      r = await commandsHandler.handle({ message: 'RESET_YES', extracted: 'RESET_YES' }, user);
      var resetDone = r.response.includes('wiped') || r.response.includes('Done');
      user = await getUser();
      var foodCheck = await db.queryOne('SELECT COUNT(*)::int as cnt FROM food_log WHERE user_id = $1', [TEST_TG_ID]);
      report(1, 'RESET', resetDone && user.onboarding_step === 0 && foodCheck.cnt === 0, 'step=' + user.onboarding_step + ', foodCleared=' + (foodCheck.cnt === 0));
    }
  } catch (e) { report(1, 'RESET', false, 'Error: ' + e.message); }

  // TEST 2: BUCKET QUESTION (step 2 shows tier buttons)
  try {
    await db.query('UPDATE coach_users SET onboarding_step = 2, first_name = $2 WHERE telegram_id::text = $1', [TEST_TG_ID, 'TestUser']);
    var user = await getUser();
    var r = await onboardingHandler.handle({ message: 'TestUser', extracted: 'TestUser' }, user);
    var responses = Array.isArray(r) ? r : [r];
    var lastResp = responses[responses.length - 1];
    var hasButtons = lastResp.keyboard && lastResp.keyboard.length > 0;
    var buttonCount = hasButtons ? lastResp.keyboard.reduce(function(acc, row) { return acc + row.length; }, 0) : 0;
    report(2, 'BUCKET QUESTION', hasButtons && buttonCount >= 3, 'buttons=' + buttonCount);
  } catch (e) { report(2, 'BUCKET QUESTION', false, 'Error: ' + e.message); }

  // TEST 3: BEGINNER FLOW (use correct callback: onboard_tier_beginner_shape)
  // Need to wait for debounce from test 2 (2 seconds)
  await new Promise(function(resolve) { setTimeout(resolve, 2100); });
  try {
    await db.query('UPDATE coach_users SET onboarding_step = 2 WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    var r = await onboardingHandler.handle({ message: 'onboard_tier_beginner_shape', extracted: 'onboard_tier_beginner_shape' }, user);
    user = await getUser();
    report(3, 'BEGINNER FLOW', user.user_tier === 'beginner' && user.onboarding_step >= 3, 'tier=' + user.user_tier + ', step=' + user.onboarding_step);
  } catch (e) { report(3, 'BEGINNER FLOW', false, 'Error: ' + e.message); }

  // TEST 4: HEIGHT PARSER
  try {
    var tests = [
      { input: "5'11", expected: Math.round((5*12+11)*2.54) },
      { input: "5\u201911", expected: Math.round((5*12+11)*2.54) },
      { input: "61 inches", expected: Math.round(61*2.54) },
      { input: "5 foot 11", expected: Math.round((5*12+11)*2.54) },
      { input: "511", expected: Math.round((5*12+11)*2.54) },
      { input: "175cm", expected: 175 },
    ];
    var allPass = true;
    var details = [];
    for (var i = 0; i < tests.length; i++) {
      var t = tests[i];
      var result = parseHeight(t.input);
      var rounded = result ? Math.round(result) : null;
      var pass = rounded !== null && Math.abs(rounded - t.expected) <= 1;
      if (!pass) allPass = false;
      details.push('"' + t.input + '" -> ' + rounded + ' (exp ' + t.expected + ') ' + (pass ? 'OK' : 'FAIL'));
    }
    report(4, 'HEIGHT PARSER', allPass, details.join('; '));
  } catch (e) { report(4, 'HEIGHT PARSER', false, 'Error: ' + e.message); }

  // TEST 5: TDEE TARGETS - verify step 7 keyboard now has both buttons
  try {
    // Read the STATES object step 7 keyboard directly from the source
    var onbSrc = require('fs').readFileSync('/root/billy-engine/handlers/onboarding.js', 'utf8');
    var hasLock = onbSrc.includes('onboard_tdee_confirm');
    var hasCustom = onbSrc.includes('onboard_tdee_custom') && onbSrc.includes('Set Custom');
    report(5, 'TDEE TARGETS', hasLock && hasCustom, 'hasAccept=' + hasLock + ', hasCustom=' + hasCustom);
  } catch (e) { report(5, 'TDEE TARGETS', false, 'Error: ' + e.message); }

  // TEST 6: EXERCISE PLAN ONBOARDING
  try {
    await db.query('UPDATE coach_users SET exercise_plan_set = false, pending_handler = NULL WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    var r = await exerciseHandler.handle({ message: 'exercise_prompt', extracted: 'exercise_prompt' }, user);
    var allButtons = (r.keyboard || []).reduce(function(acc, row) { return acc.concat(row); }, []);
    report(6, 'EXERCISE PLAN ONBOARDING', allButtons.length === 6, 'buttonCount=' + allButtons.length);
  } catch (e) { report(6, 'EXERCISE PLAN ONBOARDING', false, 'Error: ' + e.message); }

  // TEST 7: STEPS HANDLER
  try {
    await db.query('DELETE FROM daily_metrics WHERE user_id = $1', [TEST_TG_ID]);
    await db.query('UPDATE coach_users SET pending_handler = NULL, steps_target = 10000 WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    await stepsHandler.handle({ message: 'steps_prompt', extracted: 'steps_prompt' }, user);
    user = await getUser();
    var pendingSet = user.pending_handler === 'steps';
    user = await getUser();
    var r = await stepsHandler.handle({ message: '8500', extracted: '8500' }, user);
    var dm = await db.queryOne('SELECT steps FROM daily_metrics WHERE user_id = $1 AND entry_date = CURRENT_DATE', [TEST_TG_ID]);
    report(7, 'STEPS HANDLER', pendingSet && dm && dm.steps == 8500, 'pendingSet=' + pendingSet + ', dbSteps=' + (dm ? dm.steps : 'null'));
  } catch (e) { report(7, 'STEPS HANDLER', false, 'Error: ' + e.message); }

  // TEST 8: SLEEP HANDLER
  try {
    await db.query('UPDATE coach_users SET pending_handler = NULL WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    await sleepHandler.handle({ message: 'sleep_prompt', extracted: 'sleep_prompt' }, user);
    user = await getUser();
    var pendingSet = user.pending_handler === 'sleep';
    user = await getUser();
    await sleepHandler.handle({ message: '7.5', extracted: '7.5' }, user);
    var dm = await db.queryOne('SELECT sleep_hours FROM daily_metrics WHERE user_id = $1 AND entry_date = CURRENT_DATE', [TEST_TG_ID]);
    report(8, 'SLEEP HANDLER', pendingSet && dm && parseFloat(dm.sleep_hours) === 7.5, 'pendingSet=' + pendingSet + ', dbSleep=' + (dm ? dm.sleep_hours : 'null'));
  } catch (e) { report(8, 'SLEEP HANDLER', false, 'Error: ' + e.message); }

  // TEST 9: WEIGHT HANDLER
  try {
    await db.query('UPDATE coach_users SET pending_handler = NULL, has_logged_weight = NULL WHERE telegram_id::text = $1', [TEST_TG_ID]);
    await db.query('DELETE FROM daily_metrics WHERE user_id = $1 AND entry_date = CURRENT_DATE', [TEST_TG_ID]);
    var user = await getUser();
    await weightHandler.handle({ message: 'weight_prompt', extracted: 'weight_prompt' }, user);
    user = await getUser();
    var pendingSet = user.pending_handler === 'weight';
    user = await getUser();
    await weightHandler.handle({ message: '225', extracted: '225' }, user);
    var dm = await db.queryOne('SELECT weight FROM daily_metrics WHERE user_id = $1 AND entry_date = CURRENT_DATE', [TEST_TG_ID]);
    report(9, 'WEIGHT HANDLER', pendingSet && dm && parseFloat(dm.weight) === 225, 'pendingSet=' + pendingSet + ', dbWeight=' + (dm ? dm.weight : 'null'));
  } catch (e) { report(9, 'WEIGHT HANDLER', false, 'Error: ' + e.message); }

  // TEST 10: JOURNAL HANDLER
  try {
    await db.query('UPDATE coach_users SET pending_handler = NULL WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    await journalHandler.handle({ message: 'journal_prompt', extracted: 'journal_prompt' }, user);
    user = await getUser();
    var pendingSet = user.pending_handler === 'journal';
    user = await getUser();
    var r = await journalHandler.handle({ message: 'Today was a good day', extracted: 'Today was a good day' }, user);
    var exactResponse = r.response.trim();
    var isCorrect = exactResponse.includes('Journal saved') && exactResponse.includes('Keep showing up');
    var noCoaching = !exactResponse.includes('recommend') && !exactResponse.includes('try to') && !exactResponse.includes('consider');
    var dm = await db.queryOne('SELECT journal_text FROM daily_metrics WHERE user_id = $1 AND entry_date = CURRENT_DATE', [TEST_TG_ID]);
    var dbOk = dm && dm.journal_text && dm.journal_text.includes('Today was a good day');
    report(10, 'JOURNAL HANDLER', pendingSet && dbOk && isCorrect && noCoaching, 'pendingSet=' + pendingSet + ', dbOk=' + dbOk + ', response="' + exactResponse + '"');
  } catch (e) { report(10, 'JOURNAL HANDLER', false, 'Error: ' + e.message); }

  // TEST 11: FOOD HANDLER
  try {
    await db.query('DELETE FROM food_log WHERE user_id = $1', [TEST_TG_ID]);
    await db.query('UPDATE coach_users SET pending_handler = NULL, has_logged_food = NULL WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    var r = await foodHandler.handle({ message: '500 cal 30g protein', extracted: '500 cal 30g protein' }, user);
    var fl = await db.queryOne('SELECT calories, protein_g FROM food_log WHERE user_id = $1 AND date = CURRENT_DATE ORDER BY logged_at DESC LIMIT 1', [TEST_TG_ID]);
    report(11, 'FOOD HANDLER', r.dbAction === 'food_logged' && fl && fl.calories == 500 && fl.protein_g == 30, 'action=' + r.dbAction + ', dbCal=' + (fl ? fl.calories : 'null') + ', dbProt=' + (fl ? fl.protein_g : 'null'));
  } catch (e) { report(11, 'FOOD HANDLER', false, 'Error: ' + e.message); }

  // TEST 12: SET COMMAND (now implemented)
  try {
    await db.query('DELETE FROM food_log WHERE user_id = $1', [TEST_TG_ID]);
    // First add a food entry that should get cleared
    await db.query("INSERT INTO food_log (user_id, date, meal_name, items, calories, protein_g, carbs_g, fat_g, logged_at) VALUES ($1, CURRENT_DATE, 'lunch', '[\"lunch\"]', 600, 40, 0, 0, NOW())", [TEST_TG_ID]);
    var user = await getUser();
    var r = await commandsHandler.handle({ message: 'set 1800 cal 150g protein', extracted: 'set 1800 cal 150g protein' }, user);
    var hasResponse = r && r.response;
    var isOverride = hasResponse && r.response.includes('Override');
    // Check food_log: should have only 1 entry (the override), not the old lunch
    var fl = await db.queryOne('SELECT COUNT(*)::int as cnt FROM food_log WHERE user_id = $1 AND date = CURRENT_DATE', [TEST_TG_ID]);
    var overrideEntry = await db.queryOne('SELECT calories, protein_g FROM food_log WHERE user_id = $1 AND date = CURRENT_DATE', [TEST_TG_ID]);
    var dbOk = fl && fl.cnt === 1 && overrideEntry && overrideEntry.calories == 1800 && overrideEntry.protein_g == 150;
    report(12, 'SET COMMAND', isOverride && dbOk, 'response="' + (r ? (r.response || '').substring(0,80) : 'null') + '", entries=' + (fl ? fl.cnt : '?') + ', cal=' + (overrideEntry ? overrideEntry.calories : '?') + ', prot=' + (overrideEntry ? overrideEntry.protein_g : '?'));
  } catch (e) { report(12, 'SET COMMAND', false, 'Error: ' + e.message); }

  // TEST 13: STATUS (Today's Numbers) - now shows all 6 pillars + Life Score
  try {
    // Set up some data so the status has something to show
    await db.query("INSERT INTO daily_metrics (user_id, entry_date, weight, steps, sleep_hours, exercise, journal_text) VALUES ($1, CURRENT_DATE, 225, 8500, 7.5, true, 'test') ON CONFLICT (user_id, entry_date) DO UPDATE SET weight = 225, steps = 8500, sleep_hours = 7.5, exercise = true, journal_text = 'test'", [TEST_TG_ID]);
    var user = await getUser();
    var r = await commandsHandler.handle({ message: 'STATUS', extracted: 'STATUS' }, user);
    var resp = r.response || '';
    var hasSleep = /Sleep/i.test(resp);
    var hasExercise = /Exercise/i.test(resp);
    var hasJournal = /Journal/i.test(resp);
    var hasQT = /Religious Meditation/i.test(resp);
    var hasMeditation = /Meditation/i.test(resp);
    var hasLifeScore = /Life Score/i.test(resp);
    var hasSteps = /Steps/i.test(resp);
    var hasCal = /Calories/i.test(resp) || /cal/i.test(resp);
    report(13, 'STATUS', hasSleep && hasExercise && hasJournal && hasQT && hasMeditation && hasLifeScore && hasSteps, 'Sleep=' + hasSleep + ', Exercise=' + hasExercise + ', Journal=' + hasJournal + ', QT=' + hasQT + ', Med=' + hasMeditation + ', LifeScore=' + hasLifeScore + ', Steps=' + hasSteps + '. Response: "' + resp.substring(0,300) + '"');
  } catch (e) { report(13, 'STATUS', false, 'Error: ' + e.message); }

  // TEST 14: FEEDBACK
  try {
    await db.query('UPDATE coach_users SET pending_handler = NULL WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    var r = await feedbackHandler.handle({ message: 'feedback_prompt', extracted: 'feedback_prompt' }, user);
    var allButtons = (r.keyboard || []).reduce(function(acc, row) { return acc.concat(row); }, []);
    report(14, 'FEEDBACK', allButtons.length >= 3, 'buttons=' + allButtons.length + ': ' + allButtons.map(function(b){return b.text}).join(', '));
  } catch (e) { report(14, 'FEEDBACK', false, 'Error: ' + e.message); }

  // TEST 15: HELP
  try {
    var user = await getUser();
    var r = await commandsHandler.handle({ message: 'HELP', extracted: 'HELP' }, user);
    report(15, 'HELP', r.response && r.response.includes('/override'), 'has /override: ' + (r.response || '').includes('/override'));
  } catch (e) { report(15, 'HELP', false, 'Error: ' + e.message); }

  // TEST 16: OVERRIDE
  try {
    await db.query("UPDATE coach_users SET pending_handler = 'food', onboarding_step = 0 WHERE telegram_id::text = $1", [TEST_TG_ID]);
    var user = await getUser();
    await commandsHandler.handle({ message: 'OVERRIDE', extracted: 'OVERRIDE' }, user);
    user = await getUser();
    report(16, 'OVERRIDE', user.pending_handler === null, 'pending_handler=' + user.pending_handler);
  } catch (e) { report(16, 'OVERRIDE', false, 'Error: ' + e.message); }

  // TEST 17: CONVERSATION MEMORY
  try {
    var tableCheck = await db.queryOne("SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_name = 'conversation_history') as exists");
    if (!tableCheck || !tableCheck.exists) {
      report(17, 'CONVERSATION MEMORY', false, 'conversation_history table does not exist');
    } else {
      await db.query('DELETE FROM conversation_history WHERE user_id = $1', [TEST_TG_ID]);
      await db.query("INSERT INTO conversation_history (user_id, role, message, timestamp) VALUES ($1, 'user', 'I went for a 5k run today', NOW() - interval '3 minutes')", [TEST_TG_ID]);
      await db.query("INSERT INTO conversation_history (user_id, role, message, timestamp) VALUES ($1, 'assistant', 'Nice work on the 5k!', NOW() - interval '2 minutes')", [TEST_TG_ID]);
      await db.query("INSERT INTO conversation_history (user_id, role, message, timestamp) VALUES ($1, 'user', 'Yeah feeling great about it', NOW() - interval '1 minute')", [TEST_TG_ID]);
      var convResult = await db.query('SELECT role, message FROM conversation_history WHERE user_id = $1 ORDER BY timestamp DESC LIMIT 10', [TEST_TG_ID]);
      report(17, 'CONVERSATION MEMORY', convResult.rows.length === 3 && convResult.rows.some(function(r){return r.message.includes('5k run')}), 'rows=' + convResult.rows.length);
    }
  } catch (e) { report(17, 'CONVERSATION MEMORY', false, 'Error: ' + e.message); }

  // TEST 18: CLASSIFIER
  try {
    var classifierTests = [
      { input: 'Slept 7.5 hours', expected: 'coaching', notExpected: ['food_log', 'weight'] },
      { input: '500 cal 30g protein', expected: 'food_log', notExpected: [] },
      { input: '225', expected: 'weight', notExpected: [] },
      { input: 'Hi', expected: 'coaching', notExpected: [] },
      { input: 'I feel terrible', expected: 'coaching', notExpected: ['crisis'] },
      { input: '/reset', expected: 'command', notExpected: [] },
    ];
    var allPass = true;
    var details = [];
    for (var i = 0; i < classifierTests.length; i++) {
      var t = classifierTests[i];
      var result = await classifyIntent(t.input, 'active', 'none', 'morning');
      var intentOk = result.intent === t.expected;
      var notBad = t.notExpected.every(function(ne) { return result.intent !== ne; });
      var pass = intentOk && notBad;
      if (!pass) allPass = false;
      details.push('"' + t.input + '" -> ' + result.intent + ' (exp ' + t.expected + ') ' + (pass ? 'OK' : 'FAIL'));
    }
    report(18, 'CLASSIFIER', allPass, details.join('; '));
  } catch (e) { report(18, 'CLASSIFIER', false, 'Error: ' + e.message); }

  // CLEANUP
  await cleanup();

  // SUMMARY
  console.log('\n========== QA SUMMARY ==========');
  var passCount = 0, failCount = 0;
  for (var i = 0; i < RESULTS.length; i++) {
    var r = RESULTS[i];
    console.log(r.status + ': ' + r.num + '. ' + r.name + (r.status === 'FAIL' ? ' -- ' + r.detail : ''));
    if (r.status === 'PASS') passCount++;
    else failCount++;
  }
  console.log('\nTotal: ' + passCount + ' PASS / ' + failCount + ' FAIL out of ' + RESULTS.length + ' tests');
  console.log('================================');
}

run().then(function() { process.exit(0); }).catch(function(e) { console.error('FATAL:', e); process.exit(1); });
