// LAST MODIFIED: 2026-05-15 — Fix: prorate targets to logged days, consistent Sat-Fri boundary, grammar, handle small data sets
// utils/weekly-stats.js — Shared by evening wrap and weekly scorecard
//
// Week boundary: Saturday to Friday (operational week per user preference)

const db = require('../services/db');

/**
 * Get the most recent Saturday (start of operational week) in Pacific time.
 * If today IS Saturday, returns today.
 */
function getWeekStart() {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  const day = now.getDay(); // 0=Sun, 6=Sat
  // Days since last Saturday: Sat=0, Sun=1, Mon=2, ... Fri=6
  const daysSinceSat = (day + 1) % 7;
  const sat = new Date(now);
  sat.setDate(sat.getDate() - daysSinceSat);
  return sat.toISOString().split('T')[0]; // YYYY-MM-DD
}

/**
 * Get last week's Saturday start (7 days before current week start)
 */
function getLastWeekStart(weekStart) {
  const d = new Date(weekStart + 'T12:00:00');
  d.setDate(d.getDate() - 7);
  return d.toISOString().split('T')[0];
}

/**
 * Calculate weekly calorie target accounting for calorie cycling.
 * If user.cal_schedule exists, SUM all 7 day values.
 * Otherwise, daily_calories * 7.
 */
function getWeeklyCalTarget(user) {
  if (user.cal_schedule && typeof user.cal_schedule === 'object') {
    const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    let total = 0;
    for (const d of days) {
      total += user.cal_schedule[d] || user.calorie_target || 2300;
    }
    return total;
  }
  return (user.calorie_target || 2300) * 7;
}

/**
 * Calculate weekly protein target accounting for protein cycling.
 */
function getWeeklyProtTarget(user) {
  if (user.protein_schedule && typeof user.protein_schedule === 'object') {
    const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    let total = 0;
    for (const d of days) {
      total += user.protein_schedule[d] || user.protein_target || 200;
    }
    return total;
  }
  return (user.protein_target || 200) * 7;
}

/**
 * Get the prorated calorie target for only the days that have food logged.
 * Uses cycling schedule if available, otherwise daily target * daysLogged.
 */
function getProratedCalTarget(user, loggedDates) {
  if (loggedDates.length === 0) return 0;
  const dailyCalTarget = user.calorie_target || 2300;
  if (user.cal_schedule && typeof user.cal_schedule === 'object') {
    const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    let total = 0;
    for (const dateStr of loggedDates) {
      const d = new Date(dateStr + 'T12:00:00');
      const dayKey = dayNames[d.getDay()];
      total += user.cal_schedule[dayKey] || dailyCalTarget;
    }
    return total;
  }
  return dailyCalTarget * loggedDates.length;
}

/**
 * Get the prorated protein target for only the days that have food logged.
 */
function getProratedProtTarget(user, loggedDates) {
  if (loggedDates.length === 0) return 0;
  const dailyProtTarget = user.protein_target || 200;
  if (user.protein_schedule && typeof user.protein_schedule === 'object') {
    const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    let total = 0;
    for (const dateStr of loggedDates) {
      const d = new Date(dateStr + 'T12:00:00');
      const dayKey = dayNames[d.getDay()];
      total += user.protein_schedule[dayKey] || dailyProtTarget;
    }
    return total;
  }
  return dailyProtTarget * loggedDates.length;
}

/**
 * Helper: pluralize "day" / "days"
 */
function pluralDay(n) {
  return n === 1 ? 'day' : 'days';
}

/**
 * Pull weekly calorie/protein/weight stats for a user.
 *
 * @param {string} userId - user_id (phone or telegram_id string)
 * @param {object} user - coach_users row
 * @returns {object} Weekly stats object
 */
