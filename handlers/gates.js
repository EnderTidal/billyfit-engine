// LAST MODIFIED: 2026-05-10 — Accountability gate callbacks
// DESIGN VERSION: v1 (May 10, 2026)
// Implements: morning/evening gate button callbacks
// Missing: cascade unlock awareness (gates fire before pillar is active)
// Last reviewed: 2026-05-10
// handlers/gates.js — Time-gated accountability checks (morning wake, evening routine)
// Handles callback responses from gate inline buttons

const db = require('../services/db');

/**
 * Handle gate button presses (gate_morning_yes, gate_evening_yes)
 * Called when user taps [Yes] on a time-gated accountability check.
 */
async function handle(userId, message, channel, sendFn) {
  const gateType = message === 'gate_morning_yes' ? 'morning_wake' :
                   message === 'gate_evening_yes' ? 'evening_routine' : null;

  if (!gateType) {
    return { text: null }; // unknown gate callback
  }

  try {
    // Find the most recent un-responded gate of this type for this user
    const gate = await db.queryOne(
      `SELECT id, deadline, success FROM routine_gates
       WHERE telegram_id = $1 AND gate_type = $2 AND responded_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [userId, gateType]
    );

    if (!gate) {
      return { text: 'No active gate to respond to. You are good.' };
    }

    // Already resolved (cleanup ran)
    if (gate.success !== null) {
      if (gate.success) {
        return { text: 'Already logged as a win. Keep it up.' };
      } else {
        return { text: 'That one already closed. Tomorrow is a new day.' };
      }
    }

    const now = new Date();
    const deadline = new Date(gate.deadline);
    const onTime = now <= deadline;

    await db.query(
      `UPDATE routine_gates SET responded_at = NOW(), success = $1 WHERE id = $2`,
      [onTime, gate.id]
    );

    if (gateType === 'morning_wake') {
      if (onTime) {
        return { text: "Up before the alarm. That's discipline. Let's get after it today. \uD83D\uDC10" };
      } else {
        return { text: 'Logged, but after the deadline. Tomorrow we hit it on time. \uD83D\uDC10' };
      }
    } else {
      if (onTime) {
        return { text: 'Evening routine started on time. Strong finish to the day. \uD83D\uDC10' };
      } else {
        return { text: 'Better late than never. Logged it. Try to start earlier tomorrow. \uD83D\uDC10' };
      }
    }
  } catch (err) {
    console.error('[Gates] Error handling gate response:', err.message);
    return { text: 'Something went wrong logging that. Try again.' };
  }
}

module.exports = { handle };
