// middleware/sanitizer.js — Input sanitization for user messages
// Strips HTML, URLs, null bytes, control chars. Truncates to 2000 chars.

/**
 * Sanitize user input text
 * @param {string} text - Raw user message
 * @returns {string} - Cleaned text
 */
function sanitize(text) {
  if (!text || typeof text !== "string") return "";

  let cleaned = text;

  // Remove null bytes
  cleaned = cleaned.replace(/\0/g, "");

  // Remove control characters (except newlines and tabs)
  cleaned = cleaned.replace(/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");

  // Strip HTML tags
  cleaned = cleaned.replace(/<[^>]*>/g, "");

  // Strip URLs (http/https/ftp, plus bare domain patterns)
  cleaned = cleaned.replace(/https?:\/\/\S+/gi, "[link removed]");
  cleaned = cleaned.replace(/ftp:\/\/\S+/gi, "[link removed]");
  cleaned = cleaned.replace(/www\.\S+/gi, "[link removed]");

  // Truncate to 2000 characters
  if (cleaned.length > 2000) {
    cleaned = cleaned.substring(0, 2000);
  }

  // Trim whitespace
  cleaned = cleaned.trim();

  return cleaned;
}

module.exports = { sanitize };
