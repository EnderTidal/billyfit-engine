// LAST MODIFIED: 2026-05-08 — Cost cap: 20 Sonnet, 50 Haiku, then template
// patches/coaching-cost-cap.js — Per-user daily cost cap for coaching-v2
// Soft cap: 1-20 msgs = Sonnet, 21-50 = Haiku, 51+ = template
//
// === WIRING INSTRUCTIONS ===
// In handlers/coaching-v2.js, add at the top of the handle() function (after userId is defined):
//
//   const { getModelForUser, TEMPLATE_RESPONSE } = require('../patches/coaching-cost-cap');
//   const { model: coachingModel, capped } = await getModelForUser(userId);
//   if (capped) return { response: TEMPLATE_RESPONSE, dbAction: null };
//
// Then in agentLoop(), change the model line from:
//   model: config.anthropic.sonnetModel,
// to accept a model parameter:
//   async function agentLoop(systemPrompt, messages, maxTokens = 600, model = null) {
//     ...
//     model: model || config.anthropic.sonnetModel,
//
// And in the handle() function where agentLoop is called:
//   const { response, toolCalls } = await agentLoop(
//     BILLY_COACHING_SYSTEM + sessionAddendum,
//     messages,
//     isSessionWrapUp ? 600 : 500,
//     coachingModel   // <-- add this parameter
//   );
//
// That's it. No other changes needed.

const db = require('../services/db');
const config = require('../config');

// Thresholds
const SONNET_LIMIT = 40;    // First 40 COACHING msgs: full Sonnet    // First 20 msgs: full Sonnet
const HARD_CAP = 80;         // After 80 COACHING msgs: template response         // After 50: template response

// Template for hard cap
const TEMPLATE_RESPONSE = "No worries — just log it when you decide. You've still got plenty of room in your targets today. Keep doing your thing. 🐐";

/**
 * Get the appropriate model for a user based on daily coaching message count.
 * Queries conversation_history for today's assistant messages with coaching intent.
 *
 * @param {string} userId - phone_number or telegram_id
 * @returns {Promise<{model: string, capped: boolean, count: number}>}
 */
async function getModelForUser(userId) {
  try {
    const result = await db.query(
      `SELECT COUNT(*) AS cnt
       FROM conversation_history
       WHERE user_id = $1
         AND role = 'assistant'
         AND timestamp >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`,
      [userId]
    );

    const count = parseInt(result.rows[0]?.cnt || '0', 10);

    if (count >= HARD_CAP) {
      console.log(`[Cost-Cap] User ${userId}: ${count} msgs today — HARD CAP (template)`);
      return { model: null, capped: true, count };
    }

    if (count >= SONNET_LIMIT) {
      console.log(`[Cost-Cap] User ${userId}: ${count} msgs today — downgrading to Haiku`);
      return { model: config.anthropic.haikuModel, capped: false, count };
    }

    // Under limit — full Sonnet
    return { model: config.anthropic.sonnetModel, capped: false, count };
  } catch (err) {
    console.error('[Cost-Cap] Query failed, defaulting to Sonnet:', err.message);
    // Fail open — don't block coaching if the query breaks
    return { model: config.anthropic.sonnetModel, capped: false, count: 0 };
  }
}

module.exports = { getModelForUser, TEMPLATE_RESPONSE, SONNET_LIMIT, HARD_CAP };
