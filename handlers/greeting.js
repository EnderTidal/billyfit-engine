// LAST MODIFIED: 2026-05-10 — Welcome messages, re-engagement
// DESIGN VERSION: v1 (May 10, 2026)
// Implements: time-of-day greeting, last score context
// Missing: progressive scorecard (greeting doesn't reflect active pillars)
// Last reviewed: 2026-05-10
// handlers/greeting.js — Time-of-day based greeting
// No LLM needed — pure template logic

const { getTimeOfDay } = require('../orchestrator');
const db = require('../services/db');

/**
 * Handle greeting messages
 * @param {{ message: string }} input
 * @param {Object} user - coach_users row
 * @returns {Promise<{ response: string, dbAction: string|null }>}
 */
async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id;
  const name = user?.first_name || 'friend';
  const tod = getTimeOfDay();

  // Check user's last check-in score for context
  let lastScore = null;
  try {
    const row = await db.queryOne(
      `SELECT score, checkin_date FROM coach_checkins WHERE telegram_id::text = $1 ORDER BY checkin_date DESC LIMIT 1`,
      [userId]
    );
    if (row) {
      lastScore = row.score;
    }
  } catch (err) {
    // Non-critical — continue without score context
  }

  // Build contextual greeting
  let greeting;
  const scoreNote = lastScore !== null
    ? ` Last check-in: ${lastScore}/12.`
    : ' No check-in yet today \u2014 send your Base 6 when you\'re ready.';

  switch (tod) {
    case 'morning':
      greeting = `Morning ${name}! \u2615 New day, clean slate.${scoreNote} \u{1F410}`;
      break;
    case 'afternoon':
      greeting = `Hey ${name}. Halfway through \u2014 how's it going?${scoreNote} \u{1F410}`;
      break;
    case 'evening':
      greeting = `Evening ${name}. How'd today treat you?${scoreNote} \u{1F410}`;
      break;
    case 'night':
      greeting = `Hey ${name}. Winding down? Hope today was solid.${scoreNote} \u{1F410}`;
      break;
    default:
      greeting = `Hey ${name}. I'm here. What do you need?${scoreNote} \u{1F410}`;
  }

  return {
    response: greeting,
    dbAction: null,
  };
}

module.exports = { handle };
