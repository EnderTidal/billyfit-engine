// LAST MODIFIED: 2026-05-07 — Trial conversion scheduler
// patches/trial-conversion-scheduler.js — Trial expiry notifications + auto-pause
// Patch for scheduler.js — adds 3 scheduled checks:
//   Day 25: "5 days left" with stats summary
//   Day 28: "2 days left" with payment link + founding member pitch
//   Day 31: checkTrialExpiry — pause if not paid AND payment flow enabled
//
// ALL messages gated by isPaymentFlowEnabled(). Kill switch OFF = nothing fires.
//
// INTEGRATION: Call trialConversionTick() from scheduler.js tick function.
// Requires: services/trial.js, scheduled_messages dedup table.

const db = require('../services/db');
const trial = require('../services/trial');
const { regexPass } = require('../utils/voice-filter');

// ──────────────────────────────────────────────
// DEDUP — reuses scheduled_messages table
// ──────────────────────────────────────────────

async function wasTrialMessageSent(userId, messageType) {
  try {
    const result = await db.query(
      "SELECT 1 FROM scheduled_messages WHERE user_id = $1 AND message_type = $2 AND sent_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
      [userId, messageType]
    );
    return result.rows.length > 0;
  } catch (err) {
    console.error('[TrialScheduler] dedup check failed:', err.message);
    return false;
  }
}

async function markTrialMessageSent(userId, messageType) {
  try {
    await db.query(
      "INSERT INTO scheduled_messages (user_id, message_type, sent_date) VALUES ($1, $2, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date) ON CONFLICT DO NOTHING",
      [userId, messageType]
    );
  } catch (err) {
    console.error('[TrialScheduler] markSent failed:', err.message);
  }
}

// ──────────────────────────────────────────────
// STATS GATHERING — for the "here's what you've accomplished" message
// ──────────────────────────────────────────────

async function gatherTrialStats(userId) {
  const stats = {
    totalCheckins: 0,
    totalFoodLogs: 0,
    weightChange: null,
    currentStreak: 0,
    longestStreak: 0,
    daysActive: 0,
  };

  try {
    // Check-in count
    const checkins = await db.queryOne(
      'SELECT COUNT(*) AS cnt FROM coach_checkins WHERE user_id = $1',
      [userId]
    );
    stats.totalCheckins = parseInt(checkins?.cnt || 0);

    // Food log count
    const foods = await db.queryOne(
      'SELECT COUNT(*) AS cnt FROM food_log WHERE user_id = $1',
      [userId]
    );
    stats.totalFoodLogs = parseInt(foods?.cnt || 0);

    // Weight change: first vs latest
    const weightFirst = await db.queryOne(
      "SELECT weight FROM weight_log WHERE user_id = $1 AND source = 'billy' ORDER BY entry_date ASC LIMIT 1",
      [userId]
    );
    const weightLast = await db.queryOne(
      "SELECT weight FROM weight_log WHERE user_id = $1 AND source = 'billy' ORDER BY entry_date DESC LIMIT 1",
      [userId]
    );
    if (weightFirst?.weight && weightLast?.weight) {
      stats.weightChange = parseFloat(weightLast.weight) - parseFloat(weightFirst.weight);
    }

    // Streaks from coach_users
    const user = await db.queryOne(
      'SELECT current_streak, longest_streak, onboarding_completed_at FROM coach_users WHERE id = $1',
      [userId]
    );
    stats.currentStreak = user?.current_streak || 0;
    stats.longestStreak = user?.longest_streak || 0;
    if (user?.onboarding_completed_at) {
      const start = new Date(user.onboarding_completed_at);
      const now = new Date();
      stats.daysActive = Math.floor((now - start) / (1000 * 60 * 60 * 24));
    }
  } catch (err) {
    console.error('[TrialScheduler] gatherTrialStats error:', err.message);
  }

  return stats;
}

// ──────────────────────────────────────────────
// MESSAGE BUILDERS
// ──────────────────────────────────────────────

function buildDay25Message(user, stats) {
  const name = user.first_name || 'friend';
  let msg = `Hey ${name}, heads up -- you've got 5 days left on your free trial.\n\n`;
  msg += `Here's what you've accomplished so far:\n`;

  if (stats.daysActive > 0) msg += `- ${stats.daysActive} days in the program\n`;
  if (stats.totalCheckins > 0) msg += `- ${stats.totalCheckins} check-ins logged\n`;
  if (stats.totalFoodLogs > 0) msg += `- ${stats.totalFoodLogs} meals tracked\n`;
  if (stats.longestStreak > 1) msg += `- Longest streak: ${stats.longestStreak} days\n`;
  if (stats.weightChange !== null) {
    const direction = stats.weightChange < 0 ? 'down' : 'up';
    const abs = Math.abs(stats.weightChange).toFixed(1);
    msg += `- Weight: ${direction} ${abs} lbs since day 1\n`;
  }

  msg += `\nThis is real progress. Don't let it go to waste.`;
  return msg;
}

