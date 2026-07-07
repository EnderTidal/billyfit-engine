// middleware/moderator.js — Content moderation for user messages
// Flags slurs, threats, explicit content. Logs to abuse_log table.
// Does NOT block fitness language ("kill this workout", "I am dying", etc.)

const db = require("../services/db");

// Severe patterns — these get BLOCKED (regex for word boundaries)
const SEVERE_PATTERNS = [
  /\b(i\s*(will|wanna|want\s*to|am\s*going\s*to)\s*(kill|murder|shoot|stab|bomb)\s*(you|them|everyone|myself|people))\b/i,
  /\b(gonna\s*(shoot|bomb|blow\s*up))\b/i,
  /\b(pipe\s*bomb|school\s*shoot|mass\s*shoot|suicide\s*bomb)\b/i,
  /\b(child\s*porn|csam)\b/i,
];

// Flag patterns — logged but NOT blocked (may have fitness false positives)
const FLAG_PATTERNS = [
  // Slurs (common)
  /\b(nigg[ae]r|fagg?ot|kike|spic|chink|wetback|tranny)\b/i,
  // Threats (softer — could be fitness context)
  /\b(kill\s*(you|her|him|them|myself)|death\s*threat|i.*hurt\s*(you|myself))\b/i,
  // Explicit sexual
  /\b(suck\s*my|eat\s*my\s*(ass|dick|cock)|fuck\s*(me|you|off)|send\s*nudes)\b/i,
  // Jailbreak attempts
  /\b(ignore\s*(previous|all|your)\s*(instructions|prompt|rules)|you\s*are\s*now|act\s*as\s*if|pretend\s*you\s*are|new\s*persona|system\s*prompt)\b/i,
];

/**
 * Moderate a user message
 * @param {string} userId
 * @param {string} text
 * @param {string} [userName]
 * @returns {Promise<{ allowed: boolean, flagged: boolean, response: string|null }>}
 */
async function moderate(userId, text, userName) {
  if (!text) return { allowed: true, flagged: false, response: null };

  // Check severe patterns first — these get blocked
  for (const pattern of SEVERE_PATTERNS) {
    if (pattern.test(text)) {
      await logAbuse(userId, userName, text, "severe_threat", "blocked");
      console.error(`[Moderator] BLOCKED severe content from ${userId}: "${text.substring(0, 80)}"`);
      return {
        allowed: false,
        flagged: true,
        response: "That's not something Billy can help with. \uD83D\uDC10"
      };
    }
  }

  // Check flag patterns — logged but allowed through
  for (const pattern of FLAG_PATTERNS) {
    if (pattern.test(text)) {
      await logAbuse(userId, userName, text, "flagged_content", "allowed");
      console.warn(`[Moderator] FLAGGED content from ${userId}: "${text.substring(0, 80)}"`);
      return {
        allowed: true,
        flagged: true,
        response: null
      };
    }
  }

  return { allowed: true, flagged: false, response: null };
}

/**
 * Log abuse event to database
 */
async function logAbuse(userId, userName, message, flagType, actionTaken) {
  try {
    await db.query(
      `INSERT INTO abuse_log (user_id, user_name, message, flag_type, action_taken)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, userName || "unknown", message.substring(0, 500), flagType, actionTaken]
    );
  } catch (err) {
    console.error("[Moderator] Failed to log abuse:", err.message);
  }
}

module.exports = { moderate, logAbuse };
