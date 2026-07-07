// LAST MODIFIED: 2026-05-07 — BB1 midday nudge
// patches/bb1-midday-nudge.js — BB1 Midday Nudge (1pm Pacific)
// Sends each active user their ONE next action via BB1 logic.
// Zero LLM cost — deterministic messages. Optional Haiku wrapper (disabled by default).
//
// ════════════════════════════════════════════════════════════
// WIRING INSTRUCTIONS for scheduler.js:
// ════════════════════════════════════════════════════════════
//
// 1. Add this require at the top of scheduler.js (near other requires):
//
//      const { runMiddayNudge } = require('./patches/bb1-midday-nudge');
//
// 2. Inside the tick() function, AFTER the main user loop ends (after the
//    closing `}` of `for (const user of users)`), add this block:
//
//      // ═══════════════════════════════════════
//      // BB1 MIDDAY NUDGE (1:00 PM Pacific)
//      // ═══════════════════════════════════════
//      if (isTimeWindow('13:00', 0, 2)) {
//        try {
//          await runMiddayNudge(telegramSend, telegramReplyKeyboardSend);
//        } catch (err) {
//          console.error('[Scheduler] BB1 midday nudge error:', err.message);
//        }
//      }
//
// 3. That's it. No restart needed until you're ready to deploy.
// ════════════════════════════════════════════════════════════

const db = require('../services/db');
const { getNextAction } = require('../services/bb1');
const { PERSISTENT_KEYBOARD } = require('../handlers/onboarding');
const { regexPass } = require('../utils/voice-filter');

/**
 * Run the BB1 midday nudge for all active, non-paused users.
 * Sends one Telegram message per user with their next action.
 *
 * @param {Function} telegramSend - (chatId, text) => Promise
 * @param {Function} telegramReplyKeyboardSend - (chatId, text, keyboard) => Promise
 */
async function runMiddayNudge(telegramSend, telegramReplyKeyboardSend) {
  // Check dedup: only run once per day
  const dedupCheck = await db.queryOne(
    "SELECT 1 FROM scheduled_messages WHERE user_id = 'system' AND message_type = 'bb1_midday' AND sent_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date"
  );
  if (dedupCheck) {
    return; // Already ran today
  }

  const result = await db.query(
    `SELECT * FROM coach_users
     WHERE onboarding_completed_at IS NOT NULL
       AND channel = 'telegram'
       AND telegram_id IS NOT NULL
       AND (paused IS NULL OR paused = false)
       AND (blocked IS NULL OR blocked = false)
       AND (crisis_flag IS NULL OR crisis_flag = false)`
  );

  const users = result.rows;
  let sentCount = 0;

  for (const user of users) {
    const userId = user.telegram_id?.toString();
    if (!userId) continue;

    // Per-user dedup
    const userDedup = await db.queryOne(
      "SELECT 1 FROM scheduled_messages WHERE user_id = $1 AND message_type = 'bb1_midday' AND sent_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
      [userId]
    );
    if (userDedup) continue;

    try {
      const nextAction = await getNextAction(userId);

      // Skip if they've already completed everything
      if (nextAction.pillar === 'complete') {
        await db.query(
          "INSERT INTO scheduled_messages (user_id, message_type, sent_date) VALUES ($1, 'bb1_midday', (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date) ON CONFLICT DO NOTHING",
          [userId]
        );
        continue;
      }

      // Format: deterministic, zero LLM cost
      var name = user.first_name || 'friend';
      var msg = 'Hey ' + name + '. Your next move: ' + nextAction.action;
      if (nextAction.context) {
        msg += '\n\n' + nextAction.context;
      }
      msg += ' \uD83D\uDC10'; // goat emoji

      msg = regexPass(msg);

      // Send with persistent keyboard
      if (telegramReplyKeyboardSend) {
        await telegramReplyKeyboardSend(user.telegram_id, msg, PERSISTENT_KEYBOARD);
      } else {
        await telegramSend(user.telegram_id, msg);
      }

      // Mark sent
      await db.query(
        "INSERT INTO scheduled_messages (user_id, message_type, sent_date) VALUES ($1, 'bb1_midday', (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date) ON CONFLICT DO NOTHING",
        [userId]
      );

      sentCount++;
      console.log('[BB1 Midday] Sent to ' + name + ' (' + userId + '): ' + nextAction.action);
    } catch (err) {
      console.error('[BB1 Midday] Failed for ' + userId + ':', err.message);
    }
  }

  // System-level dedup mark
  await db.query(
    "INSERT INTO scheduled_messages (user_id, message_type, sent_date) VALUES ('system', 'bb1_midday', (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date) ON CONFLICT DO NOTHING"
  );

  console.log('[BB1 Midday] Nudge complete. Sent to ' + sentCount + ' users.');
}

module.exports = { runMiddayNudge };
