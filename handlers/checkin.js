// handlers/checkin.js — Base 6 check-in handler
// Pipeline: Parse scores -> save to coach_checkins -> calculate daily score + Life Score -> STATUS + Coaching (two messages)

const { formatDailyLesson, advanceAfterDelivery } = require('../patches/curriculum-auto-deliver');
const { callHaiku, callSonnet } = require('../services/claude');
const { searchCollection } = require('../services/qdrant');
const db = require('../services/db');
const { isFeatureUnlocked, shouldShowLifeScore, getCurriculumDay, getActivePillarCount } = require('../services/cascade-schedule');

// Three-zone remaining display with absolute thresholds
function formatRemaining(current, target, label, showOverWarning = true) {
  const diff = target - current;
  const over = current - target;
  const isCalories = label.toLowerCase().includes("cal");
  const isProtein = label.toLowerCase().includes("protein");

  if (isCalories) {
    if (diff >= 0 && diff <= 200) return "✅ Nailed it! " + current + "/" + target + " cal";
    if (diff > 200) return "⬇️ Remaining: " + diff + " " + label;
    if (over >= 1 && over <= 100) return "✅ " + current + "/" + target + " cal — right on target";
    if (over > 100 && over <= 300) return "⚠️ " + over + " " + label + " over";
    if (over > 300) return "🔴 " + over + " " + label + " over";
  }

  if (isProtein) {
    if (Math.abs(diff) <= 20) return "✅ " + current + "/" + target + " " + label + " — on target";
    if (diff > 20) return "⬇️ Remaining: " + diff + " " + label;
    if (over > 20 && showOverWarning) return "⚠️ " + over + " " + label + " over";
    return "✅ " + current + "/" + target + " " + label;
  }

  // Fallback for other labels
  if (diff > 0) return "⬇️ Remaining: " + diff + " " + label;
  if (diff === 0) return "✅ " + current + "/" + target + " " + label;
  if (showOverWarning) return "⚠️ " + Math.abs(diff) + " " + label + " over";
  return "✅ " + current + "/" + target + " " + label;
}

// --- Life Score Weights (total = 100) ---
const LIFE_WEIGHTS = {
  sleep: 25,
  food: 20,
  exercise: 15,
  journal: 15,
  quiet_time: 13,
  meditation: 12,
};

/**
 * Calculate graduated sleep score based on actual sleep hours.
 */
function calculateSleepScore(sleepHours, selfReportScore) {
  if (sleepHours !== null && sleepHours !== undefined && sleepHours > 0) {
    if (sleepHours >= 7) return 2;
    if (sleepHours >= 5) return 1;
    return 0;
  }
  if (selfReportScore === null || selfReportScore === undefined) return 0;
  return selfReportScore;
}

function calculateFoodScore(opts = {}) {
  var cal = opts.foodCalories || 0;
  var prot = opts.foodProtein || 0;
  var calTarget = opts.calorieTarget || 2300;
  var protTarget = opts.proteinTarget || 200;

  if (cal < 1000) return 0;

  var proteinMet = prot >= protTarget;
  var overOnCalories = cal > calTarget * 1.1;

  if (proteinMet && !overOnCalories) return 2;
  if (!proteinMet && !overOnCalories) return 1.33;
  if (proteinMet && overOnCalories) return 0.66;
  return 0;
}

function foodScoreEmoji(score) {
  if (score === 2) return '\uD83D\uDFE2';
  if (score >= 1 && score < 2) return '\uD83D\uDFE1';
  if (score === 0.5) return '\u26AA';
  return '\uD83D\uDD34';
}

function calculateLifeScore(scores, opts = {}) {
  const PILLAR_ORDER = ["sleep", "food", "exercise", "journal", "quiet_time", "meditation"];
  const activePillarCount = opts.activePillarCount || 6;
  const activePillars = PILLAR_ORDER.slice(0, activePillarCount);

  let totalEarned = 0;
  let totalPossible = 0;

  for (const pillar of activePillars) {
    const weight = LIFE_WEIGHTS[pillar];
    let score = scores[pillar];

    if (pillar === "sleep" && opts.sleepHours !== undefined) {
      score = calculateSleepScore(opts.sleepHours, score);
    }

    if (pillar === "food" && opts.foodCalories !== undefined) {
      score = calculateFoodScore(opts);
    }

    if (score === null || score === undefined) {
      score = 0;
    }

    totalEarned += (score / 2) * weight;
    totalPossible += weight;
  }

  if (totalPossible === 0) return 0;
  return Math.round((totalEarned / totalPossible) * 100);
}

