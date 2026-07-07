// LAST MODIFIED: 2026-05-07 — Conversation history logger
// services/conversation-logger.js — Universal Conversation Logging Pipe
// Every inbound and outbound message flows through here.
//
// PATCH 1 — Created 2026-05-06
// Wire-in: require this module in server.js/orchestrator.js,
//          call logInbound() on every incoming message,
//          call logOutbound() on every outgoing response.

const { query } = require('./db');

/**
 * Log an inbound user message to conversation_history.
 *
 * @param {string} userId   — phone_number or telegram_id (text)
 * @param {string} messageText — raw message text
 * @param {object} [metadata] — optional enrichment
 * @param {string} [metadata.intent]     — classified intent (food_log, coaching, etc.)
 * @param {string} [metadata.channel]    — 'telegram' | 'sms' | 'web'
 * @param {string} [metadata.mediaType]  — 'text' | 'photo' | 'voice' | 'callback'
 * @param {string} [metadata.extracted]  — extracted data string from intent parser
 * @returns {Promise<object>} inserted row
 */
async function logInbound(userId, messageText, metadata = {}) {
  if (!userId || messageText == null) {
    console.warn('[ConvLogger] logInbound called with missing userId or messageText, skipping');
    return null;
  }

  const text = String(messageText).substring(0, 10000); // safety cap

  try {
    const result = await query(
      `INSERT INTO conversation_history (user_id, role, message, timestamp)
       VALUES ($1, $2, $3, NOW())
       RETURNING id, user_id, role, timestamp`,
      [String(userId), 'user', text]
    );
    return result.rows[0];
  } catch (err) {
    // Log but don't throw — logging should never break the main flow
    console.error('[ConvLogger] logInbound failed:', err.message);
    return null;
  }
}

/**
 * Log an outbound assistant response to conversation_history.
 *
 * @param {string} userId       — phone_number or telegram_id (text)
 * @param {string} responseText — the response Billy sent
 * @param {object} [metadata]   — optional enrichment
 * @param {string} [metadata.handler]    — which handler produced this (food, coaching, etc.)
 * @param {string} [metadata.intent]     — classified intent
 * @param {string} [metadata.dbAction]   — DB operation performed (INSERT food_log, etc.)
 * @param {boolean}[metadata.isCoaching] — was this a coaching response?
 * @returns {Promise<object>} inserted row
 */
async function logOutbound(userId, responseText, metadata = {}) {
  if (!userId || responseText == null) {
    console.warn('[ConvLogger] logOutbound called with missing userId or responseText, skipping');
    return null;
  }

  const text = String(responseText).substring(0, 10000); // safety cap

  try {
    const result = await query(
      `INSERT INTO conversation_history (user_id, role, message, timestamp)
       VALUES ($1, $2, $3, NOW())
       RETURNING id, user_id, role, timestamp`,
      [String(userId), 'assistant', text]
    );
    return result.rows[0];
  } catch (err) {
    console.error('[ConvLogger] logOutbound failed:', err.message);
    return null;
  }
}

module.exports = { logInbound, logOutbound };
