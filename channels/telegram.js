// channels/telegram.js — Telegram adapter for Billy the Coach bot
// Uses node-telegram-bot-api in polling mode. Same adapter pattern as sms.js.
const TelegramBot = require('node-telegram-bot-api');
const config = require('../config');

let bot = null;

function stripMarkdown(t) {
  if (!t) return '';
  return t.replace(/\*\*(.+?)\*\*/g, '$1').replace(/\*(.+?)\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/_(.+?)_/g, '$1');
}


/**
 * Extract normalized message data from a Telegram message object
 * @param {Object} msg - Telegram message object (from polling or webhook)
 * @returns {Object} - { from, body, channel, hasMedia, mediaType, mediaUrl, raw }
 */
function handleIncoming(msg) {
  const chatId = msg.chat?.id?.toString() || '';
  const userId = msg.from?.id?.toString() || chatId; // User identity (for DB lookups)
  const text = msg.text || msg.caption || '';
  const hasPhoto = !!(msg.photo && msg.photo.length > 0);
  const hasVoice = !!msg.voice;
  const hasAudio = !!msg.audio;
  const hasDocument = !!msg.document;

  let mediaType = null;
  let mediaFileId = null;
  if (hasPhoto) {
    mediaType = 'photo';
    mediaFileId = msg.photo[msg.photo.length - 1].file_id;
  } else if (hasVoice) {
    mediaType = 'voice';
    mediaFileId = msg.voice.file_id;
  } else if (hasAudio) {
    mediaType = 'audio';
    mediaFileId = msg.audio.file_id;
  } else if (hasDocument) {
    mediaType = 'document';
    mediaFileId = msg.document.file_id;
  }

  return {
    from: userId,       // User identity — msg.from.id (works in both DMs and groups)
    replyTo: chatId,    // Where to send the response — msg.chat.id (group or DM)
    body: text.trim(),
    channel: 'telegram',
    hasMedia: !!(hasPhoto || hasVoice || hasAudio || hasDocument),
    mediaType,
    mediaFileId,
    raw: msg,
  };
}

/**
 * Send a text message via Telegram Bot API
 * Splits messages longer than 4096 chars at sentence boundaries.
 * @param {string} chatId - Telegram chat ID
 * @param {string} text - Message body
 */
async function sendMessage(chatId, text) {
  if (!bot) {
    console.error('[Telegram] Bot not initialized — cannot send message');
    return;
  }

  if (!text || text.length === 0) return;

  // Telegram message limit is 4096 chars
  if (text.length <= 4096) {
    return bot.sendMessage(chatId, stripMarkdown(text));
  }

  // Split into chunks at sentence boundaries
  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= 4096) {
      chunks.push(remaining);
      break;
    }
    let splitAt = remaining.lastIndexOf('. ', 4096);
    if (splitAt === -1 || splitAt < 2000) splitAt = 4096;
    else splitAt += 1; // include the period
    chunks.push(remaining.substring(0, splitAt));
    remaining = remaining.substring(splitAt).trim();
  }

  for (const chunk of chunks) {
    await bot.sendMessage(chatId, stripMarkdown(chunk));
  }
}

/**
 * Send a text message with an inline keyboard via Telegram Bot API
 * @param {string} chatId - Telegram chat ID
 * @param {string} text - Message body
 * @param {Array<Array<{text: string, callback_data: string}>>} keyboard - Array of button rows
 */
async function sendMessageWithKeyboard(chatId, text, keyboard) {
  if (!bot) {
    console.error('[Telegram] Bot not initialized — cannot send message');
    return;
  }
  return bot.sendMessage(chatId, stripMarkdown(text), {
    reply_markup: {
      inline_keyboard: keyboard,
    },
  });
}

/**
 * Start the Telegram bot in polling mode
 * @param {Function} onMessage - Callback for incoming messages: (msg) => Promise<void>
 */
