// CREATED: 2026-05-18 — Shared dedup, timezone, send, and context helpers for unified scheduler
// services/scheduler-dedup.js
//
// Extracted from scheduler.js + nudge-scheduler.js + daily-nudges.js to eliminate duplication.
// All scheduled message systems import from this single module.

const db = require('./db');
const { regexPass } = require('../utils/voice-filter');
const { PERSISTENT_KEYBOARD } = require('../handlers/onboarding');

// ──────────────────────────────────────────────
// TIMEZONE HELPERS
// ──────────────────────────────────────────────

/**
 * Get the current time in Pacific timezone.
 * @returns {Date}
 */
function nowPacific() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
}

/**
 * Convert an HH:MM time string to a Date object set to today in Pacific.
 * @param {string} timeStr - e.g. '07:00'
 * @returns {Date|null}
 */
function timeToTodayDate(timeStr) {
  if (!timeStr) return null;
  const parts = timeStr.toString().split(':').map(Number);
  const hours = parts[0] || 0;
  const minutes = parts[1] || 0;
  const now = nowPacific();
  now.setHours(hours, minutes, 0, 0);
  return now;
}

/**
 * Check if current Pacific time is within a window of target HH:MM.
 * @param {string} targetHHMM - e.g. '07:00'
 * @param {number} windowMinutes - match window in minutes (default 2)
 * @returns {boolean}
 */
function isInWindow(targetHHMM, windowMinutes = 2) {
  if (!targetHHMM) return false;
  const now = nowPacific();
  const [tH, tM] = targetHHMM.split(':').map(Number);
  const targetMin = tH * 60 + tM;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  return nowMin >= targetMin && nowMin < targetMin + windowMinutes;
}

/**
 * Legacy isTimeWindow — same as isInWindow but with offset support.
 * Used by the old scheduler.js pattern.
 * @param {string} targetTime - HH:MM
 * @param {number} offsetMinutes - minutes to add to target
 * @param {number} windowMinutes - match window
 * @returns {boolean}
 */
function isTimeWindow(targetTime, offsetMinutes = 0, windowMinutes = 2) {
  if (!targetTime) return false;
  const target = timeToTodayDate(targetTime);
  if (!target) return false;
  target.setMinutes(target.getMinutes() + offsetMinutes);
  const now = nowPacific();
  const diffMs = now.getTime() - target.getTime();
  return diffMs >= 0 && diffMs < windowMinutes * 60 * 1000;
}

/**
 * Check if current time is within N minutes of a target time.
 * Used to suppress meal nudges near evening wrap.
 * @param {string} targetHHMM
 * @param {number} minutes
 * @returns {boolean}
 */
function isWithinMinutesOf(targetHHMM, minutes) {
  if (!targetHHMM) return false;
  const now = nowPacific();
  const [tH, tM] = targetHHMM.split(':').map(Number);
  const targetMin = tH * 60 + tM;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  return Math.abs(nowMin - targetMin) < minutes;
}

/**
 * Offset a HH:MM time string by N minutes.
 * @param {string} hhMM - e.g. '07:00'
 * @param {number} minutes - offset in minutes
 * @returns {string} - e.g. '07:05'
 */
function offsetTime(hhMM, minutes) {
  const [h, m] = hhMM.split(':').map(Number);
  const total = h * 60 + m + minutes;
  const wrapped = ((total % 1440) + 1440) % 1440;
  const newH = Math.floor(wrapped / 60);
  const newM = wrapped % 60;
  return String(newH).padStart(2, '0') + ':' + String(newM).padStart(2, '0');
}

// ──────────────────────────────────────────────
// USER TIME HELPERS
// ──────────────────────────────────────────────

/**
 * Get the user's wake time or default.
 * @param {Object} user
 * @returns {string} HH:MM
 */
function getUserWakeTime(user) {
  return user.wake_time || '07:00';
}

/**
 * Get the user's evening wrap time, falling back to bed_time - 30 min.
 * @param {Object} user
 * @returns {string} HH:MM
 */