async function getWeeklyStats(userId, user) {
  const weekStart = getWeekStart();
  const lastWeekStart = getLastWeekStart(weekStart);

  const weekTarget = getWeeklyCalTarget(user);
  const weekProtTarget = getWeeklyProtTarget(user);

  // Daily calorie target for per-day comparison
  const dailyCalTarget = user.calorie_target || 2300;

  // Get daily food totals for this week (Sat through today)
  const foodResult = await db.query(
    `SELECT date, SUM(calories) as cal, SUM(protein_g) as protein
     FROM food_log
     WHERE user_id = $1
       AND date >= $2::date
       AND date <= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date
     GROUP BY date
     ORDER BY date`,
    [userId, weekStart]
  );

  const dailyFood = foodResult.rows;
  const daysLogged = dailyFood.length;
  const loggedDates = dailyFood.map(r => typeof r.date === 'string' ? r.date.split('T')[0] : new Date(r.date).toISOString().split('T')[0]);

  // Prorated targets: compare actual against only the days that were logged
  const proratedCalTarget = getProratedCalTarget(user, loggedDates);
  const proratedProtTarget = getProratedProtTarget(user, loggedDates);

  let weekCal = 0;
  let weekProtein = 0;
  let daysOver = 0;
  let daysUnder = 0;

  for (const row of dailyFood) {
    const dayCal = Math.round(parseFloat(row.cal) || 0);
    weekCal += dayCal;
    weekProtein += Math.round(parseFloat(row.protein) || 0);

    // Per-day target (use cycling schedule if available)
    let dayTarget = dailyCalTarget;
    if (user.cal_schedule && typeof user.cal_schedule === 'object') {
      const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
      const d = new Date(row.date + 'T12:00:00');
      const dayKey = dayNames[d.getDay()];
      dayTarget = user.cal_schedule[dayKey] || dailyCalTarget;
    }

    if (dayCal > dayTarget) {
      daysOver++;
    } else {
      daysUnder++;
    }
  }

  // Use prorated target for percentage and net calculations
  const weekPct = proratedCalTarget > 0 ? Math.round((weekCal / proratedCalTarget) * 100) : 0;
  const weekProtPct = proratedProtTarget > 0 ? Math.round((weekProtein / proratedProtTarget) * 100) : 0;
  const netCalories = proratedCalTarget - weekCal; // positive = under budget

  // Daily average (divide by logged days, not 7)
  const avgDailyCal = daysLogged > 0 ? Math.round(weekCal / daysLogged) : 0;
  const avgDailyProt = daysLogged > 0 ? Math.round(weekProtein / daysLogged) : 0;

  // This week's weight average
  const thisWeekWeights = await db.query(
    `SELECT weight FROM weight_log
     WHERE user_id = $1
       AND source = 'billy'
       AND entry_date >= $2::date
       AND entry_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date
     ORDER BY entry_date`,
    [userId, weekStart]
  );

  let weeklyWeightAvg = null;
  if (thisWeekWeights.rows.length > 0) {
    const weights = thisWeekWeights.rows.map(r => parseFloat(r.weight));
    weeklyWeightAvg = parseFloat((weights.reduce((a, b) => a + b, 0) / weights.length).toFixed(1));
  }

  // Last week's weight average
  const lastWeekEnd = new Date(weekStart + 'T12:00:00');
  lastWeekEnd.setDate(lastWeekEnd.getDate() - 1);
  const lastWeekEndStr = lastWeekEnd.toISOString().split('T')[0];

  const lastWeekWeights = await db.query(
    `SELECT weight FROM weight_log
     WHERE user_id = $1
       AND source = 'billy'
       AND entry_date >= $2::date
       AND entry_date <= $3::date
     ORDER BY entry_date`,
    [userId, lastWeekStart, lastWeekEndStr]
  );

  let lastWeekWeightAvg = null;
  if (lastWeekWeights.rows.length > 0) {
    const weights = lastWeekWeights.rows.map(r => parseFloat(r.weight));
    lastWeekWeightAvg = parseFloat((weights.reduce((a, b) => a + b, 0) / weights.length).toFixed(1));
  }

  return {
    weekStart,
    weekCal,
    weekTarget,              // full 7-day target (for reference)
    proratedCalTarget,       // target for logged days only
    weekPct,                 // actual vs prorated target
    weekProtein,
    weekProtTarget,          // full 7-day protein target
    proratedProtTarget,      // protein target for logged days only
    weekProtPct,             // actual vs prorated target
    daysOver,
    daysUnder,
    netCalories,             // actual vs prorated target
    weeklyWeightAvg,
    lastWeekWeightAvg,
    daysLogged,
    avgDailyCal,
    avgDailyProt,
  };
}

module.exports = { getWeeklyStats, getWeekStart, getWeeklyCalTarget, getWeeklyProtTarget, pluralDay };
