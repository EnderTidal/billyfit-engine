// LAST MODIFIED: 2026-05-10 — Step count logging
// DESIGN VERSION: v1 (May 10, 2026)
// Implements: simple steps logging
// Missing: none — intentionally minimal
// Last reviewed: 2026-05-10
// handlers/steps.js — Steps logging handler (deterministic, no LLM)
const db = require('../services/db');

async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id;
  const message = (input.extracted || input.message || '').trim();

  // Button tap — prompt for steps
  if (message === 'steps_prompt') {
    await db.setPendingHandler(userId, 'steps');
    return {
      response: 'How many steps today? Just the number.',
      dbAction: null,
    };
  }

  // Parse number
  const stepsMatch = message.match(/(\d+)/);
  if (!stepsMatch) {
    return {
      response: "I need a number — like 8500. How many steps today?",
      dbAction: null,
    };
  }

  const steps = parseInt(stepsMatch[1], 10);
  if (steps < 0 || steps > 999999) {
    return {
      response: "That doesn't look right. How many steps? (0-999999)",
      dbAction: null,
    };
  }

  try {
    await db.query(
      `INSERT INTO coach_checkins (telegram_id, checkin_date, steps) VALUES ($1::bigint, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2) ON CONFLICT (telegram_id, checkin_date) DO UPDATE SET steps = $2`,
      [userId, steps]
    );
  } catch (err) {
    console.error('[Steps] DB save failed:', err.message);
  }

  await db.clearPendingHandler(userId);

  const stepsTarget = user.steps_target || 10000;
  const pct = Math.round((steps / stepsTarget) * 100);

  return {
    response: '\uD83D\uDC63 ' + steps.toLocaleString() + ' steps logged. ' + pct + '% of your ' + stepsTarget.toLocaleString() + ' target. \uD83D\uDC10',
    dbAction: 'steps_logged',
  };
}

module.exports = { handle };
