// LAST MODIFIED: 2026-05-18 — PJ gate 21->5, coaching brief in evening wrap, evening_wrap_time default null
// services/daily-nudges.js — Proactive coaching messages throughout the user's day
//
// Functions: sendMorningPrompt, sendWorkoutPrompt, sendDailyLesson,
//            sendMealNudge, sendWorkoutReminder, sendWorkoutFollowup,
//            sendEveningWrap, sendCheckinPrompt
//
// All functions accept (user, sendFns) where sendFns = { send, sendKeyboard, sendReplyKeyboard }
// Dedup: scheduled_messages table (same pattern as scheduler.js)

const db = require('./db');
const { isFeatureUnlocked, getCurriculumDay } = require('./cascade-schedule');
const { formatDailyLesson, advanceAfterDelivery } = require('../patches/curriculum-auto-deliver');
const { regexPass } = require('../utils/voice-filter');
const { PERSISTENT_KEYBOARD } = require('../handlers/onboarding');

// BOT_TOKEN removed — not used in this file (sendFns are passed in)

// ──────────────────────────────────────────────
// DEDUP HELPERS (same as scheduler.js)
// ──────────────────────────────────────────────

async function wasSentToday(userId, messageType) {
  try {
    const result = await db.query(
      "SELECT 1 FROM scheduled_messages WHERE user_id = $1 AND message_type = $2 AND sent_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
      [userId, messageType]
    );
    return result.rows.length > 0;
  } catch (err) {
    console.error('[DailyNudge] wasSentToday check failed:', err.message);
    return false;
  }
}

async function markSentToday(userId, messageType) {
  try {
    await db.query(
      "INSERT INTO scheduled_messages (user_id, message_type, sent_date, sent_at) VALUES ($1, $2, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, NOW()) ON CONFLICT DO NOTHING",
      [userId, messageType]
    );
  } catch (err) {
    console.error('[DailyNudge] markSentToday failed:', err.message);
  }
}

// ──────────────────────────────────────────────
// SEND HELPER
// ──────────────────────────────────────────────

async function sendNudge(user, text, sendFns, inlineKeyboard = null) {
  text = regexPass(text);
  const chatId = user.telegram_id;
  if (!chatId) return;

  try {
    if (inlineKeyboard && sendFns.sendKeyboard) {
      await sendFns.sendKeyboard(chatId, text, inlineKeyboard);
    } else if (sendFns.sendReplyKeyboard) {
      await sendFns.sendReplyKeyboard(chatId, text, PERSISTENT_KEYBOARD);
    } else {
      await sendFns.send(chatId, text);
    }

    // Log to conversation_history
    const logUserId = user.phone_number || user.telegram_id?.toString();
    if (logUserId) {
      db.query(
        'INSERT INTO conversation_history (user_id, role, message, timestamp) VALUES ($1, $2, $3, NOW())',
        [logUserId, 'assistant', text]
      ).catch(e => console.error('[DailyNudge] conversation_history log failed:', e.message));
    }
  } catch (err) {
    console.error(`[DailyNudge] Failed to send to ${chatId}:`, err.message);
  }
}

// ──────────────────────────────────────────────
// MESSAGE VARIANTS
// ──────────────────────────────────────────────

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

const MORNING_VARIANTS = [
  (name) => `Morning, ${name}. Log your sleep, step on the scale, grab your pedometer. Let's get today on the board. 🐐`,
  (name) => `Rise and shine, ${name}. Three things before anything else: sleep hours, weight, pedometer on. 🐐`,
  (name) => `Good morning, ${name}. Quick hits: how'd you sleep? What's the scale say? Pedometer's on? 🐐`,
  (name) => `New day, ${name}. Sleep logged, weight logged, pedometer strapped. That's the morning trifecta. 🐐`,
  (name) => `Morning check, ${name}. Log sleep. Weigh in. Pedometer. Takes 60 seconds and sets the tone. 🐐`,
  (name) => `Top of the morning, ${name}. Before coffee kicks in: sleep hours, scale, pedometer. Go. 🐐`,
  (name) => `Hey ${name}, day starts now. Sleep, weight, steps tracker. Three taps and you're rolling. 🐐`,
];