function scoreEmoji(score) {
  if (score === null || score === undefined) return '\u26AA';
  if (score === 2) return '\u2705';
  if (score === 1) return '\uD83D\uDFE1';
  return '\u274C';
}

function formatScoreLine(scores, total) {
  return 'Today: ' + total + '/12 \u2014 Sleep ' + scoreEmoji(scores.sleep) + ' Food ' + scoreEmoji(scores.food) + ' Exercise ' + scoreEmoji(scores.exercise) + ' Journal ' + scoreEmoji(scores.journal) + ' RM ' + scoreEmoji(scores.quiet_time) + ' Meditation ' + scoreEmoji(scores.meditation);
}

/**
 * Build STATUS-format message for a user (shared by check-in and commands).
 * @param {string} userId
 * @param {Object} user - coach_users row
 * @returns {Promise<string>}
 */
async function buildStatusMessage(userId, user) {
  var name = user.first_name || 'friend';
  var checkin = await db.queryOne(
    "SELECT sleep, food, exercise, journal, quiet_time, meditation, score FROM coach_checkins WHERE telegram_id::text = $1 AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
    [userId]
  );
  var foodTotals = await db.queryOne(
    "SELECT COALESCE(SUM(calories), 0) as cal, COALESCE(SUM(protein_g), 0) as protein FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
    [userId]
  );
  var metrics = await db.queryOne(
    "SELECT sleep_hours, steps, exercise_logged as exercise, journal_text, quiet_time_logged as quiet_time, meditation_logged as meditation FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
    [userId]
  );
  var weightRow = await db.queryOne(
    "SELECT weight FROM weight_log WHERE user_id = $1 AND entry_date = (NOW() AT TIME ZONE 'America/Los_Angeles')::date AND source = 'billy'",
    [userId]
  );
  if (!metrics) metrics = {};
  metrics.weight = weightRow ? weightRow.weight : null;

  var calTarget = user.calorie_target || 2300;
  var proteinTarget = user.protein_target || 200;
  var stepsTarget = user.steps_target || 10000;

  var sleepScore = metrics.sleep_hours ? (metrics.sleep_hours >= 7 ? 2 : metrics.sleep_hours >= 5 ? 1 : 0) : null;
  var exerciseScore = metrics.exercise !== null && metrics.exercise !== undefined ? (metrics.exercise ? 2 : 0) : null;
  var journalScore = metrics.journal_text ? 2 : null;
  var qtScore = metrics.quiet_time ? 2 : null;
  var medScore = metrics.meditation ? 2 : null;

  function pillarEmoji(score) {
    if (score === null || score === undefined) return '\u26AA';
    if (score >= 2) return '\uD83D\uDFE2';
    if (score >= 1) return '\uD83D\uDFE1';
    return '\uD83D\uDD34';
  }

  var calStr = foodTotals ? Math.round(foodTotals.cal) + '/' + calTarget : '0/' + calTarget;
  var protStr = foodTotals ? Math.round(foodTotals.protein) + '/' + proteinTarget + 'g' : '0/' + proteinTarget + 'g';
  var wt = metrics.weight ? metrics.weight + ' lbs' : '--';
  var stepsStr = metrics.steps ? String(metrics.steps) + ' of ' + String(stepsTarget) : '-- of ' + String(stepsTarget);
  var sleepStr = metrics.sleep_hours ? metrics.sleep_hours + 'h' : '--';

  var foodCal = foodTotals ? Math.round(parseFloat(foodTotals.cal)) : 0;
  var foodProt = foodTotals ? Math.round(parseFloat(foodTotals.protein)) : 0;

  var lifeScoreVal = calculateLifeScore({
    sleep: sleepScore,
    food: null,
    exercise: exerciseScore,
    journal: journalScore,
    quiet_time: qtScore,
    meditation: medScore,
  }, {
    foodCalories: foodCal,
    foodProtein: foodProt,
    calorieTarget: calTarget,
    proteinTarget: proteinTarget,
    activePillarCount: getActivePillarCount(getCurriculumDay(user)),
  });
  var hasAny = (sleepScore !== null || exerciseScore !== null || journalScore !== null || qtScore !== null || medScore !== null);
  var lifeScoreStr = hasAny ? lifeScoreVal + '/100' : '--/100';

  // Progressive scoreboard — cascade-schedule governs visibility
  var statusLines = ["Today's numbers for " + name + ':'];
  statusLines.push(pillarEmoji(sleepScore) + ' Sleep: ' + sleepStr);
  statusLines.push('🍽️ Calories: ' + calStr + (''));
  statusLines.push('🥩 Protein: ' + protStr);
  statusLines.push(formatRemaining(foodCal, calTarget, 'cal') + ' | ' + formatRemaining(foodProt, proteinTarget, 'g protein', false));
  statusLines.push('⚖️ Weight: ' + wt);
  if (isFeatureUnlocked(user, 'steps')) {
    statusLines.push('\uD83D\uDC63 Steps: ' + stepsStr);
  }
  if (isFeatureUnlocked(user, 'exercise')) {
    statusLines.push(pillarEmoji(exerciseScore) + ' Exercise: ' + (exerciseScore !== null ? (exerciseScore >= 1 ? '\u2713' : '--') : '--'));
  }
  if (isFeatureUnlocked(user, 'journal')) { statusLines.push(pillarEmoji(journalScore) + ' Journal: ' + (metrics.journal_text ? '✓' : '--')); }
  if (isFeatureUnlocked(user, 'quiet_time')) { statusLines.push(pillarEmoji(qtScore) + ' Religious Meditation: ' + (qtScore !== null ? (qtScore >= 1 ? '✓' : '--') : '--')); }
  if (isFeatureUnlocked(user, 'meditation')) { statusLines.push(pillarEmoji(medScore) + ' Meditation: ' + (medScore !== null ? (medScore >= 1 ? '✓' : '--') : '--')); }
  if (user.current_streak > 0) { statusLines.push('🔥 Streak: ' + user.current_streak + ' days'); }
  statusLines.push('');
  if (shouldShowLifeScore(user)) { statusLines.push('🏆 Life Score: ' + lifeScoreStr + ' 🐐'); } else { var daysUntil = 18 - getCurriculumDay(user); if (daysUntil > 0) statusLines.push('🔒 Life Score: Coming soon! Unlocks in ' + daysUntil + ' days.'); }
  var statusMsg = statusLines.join('\n');

  return statusMsg;
}

