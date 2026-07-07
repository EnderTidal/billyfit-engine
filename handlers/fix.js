// LAST MODIFIED: 2026-05-10 — Data correction commands (fix weight, fix sleep)
// DESIGN VERSION: v2 (May 10, 2026)
// Implements: undo food/weight/sleep, Haiku classifier for ambiguous requests
// Missing: none — current
// Last reviewed: 2026-05-10
// handlers/fix.js — Fix-a-Mistake handler
// Handles /undo, "fix my weight/sleep/food", natural language corrections
// Uses Haiku to classify ambiguous fix requests

const db = require("../services/db");
const { callHaiku } = require("../services/claude");

const FIX_CLASSIFIER_SYSTEM = `You classify what the user wants to fix. Given their message, return ONLY a JSON object.
Categories:
- food: They want to undo/fix/correct a food entry
- weight: They want to fix their weight (look for a number 100-500)
- sleep: They want to fix their sleep hours (look for a number 0-24)
- unknown: Can't determine what they want to fix

If they mention a number, extract it.
Return: {"fix_type": "<category>", "value": <number or null>}`;

/**
 * Handle fix/undo intent
 * @param {{ message: string, extracted: string }} input
 * @param {object} user
 * @param {object} dbService
 * @returns {Promise<{ response: string, dbAction: string|null }>}
 */
async function handle(input, user, dbService) {
  const userId = user.phone_number || user.telegram_id;
  const msg = (input.extracted || input.message || "").trim();
  const upperMsg = msg.toUpperCase();

  // Fast-path: /undo or "undo" — delete last food entry
  if (upperMsg === "/UNDO" || upperMsg === "UNDO") {
    return await undoLastFood(userId);
  }

  // Fast-path: "fix my weight to X"
  const weightMatch = msg.match(/fix\s+(?:my\s+)?weight\s+(?:to\s+)?(\d{2,3}\.?\d?)/i);
  if (weightMatch) {
    return await fixWeight(userId, parseFloat(weightMatch[1]));
  }

  // Fast-path: "fix my sleep to X"
  const sleepMatch = msg.match(/fix\s+(?:my\s+)?sleep\s+(?:to\s+)?(\d{1,2}\.?\d?)/i);
  if (sleepMatch) {
    return await fixSleep(userId, parseFloat(sleepMatch[1]));
  }

  // Fast-path: "fix my calories" / "fix my food" / "that food was wrong"
  if (/fix\s+(my\s+)?(calories|food|cal)|food\s+was\s+wrong|wrong\s+food/i.test(msg)) {
    return await undoLastFood(userId);
  }

  // Fast-path: "my weight is wrong" / "weight is wrong"
  if (/weight\s+is\s+wrong|wrong\s+weight/i.test(msg)) {
    await db.setPendingHandler(userId, "fix_weight");
    return {
      response: "What's the correct weight? Send just the number in lbs. \u{1F410}",
      dbAction: null,
    };
  }

  // Pending handler: fix_weight — user is sending the corrected weight number
  if (input.extracted && /^\d{2,3}\.?\d?$/.test(input.extracted)) {
    // Check if this came from a pending fix context
    if (user.pending_handler === "fix_weight") {
      return await fixWeight(userId, parseFloat(input.extracted));
    }
    if (user.pending_handler === "fix_sleep") {
      return await fixSleep(userId, parseFloat(input.extracted));
    }
  }

  // LLM classification for ambiguous messages
  try {
    const raw = await callHaiku(FIX_CLASSIFIER_SYSTEM, msg, 100, 'fix-classifier');
    const cleaned = raw.trim().replace(/```json\n?/g, "").replace(/```/g, "").trim();
    const result = JSON.parse(cleaned);

    if (result.fix_type === "food") {
      return await undoLastFood(userId);
    }
    if (result.fix_type === "weight" && result.value) {
      return await fixWeight(userId, result.value);
    }
    if (result.fix_type === "sleep" && result.value) {
      return await fixSleep(userId, result.value);
    }
    if (result.fix_type === "weight") {
      await db.setPendingHandler(userId, "fix_weight");
      return {
        response: "What's the correct weight? Send just the number in lbs. \u{1F410}",
        dbAction: null,
      };
    }
    if (result.fix_type === "sleep") {
      await db.setPendingHandler(userId, "fix_sleep");
      return {
        response: "How many hours did you actually sleep? \u{1F410}",
        dbAction: null,
      };
    }
  } catch (err) {
    console.error("[Fix] Classification failed:", err.message);
  }

  // Fallback: ask what they want to fix
  return {
    response: "What do you need to fix?\n\n\u2022 Type /undo to remove your last food entry\n\u2022 \"fix my weight to 225\"\n\u2022 \"fix my sleep to 7\"\n\u2022 \"fix my calories\"\n\n\u{1F410}",
    dbAction: null,
  };
}

