// LAST MODIFIED: 2026-04-22 — Twilio SMS client (legacy)
// services/twilio.js — Twilio client initialization, send helpers
const twilio = require('twilio');
const config = require('../config');

const client = twilio(config.twilio.accountSid, config.twilio.authToken);

/**
 * Send an SMS message
 * @param {string} to - Phone number in E.164 format
 * @param {string} body - Message text
 */
async function sendSMS(to, body) {
  return client.messages.create({
    body,
    from: config.twilio.phoneNumber,
    to,
  });
}

/**
 * Send an MMS with media
 * @param {string} to - Phone number in E.164 format
 * @param {string} body - Message text
 * @param {string} mediaUrl - URL to media attachment
 */
async function sendMMS(to, body, mediaUrl) {
  return client.messages.create({
    body,
    from: config.twilio.phoneNumber,
    to,
    mediaUrl: [mediaUrl],
  });
}

/**
 * Validate that an incoming request is from Twilio
 */
function validateRequest(req, url) {
  const signature = req.headers['x-twilio-signature'] || '';
  return twilio.validateRequest(
    config.twilio.authToken,
    signature,
    url,
    req.body
  );
}

module.exports = { client, sendSMS, sendMMS, validateRequest };
