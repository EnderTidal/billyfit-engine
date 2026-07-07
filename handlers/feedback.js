// LAST MODIFIED: 2026-05-10 — Ticket system (BF-XXX), resolve with XP, community language
// DESIGN VERSION: v3 (May 10, 2026)
// Implements: feedback tickets, category selection, Telegram alerts, resolution notifications
// Missing: none — current
// Last reviewed: 2026-05-10
// handlers/feedback.js — Feedback ticket system with category selection (deterministic, no LLM)
const db = require('../services/db');
const https = require('https');

const BILLY_BOT_TOKEN = process.env.BILLY_BOT_TOKEN;
const ADMIN_TELEGRAM_ID = process.env.TELEGRAM_ADMIN_CHAT_ID;
const ALERT_CHAT_ID = process.env.FEEDBACK_ALERT_CHAT_ID;

const CATEGORY_PROMPTS = {
  positive: "That's great to hear! What's working well for you? The more specific the better.",
  bug: "Sorry about that! What happened? Describe the bug and feel free to send a screenshot.",
  feature: "Love hearing ideas! What feature would make Billy better for you?",
  other: "Go ahead — what's on your mind?",
};

const CATEGORY_TOPICS = {
  bug: 3075,
  feature: 3079,
  positive: 3080,
  other: 3080,
};

// --- Ticket ID generation ---
async function generateTicketId() {
  const result = await db.query(
    "SELECT ticket_id FROM feedback WHERE ticket_id IS NOT NULL ORDER BY id DESC LIMIT 1"
  );
  if (result.rows.length === 0) return 'BF-001';
  const last = result.rows[0].ticket_id; // e.g. BF-054
  const num = parseInt(last.replace('BF-', ''), 10) + 1;
  return 'BF-' + String(num).padStart(3, '0');
}