const BREAKFAST_VARIANTS = [
  'Breakfast time! Snap a photo or type what you\'re having. 🐐',
  'What\'s for breakfast? Log it while it\'s fresh. 🐐',
  'Morning fuel check. What are you eating? 🐐',
  'Log breakfast. Even coffee counts. 🐐',
  'First meal of the day. What\'s on the plate? 🐐',
  'Time to eat. Photo or text, just get it logged. 🐐',
  'Breakfast log. What\'s going in? 🐐',
];

const LUNCH_VARIANTS = [
  'Lunch break! What are you having? 🐐',
  'Midday fuel. Log your lunch. 🐐',
  'What\'s for lunch? Photo or text. 🐐',
  'Halfway through the day. How\'s the nutrition? 🐐',
  'Lunch time. Log it before you forget. 🐐',
  'Midday check. What are you eating? 🐐',
  'Lunch. Log it. Keep the streak alive. 🐐',
];

const DINNER_VARIANTS = [
  'Dinner time. What\'s on the menu tonight? 🐐',
  'Evening meal. Log it while you\'re eating. 🐐',
  'What\'s for dinner? Photo or text, either works. 🐐',
  'Last big meal of the day. What are you having? 🐐',
  'Dinner check. Get it logged before the food coma hits. 🐐',
  'Time for dinner. What are you fueling up with? 🐐',
];

const WORKOUT_REMINDER_VARIANTS = [
  (name) => `It's go time, ${name}. Ready to start your workout? 🐐`,
  (name) => `Workout o'clock, ${name}. Let's get it done. 🐐`,
  (name) => `Hey ${name}, this is your workout reminder. Time to move. 🐐`,
  (name) => `${name}, your workout window is now. Get after it. 🐐`,
  (name) => `Time to train, ${name}. Your body's waiting. 🐐`,
];

const WORKOUT_FOLLOWUP_VARIANTS = [
  (name) => `Hey ${name}, did you get that workout in? 🐐`,
  (name) => `${name}, checking in. Did you make it? 🐐`,
  (name) => `Workout check, ${name}. Did you train today? 🐐`,
  (name) => `Just checking, ${name}. Did the workout happen? 🐐`,
  (name) => `${name}, workout update? Even a quick one counts. 🐐`,
];

// Contextual hint lines (~20%% chance on meal nudges)
const MEAL_HINTS = [
  (meal) => '\n\n💡 Not a good time? Say "move ' + meal + ' nudge to 10am"',
  () => '\n\n💡 Want nudges at different times? Just tell Billy.',
  () => '\n\n💡 Type "settings" to see everything you can customize.',
  () => '\n\n💡 To turn off nudges, just say "turn off nudges".',
];


// ──────────────────────────────────────────────
// NUDGE FUNCTIONS
// ──────────────────────────────────────────────

/**
 * 7:00 AM — Morning prompt: sleep, weight, pedometer
 * Skip if user already logged sleep today
 */
async function sendMorningPrompt(user, sendFns) {
  const userId = user.phone_number || user.telegram_id?.toString();
  if (!userId) return;
  if (await wasSentToday(userId, 'nudge_morning')) return;

  // Skip if sleep already logged today
  const sleepCheck = await db.queryOne(
    "SELECT 1 FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AND sleep_hours IS NOT NULL",
    [user.telegram_id]
  );
  if (sleepCheck) {
    await markSentToday(userId, 'nudge_morning');
    return;
  }

  const name = user.first_name || 'friend';
  const msg = pickRandom(MORNING_VARIANTS)(name);

  const keyboard = [
    [
      { text: '😴 Log Sleep', callback_data: 'nudge_log_sleep' },
      { text: '⚖️ Log Weight', callback_data: 'nudge_log_weight' },
    ],
  ];

  await sendNudge(user, msg, sendFns, keyboard);
  await markSentToday(userId, 'nudge_morning');
  console.log(`[DailyNudge] Morning prompt sent to ${name} (${userId})`);
}

/**
 * 7:05 AM — Workout prompt (Week 3+ only)
 * Sends buttons: Morning / Afternoon / Evening / Rest Day
 */
