// LAST MODIFIED: 2026-05-10 — Weight logging with source=billy, ON CONFLICT (user_id, entry_date, source)
// DESIGN VERSION: v2 (May 10, 2026)
// Implements: weight logging, trend calculation, undo support
// Missing: none — current
// Last reviewed: 2026-05-10
// handlers/weight.js — Weight logging handler
// Pipeline: Parse number → save to weight_log → calculate trend → template response
// No LLM needed

const db = require('../services/db');

/**
 * Handle weight logging
 * @param {{ message: string, extracted: string }} input
 * @param {Object} user - coach_users row
 * @returns {Promise<{ response: string, dbAction: string|null }>}
 */
async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id;
  const message = input.extracted || input.message;

  // Undo last weight log
  if (/^weight_undo_/.test(message)) {
    try {
      await db.query("DELETE FROM weight_log WHERE user_id = $1 AND entry_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AND source = 'billy'", [userId]);
      const prev = await db.queryOne("SELECT weight FROM weight_log WHERE user_id = $1 AND source = 'billy' ORDER BY entry_date DESC LIMIT 1", [userId]);
      if (prev) await db.query("UPDATE coach_users SET current_weight = $2 WHERE phone_number = $1 OR telegram_id::text = $1", [userId, prev.weight]);
      return { response: "↩️ Weight entry undone. 🐐", dbAction: null };
    } catch (e) { return { response: "Could not undo. 🐐", dbAction: null }; }
  }
  if (/^weight_edit_/.test(message)) {
    await db.setPendingHandler(userId, 'weight');
    return { response: "Send the correct weight in lbs. 🐐", dbAction: null };
  }

  // Button tap prompt — ask for their weight
  if (message === 'weight_prompt' || message === '⚖️ Weight') {
    await db.setPendingHandler(userId, 'weight');
    return {
      response: "Drop your weight in lbs and I'll track the trend. ⚖️🐐",
      dbAction: null,
    };
  }

  // Sleep prompt — deterministic
  if (message === 'sleep_prompt' || message === '😴 Sleep') {
    return {
      response: "How many hours did you sleep last night? Just the number.",
      dbAction: null,
      awaitingSleep: true,
    };
  }

  try {
    // Step 1: Parse weight from input — accepts "225", "226 lbs", "225.5", "226 lbs."
    const cleaned = message.replace(/lbs\.?|pounds?/gi, '').trim();
    const match = cleaned.match(/(\d{2,3}\.?\d{0,1})/);
    let weight = match ? parseFloat(match[1]) : NaN;

    // Sanity check: if number > 500, check if a 3-digit subset is valid
    if (weight > 500) {
      const subset = parseFloat(String(weight).slice(0, 3));
      if (subset >= 100 && subset <= 500) {
        return {
          response: `Did you mean ${subset} lbs? Send just the number to confirm.`,
          dbAction: null,
        };
      }
    }

    if (isNaN(weight) || weight < 100 || weight > 500) {
      return {
        response: "I need a weight in lbs between 100-500. Just send the number.",
        dbAction: null,
      };
    }

    // Step 2: Save to weight_log
    await db.query(
      `INSERT INTO weight_log (user_id, entry_date, weight, source, logged_at)
       VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2, 'billy', NOW())
       ON CONFLICT (user_id, entry_date, source) DO UPDATE SET weight = $2, logged_at = NOW()`,
      [userId, weight]
    );

    await db.clearPendingHandler(userId);
    // Step 3: Query last 7 weights for trend
    const result = await db.query(
      `SELECT weight, entry_date as date FROM weight_log
       WHERE user_id = $1 AND source = 'billy' AND weight IS NOT NULL
       ORDER BY entry_date DESC LIMIT 7`,
      [userId]
    );
    const weights = result.rows;

    // Step 4: Calculate rolling average + direction
    let trendText = '';
    if (weights.length >= 2) {
      const avg = weights.reduce((sum, r) => sum + parseFloat(r.weight), 0) / weights.length;
      const oldest = parseFloat(weights[weights.length - 1].weight);
      const diff = weight - oldest;
      const direction = diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat';
      const absDiff = Math.abs(diff).toFixed(1);

      trendText = `Trend: ${direction} ${absDiff} lbs from ${weights.length} entries ago. Rolling avg: ${avg.toFixed(1)} lbs.`;
    } else {
      trendText = 'First entry logged. Keep weighing in to see your trend.';
    }

    // Step 5: Format response
    // Add goal context if available
    let goalText = '';
    if (user.goal_weight) {
      const toGo = Math.abs(weight - user.goal_weight).toFixed(1);
      if (weight > user.goal_weight) goalText = `\n${toGo} lbs to go. One hoof at a time.`;
      else if (weight <= user.goal_weight) goalText = `\nYou hit your goal weight. Time to set a new target.`;
    }

    // First weigh-in flag
    let firstTimeBonus = '';
    if (!user.has_logged_weight) {
      try {
        await db.query('UPDATE coach_users SET has_logged_weight = true WHERE phone_number = $1 OR telegram_id::text = $1', [userId]);
        firstTimeBonus = '\n\n🎉 First weigh-in logged! Consistency > perfection. 🐐';
      } catch (err) {
        console.error('[Weight] Flag update failed:', err.message);
      }
    }

    return {
      response: `${weight} lbs \u2014 logged. ${trendText}${goalText} \u{1F410}${firstTimeBonus}`,
      keyboard: [[{ text: '↩️ Undo', callback_data: 'weight_undo_' + Date.now() }, { text: '✏️ Edit', callback_data: 'weight_edit_' + Date.now() }]],
      dbAction: 'weight_logged',
    };

  } catch (err) {
    console.error('[Weight] Handler error:', err.message);
    return {
      response: "Couldn't log that weight. Try sending just the number (like 215). \uD83D\uDC10",
      dbAction: null,
    };
  }
}

module.exports = { handle };
