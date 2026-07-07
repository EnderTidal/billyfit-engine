// handlers/pj-score.js — PJ (Process Joy) Score handler
// Handles pj_score_N callback, pj_reason_add/skip, and pending pj_reason text input

const db = require("../services/db");

const PJ_LABELS = {
  1: "Hate it",
  2: "Dragging",
  3: "Fine",
  4: "Good",
  5: "Flow",
};

/**
 * Handle PJ score callback (pj_score_1 through pj_score_5)
 * @param {string} userId - telegram_id as string
 * @param {number} score - 1-5
 * @returns {Promise<{response: string, keyboard?: Array}>}
 */
async function handlePjScore(userId, score) {
  const label = PJ_LABELS[score] || "unknown";

  // Upsert pj_score into today's coach_checkins row
  await db.query(
    `INSERT INTO coach_checkins (telegram_id, checkin_date, pj_score)
     VALUES ($1::bigint, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2)
     ON CONFLICT (telegram_id, checkin_date)
     DO UPDATE SET pj_score = $2`,
    [userId, score]
  );

  console.log("[PJ] Score " + score + " saved for " + userId);

  return {
    response: "What made it a " + score + " (" + label + ")?",
    dbAction: null,
    keyboard: [
      [
        { text: "Add a note", callback_data: "pj_reason_add" },
        { text: "Skip for today", callback_data: "pj_reason_skip" },
      ],
    ],
  };
}

/**
 * Handle pj_reason_add — sets pending handler so next text message saves as reason
 * @param {string} userId
 * @returns {Promise<{response: string}>}
 */
async function handlePjReasonAdd(userId) {
  await db.setPendingHandler(userId, "pj_reason", null);
  return { response: "Go ahead. Text or voice, whatever comes to mind.", dbAction: null };
}

/**
 * Handle pj_reason_skip
 * @param {string} userId
 * @returns {Promise<{response: string}>}
 */
async function handlePjReasonSkip(userId) {
  await db.clearPendingHandler(userId);
  return { response: "No worries. \uD83D\uDC10", dbAction: null };
}

/**
 * Handle incoming text when pending_handler = pj_reason
 * @param {Object} input - { message, extracted }
 * @param {Object} user
 * @returns {Promise<{response: string}>}
 */
async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id?.toString();
  const reason = input.message || input.extracted || "";

  await db.query(
    `UPDATE coach_checkins SET pj_reason = $1
     WHERE telegram_id = $2::bigint
     AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`,
    [reason, user.telegram_id]
  );

  await db.clearPendingHandler(userId);
  console.log("[PJ] Reason saved for " + userId);

  return { response: "Got it. Thanks for sharing. \uD83D\uDC10", dbAction: null };
}

module.exports = { handlePjScore, handlePjReasonAdd, handlePjReasonSkip, handle };
