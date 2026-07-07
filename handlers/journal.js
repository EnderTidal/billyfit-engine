// LAST MODIFIED: 2026-05-10 — Journal entry capture
// DESIGN VERSION: v1 (May 10, 2026)
// Implements: simple journal save, confirmation
// Missing: none — intentionally minimal
// Last reviewed: 2026-05-10
// handlers/journal.js — Journal entry handler (deterministic, no LLM)
const db = require('../services/db');

async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id;
  const message = input.message || input.extracted;

  // Button tap prompt
  if (message === 'journal_prompt' || message === '\u270D\uFE0F Journal') {
    await db.setPendingHandler(userId, 'journal');
    return {
      response: "Write what's on your mind. I'll save it. \u270D\uFE0F\uD83D\uDC10",
      dbAction: null,
    };
  }

  const journalText = message;

  try {
    await db.query(
      "INSERT INTO coach_checkins (telegram_id, checkin_date, journal_text) VALUES ($1::bigint, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2) ON CONFLICT (telegram_id, checkin_date) DO UPDATE SET journal_text = COALESCE(coach_checkins.journal_text, '') || E'\n' || $2",
      [userId, journalText]
    );

    await db.clearPendingHandler(userId);

    return {
      response: '\u270D\uFE0F Journal saved. Keep showing up. \uD83D\uDC10',
      dbAction: 'journal_saved',
    };
  } catch (err) {
    console.error('[Journal] Save failed:', err.message);
    return {
      response: "Couldn't save that journal entry. Try sending it again. \uD83D\uDC10",
      dbAction: null,
    };
  }
}

module.exports = { handle };