async function sendWorkoutPrompt(user, sendFns) {
  const userId = user.phone_number || user.telegram_id?.toString();
  if (!userId) return;
  if (await wasSentToday(userId, 'nudge_workout_plan')) return;

  // Only if exercise is unlocked (Week 3+)
  if (!isFeatureUnlocked(user, 'exercise')) return;

  const name = user.first_name || 'friend';
  const keyboard = [
    [
      { text: '🌅 Morning', callback_data: 'nudge_workout_plan_morning' },
      { text: '☀️ Afternoon', callback_data: 'nudge_workout_plan_afternoon' },
    ],
    [
      { text: '🌙 Evening', callback_data: 'nudge_workout_plan_evening' },
      { text: '🛋️ Rest Day', callback_data: 'nudge_workout_plan_rest' },
    ],
  ];

  await sendNudge(user, `Workout today, ${name}? When are you training? 🐐`, sendFns, keyboard);
  await markSentToday(userId, 'nudge_workout_plan');
  console.log(`[DailyNudge] Workout prompt sent to ${name} (${userId})`);
}

/**
 * 7:10 AM — Daily lesson + quiz
 * Decoupled from check-in, delivered proactively
 */
async function sendDailyLesson(user, sendFns) {
  const userId = user.phone_number || user.telegram_id?.toString();
  if (!userId) return;
  if (await wasSentToday(userId, 'nudge_lesson')) return;

  try {
    const lessonMsg = await formatDailyLesson(userId);
    if (!lessonMsg) {
      await markSentToday(userId, 'nudge_lesson');
      return;
    }

    // Parse any inline keyboard from lesson reply_markup
    let keyboard = null;
    if (lessonMsg.reply_markup && lessonMsg.reply_markup.inline_keyboard) {
      keyboard = lessonMsg.reply_markup.inline_keyboard;
    }

    await sendNudge(user, lessonMsg.text, sendFns, keyboard);
    await advanceAfterDelivery(userId);
    await markSentToday(userId, 'nudge_lesson');
    console.log(`[DailyNudge] Lesson sent to ${user.first_name || userId} (${userId})`);
  } catch (err) {
    console.error(`[DailyNudge] Lesson delivery failed for ${userId}:`, err.message);
  }
}

/**
 * Meal nudge — breakfast (9 AM), lunch (1 PM), dinner (6 PM)
 * Skip if >150 cal logged in last 2 hours
 */
async function sendMealNudge(user, sendFns, mealType) {
  const userId = user.phone_number || user.telegram_id?.toString();
  if (!userId) return;
  const dedupKey = `nudge_${mealType}`;
  if (await wasSentToday(userId, dedupKey)) return;

  // Skip logic: check if recently logged food
  const recentFood = await db.queryOne(
    `SELECT COALESCE(SUM(calories), 0) as recent_cal
     FROM food_log
     WHERE user_id = $1
     AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date
     AND logged_at > NOW() - INTERVAL '2 hours'`,
    [userId]
  );

  if (recentFood && parseFloat(recentFood.recent_cal) > 150) {
    await markSentToday(userId, dedupKey);
    return; // Already eating, no need to nag
  }

  // Skip if already over calorie target for the day
  const calTarget = user.calorie_target || 2300;
  const dayTotal = await db.queryOne(
    `SELECT COALESCE(SUM(calories), 0) as total_cal
     FROM food_log
     WHERE user_id = $1
     AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`,
    [userId]
  );
  if (dayTotal && parseFloat(dayTotal.total_cal) > calTarget) {
    await markSentToday(userId, dedupKey);
    return; // Over target, no point prompting
  }

  let variants;
  switch (mealType) {
    case 'breakfast': variants = BREAKFAST_VARIANTS; break;
    case 'lunch': variants = LUNCH_VARIANTS; break;
    case 'dinner': variants = DINNER_VARIANTS; break;
    default: return;
  }

  const keyboard = [
    [{ text: '📸 Log Food', callback_data: 'log_food' }],
  ];

  let mealMsg = pickRandom(variants);
  if (Math.random() < 0.2) mealMsg += pickRandom(MEAL_HINTS)(mealType);
  await sendNudge(user, mealMsg, sendFns, keyboard);
  await markSentToday(userId, dedupKey);
  console.log(`[DailyNudge] ${mealType} nudge sent to ${user.first_name || userId}`);
}

