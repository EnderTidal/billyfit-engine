// channels/sms.js — Twilio SMS/MMS adapter
const { sendSMS, sendMMS } = require('../services/twilio');

/**
 * Extract message data from a Twilio webhook request
 * @param {Object} req - Express request object
 * @returns {Object} - { from, to, body, numMedia, mediaItems }
 */
function handleIncoming(req) {
  const { From, To, Body, NumMedia } = req.body;
  const numMedia = parseInt(NumMedia || '0', 10);
  const mediaItems = [];

  for (let i = 0; i < numMedia; i++) {
    mediaItems.push({
      url: req.body[`MediaUrl${i}`],
      contentType: req.body[`MediaContentType${i}`],
    });
  }

  return {
    from: From,
    to: To,
    body: (Body || '').trim(),
    numMedia,
    mediaItems,
    channel: 'sms',
    raw: req.body,
  };
}

/**
 * Send a text response via SMS
 * @param {string} to - Phone number
 * @param {string} text - Message body
 */
async function sendMessage(to, text) {
  // Twilio SMS limit is 1600 chars; split if needed
  if (text.length <= 1600) {
    return sendSMS(to, text);
  }
  // Split into chunks at sentence boundaries
  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= 1600) {
      chunks.push(remaining);
      break;
    }
    let splitAt = remaining.lastIndexOf('. ', 1600);
    if (splitAt === -1 || splitAt < 800) splitAt = 1600;
    else splitAt += 1; // include the period
    chunks.push(remaining.substring(0, splitAt));
    remaining = remaining.substring(splitAt).trim();
  }
  for (const chunk of chunks) {
    await sendSMS(to, chunk);
  }
}

/**
 * Send media via MMS
 */
async function sendMedia(to, text, mediaUrl) {
  return sendMMS(to, text, mediaUrl);
}

module.exports = { handleIncoming, sendMessage, sendMedia };