// --- Guided Check-in Flow (button-based, step by step) ---

var partialCheckins = new Map();

var PILLAR_ORDER = ['sleep', 'food', 'exercise', 'journal', 'quiet_time', 'meditation'];

async function getNextPillarPrompt(pillar, user, foodTotals) {
  switch (pillar) {
    case 'sleep':
      return {
        response: '\uD83D\uDE34 How many hours did you sleep last night?',
        keyboard: [
          [
            { text: '< 6 hrs', callback_data: 'b6_sleep_0' },
            { text: '6-7 hrs', callback_data: 'b6_sleep_1' },
            { text: '7+ hrs', callback_data: 'b6_sleep_2' },
          ],
        ],
        dbAction: null,
      };

    case 'food': {
      var calTarget = user && user.calorie_target ? user.calorie_target : 2300;
      var protTarget = user && user.protein_target ? user.protein_target : 200;
      var cal = foodTotals && foodTotals.cal ? foodTotals.cal : 0;
      var prot = foodTotals && foodTotals.prot ? foodTotals.prot : 0;
      return {
        response: "\uD83C\uDF4E How's your nutrition today?\nSo far today: " + cal + '/' + calTarget + ' cal | ' + prot + '/' + protTarget + 'g protein',
        keyboard: [
          [
            { text: 'On track \u2705', callback_data: 'b6_food_2' },
            { text: 'Could be better', callback_data: 'b6_food_1' },
            { text: 'Off the rails', callback_data: 'b6_food_0' },
          ],
        ],
        dbAction: null,
      };
    }

    case 'exercise':
      return {
        response: '\uD83C\uDFCB\uFE0F Did you work out today?',
        keyboard: [
          [
            { text: 'Yes \uD83D\uDCAA', callback_data: 'b6_ex_workout_yes' },
            { text: 'No', callback_data: 'b6_ex_workout_no' },
          ],
        ],
        dbAction: null,
      };

    case 'exercise_steps':
      return {
        response: '\uD83D\uDC5F How many steps today?',
        keyboard: [
          [
            { text: '< 5K', callback_data: 'b6_steps_low' },
            { text: '5-7K', callback_data: 'b6_steps_mid' },
            { text: '7K+', callback_data: 'b6_steps_high' },
            { text: '10K+', callback_data: 'b6_steps_max' },
          ],
        ],
        dbAction: null,
      };

    case 'journal':
      return {
        response: '\u270D\uFE0F Did you journal today?',
        keyboard: [
          [
            { text: 'Yes \u270D\uFE0F', callback_data: 'b6_journal_1' },
            { text: 'Not yet', callback_data: 'b6_journal_0' },
          ],
        ],
        dbAction: null,
      };

    case 'quiet_time':
      return {
        response: '\uD83D\uDE4F Did you do your religious meditation today?',
        keyboard: [
          [
            { text: 'Yes \uD83E\uDDD8', callback_data: 'b6_qt_1' },
            { text: 'Not yet', callback_data: 'b6_qt_0' },
          ],
        ],
        dbAction: null,
      };

    case 'meditation':
      return {
        response: '\uD83E\uDDE0 Did you meditate today?',
        keyboard: [
          [
            { text: 'Yes \uD83E\uDDE0', callback_data: 'b6_med_1' },
            { text: 'Not yet', callback_data: 'b6_med_0' },
          ],
        ],
        dbAction: null,
      };

    default:
      return { response: 'Rate this pillar 0-2:', keyboard: [], dbAction: null };
  }
}