/**
 * Workout reminder — fires at planned workout time
 * Only sends if workout not yet logged today
 */
async function sendWorkoutReminder(user, sendFns) {
  const userId = user.phone_number || user.telegram_id?.toString();
  if (!userId) return;
  if (await wasSentToday(userId, 'nudge_workout_reminder')) return;

  if (!user.planned_workout_time || user.planned_workout_time === 'rest') return;
  if (!isFeatureUnlocked(user, 'exercise')) return;

  // Check if workout already logged today
  const workoutCheck = await db.queryOne(
    "SELECT 1 FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AND exercise_logged = true",
    [user.telegram_id]
  );
  if (workoutCheck) {
    await markSentToday(userId, 'nudge_workout_reminder');
    return;
  }

  const name = user.first_name || 'friend';
  const keyboard = [
    [
      { text: '🏋️ Start Workout', callback_data: 'exercise_setup' },
      { text: '⏭️ Skip Today', callback_data: 'nudge_workout_skip' },
    ],
  ];

  await sendNudge(user, pickRandom(WORKOUT_REMINDER_VARIANTS)(name), sendFns, keyboard);
  await markSentToday(userId, 'nudge_workout_reminder');
  console.log(`[DailyNudge] Workout reminder sent to ${name}`);
}

/**
 * Workout followup — 30 min after planned workout time, if no log
 */
async function sendWorkoutFollowup(user, sendFns) {
  const userId = user.phone_number || user.telegram_id?.toString();
  if (!userId) return;
  if (await wasSentToday(userId, 'nudge_workout_followup')) return;

  if (!user.planned_workout_time || user.planned_workout_time === 'rest') return;
  if (!isFeatureUnlocked(user, 'exercise')) return;

  // Check if workout already logged today
  const workoutCheck = await db.queryOne(
    "SELECT 1 FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AND exercise_logged = true",
    [user.telegram_id]
  );
  if (workoutCheck) {
    await markSentToday(userId, 'nudge_workout_followup');
    return;
  }

  const name = user.first_name || 'friend';
  const keyboard = [
    [
      { text: '✅ Yes, done!', callback_data: 'exercise_yes' },
      { text: '❌ Not today', callback_data: 'exercise_no' },
    ],
  ];

  await sendNudge(user, pickRandom(WORKOUT_FOLLOWUP_VARIANTS)(name), sendFns, keyboard);
  await markSentToday(userId, 'nudge_workout_followup');
  console.log(`[DailyNudge] Workout followup sent to ${name}`);
}

/**
 * 8:00 PM — Evening wrap: remaining cal/protein + incomplete pillars
 */
