// LAST MODIFIED: 2026-05-07 — BB1 scheduled messaging service
// services/bb1.js — Brain Box One: The ONE thing to do right now
// Returns a single, time-aware, data-driven next action for a user.
// Zero LLM cost — pure deterministic logic.

const db = require('./db');

// ──────────────────────────────────────────────
// TIMEZONE HELPER
// ──────────────────────────────────────────────

function getPacificHour() {
  const now = new Date();
  const pacific = new Date(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  return pacific.getHours();
}

// ──────────────────────────────────────────────
// DATA QUERIES
// ──────────────────────────────────────────────

async function getTodaySnapshot(userId) {
  const today = "(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date";

  // Run all queries in parallel
  const [weightRow, foodRow, checkinRow, lastInteraction] = await Promise.all([
    // Weight logged today?
    db.queryOne(
      `SELECT weight FROM weight_log
       WHERE user_id = $1 AND source = 'billy' AND entry_date = ${today} LIMIT 1`,
      [userId]
    ),
    // Food totals today
    db.queryOne(
      `SELECT COALESCE(SUM(calories), 0) AS cal, COALESCE(SUM(protein_g), 0) AS prot, COUNT(*) AS meals
       FROM food_log WHERE user_id = $1 AND date = ${today}`,
      [userId]
    ),
    // Checkin pillars today
    db.queryOne(
      `SELECT sleep, food, exercise, journal, quiet_time, meditation,
              sleep_hours, exercise_logged, journal_text, quiet_time_logged, meditation_logged
       FROM coach_checkins
       WHERE telegram_id = $1::bigint AND checkin_date = ${today} LIMIT 1`,
      [userId]
    ),
    // Last interaction
    db.queryOne(
      'SELECT created_at FROM response_log WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
      [userId]
    ),
  ]);

  return {
    weight: !!weightRow,
    weightValue: weightRow ? parseFloat(weightRow.weight) : null,
    foodCalories: parseInt(foodRow?.cal || 0),
    foodProtein: parseInt(foodRow?.prot || 0),
    foodMeals: parseInt(foodRow?.meals || 0),
    // Pillar completion from checkin
    sleep: !!(checkinRow?.sleep || checkinRow?.sleep_hours),
    exercise: !!(checkinRow?.exercise || checkinRow?.exercise_logged),
    journal: !!(checkinRow?.journal || checkinRow?.journal_text),
    quietTime: !!(checkinRow?.quiet_time || checkinRow?.quiet_time_logged),
    meditation: !!(checkinRow?.meditation || checkinRow?.meditation_logged),
    food: !!(checkinRow?.food) || parseInt(foodRow?.meals || 0) > 0,
    lastInteraction: lastInteraction?.created_at || null,
  };
}

// ──────────────────────────────────────────────
// NEXT ACTION ENGINE
// ──────────────────────────────────────────────

/**
 * Determine the single most important action for a user right now.
 * @param {string} userId - telegram_id as string
 * @returns {Promise<{ action: string, context: string, urgency: string, pillar: string }>}
 */
async function getNextAction(userId) {
  // Get user profile
  const user = await db.getUser(userId);
  if (!user) {
    return { action: 'Set up your profile', context: 'Start with /start to get Billy rolling.', urgency: 'high', pillar: 'onboarding' };
  }

  const calTarget = user.calorie_target || 2000;
  const protTarget = user.protein_target || 150;
  const hour = getPacificHour();
  const snap = await getTodaySnapshot(userId);

  // Count completed pillars
  const pillarsComplete = [snap.sleep, snap.food, snap.exercise, snap.journal, snap.quietTime, snap.meditation].filter(Boolean).length;

  // ── ALL 6 DONE ──
  if (pillarsComplete === 6 && snap.weight && snap.foodCalories > 0) {
    return {
      action: 'All 6 pillars hit. Rest well.',
      context: snap.foodCalories + ' cal, ' + snap.foodProtein + 'g protein logged. Full sweep today.',
      urgency: 'low',
      pillar: 'complete',
    };
  }

  // ── MORNING (6am - 11am) ──
  if (hour >= 6 && hour < 11) {
    if (!snap.weight) {
      return {
        action: 'Log your weight',
        context: 'First thing in the morning, before food or water. Just send Billy a number.',
        urgency: 'normal',
        pillar: 'weight',
      };
    }
    if (snap.foodMeals === 0) {
      return {
        action: 'Log breakfast',
        context: 'Snap a photo or type what you ate. Billy handles the math.',
        urgency: 'normal',
        pillar: 'food',
      };
    }
    if (!snap.sleep) {
      return {
        action: 'Log your sleep',
        context: 'How many hours did you get last night? Quick check-in sets the tone.',
        urgency: 'normal',
        pillar: 'sleep',
      };
    }
    // Morning covered, nudge exercise if not done
    if (!snap.exercise) {
      return {
        action: 'Plan your movement today',
        context: 'Even 20 minutes counts. What are you doing today?',
        urgency: 'low',
        pillar: 'exercise',
      };
    }
  }

  // ── MIDDAY (11am - 3pm) ──
  if (hour >= 11 && hour < 15) {
    var calPctMid = Math.round((snap.foodCalories / calTarget) * 100);
    if (calPctMid < 40) {
      var remainingMid = calTarget - snap.foodCalories;
      return {
        action: 'Log lunch',
        context: snap.foodCalories + '/' + calTarget + ' cal so far (' + calPctMid + '%). ' + remainingMid + ' cal remaining.',
        urgency: 'normal',
        pillar: 'food',
      };
    }
    if (!snap.exercise) {
      return {
        action: 'Move your body today',
        context: 'Even 20 minutes counts. Walk, lift, stretch. Log it when you do.',
        urgency: 'normal',
        pillar: 'exercise',
      };
    }
    if (!snap.weight) {
      return {
        action: 'Log your weight',
        context: 'Missed this morning. Still worth logging today.',
        urgency: 'low',
        pillar: 'weight',
      };
    }
  }

  // ── AFTERNOON (3pm - 7pm) ──
  if (hour >= 15 && hour < 19) {
    var protPct = Math.round((snap.foodProtein / protTarget) * 100);
    if (protPct < 50) {
      return {
        action: 'Protein check: ' + snap.foodProtein + '/' + protTarget + 'g',
        context: 'Grab a shake, chicken breast, or Greek yogurt. Close the gap.',
        urgency: 'normal',
        pillar: 'food',
      };
    }
    if (!snap.journal) {
      return {
        action: 'Take 5 minutes to journal',
        context: 'What went well today? What are you thinking about? Send Billy a few lines.',
        urgency: 'normal',
        pillar: 'journal',
      };
    }
    if (!snap.exercise) {
      return {
        action: 'Log your exercise',
        context: 'Did you move today? Even a walk counts. Log it.',
        urgency: 'normal',
        pillar: 'exercise',
      };
    }
    var calPctAfternoon = Math.round((snap.foodCalories / calTarget) * 100);
    if (calPctAfternoon < 60) {
      var remainingAfternoon = calTarget - snap.foodCalories;
      return {
        action: remainingAfternoon + ' cal remaining today',
        context: snap.foodCalories + '/' + calTarget + ' cal (' + calPctAfternoon + '%). Plan dinner accordingly.',
        urgency: 'normal',
        pillar: 'food',
      };
    }
  }

  // ── EVENING (7pm - bedtime) ──
  if (hour >= 19) {
    if (!snap.quietTime && !snap.meditation) {
      return {
        action: 'Wind down: religious meditation or mindfulness',
        context: 'Even 5 minutes of stillness before bed. Log it when done.',
        urgency: 'normal',
        pillar: 'quiet_time',
      };
    }
    if (!snap.meditation && snap.quietTime) {
      return {
        action: 'Try a few minutes of meditation',
        context: 'Religious meditation done. Mindfulness closes the loop.',
        urgency: 'low',
        pillar: 'meditation',
      };
    }
    if (!snap.quietTime && snap.meditation) {
      return {
        action: 'Log your religious meditation',
        context: 'Reading, prayer, reflection. Did you get some stillness in?',
        urgency: 'low',
        pillar: 'quiet_time',
      };
    }
    var calPctEvening = Math.round((snap.foodCalories / calTarget) * 100);
    if (calPctEvening < 80 && snap.foodCalories > 0) {
      var remainingEvening = calTarget - snap.foodCalories;
      return {
        action: 'Final meal check: ' + remainingEvening + ' cal remaining',
        context: snap.foodCalories + '/' + calTarget + ' cal (' + calPctEvening + '%). Last chance to close the gap.',
        urgency: 'low',
        pillar: 'food',
      };
    }
    if (!snap.journal) {
      return {
        action: 'End-of-day journal',
        context: 'Reflect on the day. A few lines is all it takes.',
        urgency: 'low',
        pillar: 'journal',
      };
    }
    // Everything else done
    return {
      action: pillarsComplete + '/6 pillars done. Rest well.',
      context: snap.foodCalories > 0 ? (snap.foodCalories + ' cal, ' + snap.foodProtein + 'g protein today.') : 'Log anything still outstanding, or call it a day.',
      urgency: 'low',
      pillar: 'complete',
    };
  }

  // ── EARLY MORNING fallback (before 6am) ──
  return {
    action: 'Good morning. Log your weight when you are ready.',
    context: 'First thing, before food or water.',
    urgency: 'low',
    pillar: 'weight',
  };
}

module.exports = { getNextAction, getTodaySnapshot };