function getEveningWrapTime(user) {
  if (user.evening_wrap_time) {
    return user.evening_wrap_time.substring(0, 5);
  }
  const bedTime = user.bed_time ? user.bed_time.substring(0, 5) : '22:00';
  const [h, m2] = bedTime.split(':').map(Number);
  const total = h * 60 + m2 - 30;
  const wrapped = ((total % 1440) + 1440) % 1440;
  const newH = Math.floor(wrapped / 60);
  const newM = wrapped % 60;
  return String(newH).padStart(2, '0') + ':' + String(newM).padStart(2, '0');
}

/**
 * Map planned_workout_time choice to HH:MM for reminders.
 * @param {string} choice - 'morning', 'afternoon', 'evening'
 * @returns {string|null}
 */
function getWorkoutTargetTime(choice) {
  switch (choice) {
    case 'morning': return '10:00';
    case 'afternoon': return '14:00';
    case 'evening': return '18:00';
    default: return null;
  }
}

// ──────────────────────────────────────────────
// DB-BACKED DEDUP
// ──────────────────────────────────────────────

/**
 * Check if a message type was already sent to a user today.
 * @param {string} userId
 * @param {string} messageType
 * @returns {Promise<boolean>}
 */
async function wasSentToday(userId, messageType) {
  try {
    const result = await db.query(
      `SELECT 1 FROM scheduled_messages WHERE user_id = $1 AND message_type = $2 AND sent_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`,
      [userId, messageType]
    );
    return result.rows.length > 0;
  } catch (err) {
    console.error('[SchedulerDedup] wasSentToday check failed:', err.message);
    return false;
  }
}

/**
 * Mark a message type as sent to a user today.
 * @param {string} userId
 * @param {string} messageType
 */
async function markSentToday(userId, messageType) {
  try {
    await db.query(
      `INSERT INTO scheduled_messages (user_id, message_type, sent_date) VALUES ($1, $2, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date) ON CONFLICT DO NOTHING`,
      [userId, messageType]
    );
  } catch (err) {
    console.error('[SchedulerDedup] markSentToday failed:', err.message);
  }
}

// ──────────────────────────────────────────────
// ACTIVE USERS QUERY
// ──────────────────────────────────────────────

/**
 * Get all active users for scheduling.
 * ONE query, shared by all event modules.
 * @returns {Promise<Array>} coach_users rows
 */
async function getActiveUsers() {
  const result = await db.query(
    `SELECT * FROM coach_users
     WHERE onboarding_completed_at IS NOT NULL
       AND (paused IS NULL OR paused = false)
       AND (blocked IS NULL OR blocked = false)
       AND (crisis_flag IS NULL OR crisis_flag = false)`
  );
  return result.rows;
}

// ──────────────────────────────────────────────
// SEND HELPER — unified for all scheduled messages
// ──────────────────────────────────────────────

/**
 * Send a scheduled message to a user, with voice filter, persistent keyboard,
 * and conversation_history logging.
 * @param {Object} user - coach_users row
 * @param {string} text - message text
 * @param {Object} sendFns - { send, sendKeyboard, sendReplyKeyboard }
 * @param {Array|null} inlineKeyboard - optional inline keyboard
 */
async function sendScheduledMessage(user, text, sendFns, inlineKeyboard) {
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

    console.log('[UnifiedScheduler] Sent ' + (user.first_name || chatId) + ': ' + text.substring(0, 80) + '...');

    // Log outbound message to conversation_history
    const logUserId = user.phone_number || user.telegram_id?.toString();
    if (logUserId) {
      db.query(
        'INSERT INTO conversation_history (user_id, role, message, timestamp) VALUES ($1, $2, $3, NOW())',
        [logUserId, 'assistant', text]
      ).catch(logErr => console.error('[UnifiedScheduler] conversation_history log failed:', logErr.message));
    }
  } catch (err) {
    console.error('[UnifiedScheduler] FAILED event send user=' + (user.telegram_id || 'unknown') + ' error=' + err.message);
  }
}

