// LAST MODIFIED: 2026-05-10 — Meditation/mindfulness logging
// DESIGN VERSION: v1 (May 10, 2026)
// Implements: religious meditation + mindfulness toggle saves
// Missing: cascade unlock (logs even if pillar not yet active)
// Last reviewed: 2026-05-10
// handlers/mindfulness.js — Religious Meditation & Mindfulness toggle handler (deterministic, no LLM)
const db = require('../services/db');

async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id;
  const message = (input.extracted || input.message || '').trim();

  // === QUIET TIME ===
  if (message === 'qt_prompt') {
    try {
      await db.query(
        `INSERT INTO coach_checkins (telegram_id, checkin_date, quiet_time_logged) VALUES ($1::bigint, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, true) ON CONFLICT (telegram_id, checkin_date) DO UPDATE SET quiet_time_logged = true`,
        [userId]
      );
    } catch (err) {
      console.error('[Mindfulness] QT save failed:', err.message);
      return { response: "Couldn't save that. Try again. \uD83D\uDC10", dbAction: null };
    }
    return {
      response: '\uD83D\uDE4F Religious Meditation logged. \uD83D\uDC10',
      dbAction: 'qt_logged',
    };
  }

  // === MEDITATION ===
  if (message === 'med_prompt') {
    try {
      await db.query(
        `INSERT INTO coach_checkins (telegram_id, checkin_date, meditation_logged) VALUES ($1::bigint, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, true) ON CONFLICT (telegram_id, checkin_date) DO UPDATE SET meditation_logged = true`,
        [userId]
      );
    } catch (err) {
      console.error('[Mindfulness] Meditation save failed:', err.message);
      return { response: "Couldn't save that. Try again. \uD83D\uDC10", dbAction: null };
    }
    return {
      response: '\uD83E\uDDD8 Mindfulness logged. \uD83D\uDC10',
      dbAction: 'meditation_logged',
    };
  }

  // Fallback
  return {
    response: "Use the \uD83D\uDE4F Religious Meditation or \uD83E\uDDD8 Mindfulness buttons to log. \uD83D\uDC10",
    dbAction: null,
  };
}

module.exports = { handle };