async function sendEveningWrap(user, sendFns) {
  const userId = user.phone_number || user.telegram_id?.toString();
  if (!userId) return;
  if (await wasSentToday(userId, 'nudge_evening_wrap')) return;

  const name = user.first_name || 'friend';

  // Skip if user already checked in today
  const existingCheckin = await db.queryOne(
    "SELECT 1 FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AND score IS NOT NULL",
    [user.telegram_id]
  );
  if (existingCheckin) {
    await markSentToday(userId, 'nudge_evening_wrap');
    return;
  }

  const calTarget = user.calorie_target || 2300;
  const protTarget = user.protein_target || 200;

  // Gather today's data for context
  const foodTotals = await db.queryOne(
    "SELECT COALESCE(SUM(calories), 0) as cal, COALESCE(SUM(protein_g), 0) as protein FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
    [userId]
  );
  const metrics = await db.queryOne(
    "SELECT sleep_hours, exercise_logged, journal_text, quiet_time_logged, meditation_logged, steps FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
    [user.telegram_id]
  );
  const weightRow = await db.queryOne(
    "SELECT weight FROM weight_log WHERE user_id = $1 AND entry_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AND source = 'billy'",
    [userId]
  );
  const streak = user.current_streak || 0;

  const cal = foodTotals ? Math.round(parseFloat(foodTotals.cal)) : 0;
  const prot = foodTotals ? Math.round(parseFloat(foodTotals.protein)) : 0;

  // Build pillar status lists
  const done = [];
  const open = [];
  if (metrics?.sleep_hours) done.push('Sleep'); else open.push('Sleep');
  if (cal > 0) done.push('Food'); else open.push('Food');
  if (isFeatureUnlocked(user, 'exercise') && metrics?.exercise_logged) done.push('Exercise'); else if (isFeatureUnlocked(user, 'exercise')) open.push('Exercise');
  if (weightRow) done.push('Weight'); else open.push('Weight');
  if (metrics?.steps) done.push('Steps'); else if (isFeatureUnlocked(user, 'steps')) open.push('Steps');
  if (isFeatureUnlocked(user, 'journal') && metrics?.journal_text) done.push('Journal'); else if (isFeatureUnlocked(user, 'journal')) open.push('Journal');
  if (isFeatureUnlocked(user, 'quiet_time') && metrics?.quiet_time_logged) done.push('Religious Meditation'); else if (isFeatureUnlocked(user, 'quiet_time')) open.push('Religious Meditation');
  if (isFeatureUnlocked(user, 'meditation') && metrics?.meditation_logged) done.push('Mindfulness'); else if (isFeatureUnlocked(user, 'meditation')) open.push('Mindfulness');

  // Factual evening wrap — no LLM call
  const calLine = 'Calories: ' + cal + '/' + calTarget + ' | Protein: ' + prot + 'g/' + protTarget + 'g';
  const pillarLine = (done.length > 0 ? 'Pillars: ' + done.join(', ') : 'Pillars: none logged') +
    (open.length > 0 ? ' | Still open: ' + open.join(', ') : '');
  const streakLine = 'Streak: ' + streak + ' ' + (streak === 1 ? 'day' : 'days');

  const eveningMsg = "Today's wrap:\n" + calLine + '\n' + pillarLine + '\n' + streakLine + '\n\nSee you tomorrow. \uD83D\uDC10';

  const keyboard = [
    [
      { text: '\uD83D\uDCCA Quick Check-in', callback_data: 'checkin' },
      { text: '\u23ED Skip tonight', callback_data: 'skip' },
    ],
  ];

  await sendNudge(user, eveningMsg, sendFns, keyboard);
  await markSentToday(userId, 'nudge_evening_wrap');
  console.log('[DailyNudge] Evening wrap sent to ' + name);

  // -- Coaching brief (deterministic decision + Haiku delivery) --
  try {
    const calPct = cal / calTarget;
    const protPct = prot / protTarget;

    let coachCategory, coachTopic, coachData;

    if (protPct >= 0.9 && calPct >= 0.6 && calPct <= 1.1) {
      coachCategory = 'encouragement';
      coachTopic = 'solid day';
      coachData = `Calories: ${cal}/${calTarget}, Protein: ${prot}g/${protTarget}g`;
    } else if (protPct < 0.7) {
      coachCategory = 'course_correction';
      coachTopic = 'protein low';
      coachData = `Protein: ${prot}g/${protTarget}g (${Math.round(protPct * 100)}%)`;
    } else if (calPct < 0.6) {
      coachCategory = 'course_correction';
      coachTopic = 'undereating';
      coachData = `Calories: ${cal}/${calTarget} (${Math.round(calPct * 100)}%)`;
    } else if (calPct > 1.1) {
      coachCategory = 'course_correction';
      coachTopic = 'over budget';
      coachData = `Calories: ${cal}/${calTarget} (${Math.round(calPct * 100)}%)`;
    } else if (protPct >= 0.7 && protPct < 0.9) {
      coachCategory = 'encouragement';
      coachTopic = 'protein close';
      coachData = `Protein: ${prot}g/${protTarget}g — close to target`;
    } else {
      coachCategory = 'encouragement';
      coachTopic = 'decent day';
      coachData = `Calories: ${cal}/${calTarget}, Protein: ${prot}g/${protTarget}g`;
    }

    // Add pillar context
    if (open.length > 0) {
      coachData += `. Still open: ${open.join(', ')}`;
    }
    if (open.length === 0) {
      coachCategory = 'encouragement';
      coachTopic = 'clean sweep';
    }

    const { callHaiku } = require('./claude');
    const coachMsg = await callHaiku(
      `You are Billy, a casual and warm AI fitness coach. Write 1-2 short sentences. Category: ${coachCategory}. Topic: ${coachTopic}. Data: ${coachData}. Rules: only reference TODAY's data. No weekly trends. No calorie adjustments. If encouragement, be genuine not generic. If course correction, give ONE simple recommendation for tomorrow. Be direct, warm, slightly playful. Use the user's name: ${name}.`,
      'Give the coaching brief.',
      200,
      'evening_coaching_brief'
    );

    if (coachMsg) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      await sendNudge(user, coachMsg, sendFns);
      console.log('[DailyNudge] Coaching brief sent to ' + name);
    }
  } catch (coachErr) {
    console.error('[DailyNudge] Coaching brief failed for ' + name + ':', coachErr.message);
  }


  // PJ Score prompt — unlocks at Day 5+ since onboarding
  if (user.onboarding_completed_at) {
    const daysSinceOnboard = Math.floor((Date.now() - new Date(user.onboarding_completed_at).getTime()) / 86400000);
    if (daysSinceOnboard >= 5 && !(await wasSentToday(userId, 'nudge_pj_score'))) {
      // Check if PJ already logged today
      const pjCheck = await db.queryOne(
        "SELECT pj_score FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AND pj_score IS NOT NULL",
        [user.telegram_id]
      );
      if (!pjCheck) {
        const pjKeyboard = [
          [
            { text: '1 - Hate it', callback_data: 'pj_score_1' },
            { text: '2 - Dragging', callback_data: 'pj_score_2' },
            { text: '3 - Fine', callback_data: 'pj_score_3' },
          ],
          [
            { text: '4 - Good', callback_data: 'pj_score_4' },
            { text: '5 - Flow', callback_data: 'pj_score_5' },
          ],
        ];
        // Small delay so it doesn't overlap the evening wrap
        await new Promise(resolve => setTimeout(resolve, 2000));
        await sendNudge(user, "Rate your Perceived Joy:", sendFns, pjKeyboard);
        console.log('[DailyNudge] PJ Score prompt sent to ' + name);
      }
      await markSentToday(userId, 'nudge_pj_score');
    }
  }
}