/**
 * Legacy sendScheduledMessage interface matching the old scheduler.js signature.
 * Adapts (user, text, sendFn, keyboardSendFn, keyboard, replyKeyboardSendFn) to the new interface.
 */
async function sendScheduledMessageLegacy(user, text, sendFn, keyboardSendFn, keyboard, replyKeyboardSendFn) {
  text = regexPass(text);
  const destination = user.channel === 'sms' ? user.phone_number : user.telegram_id;
  if (!destination) return;
  try {
    if (keyboard && keyboardSendFn && user.channel === 'telegram') {
      await keyboardSendFn(destination, text, keyboard);
    } else if (user.channel === 'telegram' && replyKeyboardSendFn) {
      await replyKeyboardSendFn(destination, text, PERSISTENT_KEYBOARD);
    } else {
      await sendFn(destination, text);
    }
    console.log('[UnifiedScheduler] Sent ' + (user.first_name || destination) + ': ' + text.substring(0, 80) + '...');

    const logUserId = user.phone_number || user.telegram_id?.toString();
    if (logUserId) {
      db.query(
        'INSERT INTO conversation_history (user_id, role, message, timestamp) VALUES ($1, $2, $3, NOW())',
        [logUserId, 'assistant', text]
      ).catch(logErr => console.error('[UnifiedScheduler] conversation_history log failed:', logErr.message));
    }
  } catch (err) {
    console.error('[UnifiedScheduler] Failed to send to ' + destination + ':', err.message);
  }
}

// ──────────────────────────────────────────────
// CONTEXT GATHERING
// ──────────────────────────────────────────────

/**
 * Gather full user context for personalized coaching nudges.
 * Extracted from scheduler.js — unchanged logic.
 * @param {string} userId
 * @param {Object} user - coach_users row
 * @returns {Promise<Object>}
 */