function buildDay28Message(user, paymentUrl) {
  const name = user.first_name || 'friend';
  let msg = `${name}, your free trial ends in 2 days.\n\n`;
  msg += `Lock in founding member pricing at $50/month -- that's less than most people spend on supplements that don't work.\n\n`;
  msg += `You keep everything: your data, your streaks, your personalized coaching. No interruption.\n\n`;
  if (paymentUrl) {
    msg += `Subscribe here: ${paymentUrl}`;
  }
  return msg;
}

function buildTrialExpiredMessage(user, paymentUrl) {
  const name = user.first_name || 'friend';
  let msg = `${name}, your 30-day free trial has ended.\n\n`;
  msg += `Your coaching is paused, but your data is safe. When you're ready to continue, subscribe and Billy picks up right where you left off.\n\n`;
  if (paymentUrl) {
    msg += `Resume coaching: ${paymentUrl}`;
  }
  return msg;
}

// ──────────────────────────────────────────────
// MAIN TICK — call this from scheduler.js tick
// ──────────────────────────────────────────────

/**
 * Run trial conversion checks. Call once per tick from scheduler.js.
 * Only runs at 10:00 AM Pacific to avoid spamming users at random times.
 *
 * @param {Function} sendFn - telegram send function
 * @param {Function} replyKeyboardSendFn - telegram reply keyboard send function
 */
async function trialConversionTick(sendFn, replyKeyboardSendFn) {
  try {
    // Gate: only fire if payment flow is enabled
    const enabled = await trial.isPaymentFlowEnabled();
    if (!enabled) return;

    // Gate: only run at 10:00 AM Pacific (within 2-minute window)
    const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
    const hour = now.getHours();
    const minute = now.getMinutes();
    if (hour !== 10 || minute >= 2) return;

    // Get all users with a trial_end_date, not premium, not paused
    const result = await db.query(
      `SELECT id, telegram_id, first_name, trial_end_date, channel
       FROM coach_users
       WHERE trial_end_date IS NOT NULL
         AND is_premium IS NOT TRUE
         AND paused IS NOT TRUE
         AND onboarding_completed_at IS NOT NULL`
    );

    for (const user of result.rows) {
      const endDate = new Date(user.trial_end_date);
      const msRemaining = endDate.getTime() - new Date().getTime();
      const daysRemaining = Math.ceil(msRemaining / (1000 * 60 * 60 * 24));
      const destination = user.channel === 'sms' ? user.phone_number : user.telegram_id;
      if (!destination) continue;

      try {
        // Day 25: 5-days-left warning with stats
        if (daysRemaining === 5) {
          const msgType = 'trial_day25';
          if (await wasTrialMessageSent(user.id, msgType)) continue;

          const stats = await gatherTrialStats(user.id);
          const text = regexPass(buildDay25Message(user, stats));
          await sendFn(destination, text);
          await markTrialMessageSent(user.id, msgType);
          console.log(`[TrialScheduler] Day 25 notice sent to ${user.first_name} (id=${user.id})`);
        }

        // Day 28: 2-days-left with payment link
        if (daysRemaining === 2) {
          const msgType = 'trial_day28';
          if (await wasTrialMessageSent(user.id, msgType)) continue;

          const paymentUrl = await trial.generatePaymentLink(user.telegram_id);
          const text = regexPass(buildDay28Message(user, paymentUrl));
          await sendFn(destination, text);
          await markTrialMessageSent(user.id, msgType);
          console.log(`[TrialScheduler] Day 28 notice sent to ${user.first_name} (id=${user.id})`);
        }

        // Day 31 (1 day past expiry): pause + final message
        if (daysRemaining <= -1) {
          const msgType = 'trial_expired';
          if (await wasTrialMessageSent(user.id, msgType)) continue;

          const wasPaused = await trial.checkTrialExpiry(user.id);
          if (wasPaused) {
            const paymentUrl = await trial.generatePaymentLink(user.telegram_id);
            const text = regexPass(buildTrialExpiredMessage(user, paymentUrl));
            await sendFn(destination, text);
            await markTrialMessageSent(user.id, msgType);
            console.log(`[TrialScheduler] Trial expired — paused ${user.first_name} (id=${user.id})`);
          }
        }
      } catch (userErr) {
        console.error(`[TrialScheduler] Error processing user ${user.id}:`, userErr.message);
      }
    }
  } catch (err) {
    console.error('[TrialScheduler] Tick error:', err.message);
  }
}

module.exports = { trialConversionTick };