var SCORE_PARSE_SYSTEM = 'You are a score parser for a fitness coaching app. The user is reporting their Base 6 check-in scores. Each pillar is scored 0-2:\n- Sleep (last night quality)\n- Food (eating today)\n- Exercise (workout today)\n- Journal (writing/reflection)\n- Religious Meditation (prayer/devotional)\n- Meditation (mindfulness)\n\nExtract exactly 6 scores from the user\'s message. Return ONLY a JSON object:\n{"sleep":N,"food":N,"exercise":N,"journal":N,"quiet_time":N,"meditation":N}\n\nIf a score is unclear, default to 1. All values must be 0, 1, or 2.';

function parseScoresDirect(input) {
  var numbers = input.match(/\d/g);
  if (!numbers || numbers.length < 6) return null;
  var scores = numbers.slice(0, 6).map(Number);
  if (scores.some(function(s) { return s < 0 || s > 2; })) return null;
  return {
    sleep: scores[0],
    food: scores[1],
    exercise: scores[2],
    journal: scores[3],
    quiet_time: scores[4],
    meditation: scores[5],
  };
}

/**
 * Handle Base 6 check-in
 * @param {{ message: string, extracted: string }} input
 * @param {Object} user - coach_users row
 * @returns {Promise<{ response: string|string[], dbAction: string|null }>}
 */
