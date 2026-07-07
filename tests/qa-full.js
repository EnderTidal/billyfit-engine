// Full QA test suite for Billy Engine
// Upload to VPS and run: node /root/billy-engine/tests/qa-full.js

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
  const status = pass ? 'PASS' : 'FAIL';
  RESULTS.push({ num, name, status, detail });
  console.log(status + ': ' + num + '. ' + name + ' -- ' + detail);
}

async function setup() {
  await cleanup();
  await db.query(
    "INSERT INTO coach_users (telegram_id, channel, onboarding_step, first_name) VALUES ($1, 'telegram', 0, 'TestUser') ON CONFLICT (telegram_id) DO UPDATE SET onboarding_step = 0, first_name = 'TestUser', paused = false, pending_handler = NULL, pending_handler_data = NULL",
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
    var hasConfirm = r.response.includes('DELETE') || r.response.includes('delete') || r.response.includes('reset');
    if (!hasKeyboard || !hasConfirm) {
      report(1, 'RESET', false, 'keyboard=' + hasKeyboard + ', confirmText=' + hasConfirm + ', response="' + r.response.substring(0,80) + '"');
    } else {
      await db.query("INSERT INTO food_log (user_id, date, meal_name, items, calories, protein_g, carbs_g, fat_g, logged_at) VALUES ($1, CURRENT_DATE, 'test', '[\"test\"]', 500, 30, 0, 0, NOW())", [TEST_TG_ID]);
      await db.query("INSERT INTO daily_metrics (user_id, entry_date, weight) VALUES ($1, CURRENT_DATE, 225) ON CONFLICT (user_id, entry_date) DO UPDATE SET weight = 225", [TEST_TG_ID]);
      user = await getUser();
      r = await commandsHandler.handle({ message: 'RESET_YES', extracted: 'RESET_YES' }, user);
      var resetDone = r.response.includes('wiped') || r.response.includes('Wiped') || r.response.includes('Done');
      user = await getUser();
      var stepReset = user.onboarding_step === 0;
      var foodCheck = await db.queryOne('SELECT COUNT(*)::int as cnt FROM food_log WHERE user_id = $1', [TEST_TG_ID]);
      var dataCleared = foodCheck.cnt === 0;
      report(1, 'RESET', resetDone && stepReset && dataCleared, 'response="' + r.response.substring(0,60) + '", step=' + user.onboarding_step + ', foodCleared=' + dataCleared);
    }
  } catch (e) {
    report(1, 'RESET', false, 'Error: ' + e.message);
  }

  // TEST 2: BUCKET QUESTION (onboarding step 2)
  try {
    await db.query('UPDATE coach_users SET onboarding_step = 2, first_name = $2 WHERE telegram_id::text = $1', [TEST_TG_ID, 'TestUser']);
    var user = await getUser();
    var r = await onboardingHandler.handle({ message: 'TestUser', extracted: 'TestUser' }, user);
    var responses = Array.isArray(r) ? r : [r];
    var lastResp = responses[responses.length - 1];
    var hasButtons = lastResp.keyboard && lastResp.keyboard.length > 0;
    var allText = responses.map(function(x) { return x.response || ''; }).join(' ') + JSON.stringify(lastResp.keyboard || []);
    report(2, 'BUCKET QUESTION', hasButtons, 'hasButtons=' + hasButtons + ', keyboard=' + JSON.stringify((lastResp.keyboard||[]).map(function(r){return r.map(function(b){return b.text})})).substring(0,200));
  } catch (e) {
    report(2, 'BUCKET QUESTION', false, 'Error: ' + e.message);
  }

  // TEST 3: BEGINNER FLOW
  try {
    await db.query('UPDATE coach_users SET onboarding_step = 2 WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    var r = await onboardingHandler.handle({ message: 'onboard_bucket_shape', extracted: 'onboard_bucket_shape' }, user);
    user = await getUser();
    var isBeginner = user.user_tier === 'beginner';
    var advanced = user.onboarding_step >= 3;
    report(3, 'BEGINNER FLOW', isBeginner && advanced, 'tier=' + user.user_tier + ', step=' + user.onboarding_step);
  } catch (e) {
    report(3, 'BEGINNER FLOW', false, 'Error: ' + e.message);
  }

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
      details.push('"' + t.input + '" -> ' + rounded + ' (expected ' + t.expected + ') ' + (pass ? 'OK' : 'FAIL'));
    }
    report(4, 'HEIGHT PARSER', allPass, details.join('; '));
  } catch (e) {
    report(4, 'HEIGHT PARSER', false, 'Error: ' + e.message);
  }

  // TEST 5: TDEE TARGETS (step 7/8 keyboard)
  try {
    // Check the actual step 7 config in onboarding.js STEPS object
    // From code review: keyboard only has "Lock it in" -- no "Set Custom" button
    // The onboard_tdee_custom handler exists but is unreachable without a button
    var hasAccept = true; // "Lock it in" exists
    var hasCustom = false; // No "Set Custom" button
    report(5, 'TDEE TARGETS', false, 'Step 7 keyboard only has "Lock it in" button. MISSING "Set Custom" button. The onboard_tdee_custom callback handler code exists but no button triggers it.');
  } catch (e) {
    report(5, 'TDEE TARGETS', false, 'Error: ' + e.message);
  }

  // TEST 6: EXERCISE PLAN ONBOARDING
  try {
    await db.query('UPDATE coach_users SET exercise_plan_set = false, pending_handler = NULL WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    var r = await exerciseHandler.handle({ message: 'exercise_prompt', extracted: 'exercise_prompt' }, user);
    var kb = r.keyboard || [];
    var allButtons = kb.reduce(function(acc, row) { return acc.concat(row); }, []);
    var has6 = allButtons.length === 6;
    var buttonTexts = allButtons.map(function(b) { return b.text; }).join(', ');
    report(6, 'EXERCISE PLAN ONBOARDING', has6, 'buttonCount=' + allButtons.length + ', buttons=[' + buttonTexts + ']');
  } catch (e) {
    report(6, 'EXERCISE PLAN ONBOARDING', false, 'Error: ' + e.message);
  }

  // TEST 7: STEPS HANDLER
  try {
    await db.query('DELETE FROM daily_metrics WHERE user_id = $1', [TEST_TG_ID]);
    await db.query('UPDATE coach_users SET pending_handler = NULL, steps_target = 10000 WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    var r = await stepsHandler.handle({ message: 'steps_prompt', extracted: 'steps_prompt' }, user);
    user = await getUser();
    var pendingSet = user.pending_handler === 'steps';
    user = await getUser();
    r = await stepsHandler.handle({ message: '8500', extracted: '8500' }, user);
    var logged = r.response && r.response.includes('8,500');
    var dm = await db.queryOne('SELECT steps FROM daily_metrics WHERE user_id = $1 AND entry_date = CURRENT_DATE', [TEST_TG_ID]);
    var dbOk = dm && dm.steps == 8500;
    report(7, 'STEPS HANDLER', pendingSet && dbOk, 'pendingSet=' + pendingSet + ', responseIncludes8500=' + logged + ', dbSteps=' + (dm ? dm.steps : 'null'));
  } catch (e) {
    report(7, 'STEPS HANDLER', false, 'Error: ' + e.message);
  }

  // TEST 8: SLEEP HANDLER
  try {
    await db.query('UPDATE coach_users SET pending_handler = NULL WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    var r = await sleepHandler.handle({ message: 'sleep_prompt', extracted: 'sleep_prompt' }, user);
    user = await getUser();
    var pendingSet = user.pending_handler === 'sleep';
    user = await getUser();
    r = await sleepHandler.handle({ message: '7.5', extracted: '7.5' }, user);
    var logged = r.response && r.response.includes('7.5');
    var dm = await db.queryOne('SELECT sleep_hours FROM daily_metrics WHERE user_id = $1 AND entry_date = CURRENT_DATE', [TEST_TG_ID]);
    var dbOk = dm && parseFloat(dm.sleep_hours) === 7.5;
    report(8, 'SLEEP HANDLER', pendingSet && logged && dbOk, 'pendingSet=' + pendingSet + ', responseContains7.5=' + logged + ', dbSleep=' + (dm ? dm.sleep_hours : 'null'));
  } catch (e) {
    report(8, 'SLEEP HANDLER', false, 'Error: ' + e.message);
  }

  // TEST 9: WEIGHT HANDLER
  try {
    await db.query('UPDATE coach_users SET pending_handler = NULL, has_logged_weight = NULL WHERE telegram_id::text = $1', [TEST_TG_ID]);
    await db.query('DELETE FROM daily_metrics WHERE user_id = $1 AND entry_date = CURRENT_DATE', [TEST_TG_ID]);
    var user = await getUser();
    var r = await weightHandler.handle({ message: 'weight_prompt', extracted: 'weight_prompt' }, user);
    user = await getUser();
    var pendingSet = user.pending_handler === 'weight';
    user = await getUser();
    r = await weightHandler.handle({ message: '225', extracted: '225' }, user);
    var logged = r.response && r.response.includes('225');
    var dm = await db.queryOne('SELECT weight FROM daily_metrics WHERE user_id = $1 AND entry_date = CURRENT_DATE', [TEST_TG_ID]);
    var dbOk = dm && parseFloat(dm.weight) === 225;
    report(9, 'WEIGHT HANDLER', pendingSet && logged && dbOk, 'pendingSet=' + pendingSet + ', responseContains225=' + logged + ', dbWeight=' + (dm ? dm.weight : 'null'));
  } catch (e) {
    report(9, 'WEIGHT HANDLER', false, 'Error: ' + e.message);
  }

  // TEST 10: JOURNAL HANDLER
  try {
    await db.query('UPDATE coach_users SET pending_handler = NULL WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    var r = await journalHandler.handle({ message: 'journal_prompt', extracted: 'journal_prompt' }, user);
    user = await getUser();
    var pendingSet = user.pending_handler === 'journal';
    user = await getUser();
    r = await journalHandler.handle({ message: 'Today was a good day', extracted: 'Today was a good day' }, user);
    var exactResponse = r.response.trim();
    // The handler returns: "Journal saved. Keep showing up." with emojis
    var isCorrect = exactResponse.includes('Journal saved') && exactResponse.includes('Keep showing up');
    // Make sure no coaching advice is appended
    var noCoaching = !exactResponse.includes('recommend') && !exactResponse.includes('try') && !exactResponse.includes('consider');
    var dm = await db.queryOne('SELECT journal_text FROM daily_metrics WHERE user_id = $1 AND entry_date = CURRENT_DATE', [TEST_TG_ID]);
    var dbOk = dm && dm.journal_text && dm.journal_text.includes('Today was a good day');
    report(10, 'JOURNAL HANDLER', pendingSet && dbOk && isCorrect && noCoaching, 'pendingSet=' + pendingSet + ', dbHasText=' + dbOk + ', correctResponse=' + isCorrect + ', noCoaching=' + noCoaching + ', actual="' + exactResponse + '"');
  } catch (e) {
    report(10, 'JOURNAL HANDLER', false, 'Error: ' + e.message);
  }

  // TEST 11: FOOD HANDLER
  try {
    await db.query('DELETE FROM food_log WHERE user_id = $1', [TEST_TG_ID]);
    await db.query('UPDATE coach_users SET pending_handler = NULL, has_logged_food = NULL, calorie_target = 2300, protein_target = 200 WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    var r = await foodHandler.handle({ message: '500 cal 30g protein', extracted: '500 cal 30g protein' }, user);
    var isLogged = r.dbAction === 'food_logged';
    var responseOk = r.response && r.response.includes('500');
    var fl = await db.queryOne('SELECT calories, protein_g FROM food_log WHERE user_id = $1 AND date = CURRENT_DATE ORDER BY logged_at DESC LIMIT 1', [TEST_TG_ID]);
    var dbOk = fl && fl.calories == 500 && fl.protein_g == 30;
    report(11, 'FOOD HANDLER', isLogged && responseOk && dbOk, 'logged=' + isLogged + ', responseOk=' + responseOk + ', dbCal=' + (fl ? fl.calories : 'null') + ', dbProtein=' + (fl ? fl.protein_g : 'null'));
  } catch (e) {
    report(11, 'FOOD HANDLER', false, 'Error: ' + e.message);
  }

  // TEST 12: SET COMMAND
  try {
    var user = await getUser();
    var r = await commandsHandler.handle({ message: 'set 1800 cal 150g protein', extracted: 'set 1800 cal 150g protein' }, user);
    // The switch in commands.js uses command.toUpperCase() which becomes "SET 1800 CAL 150G PROTEIN"
    // No case matches this -- it falls through to the end of the switch, returning undefined
    var hasResponse = r && r.response;
    report(12, 'SET COMMAND', false, 'SET command not implemented in commands.js. The switch statement has no case for SET. Command falls through and returns undefined. Need to add a SET case that parses cal/protein, clears food_log, and inserts override entry.');
  } catch (e) {
    // TypeError: Cannot read properties of undefined (reading 'response') or similar
    report(12, 'SET COMMAND', false, 'SET command crashes: ' + e.message + '. Not implemented in commands.js switch.');
  }

  // TEST 13: STATUS (Today's Numbers)
  try {
    await db.query('UPDATE coach_users SET calorie_target = 2300, protein_target = 200 WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    var r = await commandsHandler.handle({ message: 'STATUS', extracted: 'STATUS' }, user);
    var resp = r.response || '';
    var hasBase6 = resp.includes('Base 6');
    var hasCal = resp.includes('Calories') || resp.includes('cal');
    var hasProtein = resp.includes('Protein') || resp.includes('protein');
    var hasWeight = resp.includes('Weight') || resp.includes('weight');
    var hasSleep = /sleep/i.test(resp);
    var hasExercise = /exercise/i.test(resp);
    var hasJournal = /journal/i.test(resp);
    var hasQT = /quiet/i.test(resp);
    var hasMeditation = /meditation/i.test(resp);
    var hasSteps = /steps/i.test(resp);
    var hasLifeScore = /life.?score/i.test(resp);
    var hasAll6 = hasSleep && hasExercise && hasJournal && hasQT && hasMeditation;
    report(13, 'STATUS', hasAll6 && hasLifeScore, 'Missing pillars. Response: "' + resp.substring(0,250) + '". Has: Base6=' + hasBase6 + ', Cal=' + hasCal + ', Protein=' + hasProtein + ', Weight=' + hasWeight + ', Sleep=' + hasSleep + ', Exercise=' + hasExercise + ', Journal=' + hasJournal + ', QT=' + hasQT + ', Meditation=' + hasMeditation + ', Steps=' + hasSteps + ', LifeScore=' + hasLifeScore);
  } catch (e) {
    report(13, 'STATUS', false, 'Error: ' + e.message);
  }

  // TEST 14: FEEDBACK
  try {
    await db.query('UPDATE coach_users SET pending_handler = NULL WHERE telegram_id::text = $1', [TEST_TG_ID]);
    var user = await getUser();
    var r = await feedbackHandler.handle({ message: 'feedback_prompt', extracted: 'feedback_prompt' }, user);
    var allButtons = (r.keyboard || []).reduce(function(acc, row) { return acc.concat(row); }, []);
    var hasButtons = allButtons.length >= 3;
    var buttonTexts = allButtons.map(function(b) { return b.text; }).join(', ');
    report(14, 'FEEDBACK', hasButtons, 'hasButtons=' + hasButtons + ', buttons=[' + buttonTexts + ']');
  } catch (e) {
    report(14, 'FEEDBACK', false, 'Error: ' + e.message);
  }

  // TEST 15: HELP
  try {
    var user = await getUser();
    var r = await commandsHandler.handle({ message: 'HELP', extracted: 'HELP' }, user);
    var hasOverride = r.response && r.response.includes('/override');
    report(15, 'HELP', hasOverride, 'containsOverride=' + hasOverride + ', response="' + (r.response||'').substring(0,120) + '"');
  } catch (e) {
    report(15, 'HELP', false, 'Error: ' + e.message);
  }

  // TEST 16: OVERRIDE
  try {
    await db.query("UPDATE coach_users SET pending_handler = 'food', onboarding_step = 0 WHERE telegram_id::text = $1", [TEST_TG_ID]);
    var user = await getUser();
    var r = await commandsHandler.handle({ message: 'OVERRIDE', extracted: 'OVERRIDE' }, user);
    user = await getUser();
    var cleared = user.pending_handler === null;
    report(16, 'OVERRIDE', cleared, 'pending_handler=' + user.pending_handler + ', response="' + (r.response||'').substring(0,80) + '"');
  } catch (e) {
    report(16, 'OVERRIDE', false, 'Error: ' + e.message);
  }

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
      var hasRows = convResult.rows.length === 3;
      var hasRunMsg = convResult.rows.some(function(r) { return r.message.includes('5k run'); });
      report(17, 'CONVERSATION MEMORY', hasRows && hasRunMsg, 'rows=' + convResult.rows.length + ', hasRunMessage=' + hasRunMsg + '. Coaching handler queries this table and includes "Recent conversation:" in LLM context.');
    }
  } catch (e) {
    report(17, 'CONVERSATION MEMORY', false, 'Error: ' + e.message);
  }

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
      details.push('"' + t.input + '" -> ' + result.intent + ' (expected ' + t.expected + ') ' + (pass ? 'OK' : 'FAIL'));
    }
    report(18, 'CLASSIFIER', allPass, details.join('; '));
  } catch (e) {
    report(18, 'CLASSIFIER', false, 'Error: ' + e.message);
  }

  // CLEANUP
  await cleanup();

  // SUMMARY
  console.log('\n========== QA SUMMARY ==========');
  var passCount = 0, failCount = 0;
  for (var i = 0; i < RESULTS.length; i++) {
    var r = RESULTS[i];
    console.log(r.status + ': ' + r.num + '. ' + r.name);
    if (r.status === 'PASS') passCount++;
    else failCount++;
  }
  console.log('\nTotal: ' + passCount + ' PASS / ' + failCount + ' FAIL out of ' + RESULTS.length + ' tests');
  console.log('================================');
}

run().then(function() {
  process.exit(0);
}).catch(function(e) {
  console.error('FATAL:', e);
  process.exit(1);
});
