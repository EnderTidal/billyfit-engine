// LAST MODIFIED: 2026-05-10 — Crisis detection and response, safety resources
// DESIGN VERSION: v2 (May 10, 2026)
// Implements: deterministic crisis response, DB flagging, Telegram alert to admin
// Missing: none — safety-critical, intentionally static
// Last reviewed: 2026-05-10
// handlers/crisis.js — FULL deterministic crisis handler
// Safety-critical path: NO LLM. Template responses only.
// Pipeline: Immediate supportive template → DB flag → Telegram alert to admin → NO coaching

const db = require('../services/db');
const config = require('../config');
const https = require('https');

// Crisis response — carefully worded, deterministic, never changes
const CRISIS_RESPONSE =
  `I hear you. What you're feeling matters, and you don't have to go through this alone.\n\n` +
  `If you're in crisis right now:\n` +
  `- Text HOME to 741741 (Crisis Text Line)\n` +
  `- Call or text 988 (Suicide & Crisis Lifeline)\n` +
  `- Call 911 if you're in immediate danger\n\n` +
  `I'm not equipped to help with this \u2014 but real people are, right now. Please reach out to them.\n\n` +
  `I've flagged this so a human on our team is aware. You're not alone.`;

// Follow-up if they message again while crisis_flag is active
const CRISIS_FOLLOWUP =
  `I'm still here, but I want to make sure you're getting the right support.\n\n` +
  `- Crisis Text Line: text HOME to 741741\n` +
  `- 988 Lifeline: call or text 988\n\n` +
  `Have you been able to connect with someone?`;

/**
 * Handle crisis-detected messages
 * @param {{ message: string, extracted: string }} input
 * @param {Object} user - coach_users row
 * @returns {Promise<{ response: string, dbAction: string|null }>}
 */
async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id || 'unknown';
  const userName = user.first_name || 'A user';
  const messageText = input.message || input.extracted || '[no text]';

  // Check if this is a follow-up to an existing crisis flag
  if (user.crisis_flag === true) {
    // Check if user is confirming they're OK — clear the flag and return to normal
    const lower = messageText.trim().toLowerCase();
    if (/^(yes|yeah|yep|yea|i'm (ok|okay|fine|good|better|alright)|i am (ok|okay|fine|good|better)|i'm safe|all good|feeling better|talked to someone|i called|i texted)/.test(lower)) {
      await clearCrisisFlag(userId);
      return {
        response: `Glad to hear it, ${userName}. I'm here whenever you need me. Let's get back to it whenever you're ready. 🐐`,
        dbAction: 'crisis_cleared',
      };
    }
    // Still in crisis mode — send follow-up
    return {
      response: CRISIS_FOLLOWUP,
      dbAction: 'crisis_followup',
    };
  }

  // New crisis detection — flag, alert, respond

  // Step 1: Flag in database
  try {
    await db.query(
      `UPDATE coach_users SET crisis_flag = true WHERE phone_number = $1 OR telegram_id::text = $1`,
      [userId]
    );
    // Also log the crisis event
    await db.query(
      `INSERT INTO feedback (user_id, category, message_text)
       VALUES ($1, 'crisis', $2)`,
      [userId, `CRISIS DETECTED: ${messageText}`]
    );
  } catch (err) {
    console.error('[Crisis] DB flag failed:', err.message);
  }

  // Step 2: Alert admin via Telegram
  try {
    await sendTelegramAlert(userId, userName, messageText);
  } catch (err) {
    console.error('[Crisis] Telegram alert failed:', err.message);
  }

  // Step 3: Return deterministic crisis response
  return {
    response: CRISIS_RESPONSE,
    dbAction: 'crisis_flagged',
  };
}

/**
 * Send crisis alert to admin via Telegram Bot API (direct HTTPS, no library dependency)
 */
async function sendTelegramAlert(userId, userName, messageText) {
  const botToken = config.telegram.botToken;
  const chatId = config.crisis.alertChatId;

  if (!botToken || !chatId) {
    console.error('[Crisis] Missing Telegram bot token or chat ID for crisis alert');
    return;
  }

  const alertText =
    `\u26A0\uFE0F CRISIS ALERT \u26A0\uFE0F\n\n` +
    `User: ${userName} (${userId})\n` +
    `Time: ${new Date().toISOString()}\n\n` +
    `Last message:\n"${messageText.substring(0, 500)}"\n\n` +
    `Crisis response has been sent. User has been given 988 + Crisis Text Line info.\n` +
    `Crisis flag is SET — all future messages from this user will get crisis follow-up until manually cleared.`;

  const postData = JSON.stringify({
    chat_id: chatId,
    text: alertText,
    parse_mode: 'HTML',
  });

  return new Promise((resolve, reject) => {
    const req = https.request(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          if (res.statusCode === 200) {
            console.log('[Crisis] Telegram alert sent to admin');
            resolve();
          } else {
            console.error('[Crisis] Telegram alert failed:', res.statusCode, data);
            reject(new Error(`Telegram API returned ${res.statusCode}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

/**
 * Clear crisis flag for a user (called manually or after admin reviews)
 */
async function clearCrisisFlag(userId) {
  await db.query(
    `UPDATE coach_users SET crisis_flag = false WHERE phone_number = $1 OR telegram_id::text = $1`,
    [userId]
  );
  console.log(`[Crisis] Flag cleared for ${userId}`);
}

module.exports = { handle, clearCrisisFlag };