async function handle(input, user) {
  var userId = user.phone_number || user.telegram_id;
  var message = input.message || input.extracted;
  var name = user.first_name || 'friend';

  // -- Deterministic button prompts --
  if (message === 'exercise_prompt') {
    return {
      response: '\uD83C\uDFCB\uFE0F Did you work out today?',
      keyboard: [
        [
          { text: 'Yes \uD83D\uDCAA', callback_data: 'b6_ex_workout_yes' },
          { text: 'No', callback_data: 'b6_ex_workout_no' },
        ],
      ],
      dbAction: null,
    };
  }
  if (message === 'qt_prompt') {
    return {
      response: '\uD83D\uDE4F Did you do your religious meditation today?',
      keyboard: [
        [
          { text: 'Yes \u2705', callback_data: 'b6_qt_1' },
          { text: 'Not yet', callback_data: 'b6_qt_0' },
        ],
      ],
      dbAction: null,
    };
  }
  if (message === 'med_prompt') {
    return {
      response: '\uD83E\uDDE0 Did you meditate today?',
      keyboard: [
        [
          { text: 'Yes \u2705', callback_data: 'b6_med_1' },
          { text: 'Not yet', callback_data: 'b6_med_0' },
        ],
      ],
      dbAction: null,
    };
  }

  // -- Guided check-in: start flow --
  if (message === 'checkin_start' || message === '\uD83D\uDCCA Check-in') {
    partialCheckins.set(userId, {});
    return await getNextPillarPrompt('sleep', user);
  }

  // -- Guided check-in: handle prescriptive callbacks --

  async function getFoodTotals() {
    try {
      var result = await db.queryOne(
        "SELECT COALESCE(SUM(calories),0) as cal, COALESCE(SUM(protein_g),0) as prot FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
        [userId]
      );
      return result || { cal: 0, prot: 0 };
    } catch (e) {
      return { cal: 0, prot: 0 };
    }
  }

  if (/^b6_sleep_[012]$/.test(message)) {
    var partial = partialCheckins.get(userId) || {};
    partial.sleep = parseInt(message.charAt(message.length - 1), 10);
    partialCheckins.set(userId, partial);
    var foodTotals = await getFoodTotals();
    return await getNextPillarPrompt('food', user, foodTotals);
  }

  if (/^b6_food_[012]$/.test(message)) {
    var partial = partialCheckins.get(userId) || {};
    partial.food = parseInt(message.charAt(message.length - 1), 10);
    partialCheckins.set(userId, partial);
    return await getNextPillarPrompt('exercise', user);
  }

  if (message === 'b6_ex_workout_yes' || message === 'b6_ex_workout_no') {
    var partial = partialCheckins.get(userId) || {};
    partial.exercise_workout = (message === 'b6_ex_workout_yes');
    partialCheckins.set(userId, partial);
    return await getNextPillarPrompt('exercise_steps', user);
  }

  if (/^b6_steps_(low|mid|high|max)$/.test(message)) {
    var partial = partialCheckins.get(userId) || {};
    var stepsLevel = message.replace('b6_steps_', '');
    var highSteps = (stepsLevel === 'high' || stepsLevel === 'max');
    var didWorkout = !!partial.exercise_workout;

    if (didWorkout && highSteps) partial.exercise = 2;
    else if (didWorkout || highSteps) partial.exercise = 1;
    else partial.exercise = 0;

    partialCheckins.set(userId, partial);
    return await getNextPillarPrompt('journal', user);
  }

  if (message === 'b6_journal_1' || message === 'b6_journal_0') {
    var partial = partialCheckins.get(userId) || {};
    partial.journal = (message === 'b6_journal_1') ? 2 : 0;
    partialCheckins.set(userId, partial);
    return await getNextPillarPrompt('quiet_time', user);
  }

  if (message === 'b6_qt_1' || message === 'b6_qt_0') {
    var partial = partialCheckins.get(userId) || {};
    partial.quiet_time = (message === 'b6_qt_1') ? 2 : 0;
    partialCheckins.set(userId, partial);
    return await getNextPillarPrompt('meditation', user);
  }

  if (message === 'b6_med_1' || message === 'b6_med_0') {
    var partial = partialCheckins.get(userId) || {};
    partial.meditation = (message === 'b6_med_1') ? 2 : 0;

    var scores = {
      sleep: partial.sleep || 0,
      food: partial.food || 0,
      exercise: partial.exercise || 0,
      journal: partial.journal || 0,
      quiet_time: partial.quiet_time || 0,
      meditation: partial.meditation || 0,
    };
    partialCheckins.delete(userId);

    input.message = scores.sleep + ',' + scores.food + ',' + scores.exercise + ',' + scores.journal + ',' + scores.quiet_time + ',' + scores.meditation;
    input.extracted = input.message;
    message = input.message;
  }

  // Legacy b6_pillar_score pattern (backward compat)
  var b6Match = message.match(/^b6_(\w+)_(\d)$/);
  if (b6Match && !['sleep', 'food', 'journal'].includes(b6Match[1]) && !message.startsWith('b6_ex_') && !message.startsWith('b6_steps_') && !message.startsWith('b6_qt_') && !message.startsWith('b6_med_')) {
    var pillar = b6Match[1];
    var score = parseInt(b6Match[2], 10);

    var partial = partialCheckins.get(userId) || {};
    partial[pillar] = score;
    partialCheckins.set(userId, partial);

    var currentIdx = PILLAR_ORDER.indexOf(pillar);
    var nextIdx = currentIdx + 1;

    if (nextIdx < PILLAR_ORDER.length) {
      return await getNextPillarPrompt(PILLAR_ORDER[nextIdx], user);
    }

    var scores = {
      sleep: partial.sleep || 0,
      food: partial.food || 0,
      exercise: partial.exercise || 0,
      journal: partial.journal || 0,
      quiet_time: partial.quiet_time || 0,
      meditation: partial.meditation || 0,
    };
    partialCheckins.delete(userId);
    input.message = scores.sleep + ',' + scores.food + ',' + scores.exercise + ',' + scores.journal + ',' + scores.quiet_time + ',' + scores.meditation;
    input.extracted = input.message;
    message = input.message;
  }

  try {
    // Step 1: Parse scores
    var scores = parseScoresDirect(message);

    if (!scores) {
      try {
        var raw = await callHaiku(SCORE_PARSE_SYSTEM, message, 100, 'checkin-score');
        var cleaned = raw.trim().replace(/```json\n?/g, '').replace(/```/g, '').trim();
        scores = JSON.parse(cleaned);
        var keys = ['sleep', 'food', 'exercise', 'journal', 'quiet_time', 'meditation'];
        for (var k of keys) {
          if (typeof scores[k] !== 'number' || scores[k] < 0 || scores[k] > 2) {
            scores[k] = Math.max(0, Math.min(2, Math.round(scores[k] || 0)));
          }
        }
      } catch (e) {
        return {
          response: 'I need your Base 6 scores. Send six numbers 0-2:\nSleep, Food, Exercise, Journal, Religious Meditation, Mindfulness\nLike: 2,1,1,0,0,0',
          dbAction: null,
        };
      }
    }

    // Step 2: Calculate total
    var total = scores.sleep + scores.food + scores.exercise + scores.journal + scores.quiet_time + scores.meditation;

    // Step 2b: Calculate Life Score
    var foodCalories = 0;
    var foodProtein = 0;
    try {
      var foodRow = await db.queryOne(
        "SELECT COALESCE(SUM(calories),0) as cal, COALESCE(SUM(protein_g),0) as prot FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
        [userId]
      );
      foodCalories = foodRow ? parseInt(foodRow.cal) : 0;
      foodProtein = foodRow ? parseInt(foodRow.prot) : 0;
    } catch (e) { /* ignore */ }

    var calTarget = user && user.calorie_target ? user.calorie_target : 2300;
    var protTarget = user && user.protein_target ? user.protein_target : 200;

    var sleepHours = null;
    try {
      var sleepRow = await db.queryOne(
        "SELECT sleep_hours FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
        [userId]
      );
      if (sleepRow && sleepRow.sleep_hours) sleepHours = parseFloat(sleepRow.sleep_hours);
    } catch (e) { /* ignore */ }

    var lifeScore = calculateLifeScore(scores, {
      foodCalories: foodCalories,
      foodProtein: foodProtein,
      calorieTarget: calTarget,
      proteinTarget: protTarget,
      sleepHours: sleepHours,
      activePillarCount: getActivePillarCount(getCurriculumDay(user)),
    });

    // Step 3: Save to coach_checkins
    try {
      await db.query(
        "INSERT INTO coach_checkins (telegram_id, checkin_date, sleep, food, exercise, journal, quiet_time, meditation, score) VALUES ($1::bigint, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (telegram_id, checkin_date) DO UPDATE SET sleep=$2, food=$3, exercise=$4, journal=$5, quiet_time=$6, meditation=$7, score=$8",
        [userId, scores.sleep, scores.food, scores.exercise, scores.journal, scores.quiet_time, scores.meditation, total]
      );
    } catch (err) {
      console.error('[Checkin] DB save failed:', err.message);
    }

    // Step 3b: Save Life Score
    try {
      await db.query(
        "UPDATE coach_checkins SET life_score = $2 WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
        [userId, lifeScore || 0]
      );
    } catch (err) {
      console.error('[Checkin] Life score save failed:', err.message);
    }

    // Step 4: Pull last 5 check-ins for trend context
    var recentCheckins = [];
    try {
      var result = await db.query(
        'SELECT checkin_date as date, sleep, food, exercise, journal, quiet_time, meditation, score FROM coach_checkins WHERE telegram_id::text = $1 ORDER BY checkin_date DESC LIMIT 5',
        [userId]
      );
      recentCheckins = result.rows;
    } catch (err) {
      console.error('[Checkin] History query failed:', err.message);
    }

    // Step 5: Milestone celebrations
    var milestone = '';
    var streakCount = 0;
    try {
      var streakResult = await db.query(
        "WITH ranked AS (SELECT checkin_date, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - checkin_date AS days_ago, ROW_NUMBER() OVER (ORDER BY checkin_date DESC) - 1 AS rn FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date) SELECT COUNT(*) AS streak FROM ranked WHERE days_ago = rn",
        [userId]
      );
      streakCount = parseInt(streakResult.rows[0] && streakResult.rows[0].streak) || 0;

      if (streakCount === 7) milestone = '\n\n\uD83D\uDD25 7-DAY STREAK! One full week of showing up. Most people quit by Day 3. You didn\'t. \uD83D\uDC10';
      else if (streakCount === 14) milestone = '\n\n\uD83C\uDFD4\uFE0F 14-DAY STREAK! Two weeks. This isn\'t a phase anymore \u2014 it\'s becoming who you are.';
      else if (streakCount === 30) milestone = '\n\n\uD83D\uDC51 30-DAY STREAK! A full month. You\'ve officially rewired the habit loop. Billy\'s proud of you. \uD83D\uDC10';
      else if (streakCount === 60) milestone = '\n\n\uD83D\uDC10\uD83D\uDCAA 60 DAYS. Sixty. You are genuinely in the top 5% of people who start something like this. Legend.';
      else if (streakCount === 100) milestone = '\n\n\uD83C\uDFC6 ONE HUNDRED DAYS. Triple digits. You are the proof that this works. Screenshot this. Frame it.';

      if (total === 12) {
        milestone += '\n\n\u2B50 PERFECT 12! All six pillars, max scores. Chef\'s kiss. \uD83D\uDC10';
      }

      if (recentCheckins.length >= 2 && recentCheckins[1] && recentCheckins[1].score <= 4 && total >= 8) {
        milestone += '\n\n\uD83D\uDCAA Comeback day. Yesterday was rough and you showed up stronger. That\'s the whole game.';
      }
    } catch (err) {
      console.error('[Checkin] Milestone check failed:', err.message);
    }

    // Step 5b: Update streak fields on coach_users
    try {
      await db.query(
        'UPDATE coach_users SET current_streak = $2, longest_streak = GREATEST(COALESCE(longest_streak, 0), $2) WHERE phone_number = $1 OR telegram_id::text = $1',
        [userId, streakCount]
      );
    } catch (err) {
      console.error('[Checkin] Streak update failed:', err.message);
    }

    // Step 6: First check-in flag
    var firstTimeBonus = '';
    if (!user.has_checked_in) {
      try {
        await db.query('UPDATE coach_users SET has_checked_in = true WHERE phone_number = $1 OR telegram_id::text = $1', [userId]);
        firstTimeBonus = '\n\n\uD83C\uDF89 First check-in logged! You\'re officially in the game. \uD83D\uDC10';
      } catch (err) {
        console.error('[Checkin] Flag update failed:', err.message);
      }
    }

    // === MESSAGE 1: STATUS card ===
    var statusMsg;
    try {
      statusMsg = await buildStatusMessage(userId, user);
    } catch (err) {
      console.error('[Checkin] buildStatusMessage failed:', err.message);
      statusMsg = formatScoreLine(scores, total) + '\nLife Score: ' + lifeScore + '/100';
    }
    statusMsg += milestone + firstTimeBonus;

    // === MESSAGE 2: Coaching (only if score < 80% i.e. < 10/12 or insights flag a pattern) ===
    var messages = [statusMsg];

    var shouldCoach = (total < 10); // < 80% of 12
    var insightsData = null;

    try {
      var insightRow = await db.queryOne(
        "SELECT insights FROM user_insights WHERE user_id = $1 ORDER BY insight_date DESC LIMIT 1",
        [userId]
      );
      if (insightRow && insightRow.insights) {
        insightsData = insightRow.insights;
        if (insightsData.notices && insightsData.notices.length > 0) {
          shouldCoach = true;
        }
      }
    } catch (e) {
      console.error('[Checkin] Insights query failed:', e.message);
    }

    if (shouldCoach) {
      try {
        const { agentLoop, BILLY_COACHING_SYSTEM, buildContext } = require('./coaching-v2');
        const context = await buildContext(user, userId);
        var coachingPrompt = context + '\n\nUser just completed their Base 6 check-in: ' + total + '/12. Life Score: ' + lifeScore + '/100.';
        if (insightsData && insightsData.notices) {
          coachingPrompt += '\nInsights: ' + insightsData.notices.join('; ');
        }
        coachingPrompt += '\n\nGive a brief coaching response (ONE paragraph max, under 300 chars). Focus on the most impactful thing they can do. No preamble.';

        const coachingMessages = [{ role: 'user', content: coachingPrompt }];
        const { response: coachingText } = await agentLoop(
          BILLY_COACHING_SYSTEM + '\n\nIMPORTANT: Keep your response to ONE paragraph. Under 300 characters. No preamble or summary of scores.',
          coachingMessages,
          300
        );

        if (coachingText && coachingText.length > 10) {
          messages.push(coachingText);
        }
      } catch (err) {
        console.error('[Checkin] Coaching-v2 failed, falling back:', err.message);
        if (total <= 3) {
          messages.push('Rough day, ' + name + '. No judgment. Tomorrow is a fresh scorecard. Pick ONE pillar to nail. \uD83D\uDC10');
        } else if (total <= 6) {
          messages.push(total + '/12 \u2014 not your best. The fact that you checked in matters. What held you back today? \uD83D\uDC10');
        }
      }
    }

    // Curriculum auto-deliver — DISABLED: lessons now sent via daily nudge scheduler at 7:10 AM
    // Kept as fallback: only deliver if nudge scheduler hasn't sent today's lesson
    try {
      const { queryOne } = require('../services/db');
      const lessonSentToday = await queryOne(
        "SELECT 1 FROM scheduled_messages WHERE user_id =  AND message_type = 'nudge_lesson' AND sent_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
        [userId]
      );
      if (!lessonSentToday) {
        const lessonMsg = await formatDailyLesson(userId);
        if (lessonMsg) {
          messages.push(lessonMsg.text);
          await advanceAfterDelivery(userId);
        }
      }
    } catch (e) { console.error('[Curriculum] Auto-deliver failed:', e.message); }

    return { response: messages.length === 1 ? messages[0] : messages, dbAction: 'checkin_saved' };

  } catch (err) {
    console.error('[Checkin] Handler error:', err.message);
    return {
      response: 'Something went wrong saving your check-in. Try again \u2014 send six numbers 0-2 like: 2,1,1,0,0,0 \uD83D\uDC10',
      dbAction: null,
    };
  }
}

module.exports = { handle, calculateLifeScore, calculateFoodScore, calculateSleepScore, foodScoreEmoji, formatScoreLine, scoreEmoji, buildStatusMessage };