/**
 * Delete the most recent food_log entry for today
 */
async function undoLastFood(userId) {
  try {
    const result = await db.query(
      `DELETE FROM food_log
       WHERE id = (
         SELECT id FROM food_log
         WHERE user_id = $1 AND DATE(logged_at) = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date
         ORDER BY logged_at DESC LIMIT 1
       )
       RETURNING meal_description, calories, protein_g`,
      [userId]
    );

    if (result.rowCount === 0) {
      return {
        response: "No food entries today to undo. You're all clear. \u{1F410}",
        dbAction: null,
      };
    }

    const row = result.rows[0];
    const desc = row.meal_description || "entry";
    const cal = row.calories || 0;
    const prot = row.protein_g || 0;

    return {
      response: `\u{267B}\uFE0F Removed: ${desc}\n(${cal} cal / ${prot}g protein)\n\nToday's food log updated. \u{1F410}`,
      dbAction: "food_undo",
    };
  } catch (err) {
    console.error("[Fix] Undo food failed:", err.message);
    return {
      response: "Couldn't undo that entry. Try again or type the correct numbers. \u{1F410}",
      dbAction: null,
    };
  }
}

/**
 * Fix today's weight
 */
async function fixWeight(userId, weight) {
  if (isNaN(weight) || weight < 100 || weight > 500) {
    return {
      response: "I need a weight between 100-500 lbs. Send just the number. \u{1F410}",
      dbAction: null,
    };
  }

  try {
    await db.query(
      "UPDATE coach_users SET current_weight = $2 WHERE phone_number = $1 OR telegram_id::text = $1",
      [userId, weight]
    );
    await db.clearPendingHandler(userId);

    return {
      response: `\u2705 Weight updated to ${weight} lbs. \u{1F410}`,
      dbAction: "weight_fixed",
    };
  } catch (err) {
    console.error("[Fix] Weight fix failed:", err.message);
    return {
      response: "Couldn't update your weight. Try logging it fresh with the \u2696\uFE0F button. \u{1F410}",
      dbAction: null,
    };
  }
}

/**
 * Fix today's sleep hours
 */
async function fixSleep(userId, hours) {
  if (isNaN(hours) || hours < 0 || hours > 24) {
    return {
      response: "Sleep hours should be between 0 and 24. Send just the number. \u{1F410}",
      dbAction: null,
    };
  }

  try {
    // Update coach_checkins for today
    await db.query(
      `UPDATE coach_checkins SET sleep_hours = $2
       WHERE user_id = $1 AND DATE(created_at) = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`,
      [userId, hours]
    );
    await db.clearPendingHandler(userId);

    return {
      response: `\u2705 Sleep updated to ${hours} hours. \u{1F410}`,
      dbAction: "sleep_fixed",
    };
  } catch (err) {
    console.error("[Fix] Sleep fix failed:", err.message);
    return {
      response: "Couldn't update your sleep. Try logging it again with the \u{1F634} button. \u{1F410}",
      dbAction: null,
    };
  }
}

module.exports = { handle };
