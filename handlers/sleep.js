// LAST MODIFIED: 2026-05-10 — Sleep hours logging
// DESIGN VERSION: v1 (May 10, 2026)
// Implements: simple sleep hour logging
// Missing: none — intentionally minimal
// Last reviewed: 2026-05-10
// handlers/sleep.js — Log sleep hours
const db = require('../services/db');

async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id;
  const message = (input.extracted || input.message || '').trim();

  // If this is the initial prompt (from button tap)
  if (message === 'sleep_prompt') {
    await db.setPendingHandler(userId, 'sleep');
    return {
      response: 'How many hours did you sleep last night? Just the number.',
      dbAction: null,
    };
  }

  // Parse sleep hours
  const match = message.match(/(\d+\.?\d*)/);
  if (!match) {
    return {
      response: 'I need a number — like "7" or "7.5". How many hours did you sleep?',
      dbAction: null,
    };
  }

  const hours = parseFloat(match[1]);
  if (hours < 0 || hours > 24) {
    return {
      response: 'That doesn\'t look right. How many hours did you sleep? (0-24)',
      dbAction: null,
    };
  }

  // Log to coach_checkins (Billy-owned table)
  try {
    await db.query(
      `INSERT INTO coach_checkins (telegram_id, checkin_date, sleep_hours)
       VALUES ($1::bigint, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2)
       ON CONFLICT (telegram_id, checkin_date) DO UPDATE SET sleep_hours = $2`,
      [userId, hours]
    );
  } catch (err) {
    console.error('[Sleep] Failed to log:', err.message);
  }

  // Clear pending handler
  await db.clearPendingHandler(userId);

  const score = hours >= 7 ? 2 : hours >= 5 ? 1 : 0;
  const emoji = score === 2 ? '🟢' : score === 1 ? '🟡' : '🔴';
  const comment = hours >= 8 ? 'Solid rest.' :
    hours >= 7 ? 'Right in the zone.' :
    hours >= 6 ? 'A bit short — aim for 7+ tonight.' :
    'That\'s rough. Recovery is going to suffer. Prioritize sleep tonight.';

  return {
    response: `Logged: ${hours} hours ${emoji}\n${comment} 🐐`,
    dbAction: 'sleep_logged',
  };
}

module.exports = { handle };
