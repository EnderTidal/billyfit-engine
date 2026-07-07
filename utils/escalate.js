// utils/escalate.js — Escalation logging and notification
//
// Logs to escalation_log and alerts admin via Telegram.
// Used by: coaching-v2.js, server.js (FAQ fallthrough)

const db = require('../services/db');

/**
 * Log an escalation and notify admin via Telegram
 * @param {string} userId - user identifier
 * @param {string} name - user's first name
 * @param {string} message - user's original message
 * @param {string} billyResponse - Billy's response (or error description)
 */
async function escalate(userId, name, message, billyResponse) {
  try {
    await db.query(
      `INSERT INTO escalation_log (user_id, user_name, user_message, billy_response, status)
       VALUES ($1, $2, $3, $4, 'open')`,
      [userId, name, message, billyResponse]
    );
  } catch (err) {
    console.error('[Escalation] DB insert failed:', err.message);
  }

  const alertText = '\u26A0\uFE0F ESCALATION\n\nUser: ' + name + ' (' + userId + ')\nAsked: "' + message.substring(0, 200) + '"\nBilly: "' + (billyResponse || '').substring(0, 150) + '"\n\nBilly couldn\'t handle this. Check escalations.';
  try {
    const https2 = require('https');
    const botToken = process.env.ALERT_BOT_TOKEN || process.env.BILLY_BOT_TOKEN;
    const chatId = process.env.FEEDBACK_ALERT_CHAT_ID || process.env.CRISIS_ALERT_CHAT_ID;
    if (!botToken || !chatId) return;
    const pingData2 = JSON.stringify({ chat_id: chatId, text: alertText });
    const req2 = https2.request({
      hostname: 'api.telegram.org',
      path: '/bot' + botToken + '/sendMessage',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(pingData2) }
    }, () => {});
    req2.write(pingData2);
    req2.end();
  } catch (err) {
    console.error('[Escalation] Alert failed:', err.message);
  }
}

module.exports = { escalate };
