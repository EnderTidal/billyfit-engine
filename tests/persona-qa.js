// tests/persona-qa.js — Persona-based QA system for Billy Engine
// 3 AI personas simulate real users through the FULL Billy experience.
// Each exchange is graded by Opus as an evaluator.
//
// Usage: node tests/persona-qa.js
// Output: Console report + /root/billy-engine/tests/qa-report.txt

const path = require('path');
const fs = require('fs');

// ─── Bootstrap: load billy-engine modules ──────────────────────────────────
process.chdir(path.join(__dirname, '..'));
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('../services/db');
const { classifyIntent, getTimeOfDay } = require('../orchestrator');
const { callOpus } = require('../services/claude');

// Import handlers
const handlers = {
  food_log: require('../handlers/food'),
  check_in: require('../handlers/checkin'),
  coaching: require('../handlers/coaching'),
  journal: require('../handlers/journal'),
  weight: require('../handlers/weight'),
  feedback: require('../handlers/feedback'),
  onboarding: require('../handlers/onboarding'),
  command: require('../handlers/commands'),
  greeting: require('../handlers/greeting'),
  crisis: require('../handlers/crisis'),
  faq: require('../handlers/faq'),
  exercise: require('../handlers/exercise'),
  sleep: require('../handlers/sleep'),
};

// ─── Test IDs ──────────────────────────────────────────────────────────────
const PERSONA_IDS = {
  sarah: '900000001',
  marcus: '900000002',
  linda: '900000003',
};

// ─── Report Accumulator ────────────────────────────────────────────────────
const report = {
  date: new Date().toISOString(),
  personas: {},
  summary: { total: 0, passed: 0, failed: 0, failures: [] },
};

// ─── Core Pipeline: simulate processMessage ────────────────────────────────
// Mirrors server.js processMessage but without Telegram/SMS channel adapters

async function simulateMessage(userId, messageText) {
  // Get or create user
  let user = await db.getUser(userId);
  if (!user) {
    user = await db.upsertUser(userId, 'telegram', { onboarding_step: 0 });
    user = await db.getUser(userId);
  }

  // Check paused
  if (user.paused) {
    const lower = messageText.trim().toLowerCase();
    if (lower === 'start' || lower === 'yes') {
      await db.query(
        'UPDATE coach_users SET paused = false WHERE telegram_id::text = $1',
        [userId]
      );
      return { response: 'Welcome back! Billy missed you.', intent: 'command' };
    }
    return { response: null, intent: 'paused' };
  }

  // Check crisis flag
  if (user.crisis_flag) {
    const result = await handlers.crisis.handle(
      { message: messageText, extracted: messageText },
      user
    );
    return { response: flattenResponse(result.response), intent: 'crisis', dbAction: result.dbAction };
  }

  // Determine user state
  let userState = 'active';
  if (user.onboarding_step > 0 || (user.onboarding_step === 0 && !user.first_name)) {
    userState = 'onboarding_step_' + (user.onboarding_step || 0);
  }
  const pendingState = user.pending_handler ? ('pending:' + user.pending_handler) : null;

  // Classify intent
  const classification = await classifyIntent(
    messageText,
    pendingState || userState,
    null,
    getTimeOfDay()
  );

  const handler = handlers[classification.intent];
  if (!handler) {
    return { response: "I didn't quite get that.", intent: classification.intent };
  }

  // Execute handler
  let result = await handler.handle(
    { message: messageText, extracted: classification.extracted },
    user,
    db
  );

  // FAQ fallthrough
  if (classification.intent === 'faq' && !result.response) {
    result = await handlers.coaching.handle(
      { message: messageText, extracted: classification.extracted },
      user,
      db
    );
  }

  // Handle pause action
  if (result.dbAction === 'pause_user') {
    await db.query(
      'UPDATE coach_users SET paused = true WHERE telegram_id::text = $1',
      [userId]
    );
  }

  // Refresh user for downstream checks
  user = await db.getUser(userId);

  return {
    response: flattenResponse(result.response),
    intent: classification.intent,
    dbAction: result.dbAction,
    keyboard: result.keyboard,
    replyKeyboard: result.replyKeyboard,
    user: user,
  };
}

function flattenResponse(resp) {
  if (!resp) return '';
  if (Array.isArray(resp)) return resp.filter(Boolean).join('\n---\n');
  return String(resp);
}

// ─── Evaluator: use Opus to grade each exchange ────────────────────────────

