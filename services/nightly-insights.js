// LAST MODIFIED: 2026-05-09 — Per-user mise en place: nutrition trends, weight trajectory, exercise volume, RP landmarks
// services/nightly-insights.js — Mise en place: compute user insights overnight
// Runs at 3 AM Pacific. Pre-cooks analysis so Billy can serve it fresh.

const db = require('./db');
const { getTodayTargets } = require('../utils/daily-targets');

// Minimum calories to count a day in weekly averages (filters incomplete logging days)
const MIN_CAL_FOR_WEEKLY_AVG = 1200;

/**
 * Compute insights for a single user
 */
async function computeUserInsights(userId) {
  const today = "(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date";
  const insights = {};

  // 1. NUTRITION: 7-day rolling averages + target adherence
  try {
    const food = await db.query(`
      SELECT date,
             SUM(calories) as cal, SUM(protein_g) as protein,
             SUM(carbs_g) as carbs, SUM(fat_g) as fat
      FROM food_log
      WHERE user_id = $1 AND date >= ${today} - INTERVAL '7 days'
      GROUP BY date ORDER BY date DESC
    `, [userId]);

    const user = await db.queryOne(`
      SELECT calorie_target, protein_target, cal_schedule, protein_schedule FROM coach_users
      WHERE phone_number = $1 OR telegram_id::text = $1
    `, [userId]);

    if (food.rows.length > 0 && user) {
      const days = food.rows.filter(d => (d.cal || 0) >= MIN_CAL_FOR_WEEKLY_AVG);
      if (days.length === 0) { insights.nutrition = { days_logged: 0, note: 'All days under ' + MIN_CAL_FOR_WEEKLY_AVG + ' cal threshold' }; } else {
      const avgCal = Math.round(days.reduce((s, d) => s + (d.cal || 0), 0) / days.length);
      const avgProt = Math.round(days.reduce((s, d) => s + (d.protein || 0), 0) / days.length);
      const calDaysOnTarget = days.filter(d => {
        const dayNames = ['sun','mon','tue','wed','thu','fri','sat'];
        const dayKey = dayNames[new Date(d.date).getDay()];
        const dayTarget = (user.cal_schedule && user.cal_schedule[dayKey]) ? user.cal_schedule[dayKey] : user.calorie_target;
        return d.cal >= dayTarget * 0.9 && d.cal <= dayTarget * 1.1;
      }).length;
      const protDaysOnTarget = days.filter(d => {
        const dayNames = ['sun','mon','tue','wed','thu','fri','sat'];
        const dayKey = dayNames[new Date(d.date).getDay()];
        const dayTarget = (user.protein_schedule && user.protein_schedule[dayKey]) ? user.protein_schedule[dayKey] : user.protein_target;
        return d.protein >= dayTarget * 0.9;
      }).length;

      // Day-of-week pattern
      const dayTotals = {};
      days.forEach(d => {
        const dow = new Date(d.date).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'America/Los_Angeles' });
        dayTotals[dow] = d.cal || 0;
      });
      const worstDay = Object.entries(dayTotals).sort((a, b) => a[1] - b[1])[0];

      insights.nutrition = {
        days_logged: days.length,
        days_excluded: food.rows.length - days.length,
        avg_calories: avgCal,
        avg_protein: avgProt,
        cal_target: user.calorie_target,
        prot_target: user.protein_target,
        cal_adherence: `${calDaysOnTarget}/${days.length}`,
        prot_adherence: `${protDaysOnTarget}/${days.length}`,
        cal_delta: avgCal - user.calorie_target,
        prot_delta: avgProt - user.protein_target,
        worst_day: worstDay ? { day: worstDay[0], calories: worstDay[1] } : null,
      };
    } // end days.length > 0
    }
  } catch (e) { insights.nutrition_error = e.message; }

  // 2. WEIGHT: trajectory + projected goal date
  try {
    const weights = await db.query(`
      SELECT entry_date, weight FROM weight_log
      WHERE user_id = $1 AND source = 'billy'
      ORDER BY entry_date DESC LIMIT 14
    `, [userId]);

    const user = await db.queryOne(`
      SELECT goal_weight, current_weight FROM coach_users
      WHERE phone_number = $1 OR telegram_id::text = $1
    `, [userId]);

    if (weights.rows.length >= 4 && user) {
      const latest = weights.rows[0].weight;
      const oldest = weights.rows[weights.rows.length - 1].weight;
      const daySpan = Math.max(1, (new Date(weights.rows[0].entry_date) - new Date(weights.rows[weights.rows.length - 1].entry_date)) / 86400000);
      const lbsPerDay = (latest - oldest) / daySpan;
      const lbsPerWeek = lbsPerDay * 7;

      // Guard: require daySpan >= 7 for reliable trend
      const trendReliable = daySpan >= 7;

      let projectedGoalDate = null;
      if (trendReliable && user.goal_weight && lbsPerWeek !== 0) {
        const remaining = latest - parseFloat(user.goal_weight);
        const weeksToGoal = Math.abs(remaining / lbsPerWeek);
        const goalDate = new Date();
        goalDate.setDate(goalDate.getDate() + weeksToGoal * 7);
        projectedGoalDate = goalDate.toISOString().split('T')[0];
      }

      insights.weight = {
        current: latest,
        trend_lbs_per_week: trendReliable ? Math.round(lbsPerWeek * 10) / 10 : null,
        trend_note: trendReliable ? null : "Need more data for reliable trend (daySpan: " + daySpan + ", entries: " + weights.rows.length + ")",
        entries_14d: weights.rows.length,
        goal: user.goal_weight ? parseFloat(user.goal_weight) : null,
        projected_goal_date: projectedGoalDate,
      };
    }
  } catch (e) { insights.weight_error = e.message; }

  // 3. BASE 6: weekly scores + weakest pillar
  try {
    const checkins = await db.query(`
      SELECT checkin_date, sleep, food, exercise, journal, quiet_time, meditation, score
      FROM coach_checkins
      WHERE telegram_id::text = $1 AND checkin_date >= ${today} - INTERVAL '7 days'
      ORDER BY checkin_date DESC
    `, [userId]);

    if (checkins.rows.length > 0) {
      const pillars = ['sleep', 'food', 'exercise', 'journal', 'quiet_time', 'meditation'];
      const avgs = {};
      pillars.forEach(p => {
        const vals = checkins.rows.map(r => r[p]).filter(v => v != null);
        avgs[p] = vals.length > 0 ? Math.round(vals.reduce((s, v) => s + v, 0) / vals.length * 10) / 10 : null;
      });

      const sorted = Object.entries(avgs).filter(([, v]) => v != null).sort((a, b) => a[1] - b[1]);
      const weakest = sorted.length > 0 ? sorted[0] : null;
      const strongest = sorted.length > 0 ? sorted[sorted.length - 1] : null;
      // If weakest and strongest are the same pillar (insufficient variance), null both
      const hasDiversity = weakest && strongest && weakest[0] !== strongest[0];

      insights.base6 = {
        days_checked_in: checkins.rows.length,
        averages: avgs,
        weakest_pillar: hasDiversity ? weakest[0] : null,
        strongest_pillar: hasDiversity ? strongest[0] : null,
        avg_score: Math.round(checkins.rows.reduce((s, r) => s + (r.score || 0), 0) / checkins.rows.length * 10) / 10,
      };
    }
  } catch (e) { insights.base6_error = e.message; }

  // 4. EXERCISE: frequency this week + volume analysis
  try {
    const workouts = await db.query(`
      SELECT COUNT(*) as cnt FROM workout_sessions
      WHERE telegram_id::text = $1 AND created_at >= ${today} - INTERVAL '7 days'
    `, [userId]);

    // Volume analysis: join exercise_sets -> exercise_library via exercise_id (UUID)
    // exercise_library.muscle_group is VARCHAR (single group per exercise)
    const volumeResult = await db.query(`
      SELECT el.muscle_group, COUNT(es.id) as total_sets
      FROM exercise_sets es
      JOIN workout_sessions ws ON es.session_id = ws.id
      LEFT JOIN exercise_library el ON es.exercise_id = el.id
      WHERE ws.telegram_id::text = $1 AND ws.created_at >= ${today} - INTERVAL '7 days'
        AND el.muscle_group IS NOT NULL
      GROUP BY el.muscle_group
    `, [userId]);

    // Aggregate sets per muscle group (already grouped by the query)
    const groupSets = {};
    for (const row of volumeResult.rows) {
      if (!row.muscle_group) continue;
      const key = row.muscle_group.toLowerCase().trim();
      const sets = parseInt(row.total_sets || 0);
      groupSets[key] = (groupSets[key] || 0) + sets;
    }

    // Build per-group analysis
    const volumeAnalysis = {};
    const volumeNotices = [];
    for (const [group, sets] of Object.entries(groupSets)) {
      const lm = VOLUME_LANDMARKS[group];
      if (!lm) {
        volumeAnalysis[group] = { sets, zone: 'unknown (no landmark data)' };
        continue;
      }
      const zone = getVolumeZone(sets, lm);
      volumeAnalysis[group] = { sets, zone, mev: lm.mev, mav: lm.mav, mrv: lm.mrv };
      volumeNotices.push(volumeNotice(group, sets, zone, lm));
    }

    // Push/pull imbalance detection
    const pushTotal = (groupSets['chest'] || 0) + (groupSets['shoulders'] || 0) + (groupSets['triceps'] || 0);
    const pullTotal = (groupSets['back'] || 0) + (groupSets['biceps'] || 0);
    let pushPullRatio = null;
    let pushPullWarning = null;
    if (pullTotal > 0) {
      pushPullRatio = Math.round((pushTotal / pullTotal) * 100) / 100;
      if (pushPullRatio > 1.5) {
        pushPullWarning = 'Push-heavy imbalance: push ' + pushTotal + ' sets vs pull ' + pullTotal + ' sets (ratio ' + pushPullRatio + ':1). Add more back/bicep work.';
      } else if (pushPullRatio < 0.67) {
        pushPullWarning = 'Pull-heavy imbalance: push ' + pushTotal + ' sets vs pull ' + pullTotal + ' sets (ratio ' + pushPullRatio + ':1). Add more chest/shoulder/tricep work.';
      }
    } else if (pushTotal > 0) {
      pushPullWarning = 'All push, no pull this week: ' + pushTotal + ' push sets with zero pull sets. Add back/bicep work.';
    }

    if (pushPullWarning) {
      volumeNotices.push(pushPullWarning);
    }

    insights.exercise = {
      workouts_this_week: parseInt(workouts.rows[0]?.cnt || 0),
      volume_by_group: volumeAnalysis,
      push_sets: pushTotal,
      pull_sets: pullTotal,
      push_pull_ratio: pushPullRatio,
      push_pull_warning: pushPullWarning,
      volume_notices: volumeNotices,
    };
  } catch (e) { insights.exercise_error = e.message; }

  // 5. ENGAGEMENT: days since last message
  try {
    const last = await db.queryOne(`
      SELECT last_message_at FROM coach_users
      WHERE phone_number = $1 OR telegram_id::text = $1
    `, [userId]);

    if (last && last.last_message_at) {
      const daysSince = Math.floor((Date.now() - new Date(last.last_message_at).getTime()) / 86400000);
      insights.engagement = {
        days_since_last_message: daysSince,
        status: daysSince === 0 ? 'active' : daysSince <= 2 ? 'recent' : daysSince <= 7 ? 'cooling' : 'silent',
      };
    }
  } catch (e) { insights.engagement_error = e.message; }

  // 6. GENERATE PLAIN ENGLISH "I NOTICED" INSIGHTS
  const notices = [];

  if (insights.nutrition) {
    const n = insights.nutrition;
    if (n.prot_delta < -20) notices.push(`Protein has averaged ${n.avg_protein}g — that's ${Math.abs(n.prot_delta)}g under your ${n.prot_target}g target.`);
    if (n.cal_delta < -300) notices.push(`You're averaging ${n.avg_calories} cal — ${Math.abs(n.cal_delta)} under target. Undereating can slow metabolism.`);
    if (n.cal_delta > 300) {
      if (n.days_logged >= 3) notices.push(`Averaging ${n.avg_calories} cal — ${n.cal_delta} over target this week.`);
      else notices.push(`Averaging ${n.avg_calories} cal — ${n.cal_delta} over target (based on only ${n.days_logged} day(s) logged).`);
    }
    if (n.worst_day) notices.push(`${n.worst_day.day} tends to be your lowest day (${n.worst_day.calories} cal). Worth planning ahead for.`);
  }

  if (insights.weight && insights.weight.trend_lbs_per_week !== null && insights.weight.trend_lbs_per_week) {
    const w = insights.weight;
    if (w.trend_lbs_per_week < -2.5) notices.push(`Losing ${Math.abs(w.trend_lbs_per_week)} lbs/week — that's aggressive. Risk of muscle loss above 1-1.5% bodyweight/week.`);
    if (w.trend_lbs_per_week > 0.5 && w.goal && w.current > w.goal) notices.push(`Weight trending up ${w.trend_lbs_per_week} lbs/week while goal is ${w.goal} lbs.`);
    if (w.projected_goal_date) notices.push(`At current pace, you'd hit ${w.goal} lbs around ${w.projected_goal_date}.`);
  }

  if (insights.base6 && insights.base6.weakest_pillar) {
    notices.push(`Weakest pillar this week: ${insights.base6.weakest_pillar} (avg ${insights.base6.averages[insights.base6.weakest_pillar]}/2). That's your cascade bottleneck.`);
  }

  if (insights.engagement && insights.engagement.days_since_last_message > 2) {
    notices.push(`Haven't heard from you in ${insights.engagement.days_since_last_message} days.`);
  }

  // Exercise volume notices
  if (insights.exercise && insights.exercise.volume_notices) {
    notices.push(...insights.exercise.volume_notices);
  }

  insights.notices = notices;

  return insights;
}

/**
 * Run nightly insights for ALL active users
 */
async function runNightlyInsights() {
  console.log('[Insights] Starting nightly computation...');
  const today = "(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date";

  const users = await db.query(`
    SELECT telegram_id::text as user_id FROM coach_users
    WHERE onboarding_step = 0 AND paused = false AND telegram_id IS NOT NULL
  `);

  let success = 0;
  for (const user of users.rows) {
    try {
      const insights = await computeUserInsights(user.user_id);
      await db.query(`
        INSERT INTO user_insights (user_id, insight_date, insights, computed_at)
        VALUES ($1, ${today}, $2, NOW())
        ON CONFLICT (user_id, insight_date) DO UPDATE SET insights = $2, computed_at = NOW()
      `, [user.user_id, JSON.stringify(insights)]);
      success++;
    } catch (e) {
      console.error(`[Insights] Failed for ${user.user_id}:`, e.message);
    }
  }

  console.log(`[Insights] Done. ${success}/${users.rows.length} users computed.`);
}

module.exports = { computeUserInsights, runNightlyInsights };