// --- Send Telegram message helper ---
function sendTelegram(chatId, text, options = {}) {
  return new Promise((resolve, reject) => {
    const payload = { chat_id: chatId, text, parse_mode: 'HTML' };
    if (options.topicId) payload.message_thread_id = options.topicId;
    const data = JSON.stringify(payload);
    const req = https.request({
      hostname: 'api.telegram.org',
      path: '/bot' + BILLY_BOT_TOKEN + '/sendMessage',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve(body));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

// --- Resolve a ticket ---
async function resolveTicket(ticketId, resolutionMessage, xpAmount = 10) {
  // 1. Update feedback row
  const updateResult = await db.query(
    `UPDATE feedback
     SET status = 'resolved', resolved_at = NOW(), resolution_message = $1, xp_awarded = $2
     WHERE ticket_id = $3 AND status = 'open'
     RETURNING user_id, message_text, category`,
    [resolutionMessage, xpAmount, ticketId.toUpperCase()]
  );

  if (updateResult.rows.length === 0) {
    return { success: false, error: 'Ticket not found or already resolved' };
  }

  const { user_id, message_text, category } = updateResult.rows[0];

  // 2. Award XP to user
  await db.query(
    `UPDATE coach_users SET xp = COALESCE(xp, 0) + $1 WHERE telegram_id::text = $2 OR phone_number = $2`,
    [xpAmount, user_id]
  );

  // 3. Send resolution message to the user via Telegram
  const userMsg = '\u{1F3AB} Ticket ' + ticketId.toUpperCase() + ' resolved!\n\n<b>Your feedback:</b> "' + message_text.substring(0, 200) + '"\n<b>What we did:</b> ' + resolutionMessage + '\n\n+' + xpAmount + ' XP \u{1F410}';

  try {
    await sendTelegram(user_id, userMsg);
  } catch (err) {
    console.error('[Feedback] Resolution notification failed:', err.message);
  }

  return { success: true, ticketId: ticketId.toUpperCase(), user_id, xpAmount };
}

// --- List open tickets ---
async function listOpenTickets() {
  const result = await db.query(
    `SELECT ticket_id, category, user_id, message_text, created_at
     FROM feedback WHERE status = 'open' AND ticket_id IS NOT NULL
     ORDER BY created_at DESC`
  );
  return result.rows;
}

// --- Get ticket details ---
async function getTicketDetails(ticketId) {
  const result = await db.query(
    `SELECT ticket_id, category, user_id, message_text, status, created_at, resolved_at, resolution_message, xp_awarded
     FROM feedback WHERE ticket_id = $1`,
    [ticketId.toUpperCase()]
  );
  return result.rows[0] || null;
}

// --- Admin command handler (admin group) ---
async function handleAdminCommand(input, user) {
  const telegramId = String(user.telegram_id || '');
  if (telegramId !== ADMIN_TELEGRAM_ID) return null; // Not admin

  const message = (input.extracted || input.message || '').trim();

  // "tickets" or "open tickets"
  if (/^(open\s+)?tickets$/i.test(message)) {
    const tickets = await listOpenTickets();
    if (tickets.length === 0) {
      return { response: '\u{2705} No open tickets!', dbAction: null };
    }
    let text = '\u{1F3AB} <b>Open Tickets (' + tickets.length + ')</b>\n\n';
    for (const t of tickets) {
      const shortMsg = t.message_text.substring(0, 60).replace(/\n/g, ' ');
      text += '<b>' + t.ticket_id + '</b> [' + t.category + '] ' + shortMsg + '...\n';
    }
    return { response: text, dbAction: null, parse_mode: 'HTML' };
  }

  // "resolve BF-XXX: message"
  const resolveMatch = message.match(/^resolve\s+(BF-\d{3,})\s*[:]\s*(.+)$/i);
  if (resolveMatch) {
    const ticketId = resolveMatch[1].toUpperCase();
    const resMsg = resolveMatch[2].trim();
    const result = await resolveTicket(ticketId, resMsg);
    if (result.success) {
      return { response: '\u{2705} ' + ticketId + ' resolved. User notified. +' + result.xpAmount + ' XP awarded.', dbAction: null };
    } else {
      return { response: '\u{274C} ' + result.error, dbAction: null };
    }
  }

  // "ticket BF-XXX"
  const detailMatch = message.match(/^ticket\s+(BF-\d{3,})$/i);
  if (detailMatch) {
    const ticket = await getTicketDetails(detailMatch[1]);
    if (!ticket) return { response: '\u{274C} Ticket not found.', dbAction: null };
    let text = '\u{1F3AB} <b>' + ticket.ticket_id + '</b> [' + ticket.category + ']\n';
    text += '<b>Status:</b> ' + ticket.status + '\n';
    text += '<b>From:</b> ' + ticket.user_id + '\n';
    text += '<b>Created:</b> ' + new Date(ticket.created_at).toLocaleDateString() + '\n';
    text += '<b>Message:</b> "' + ticket.message_text.substring(0, 300) + '"\n';
    if (ticket.status === 'resolved') {
      text += '<b>Resolved:</b> ' + new Date(ticket.resolved_at).toLocaleDateString() + '\n';
      text += '<b>Resolution:</b> ' + ticket.resolution_message + '\n';
      text += '<b>XP Awarded:</b> ' + ticket.xp_awarded;
    }
    return { response: text, dbAction: null, parse_mode: 'HTML' };
  }

  return null; // Not an admin command
}

// --- Main handler ---
async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id;
  const message = (input.extracted || input.message || '').trim();
  const name = user.first_name || 'friend';

  // Check admin commands first
  const adminResult = await handleAdminCommand(input, user);
  if (adminResult) return adminResult;

  // Button tap — show category buttons
  if (message === 'feedback_prompt') {
    await db.clearPendingHandler(userId);
    return {
      response: 'What kind of feedback?',
      dbAction: null,
      keyboard: [
        [
          { text: '\uD83D\uDC4D Positive', callback_data: 'feedback_cat_positive' },
          { text: '\uD83D\uDC1B Bug', callback_data: 'feedback_cat_bug' },
        ],
        [
          { text: '\uD83D\uDCA1 Feature', callback_data: 'feedback_cat_feature' },
          { text: '\uD83D\uDCAC Other', callback_data: 'feedback_cat_other' },
        ],
      ],
    };
  }

  // Category selected
  if (/^feedback_cat_/.test(message)) {
    const category = message.replace('feedback_cat_', '');
    await db.setPendingHandler(userId, 'feedback', JSON.stringify({ category }));
    return {
      response: CATEGORY_PROMPTS[category] || CATEGORY_PROMPTS.other,
      dbAction: null,
    };
  }

  // User submitted feedback text (pending_handler === 'feedback')
  if (user.pending_handler === 'feedback') {
    try {
      let category = 'other';
      try {
        const data = JSON.parse(user.pending_handler_data || '{}');
        category = data.category || 'other';
      } catch (e) {}

      // Generate ticket ID
      const ticketId = await generateTicketId();

      await db.query(
        `INSERT INTO feedback (user_id, category, message_text, created_at, status, ticket_id)
         VALUES ($1, $2, $3, NOW(), 'open', $4)`,
        [userId, category, message, ticketId]
      );

      await db.clearPendingHandler(userId);

      // Ping Alert channel with ticket ID
      try {
        const alert = '\u{1F3AB} TICKET ' + ticketId + ' [' + category.toUpperCase() + '] from ' + name + ' (' + userId + '):\n\n"' + message.substring(0, 500) + '"';
        const topicId = CATEGORY_TOPICS[category] || CATEGORY_TOPICS.other;
        await sendTelegram(ALERT_CHAT_ID, alert, { topicId });
      } catch (pingErr) {
        console.error('[Feedback] Alert ping failed:', pingErr.message);
      }

      return {
        response: 'Thanks for the feedback! Tracked as ticket ' + ticketId + '. Every report helps our community level up — the team reads every one. \u{1F410}\n\nYou\'ll get notified when it\'s resolved.',
        dbAction: 'feedback_submitted',
      };
    } catch (err) {
      console.error('[Feedback] Save failed:', err.message);
      await db.clearPendingHandler(userId);
      return {
        response: 'Something went wrong saving that. Try again. \uD83D\uDC10',
        dbAction: null,
      };
    }
  }

  // Fallback
  return {
    response: 'What kind of feedback?',
    dbAction: null,
    keyboard: [
      [
        { text: '\uD83D\uDC4D Positive', callback_data: 'feedback_cat_positive' },
        { text: '\uD83D\uDC1B Bug', callback_data: 'feedback_cat_bug' },
      ],
      [
        { text: '\uD83D\uDCA1 Feature', callback_data: 'feedback_cat_feature' },
        { text: '\uD83D\uDCAC Other', callback_data: 'feedback_cat_other' },
      ],
    ],
  };
}

module.exports = { handle, resolveTicket, listOpenTickets, getTicketDetails, handleAdminCommand };