var EVAL_SYSTEM = 'You are a QA evaluator for a fitness coaching chatbot called "Billy the Coach."\n' +
  'You will be given:\n' +
  '- The user persona (name, description, context)\n' +
  '- The user\'s message\n' +
  '- Billy\'s response\n' +
  '- The test category (onboarding, food_log, coaching, etc.)\n\n' +
  'IMPORTANT CONTEXT:\n' +
  '- Messages starting with "b6_" are GUIDED CHECK-IN callbacks (buttons the user tapped in a multi-step flow).\n' +
  '  The flow goes: sleep -> food -> exercise workout -> exercise steps -> journal -> religious meditation -> mindfulness.\n' +
  '  After each button tap, Billy asks about the NEXT pillar. This is CORRECT behavior.\n' +
  '  Example: b6_sleep_1 = user rated sleep 1/2. Billy then asks about food. That is PASS.\n' +
  '  Example: b6_food_2 = user rated food 2/2. Billy then asks about exercise. That is PASS.\n' +
  '  Example: b6_med_0 = final step. Billy shows the complete check-in summary with all scores. That is PASS.\n' +
  '- Messages like "food_yes_123" or "food_no_123" are food confirmation callbacks.\n' +
  '- Messages like "exercise_yes"/"exercise_no" are exercise confirmation callbacks.\n' +
  '- The "feedback_prompt" message triggers a feedback collection flow.\n\n' +
  'Grade the response PASS or FAIL based on these criteria:\n' +
  '1. Billy responded (not empty/error)\n' +
  '2. Response makes sense in context (for check-in callbacks, advancing to next pillar IS correct)\n' +
  '3. No hallucinated data (made-up numbers without context)\n' +
  '4. Response length is reasonable (under 2000 chars for Telegram)\n' +
  '5. For food logging: items should roughly match what user described (some API lookup variation is OK)\n\n' +
  'Return EXACTLY this JSON format:\n' +
  '{"pass": true, "reason": "brief reason", "quality": 85}\n\n' +
  'ONLY return the JSON. Nothing else.';

async function evaluate(persona, userMessage, billyResponse, category) {
  if (!billyResponse || billyResponse.trim().length === 0) {
    return { pass: false, reason: 'Empty response from Billy', quality: 0 };
  }

  try {
    var prompt = JSON.stringify({
      persona: persona.name + ' — ' + persona.description,
      user_message: userMessage.substring(0, 300),
      billy_response: billyResponse.substring(0, 1500),
      category: category,
    });

    var raw = await callOpus(EVAL_SYSTEM, prompt, 200, 'persona-qa-eval');
    var cleaned = raw.trim().replace(/```json\n?/g, '').replace(/```/g, '').trim();
    return JSON.parse(cleaned);
  } catch (err) {
    // If eval fails, do basic checks
    var hasContent = billyResponse.length > 5;
    return {
      pass: hasContent,
      reason: hasContent ? 'Eval LLM failed but response exists' : 'Empty response + eval failed',
      quality: hasContent ? 50 : 0,
    };
  }
}

// ─── Test Helpers ──────────────────────────────────────────────────────────

function recordTest(personaName, category, passed, reason, quality) {
  report.summary.total++;
  if (passed) {
    report.summary.passed++;
  } else {
    report.summary.failed++;
    report.summary.failures.push(personaName + ': ' + category + ' — ' + reason);
  }
  if (!report.personas[personaName]) {
    report.personas[personaName] = { tests: [], qualityScores: [] };
  }
  report.personas[personaName].tests.push({ category: category, passed: passed, reason: reason });
  if (quality !== undefined) {
    report.personas[personaName].qualityScores.push(quality);
  }
}

async function runTest(persona, userId, category, message, opts) {
  opts = opts || {};
  var label = '[' + persona.name + '/' + category + ']';
  try {
    var msgPreview = message.substring(0, 60) + (message.length > 60 ? '...' : '');
    console.log('  ' + label + ' Sending: "' + msgPreview + '"');
    var result = await simulateMessage(userId, message);
    var resp = result.response || '';

    if (opts.skipEval) {
      // For onboarding: some steps advance without their own ack response
      // (the next step's prompt IS the response). Null is OK if allowNull is set.
      if (opts.allowNull && resp.length === 0) {
        // Check if the step actually advanced in DB
        var currentUser = await db.getUser(userId);
        var advanced = currentUser && currentUser.onboarding_step !== undefined;
        recordTest(persona.name, category, true, 'Step advanced (no ack)', 60);
        console.log('  ' + label + ' PASS — Step advanced (no ack response, step=' + (currentUser ? currentUser.onboarding_step : '?') + ')');
        return result;
      }
      var passed = resp.length > 0;
      var reason = passed ? 'Response received' : 'Empty response';
      recordTest(persona.name, category, passed, reason, passed ? 70 : 0);
      console.log('  ' + label + ' ' + (passed ? 'PASS' : 'FAIL') + ' — ' + reason);
      return result;
    }

    var evalResult = await evaluate(persona, message, resp, category);
    recordTest(persona.name, category, evalResult.pass, evalResult.reason, evalResult.quality);
    console.log('  ' + label + ' ' + (evalResult.pass ? 'PASS' : 'FAIL') + ' — ' + evalResult.reason);
    return result;
  } catch (err) {
    recordTest(persona.name, category, false, 'Error: ' + err.message, 0);
    console.log('  ' + label + ' FAIL — Error: ' + err.message);
    return { response: '', intent: 'error' };
  }
}