async function gatherUserContext(userId, user) {
  const ctx = {
    name: user.first_name || 'friend',
    daysInProgram: 1,
    goal: user.goal_type || 'general fitness',
    goalWeight: user.goal_weight || null,
    currentWeight: user.current_weight || null,
    exerciseType: user.exercise_type || null,
    personalWhy: user.personal_why || null,
    dreamOutcome: user.dream_outcome || null,
    yesterday: { food: false, exercise: false, sleep: null, weight: null, calories: null, protein: null, journal: false, base6: null },
    today: { food: false, exercise: false, sleep: false, weight: false, journal: false, anyActivity: false },
    foodStreak: 0,
    exerciseStreak: 0,
    currentStreak: user.current_streak || 0,
    longestStreak: user.longest_streak || 0,
    lastMessages: [],
    lastInteraction: null,
    weightTrend: null,
    negativeHabits: [],
  };

  if (user.onboarding_completed_at) {
    ctx.daysInProgram = Math.floor((Date.now() - new Date(user.onboarding_completed_at).getTime()) / 86400000) + 1;
  }

  try {
    // Yesterday's check-in
    const checkin = await db.queryOne(
      `SELECT sleep, food, exercise, journal, score, life_score, sleep_hours, journal_text
       FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - 1`,
      [userId]
    );
    if (checkin) {
      ctx.yesterday.sleep = checkin.sleep_hours ? parseFloat(checkin.sleep_hours) : null;
      ctx.yesterday.journal = !!(checkin.journal_text || checkin.journal);
      ctx.yesterday.exercise = false;
      ctx.yesterday.base6 = checkin.life_score ? parseInt(checkin.life_score) : (checkin.score || null);
    }

    // Yesterday's food
    const food = await db.queryOne(
      `SELECT COALESCE(SUM(calories), 0) as cal, COALESCE(SUM(protein_g), 0) as prot
       FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - 1`,
      [userId]
    );
    if (food && parseInt(food.cal) > 0) {
      ctx.yesterday.food = true;
      ctx.yesterday.calories = parseInt(food.cal);
      ctx.yesterday.protein = parseInt(food.prot);
    }

    // Yesterday's exercise (actual sets)
    const exerciseSets = await db.queryOne(
      `SELECT COUNT(*) as cnt FROM exercise_sets es
       JOIN workout_sessions ws ON es.session_id = ws.id
       WHERE ws.telegram_id = $1::bigint
       AND ws.started_at::date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - 1
       AND es.reps > 0`,
      [userId]
    );
    ctx.yesterday.exercise = exerciseSets && parseInt(exerciseSets.cnt) > 0;

    // Yesterday's weight
    const weightRow = await db.queryOne(
      `SELECT weight FROM weight_log WHERE user_id = $1 AND entry_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - 1`,
      [userId]
    );
    if (weightRow) ctx.yesterday.weight = parseFloat(weightRow.weight);

    // Today's status
    const todayFood = await db.queryOne(
      `SELECT 1 FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date LIMIT 1`, [userId]
    );
    ctx.today.food = !!todayFood;

    const todayWeight = await db.queryOne(
      `SELECT 1 FROM weight_log WHERE user_id = $1 AND entry_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date LIMIT 1`, [userId]
    );
    ctx.today.weight = !!todayWeight;

    const todaySleep = await db.queryOne(
      `SELECT 1 FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AND (sleep IS NOT NULL OR sleep_hours IS NOT NULL) LIMIT 1`, [userId]
    );
    ctx.today.sleep = !!todaySleep;

    const todayExercise = await db.queryOne(
      `SELECT 1 FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AND (exercise IS NOT NULL OR exercise_logged IS NOT NULL) LIMIT 1`, [userId]
    );
    ctx.today.exercise = !!todayExercise;

    const todayJournal = await db.queryOne(
      `SELECT 1 FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AND (journal IS NOT NULL OR journal_text IS NOT NULL) LIMIT 1`, [userId]
    );
    ctx.today.journal = !!todayJournal;

    const todayActivity = await db.queryOne(
      `SELECT COUNT(*) as cnt FROM response_log WHERE user_id = $1 AND created_at::date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`, [userId]
    );
    ctx.today.anyActivity = parseInt(todayActivity?.cnt || 0) > 0;

    // Last 5 messages
    const recentMsgs = await db.query(
      `SELECT user_message, intent, created_at FROM response_log WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5`,
      [userId]
    );
    ctx.lastMessages = recentMsgs.rows.map(r => ({
      text: (r.user_message || '').substring(0, 100),
      intent: r.intent,
      at: r.created_at
    }));
    if (recentMsgs.rows.length > 0) {
      ctx.lastInteraction = recentMsgs.rows[0].created_at;
    }

    // Food logging streak
    const foodStreakResult = await db.query(
      `WITH dates AS (
        SELECT DISTINCT date FROM food_log WHERE user_id = $1 ORDER BY date DESC LIMIT 30
      ), numbered AS (
        SELECT date, date - (ROW_NUMBER() OVER (ORDER BY date DESC))::int AS grp FROM dates
      )
      SELECT COUNT(*) as streak FROM numbered WHERE grp = (SELECT grp FROM numbered LIMIT 1)`,
      [userId]
    );
    ctx.foodStreak = parseInt(foodStreakResult.rows[0]?.streak || 0);

    // Weight trend (last 7 days)
    const weightTrend = await db.query(
      `SELECT weight, entry_date FROM weight_log WHERE user_id = $1 AND entry_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - 7 ORDER BY entry_date ASC`,
      [userId]
    );
    if (weightTrend.rows.length >= 2) {
      const first = parseFloat(weightTrend.rows[0].weight);
      const last = parseFloat(weightTrend.rows[weightTrend.rows.length - 1].weight);
      const delta = last - first;
      if (delta < -0.5) ctx.weightTrend = 'down';
      else if (delta > 0.5) ctx.weightTrend = 'up';
      else ctx.weightTrend = 'stable';
    }

    // Negative habit streaks
    try {
      const { getUserHabitStreaks } = require('../handlers/habits');
      ctx.negativeHabits = await getUserHabitStreaks(userId);
    } catch (err) {
      console.error('[SchedulerDedup] Habit streak query failed:', err.message);
    }
  } catch (err) {
    console.error('[SchedulerDedup] gatherUserContext error:', err.message);
  }

  return ctx;
}