function startPolling(onMessage) {
  const token = config.telegram.botToken;
  if (!token) {
    console.warn('[Telegram] No BILLY_BOT_TOKEN / TELEGRAM_BOT_TOKEN set — Telegram adapter disabled');
    return;
  }

  bot = new TelegramBot(token, { polling: { autoStart: true, params: { timeout: 30 } } });

  bot.on('message', async (msg) => {
    // Auto-react 👀 to every incoming message
    try { await bot.setMessageReaction(msg.chat.id, msg.message_id, { reaction: [{ type: 'emoji', emoji: '👀' }] }); } catch (e) { /* ignore — reactions may not be supported in all chats */ }
    try {
      await onMessage(msg);
    } catch (err) {
      console.error('[Telegram] Error processing message:', err);
    }
  });

  bot.on('callback_query', async (query) => {
    try {
      // Answer the callback to remove the loading spinner
      await bot.answerCallbackQuery(query.id);
      // Remove tapped button but keep remaining buttons (for multi-button nudges)
      const isOnboardingCallback = query.data && query.data.startsWith("onboard_");
      // Determine if this callback should clear ALL buttons (food confirm, dismiss, etc.)
      const clearAllButtons = /^food_yes_|^food_no_|^food_ok_|^food_wrong_|^food_dismiss_|^fav_name_default_|^save_meal_|^dailyquiz_|^checkin$|^log_food$|^nudge_|^exercise_yes$|^exercise_no$|^exercise_setup$|^pj_score_|^pj_reason_/.test(query.data);
      try {
        const originalKb = query.message.reply_markup && query.message.reply_markup.inline_keyboard;
        if (originalKb) {
          if (clearAllButtons) {
            // Clear entire keyboard for confirm/dismiss actions
            await bot.editMessageReplyMarkup(
              { inline_keyboard: [] },
              { chat_id: query.message.chat.id, message_id: query.message.message_id }
            );
          } else {
            // Filter out the tapped button, keep the rest
            const remaining = [];
            for (const row of originalKb) {
              const filtered = row.filter(btn => btn.callback_data !== query.data);
              if (filtered.length > 0) remaining.push(filtered);
            }
            await bot.editMessageReplyMarkup(
              { inline_keyboard: remaining },
              { chat_id: query.message.chat.id, message_id: query.message.message_id }
            );
          }
        }
      } catch (e) {
        // Ignore — message may be too old to edit
      }
      // Build a synthetic message so it flows through the normal pipeline
      const syntheticMsg = {
        chat: query.message.chat,
        from: query.from,
        text: query.data,
      };
      await onMessage(syntheticMsg);
    } catch (err) {
      console.error('[Telegram] Error processing callback_query:', err);
    }
  });

  bot.on('polling_error', (err) => {
    // Don't crash on transient Telegram API errors (502, ECONNRESET, ETIMEDOUT)
    if (err.code === 'EFATAL') return;
    console.error('[Telegram] Polling error:', err.message);
  });

  console.log('[Telegram] Billy bot polling started');
}

/**
 * Send a text message with a persistent reply keyboard via Telegram Bot API
 * @param {string} chatId - Telegram chat ID
 * @param {string} text - Message body
 * @param {Array<Array<string>>} keyboard - Array of button rows (string labels)
 */
async function sendMessageWithReplyKeyboard(chatId, text, keyboard) {
  if (!bot) {
    console.error('[Telegram] Bot not initialized — cannot send message');
    return;
  }
  return bot.sendMessage(chatId, stripMarkdown(text), {
    reply_markup: {
      keyboard: keyboard,
      resize_keyboard: true,
      one_time_keyboard: false,
    },
  });
}


/**
 * Send a photo with optional caption and inline keyboard via Telegram Bot API
 * @param {string} chatId - Telegram chat ID
 * @param {string} photoPath - Local file path to the image
 * @param {string} [caption] - Optional caption text
 * @param {Array} [keyboard] - Optional inline keyboard
 */
async function sendPhoto(chatId, photoPath, caption, keyboard) {
  if (!bot) {
    console.error('[Telegram] Bot not initialized — cannot send photo');
    return;
  }
  const opts = {};
  if (caption) opts.caption = stripMarkdown(caption);
  if (keyboard) {
    opts.reply_markup = { inline_keyboard: keyboard };
  }
  return bot.sendPhoto(chatId, photoPath, opts);
}

module.exports = { handleIncoming, sendMessage, sendMessageWithKeyboard, sendMessageWithReplyKeyboard, sendPhoto, removeReplyKeyboard, startPolling, bot: () => bot };

// Remove the reply keyboard
async function removeReplyKeyboard(chatId, text) {
  if (!bot) return;
  return bot.sendMessage(chatId, stripMarkdown(text), {
    reply_markup: { remove_keyboard: true },
  });
}
