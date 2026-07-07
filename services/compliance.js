// LAST MODIFIED: 2026-05-07 — Scorecard compliance tracking
// services/compliance.js — 10-in-6 Guarantee Compliance Tracking
// Tracks whether users meet the 80% compliance threshold for the guarantee.
// A "compliant day" = user logged 4+ of 6 Base 6 pillars.
// Week = Saturday-Friday (operational week).

const db = require('./db');

/**
 * Get the Saturday start of the current operational week for a given date.
 * Operational week: Saturday (day 0) through Friday (day 6).
 * @param {string} dateStr - YYYY-MM-DD
 * @returns {string} - YYYY-MM-DD of the Saturday
 */
function getWeekStartSaturday(dateStr) {
  const d = new Date(dateStr + 'T12:00:00'); // noon to avoid TZ edge cases
  const dow = d.getDay(); // 0=Sun, 6=Sat
  // Days since last Saturday: Sat=0, Sun=1, Mon=2, Tue=3, Wed=4, Thu=5, Fri=6
  const daysSinceSat = (dow + 1) % 7;
  d.setDate(d.getDate() - daysSinceSat);
  return d.toISOString().split('T')[0];
}

/**
 * Get weekly compliance for a user in the current operational week.
 * @param {string} userId - telegram_id as string
 * @returns {Promise<{compliant_days: number, total_days: number, rate: number, eligible: boolean}>}
 */
async function getWeeklyCompliance(userId) {
  try {
    // Get current date in Pacific
    const nowResult = await db.queryOne(
      "SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AS today"
    );
    const todayStr = nowResult.today.toISOString
      ? nowResult.today.toISOString().split('T')[0]
      : String(nowResult.today);
    const weekStart = getWeekStartSaturday(todayStr);

    // Count days in this operational week where score >= 4 (4+ pillars logged)
    const result = await db.query(
      `SELECT checkin_date, score
       FROM coach_checkins
       WHERE telegram_id = $1::bigint
         AND checkin_date >= $2::date
         AND checkin_date <= $2::date + 6
       ORDER BY checkin_date`,
      [userId, weekStart]
    );

    const rows = result.rows;
    const compliantDays = rows.filter(r => (r.score || 0) >= 4).length;
    const totalDays = rows.length;

    // Days elapsed in the week so far (for rate calculation)
    const todayDate = new Date(todayStr + 'T12:00:00');
    const weekStartDate = new Date(weekStart + 'T12:00:00');
    const daysElapsed = Math.min(7, Math.floor((todayDate - weekStartDate) / 86400000) + 1);

    const rate = daysElapsed > 0 ? compliantDays / daysElapsed : 0;

    return {
      compliant_days: compliantDays,
      total_days: totalDays,
      days_elapsed: daysElapsed,
      rate: Math.round(rate * 100) / 100,
      eligible: rate >= 0.80,
      week_start: weekStart,
    };
  } catch (err) {
    return { error: 'Failed to get weekly compliance: ' + err.message };
  }
}

/**
 * Get full 6-week guarantee status for a user.
 * @param {string} userId - telegram_id as string
 * @returns {Promise<Object>}
 */