/**
 * Build a context string for Haiku prompts from gathered data.
 * Extracted from scheduler.js — unchanged logic.
 * @param {Object} ctx
 * @returns {string}
 */
function buildContextString(ctx) {
  const lines = [];
  lines.push('Name: ' + ctx.name);
  lines.push('Day ' + ctx.daysInProgram + ' in program');
  lines.push('Goal: ' + ctx.goal + (ctx.goalWeight ? ' (target: ' + ctx.goalWeight + ' lbs)' : ''));
  if (ctx.currentWeight) lines.push('Current weight: ' + ctx.currentWeight + ' lbs');
  if (ctx.exerciseType) lines.push('Exercise type: ' + ctx.exerciseType);
  if (ctx.personalWhy) lines.push('Their why: ' + ctx.personalWhy);

  const yest = [];
  if (ctx.yesterday.food) yest.push('food logged (' + ctx.yesterday.calories + ' cal, ' + ctx.yesterday.protein + 'g protein)');
  else yest.push('no food logged');
  if (ctx.yesterday.exercise) yest.push('exercised');
  else yest.push('no exercise logged');
  if (ctx.yesterday.sleep !== null) yest.push(ctx.yesterday.sleep + 'h sleep');
  if (ctx.yesterday.weight !== null) yest.push('weighed in at ' + ctx.yesterday.weight);
  if (ctx.yesterday.journal) yest.push('journaled');
  if (ctx.yesterday.base6 !== null) yest.push('Base 6 score: ' + ctx.yesterday.base6 + '/12');
  lines.push('Yesterday: ' + yest.join(', '));

  if (ctx.foodStreak > 1) lines.push('Food logging streak: ' + ctx.foodStreak + ' days');
  if (ctx.currentStreak > 1) lines.push('Overall check-in streak: ' + ctx.currentStreak + ' days');
  if (ctx.weightTrend) lines.push('7-day weight trend: ' + ctx.weightTrend);

  if (ctx.lastMessages.length > 0) {
    const lastMsg = ctx.lastMessages[0];
    const hoursAgo = Math.round((Date.now() - new Date(lastMsg.at).getTime()) / 3600000);
    lines.push('Last message ' + hoursAgo + 'h ago: "' + lastMsg.text + '"');
    if (lastMsg.intent) lines.push('Topic: ' + lastMsg.intent);
  }

  if (ctx.negativeHabits && ctx.negativeHabits.length > 0) {
    const habitLines = ctx.negativeHabits.map(h => {
      let line = h.displayName + ': ' + h.currentStreak + ' days clean (best: ' + h.bestStreak + ')';
      if (h.nearRecord) line += ' ** APPROACHING RECORD -- mention this! **';
      return line;
    });
    lines.push('Negative habit streaks: ' + habitLines.join('; '));
  }
  return lines.join('\n');
}

// ──────────────────────────────────────────────
// EXPORTS
// ──────────────────────────────────────────────

module.exports = {
  // Timezone
  nowPacific,
  timeToTodayDate,
  isInWindow,
  isTimeWindow,
  isWithinMinutesOf,
  offsetTime,
  // User time helpers
  getUserWakeTime,
  getEveningWrapTime,
  getWorkoutTargetTime,
  // Dedup
  wasSentToday,
  markSentToday,
  // Active users
  getActiveUsers,
  // Send
  sendScheduledMessage,
  sendScheduledMessageLegacy,
  // Context
  gatherUserContext,
  buildContextString,
};