// sendCheckinPrompt REMOVED — redundant with sendEveningWrap (May 16, 2026)

// ──────────────────────────────────────────────
// WORKOUT PLAN CALLBACK HANDLER
// ──────────────────────────────────────────────

/**
 * Handle workout plan selection callback.
 * Called from orchestrator when user taps Morning/Afternoon/Evening/Rest Day.
 * @param {string} userId - telegram_id as string
 * @param {string} choice - 'morning', 'afternoon', 'evening', 'rest'
 * @returns {Promise<{response: string}>}
 */
async function handleWorkoutPlanCallback(userId, choice) {
  const timeMap = {
    morning: { label: 'Morning workout locked in', checkTime: '10:00' },
    afternoon: { label: 'Afternoon workout noted', checkTime: '14:00' },
    evening: { label: 'Evening workout noted', checkTime: '18:00' },
    rest: { label: 'Rest day', checkTime: null },
  };

  const info = timeMap[choice];
  if (!info) return { response: 'Invalid choice.' };

  await db.query(
    "UPDATE coach_users SET planned_workout_time = $1 WHERE telegram_id = $2::bigint",
    [choice, userId]
  );

  let response;
  if (choice === 'rest') {
    response = 'Rest day. Recovery is growth. I won\'t bug you about exercise today. 🐐';
  } else {
    response = `${info.label}. I'll check in at ${info.checkTime.replace(':00', '')} ${choice === 'morning' ? 'AM' : 'PM'}. 🐐`;
  }

  return { response };
}

module.exports = {
  sendMorningPrompt,
  sendWorkoutPrompt,
  sendDailyLesson,
  sendMealNudge,
  sendWorkoutReminder,
  sendWorkoutFollowup,
  sendEveningWrap,
  handleWorkoutPlanCallback,
};