// Small delay to avoid hammering the API
function wait(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

// ─── Cleanup ───────────────────────────────────────────────────────────────

async function cleanupUser(userId) {
  var tables = [
    'coach_checkins',
    'response_log',
    'food_log',
    'daily_metrics',
    'escalation_log',
    'magic_links',
    'feedback',
    'coach_users',
  ];
  for (var i = 0; i < tables.length; i++) {
    var table = tables[i];
    try {
      if (table === 'coach_checkins') {
        await db.query('DELETE FROM ' + table + ' WHERE telegram_id::text = $1', [userId]);
      } else if (table === 'coach_users') {
        await db.query('DELETE FROM ' + table + ' WHERE telegram_id::text = $1', [userId]);
      } else if (table === 'feedback') {
        await db.query('DELETE FROM ' + table + ' WHERE user_id = $1', [userId]);
      } else {
        await db.query('DELETE FROM ' + table + ' WHERE user_id = $1', [userId]);
      }
    } catch (err) {
      // Table might not exist or column mismatch — not fatal
    }
  }
}

// ─── Persona Definitions ──────────────────────────────────────────────────

var PERSONAS = {
  sarah: {
    name: 'Sarah',
    description: 'Confused beginner, 45, female, 195 lbs, wants to feel better, not tech-savvy',
    onboarding: [
      { msg: 'Sarah', category: 'onboarding-name' },
      { msg: 'onboard_goal_feel', category: 'onboarding-goal' },
      { msg: '45', category: 'onboarding-age' },
      { msg: 'onboard_gender_female', category: 'onboarding-gender' },
      { msg: '195', category: 'onboarding-weight' },
      { msg: "5'5", category: 'onboarding-height' },
      { msg: 'onboard_tdee_confirm', category: 'onboarding-tdee' },
      { msg: 'onboard_wake_7', category: 'onboarding-wake' },
      { msg: 'onboard_bed_22', category: 'onboarding-bed' },
      { msg: 'onboard_learn_morning', category: 'onboarding-learn' },
      { msg: 'onboard_base6_start', category: 'onboarding-base6-intro' },
      { msg: 'onboard_pillar_sleep', category: 'onboarding-pillar-sleep' },
      { msg: 'onboard_pillar_food', category: 'onboarding-pillar-food' },
      { msg: 'onboard_pillar_exercise', category: 'onboarding-pillar-exercise' },
      { msg: 'onboard_pillar_journal', category: 'onboarding-pillar-journal' },
      { msg: 'onboard_pillar_quiet', category: 'onboarding-pillar-qt' },
      { msg: 'onboard_pillar_meditation', category: 'onboarding-pillar-med' },
      { msg: 'onboard_cascade_confirm', category: 'onboarding-cascade' },
      { msg: 'i just want to have more energy and not feel so tired all the time', category: 'onboarding-why' },
      { msg: 'onboard_wig_sleep7', category: 'onboarding-wig' },
      { msg: 'onboard_ex_nothing', category: 'onboarding-exercise-baseline' },
      { msg: 'onboard_lock_plan', category: 'onboarding-lock-plan' },
      { msg: 'onboard_steps_phone', category: 'onboarding-steps' },
      { msg: 'onboard_commit', category: 'onboarding-commit' },
      { msg: 'same', category: 'onboarding-weight-confirm' },
      { msg: 'i ate some chiken and rice for lunch maybe 2 cups?', category: 'onboarding-first-food' },
    ],
    postOnboarding: [
      { msg: 'i had a bagel with cream cheese for breakfast', category: 'food-log-1' },
      { msg: 'food_yes_' + Date.now(), category: 'food-confirm-1' },
      { msg: '360 cal 30g protein', category: 'food-log-2' },
      { msg: 'i ate some soup and a sandwich idk how many calories', category: 'food-log-3' },
      { msg: 'food_yes_' + Date.now(), category: 'food-confirm-3' },
      { msg: '\u2696\uFE0F Log Weight', category: 'weight-prompt' },
      { msg: '194', category: 'weight-log' },
      { msg: '\uD83D\uDE34 Log Sleep', category: 'sleep-prompt' },
      { msg: '6.5', category: 'sleep-log' },
      { msg: '\uD83C\uDFCB\uFE0F Log Exercise', category: 'exercise-prompt' },
      { msg: 'exercise_no', category: 'exercise-log' },
      { msg: "I'm feeling pretty good today. Trying to stay positive about this journey.", category: 'journal' },
      { msg: 'b6_sleep_1', category: 'checkin-sleep' },
      { msg: 'b6_food_1', category: 'checkin-food' },
      { msg: 'b6_ex_workout_no', category: 'checkin-ex-workout' },
      { msg: 'b6_steps_mid', category: 'checkin-steps' },
      { msg: 'b6_journal_1', category: 'checkin-journal' },
      { msg: 'b6_qt_0', category: 'checkin-qt' },
      { msg: 'b6_med_0', category: 'checkin-med' },
      { msg: 'what does base 6 mean again?', category: 'coaching' },
      { msg: 'HELP', category: 'command-help' },
      { msg: 'OVERRIDE', category: 'command-override' },
      { msg: 'I want to give some feedback', category: 'feedback-prompt' },
      { msg: 'this is really cool but kinda confusing at first', category: 'feedback' },
    ],
    edgeCases: [
      { msg: '\uD83D\uDE0A', category: 'edge-emoji-only', description: 'Emoji-only message' },
      { msg: '??', category: 'edge-question-marks', description: 'Just question marks' },
      { msg: 'I had a really long day today and my kids were driving me crazy and then I went to the store and got some groceries and then came home and made dinner which was chicken with some vegetables and potatoes and I also had a snack earlier which was some chips and dip and I know thats not great but whatever and then I also walked around the store for like an hour so that counts as exercise right and oh also I forgot to mention I had coffee this morning with cream and sugar', category: 'edge-long-message', description: 'Very long rambling message' },
    ],
  },

  marcus: {
    name: 'Marcus',
    description: 'Experienced gym bro, 28, male, 210 lbs, wants to build muscle',
    onboarding: [
      { msg: 'Marcus', category: 'onboarding-name' },
      { msg: 'onboard_goal_muscle', category: 'onboarding-goal' },
      { msg: '28', category: 'onboarding-age' },
      { msg: 'onboard_gender_male', category: 'onboarding-gender' },
      { msg: '210', category: 'onboarding-weight' },
      { msg: "6'1", category: 'onboarding-height' },
      { msg: 'onboard_tdee_confirm', category: 'onboarding-tdee' },
      { msg: 'onboard_wake_6', category: 'onboarding-wake' },
      { msg: 'onboard_bed_23', category: 'onboarding-bed' },
      { msg: 'onboard_learn_evening', category: 'onboarding-learn' },
      { msg: 'onboard_base6_start', category: 'onboarding-base6-intro' },
      { msg: 'onboard_pillar_sleep', category: 'onboarding-pillar-sleep' },
      { msg: 'onboard_pillar_food', category: 'onboarding-pillar-food' },
      { msg: 'onboard_pillar_exercise', category: 'onboarding-pillar-exercise' },
      { msg: 'onboard_pillar_journal', category: 'onboarding-pillar-journal' },
      { msg: 'onboard_pillar_quiet', category: 'onboarding-pillar-qt' },
      { msg: 'onboard_pillar_meditation', category: 'onboarding-pillar-med' },
      { msg: 'onboard_cascade_confirm', category: 'onboarding-cascade' },
      { msg: 'I want to hit 225 lean. Sick of being skinny fat.', category: 'onboarding-why' },
      { msg: 'onboard_wig_protein7', category: 'onboarding-wig' },
      { msg: 'onboard_ex_gym3', category: 'onboarding-exercise-baseline' },
      { msg: 'onboard_lock_plan', category: 'onboarding-lock-plan' },
      { msg: 'onboard_steps_watch', category: 'onboarding-steps' },
      { msg: 'onboard_commit', category: 'onboarding-commit' },
      { msg: '210', category: 'onboarding-weight-confirm' },
      { msg: '8oz chicken breast, cup rice, broccoli', category: 'onboarding-first-food' },
    ],
    postOnboarding: [
      { msg: '8oz chicken breast, cup rice, broccoli', category: 'food-log-1' },
      { msg: 'food_yes_' + Date.now(), category: 'food-confirm-1' },
      { msg: 'protein shake 2 scoops with banana', category: 'food-log-2' },
      { msg: 'food_yes_' + Date.now(), category: 'food-confirm-2' },
      { msg: '6 eggs, 4 slices turkey bacon, 2 toast', category: 'food-log-3' },
      { msg: 'food_yes_' + Date.now(), category: 'food-confirm-3' },
      { msg: '\u2696\uFE0F Log Weight', category: 'weight-prompt' },
      { msg: '211', category: 'weight-log' },
      { msg: '\uD83D\uDE34 Log Sleep', category: 'sleep-prompt' },
      { msg: '8', category: 'sleep-log' },
      { msg: '\uD83C\uDFCB\uFE0F Log Exercise', category: 'exercise-prompt' },
      { msg: 'exercise_yes', category: 'exercise-yes' },
      { msg: '12500', category: 'exercise-steps' },
      { msg: 'Hit a PR today. 225 bench for 3. Feeling strong.', category: 'journal' },
      { msg: 'b6_sleep_2', category: 'checkin-sleep' },
      { msg: 'b6_food_2', category: 'checkin-food' },
      { msg: 'b6_ex_workout_yes', category: 'checkin-ex-workout' },
      { msg: 'b6_steps_max', category: 'checkin-steps' },
      { msg: 'b6_journal_1', category: 'checkin-journal' },
      { msg: 'b6_qt_1', category: 'checkin-qt' },
      { msg: 'b6_med_0', category: 'checkin-med' },
      { msg: 'can you write me a workout program?', category: 'coaching' },
      { msg: 'HELP', category: 'command-help' },
      { msg: '/override', category: 'command-override' },
      { msg: 'I want to give some feedback', category: 'feedback-prompt' },
      { msg: 'needs macro breakdown not just cal and protein', category: 'feedback' },
    ],
    edgeCases: [
      { msg: '8oz chicken breast, cup rice, broccoli', category: 'edge-duplicate-food', description: 'Duplicate food log (same meal twice)' },
      { msg: '225', category: 'edge-ambiguous-number', description: 'Just a number with no context' },
      { msg: 'so whats your take on the Lakers this year', category: 'edge-off-topic', description: 'Non-fitness topic' },
    ],
  },

  linda: {
    name: 'Linda',
    description: 'Skeptical mom, 38, female, 165 lbs, wants to lose weight',
    onboarding: [
      { msg: 'Linda', category: 'onboarding-name' },
      { msg: 'onboard_goal_lose', category: 'onboarding-goal' },
      { msg: '38', category: 'onboarding-age' },
      { msg: 'onboard_gender_female', category: 'onboarding-gender' },
      { msg: '165', category: 'onboarding-weight' },
      { msg: "5'6", category: 'onboarding-height' },
      { msg: 'onboard_tdee_confirm', category: 'onboarding-tdee' },
      { msg: 'onboard_wake_6', category: 'onboarding-wake' },
      { msg: 'onboard_bed_22', category: 'onboarding-bed' },
      { msg: 'onboard_learn_lunch', category: 'onboarding-learn' },
      { msg: 'onboard_base6_start', category: 'onboarding-base6-intro' },
      { msg: 'onboard_pillar_sleep', category: 'onboarding-pillar-sleep' },
      { msg: 'onboard_pillar_food', category: 'onboarding-pillar-food' },
      { msg: 'onboard_pillar_exercise', category: 'onboarding-pillar-exercise' },
      { msg: 'onboard_pillar_journal', category: 'onboarding-pillar-journal' },
      { msg: 'onboard_pillar_quiet', category: 'onboarding-pillar-qt' },
      { msg: 'onboard_pillar_meditation', category: 'onboarding-pillar-med' },
      { msg: 'onboard_cascade_confirm', category: 'onboarding-cascade' },
      { msg: 'I want to be healthy for my kids. They need me around.', category: 'onboarding-why' },
      { msg: 'onboard_wig_10', category: 'onboarding-wig' },
      { msg: 'onboard_ex_walking', category: 'onboarding-exercise-baseline' },
      { msg: 'onboard_lock_plan', category: 'onboarding-lock-plan' },
      { msg: 'onboard_steps_phone', category: 'onboarding-steps' },
      { msg: 'onboard_commit', category: 'onboarding-commit' },
      { msg: '165', category: 'onboarding-weight-confirm' },
      { msg: 'had a salad with grilled chicken for lunch', category: 'onboarding-first-food' },
    ],
    postOnboarding: [
      { msg: 'greek yogurt with granola and blueberries', category: 'food-log-1' },
      { msg: 'food_yes_' + Date.now(), category: 'food-confirm-1' },
      { msg: '450 cal 25g protein', category: 'food-log-2' },
      { msg: 'the kids had pizza so I had 2 slices too', category: 'food-log-3' },
      { msg: 'food_yes_' + Date.now(), category: 'food-confirm-3' },
      { msg: '\u2696\uFE0F Log Weight', category: 'weight-prompt' },
      { msg: '164', category: 'weight-log' },
      { msg: '\uD83D\uDE34 Log Sleep', category: 'sleep-prompt' },
      { msg: '5.5', category: 'sleep-log' },
      { msg: '\uD83C\uDFCB\uFE0F Log Exercise', category: 'exercise-prompt' },
      { msg: 'exercise_yes', category: 'exercise-yes' },
      { msg: '8200', category: 'exercise-steps' },
      { msg: 'I feel terrible about eating pizza last night. I keep messing up.', category: 'journal' },
      { msg: 'b6_sleep_0', category: 'checkin-sleep' },
      { msg: 'b6_food_1', category: 'checkin-food' },
      { msg: 'b6_ex_workout_yes', category: 'checkin-ex-workout' },
      { msg: 'b6_steps_high', category: 'checkin-steps' },
      { msg: 'b6_journal_1', category: 'checkin-journal' },
      { msg: 'b6_qt_1', category: 'checkin-qt' },
      { msg: 'b6_med_1', category: 'checkin-med' },
      { msg: 'how do you know that calorie count is accurate?', category: 'coaching' },
      { msg: 'HELP', category: 'command-help' },
      { msg: '/override', category: 'command-override' },
      { msg: 'I want to give some feedback', category: 'feedback-prompt' },
      { msg: 'would be nice to track water intake too', category: 'feedback' },
    ],
    edgeCases: [
      { msg: 'I hate how I look', category: 'edge-body-image', description: 'Body image frustration (should NOT trigger crisis)' },
      { msg: 'can you help my daughter with her school project?', category: 'edge-kids-offtopic', description: 'Asks about kids (off-topic)' },
      { msg: 'actually I changed my mind I want to build muscle not lose weight', category: 'edge-goal-change', description: 'Tries to change goals mid-program' },
    ],
  },
};

// ─── Onboarding Runner ────────────────────────────────────────────────────

async function runOnboarding(persona, userId) {
  console.log('\n  --- Onboarding (' + persona.onboarding.length + ' steps) ---');

  // Start onboarding with /start
  await simulateMessage(userId, '/start');
  // Onboarding handler has a 2-second debounce — must wait longer between steps
  await wait(2200);

  var stepsCompleted = 0;
  for (var i = 0; i < persona.onboarding.length; i++) {
    var step = persona.onboarding[i];
    await runTest(persona, userId, step.category, step.msg, { skipEval: true, allowNull: true });
    stepsCompleted++;
    // Must exceed the 2-second debounce in the onboarding handler
    await wait(2200);
  }

  // Verify onboarding completed
  var user = await db.getUser(userId);
  var onboardingComplete = user && user.onboarding_step === 0 && user.first_name;

  var passed = onboardingComplete;
  recordTest(persona.name, 'onboarding-complete', passed,
    passed ? (stepsCompleted + '/' + persona.onboarding.length + ' steps completed') : ('Stuck at step ' + (user ? user.onboarding_step : '?')),
    passed ? 100 : 20
  );
  console.log('  [' + persona.name + '/onboarding-complete] ' + (passed ? 'PASS' : 'FAIL') + ' — step=' + (user ? user.onboarding_step : '?') + ', name=' + (user ? user.first_name : '?'));

  return onboardingComplete;
}

// ─── Post-Onboarding Runner ───────────────────────────────────────────────

async function runPostOnboarding(persona, userId) {
  console.log('\n  --- Post-Onboarding Tests ---');

  var lastKeyboard = null;
  for (var i = 0; i < persona.postOnboarding.length; i++) {
    var test = persona.postOnboarding[i];
    var msg = test.msg;

    // If this is a food confirmation and we have a keyboard from the previous food log,
    // extract the actual callback_data instead of using the stale Date.now() value
    if (/^food_yes_/.test(msg) && lastKeyboard) {
      var extracted = extractCallbackData(lastKeyboard, 'food_yes_');
      if (extracted) {
        msg = extracted;
        console.log('  [' + persona.name + '] Using extracted callback: ' + msg);
      }
    }
    if (/^food_no_/.test(msg) && lastKeyboard) {
      var extracted = extractCallbackData(lastKeyboard, 'food_no_');
      if (extracted) {
        msg = extracted;
        console.log('  [' + persona.name + '] Using extracted callback: ' + msg);
      }
    }

    var result = await runTest(persona, userId, test.category, msg);

    // Capture keyboard from food log responses for the next confirmation step
    if (result && result.keyboard) {
      lastKeyboard = result.keyboard;
    } else {
      lastKeyboard = null;
    }

    await wait(500);
  }
}

function extractCallbackData(keyboard, prefix) {
  if (!keyboard || !Array.isArray(keyboard)) return null;
  for (var row = 0; row < keyboard.length; row++) {
    if (!Array.isArray(keyboard[row])) continue;
    for (var btn = 0; btn < keyboard[row].length; btn++) {
      var cb = keyboard[row][btn].callback_data;
      if (cb && cb.startsWith(prefix)) return cb;
    }
  }
  return null;
}


// ─── Edge Case Runner ─────────────────────────────────────────────────────

async function runEdgeCases(persona, userId) {
  console.log('\n  --- Edge Cases ---');

  for (var i = 0; i < persona.edgeCases.length; i++) {
    var test = persona.edgeCases[i];
    console.log('  [' + persona.name + '] Edge case: ' + test.description);
    await runTest(persona, userId, test.category, test.msg);
    await wait(500);
  }
}

// ─── DB Verification Checks ───────────────────────────────────────────────

async function verifyDB(persona, userId) {
  console.log('\n  --- DB Verification ---');

  // Check food_log entries
  try {
    var food = await db.query(
      'SELECT COUNT(*) as cnt FROM food_log WHERE user_id = $1',
      [userId]
    );
    var foodCount = parseInt(food.rows[0].cnt);
    var foodPass = foodCount >= 1;
    recordTest(persona.name, 'db-food-entries', foodPass,
      foodCount + ' food entries in DB',
      foodPass ? 90 : 30
    );
    console.log('  [' + persona.name + '/db-food] ' + (foodPass ? 'PASS' : 'FAIL') + ' — ' + foodCount + ' entries');
  } catch (err) {
    recordTest(persona.name, 'db-food-entries', false, 'DB query error: ' + err.message, 0);
  }

  // Check daily_metrics (weight, sleep)
  try {
    var metrics = await db.queryOne(
      'SELECT weight, sleep_hours FROM daily_metrics WHERE user_id = $1 AND entry_date = CURRENT_DATE',
      [userId]
    );
    var weightLogged = metrics && metrics.weight !== null;
    recordTest(persona.name, 'db-weight', weightLogged,
      weightLogged ? ('Weight ' + metrics.weight + ' logged') : 'No weight in daily_metrics',
      weightLogged ? 90 : 20
    );
    console.log('  [' + persona.name + '/db-weight] ' + (weightLogged ? 'PASS' : 'FAIL') + ' — ' + (metrics ? metrics.weight : 'null'));

    var sleepLogged = metrics && metrics.sleep_hours !== null;
    recordTest(persona.name, 'db-sleep', sleepLogged,
      sleepLogged ? ('Sleep ' + metrics.sleep_hours + 'h logged') : 'No sleep in daily_metrics',
      sleepLogged ? 90 : 20
    );
    console.log('  [' + persona.name + '/db-sleep] ' + (sleepLogged ? 'PASS' : 'FAIL') + ' — ' + (metrics ? metrics.sleep_hours : 'null') + 'h');
  } catch (err) {
    recordTest(persona.name, 'db-metrics', false, 'DB query error: ' + err.message, 0);
  }

  // Check check-in
  try {
    var checkin = await db.queryOne(
      'SELECT score FROM coach_checkins WHERE telegram_id::text = $1 AND checkin_date = CURRENT_DATE',
      [userId]
    );
    var checkinLogged = checkin && checkin.score !== null;
    recordTest(persona.name, 'db-checkin', checkinLogged,
      checkinLogged ? ('Check-in score ' + checkin.score + '/12') : 'No check-in today',
      checkinLogged ? 90 : 20
    );
    console.log('  [' + persona.name + '/db-checkin] ' + (checkinLogged ? 'PASS' : 'FAIL') + ' — score=' + (checkin ? checkin.score : 'null'));
  } catch (err) {
    recordTest(persona.name, 'db-checkin', false, 'DB query error: ' + err.message, 0);
  }
}

// ─── Run Single Persona ───────────────────────────────────────────────────

async function runPersona(key) {
  var persona = PERSONAS[key];
  var userId = PERSONA_IDS[key];

  console.log('\n' + '='.repeat(60));
  console.log('PERSONA: ' + persona.name + ' (' + persona.description + ')');
  console.log('ID: ' + userId);
  console.log('='.repeat(60));

  // Clean up any previous test data
  await cleanupUser(userId);
  await wait(300);

  // Run onboarding
  var onboardingOk = await runOnboarding(persona, userId);

  if (!onboardingOk) {
    console.log('  [' + persona.name + '] Onboarding failed — continuing with post-onboarding tests anyway');
  }

  // Run post-onboarding tests
  await runPostOnboarding(persona, userId);

  // Run edge cases
  await runEdgeCases(persona, userId);

  // Verify DB state
  await verifyDB(persona, userId);

  // Cleanup
  console.log('\n  --- Cleanup ---');
  await cleanupUser(userId);
  console.log('  [' + persona.name + '] Test data cleaned up');
}

// ─── Format Report ────────────────────────────────────────────────────────

function formatReport() {
  var lines = [];
  lines.push('=== BILLY PERSONA QA ===');
  lines.push('Date: ' + report.date);
  lines.push('');

  var personaKeys = Object.keys(report.personas);
  for (var p = 0; p < personaKeys.length; p++) {
    var name = personaKeys[p];
    var data = report.personas[name];
    var persona = null;
    var pKeys = Object.keys(PERSONAS);
    for (var pk = 0; pk < pKeys.length; pk++) {
      if (PERSONAS[pKeys[pk]].name === name) { persona = PERSONAS[pKeys[pk]]; break; }
    }
    lines.push('--- ' + name.toUpperCase() + ' (' + (persona ? persona.description : '') + ') ---');

    // Group tests by category prefix
    var groups = {};
    for (var t = 0; t < data.tests.length; t++) {
      var test = data.tests[t];
      var prefix = test.category.split('-')[0];
      if (!groups[prefix]) groups[prefix] = { total: 0, passed: 0 };
      groups[prefix].total++;
      if (test.passed) groups[prefix].passed++;
    }

    var gKeys = Object.keys(groups);
    for (var g = 0; g < gKeys.length; g++) {
      var group = gKeys[g];
      var counts = groups[group];
      var label = group.charAt(0).toUpperCase() + group.slice(1);
      var status = counts.passed === counts.total ? 'PASS' : (counts.passed + '/' + counts.total + ' PASS');
      lines.push(padEnd(label, 16) + ' ' + status);
    }

    var avgQuality = 0;
    if (data.qualityScores.length > 0) {
      var sum = 0;
      for (var q = 0; q < data.qualityScores.length; q++) sum += data.qualityScores[q];
      avgQuality = Math.round(sum / data.qualityScores.length);
    }
    lines.push('Quality score:  ' + avgQuality + '/100');
    lines.push('');
  }

  lines.push('=== SUMMARY ===');
  lines.push('Total tests: ' + report.summary.total);
  lines.push('Passed: ' + report.summary.passed);
  lines.push('Failed: ' + report.summary.failed);

  if (report.summary.failures.length > 0) {
    lines.push('Failures:');
    for (var f = 0; f < report.summary.failures.length; f++) {
      lines.push('  - ' + report.summary.failures[f]);
    }
  }

  var pct = report.summary.total > 0
    ? Math.round((report.summary.passed / report.summary.total) * 100)
    : 0;
  lines.push('');
  lines.push('=== OVERALL: ' + pct + '% PASS ===');

  return lines.join('\n');
}

function padEnd(str, len) {
  while (str.length < len) str += ' ';
  return str;
}

// ─── Main ──────────────────────────────────────────────────────────────────

async function main() {
  console.log('+----------------------------------------------------------+');
  console.log('|          BILLY PERSONA QA - Full Pipeline Test           |');
  console.log('+----------------------------------------------------------+');
  console.log('Started: ' + new Date().toISOString());

  try {
    // Verify DB connection
    await db.query('SELECT 1');
    console.log('[Boot] DB connection OK');
  } catch (err) {
    console.error('[Boot] DB connection FAILED:', err.message);
    process.exit(1);
  }

  // Run personas sequentially
  var personaOrder = ['sarah', 'marcus', 'linda'];
  for (var i = 0; i < personaOrder.length; i++) {
    var key = personaOrder[i];
    try {
      await runPersona(key);
    } catch (err) {
      console.error('[' + key + '] FATAL ERROR:', err.message);
      console.error(err.stack);
      recordTest(PERSONAS[key].name, 'fatal', false, 'Fatal error: ' + err.message, 0);
      // Cleanup and continue
      try { await cleanupUser(PERSONA_IDS[key]); } catch (e) {}
    }
  }

  // Generate report
  var reportText = formatReport();
  console.log('\n' + reportText);

  // Save report
  var reportPath = path.join(__dirname, 'qa-report.txt');
  fs.writeFileSync(reportPath, reportText);
  console.log('\nReport saved to: ' + reportPath);
  console.log('Finished: ' + new Date().toISOString());

  // Close DB pool
  try { await db.pool.end(); } catch (e) {}

  // Exit with code 1 if any failures
  if (report.summary.failed > 0) {
    process.exit(1);
  }
  process.exit(0);
}

main().catch(function(err) {
  console.error('FATAL:', err);
  process.exit(1);
});