async function getGuaranteeStatus(userId) {
  try {
    // Get user onboarding date and current weight
    const user = await db.queryOne(
      "SELECT onboarding_completed_at, current_weight, first_name FROM coach_users WHERE telegram_id::text = $1",
      [userId]
    );
    if (!user) return { error: 'User not found' };
    if (!user.onboarding_completed_at) return { error: 'User has not completed onboarding' };

    // Get start weight (first weight_log entry for this user with source=billy)
    const startWeightRow = await db.queryOne(
      "SELECT weight FROM weight_log WHERE user_id = $1 AND source = 'billy' ORDER BY entry_date ASC LIMIT 1",
      [userId]
    );

    // Get most recent weight
    const currentWeightRow = await db.queryOne(
      "SELECT weight FROM weight_log WHERE user_id = $1 AND source = 'billy' ORDER BY entry_date DESC LIMIT 1",
      [userId]
    );

    const weightStart = startWeightRow
      ? parseFloat(startWeightRow.weight)
      : (user.current_weight ? parseFloat(user.current_weight) : null);
    const weightCurrent = currentWeightRow
      ? parseFloat(currentWeightRow.weight)
      : (user.current_weight ? parseFloat(user.current_weight) : null);
    const weightChange = (weightStart !== null && weightCurrent !== null)
      ? Math.round((weightCurrent - weightStart) * 10) / 10
      : null;

    // Determine the 6-week window start (Saturday on or after onboarding)
    const onboardDate = new Date(user.onboarding_completed_at);
    const onboardStr = onboardDate.toISOString().split('T')[0];
    const guaranteeStart = getWeekStartSaturday(onboardStr);

    // Get current date in Pacific
    const nowResult = await db.queryOne(
      "SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AS today"
    );
    const todayStr = nowResult.today.toISOString
      ? nowResult.today.toISOString().split('T')[0]
      : String(nowResult.today);

    // Calculate which week we are in (1-based)
    const guaranteeStartDate = new Date(guaranteeStart + 'T12:00:00');
    const todayDate = new Date(todayStr + 'T12:00:00');
    const daysSinceStart = Math.floor((todayDate - guaranteeStartDate) / 86400000);
    const weekNumber = Math.min(6, Math.floor(daysSinceStart / 7) + 1);

    // Get all check-ins within the 6-week guarantee window (42 days)
    const allCheckins = await db.query(
      `SELECT checkin_date, score
       FROM coach_checkins
       WHERE telegram_id = $1::bigint
         AND checkin_date >= $2::date
         AND checkin_date < $2::date + 42
       ORDER BY checkin_date`,
      [userId, guaranteeStart]
    );

    // Build week-by-week data
    const weeksData = [];
    let totalCompliant = 0;
    let totalDaysElapsed = 0;

    for (let w = 0; w < 6; w++) {
      const wStart = new Date(guaranteeStartDate);
      wStart.setDate(wStart.getDate() + (w * 7));
      const wEnd = new Date(wStart);
      wEnd.setDate(wEnd.getDate() + 6);

      const wStartStr = wStart.toISOString().split('T')[0];
      const wEndStr = wEnd.toISOString().split('T')[0];

      // Filter check-ins for this week
      const weekCheckins = allCheckins.rows.filter(r => {
        const d = r.checkin_date.toISOString
          ? r.checkin_date.toISOString().split('T')[0]
          : String(r.checkin_date);
        return d >= wStartStr && d <= wEndStr;
      });

      const compliant = weekCheckins.filter(r => (r.score || 0) >= 4).length;

      // Only count days in weeks that have started
      let daysInWeek = 0;
      if (todayDate >= wEnd) {
        daysInWeek = 7; // full week
      } else if (todayDate >= wStart) {
        daysInWeek = Math.floor((todayDate - wStart) / 86400000) + 1;
      }
      // else: future week, daysInWeek = 0

      const rate = daysInWeek > 0
        ? Math.round((compliant / daysInWeek) * 100) / 100
        : null;

      weeksData.push({
        week: w + 1,
        start: wStartStr,
        compliant_days: compliant,
        days_elapsed: daysInWeek,
        rate: rate,
      });

      totalCompliant += compliant;
      totalDaysElapsed += daysInWeek;
    }

    const overallRate = totalDaysElapsed > 0
      ? Math.round((totalCompliant / totalDaysElapsed) * 100) / 100
      : 0;

    // Pace calculation: need 10 lbs in 42 days = ~1.67 lbs/week
    const weeksElapsed = Math.max(1, daysSinceStart / 7);
    const projectedLoss = weightChange !== null
      ? Math.abs(weightChange) * (6 / weeksElapsed)
      : null;
    const onTrack = projectedLoss !== null ? projectedLoss >= 10 : null;

    return {
      user_name: user.first_name || 'Unknown',
      week_number: weekNumber,
      guarantee_start: guaranteeStart,
      weeks_data: weeksData,
      overall_rate: overallRate,
      overall_compliant_days: totalCompliant,
      overall_days_elapsed: totalDaysElapsed,
      weight_start: weightStart,
      weight_current: weightCurrent,
      weight_change: weightChange,
      projected_6wk_loss: projectedLoss !== null ? Math.round(projectedLoss * 10) / 10 : null,
      on_track: onTrack,
      guarantee_eligible: overallRate >= 0.80,
    };
  } catch (err) {
    return { error: 'Failed to get guarantee status: ' + err.message };
  }
}

/**
 * Format a pretty compliance card for messaging.
 * @param {string} userId - telegram_id as string
 * @returns {Promise<string>}
 */
async function formatComplianceCard(userId) {
  try {
    const status = await getGuaranteeStatus(userId);
    if (status.error) return 'Compliance unavailable: ' + status.error;

    const currentWeek = status.weeks_data.find(w => w.week === status.week_number);
    const thisWeekRate = currentWeek && currentWeek.rate !== null
      ? currentWeek.compliant_days + '/' + currentWeek.days_elapsed + ' days (' + Math.round(currentWeek.rate * 100) + '%)'
      : 'No data yet';
    const thisWeekIcon = currentWeek && currentWeek.rate !== null && currentWeek.rate >= 0.80
      ? '\u2705' : '\u26A0\uFE0F';

    const overallPct = Math.round(status.overall_rate * 100);
    const overallIcon = status.guarantee_eligible ? '\u2705' : '\u26A0\uFE0F';

    let weightLine = '';
    if (status.weight_start !== null && status.weight_current !== null) {
      const arrow = status.weight_change <= 0 ? '\u25BC' : '\u25B2';
      const sign = status.weight_change <= 0 ? '' : '+';
      const paceStr = status.projected_6wk_loss !== null
        ? ', pace: ' + status.projected_6wk_loss + ' lbs in 6 wks ' + (status.on_track ? '\u2705' : '\u26A0\uFE0F')
        : '';
      weightLine = 'Weight: ' + status.weight_start + ' \u2192 ' + status.weight_current +
        ' (' + arrow + sign + Math.abs(status.weight_change) + ' lbs' + paceStr + ')';
    } else {
      weightLine = 'Weight: No data';
    }

    const trackStatus = status.on_track === true
      ? 'ON TRACK'
      : (status.on_track === false ? 'BEHIND PACE' : 'TRACKING');

    const card = [
      '\uD83D\uDCCB 10-in-6 GUARANTEE STATUS',
      'Week ' + status.week_number + ' of 6',
      'This week: ' + thisWeekRate + ' ' + thisWeekIcon,
      'Overall: ' + overallPct + '% compliant ' + overallIcon,
      weightLine,
      'Status: ' + trackStatus,
    ].join('\n');

    return card;
  } catch (err) {
    return 'Compliance card error: ' + err.message;
  }
}

module.exports = {
  getWeeklyCompliance,
  getGuaranteeStatus,
  formatComplianceCard,
  getWeekStartSaturday,
};
