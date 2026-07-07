// api/routes/dashboard-stats-routes.js -- Pre-auth dashboard stats (extracted from server.js)
const express = require("express");
const router = express.Router();
const db = require("../../services/db");
const { getBadges } = require("../../handlers/achievements");

router.get('/weekly-stats', async (req, res) => {
  try {
    const userId = (req.user?.telegram_id || req.userPhone);

    // Weight trend (14 days) — from weight_log, source='billy' ONLY
    const weights = await db.query(
      "SELECT TO_CHAR(entry_date, 'YYYY-MM-DD') as entry_date, weight FROM weight_log WHERE user_id = $1 AND source = 'billy' AND entry_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - 14 ORDER BY entry_date",
      [userId]
    );

    // Current + goal weight
    const user = await db.queryOne(
      "SELECT current_weight, goal_weight, calorie_target, protein_target, current_streak, longest_streak FROM coach_users WHERE telegram_id = $1",
      [userId]
    );

    // This week's Base 6 scores from coach_checkins
    const weekScores = await db.query(
      "SELECT TO_CHAR(checkin_date, 'YYYY-MM-DD') as date, CASE WHEN sleep_hours IS NOT NULL AND sleep_hours >= 5 THEN true ELSE false END as sleep, false as food, COALESCE(exercise_logged, false) as exercise, CASE WHEN journal_text IS NOT NULL THEN true ELSE false END as journal, COALESCE(quiet_time_logged, false) as quiet_time, COALESCE(meditation_logged, false) as meditation FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date >= date_trunc('week', (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date) AND checkin_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date ORDER BY checkin_date",
      [userId]
    );

    // Sleep average (7 days) from coach_checkins
    const sleepAvg = await db.queryOne(
      "SELECT ROUND(AVG(sleep_hours)::numeric, 1) as avg_sleep FROM coach_checkins WHERE telegram_id = $1::bigint AND sleep_hours IS NOT NULL AND checkin_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - 7",
      [userId]
    );

    // Weight trend calc
    const weightRows = weights.rows || weights;
    let avgLossPerDay = 0;
    if (weightRows.length >= 2) {
      const first = parseFloat(weightRows[0].weight);
      const last = parseFloat(weightRows[weightRows.length - 1].weight);
      const days = weightRows.length - 1;
      avgLossPerDay = ((first - last) / days).toFixed(2);
    }

    // This week food stats
    const foodStats = await db.queryOne(
      "SELECT ROUND(AVG(daily_cal)::numeric) as avg_cal, ROUND(AVG(daily_prot)::numeric) as avg_protein FROM (SELECT date, SUM(calories) as daily_cal, SUM(protein_g) as daily_prot FROM food_log WHERE user_id = $1 AND date >= date_trunc('week', (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date) GROUP BY date) sub",
      [userId]
    );

    // Exercise count this week from coach_checkins
    const exerciseCount = await db.queryOne(
      "SELECT COUNT(*) as cnt FROM coach_checkins WHERE telegram_id = $1::bigint AND exercise >= 1 AND checkin_date >= date_trunc('week', (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date)",
      [userId]
    );

    // Journal count this week from coach_checkins
    const journalCount = await db.queryOne(
      "SELECT COUNT(*) as cnt FROM coach_checkins WHERE telegram_id = $1::bigint AND journal_text IS NOT NULL AND checkin_date >= date_trunc('week', (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date)",
      [userId]
    );

    // Nails streak (uses negative_habits system if available, otherwise 0)
    let nailsCurrentStreak = 0;
    try {
      const nailsStreak = await db.query(
        "SELECT slipped_at FROM negative_habit_logs WHERE telegram_id::text = $1 ORDER BY slipped_at DESC LIMIT 30",
        [userId]
      );
      // Count consecutive non-slip days (simplified)
      nailsCurrentStreak = 0;
    } catch (e) { /* table may not exist */ }

    res.json({
      weight: {
        current: parseFloat(user?.current_weight) || 0,
        goal: parseFloat(user?.goal_weight) || 0,
        trend: weightRows.map(w => ({ date: w.entry_date, weight: parseFloat(w.weight) })),
        avgLossPerDay: parseFloat(avgLossPerDay),
      },
      sleep: {
        avg7day: parseFloat(sleepAvg?.avg_sleep) || 0,
      },
      food: {
        avgCalories: parseInt(foodStats?.avg_cal) || 0,
        avgProtein: parseInt(foodStats?.avg_protein) || 0,
        calorieTarget: parseInt(user?.calorie_target) || 2200,
        proteinTarget: parseInt(user?.protein_target) || 180,
      },
      week: {
        scores: await Promise.all((weekScores.rows || weekScores).map(async (d) => {
          const dateStr = d.date || d.entry_date;
          const foodCheck = await db.queryOne(
            "SELECT COUNT(*) as cnt FROM food_log WHERE user_id = $1 AND date = $2::date",
            [userId, dateStr]
          );
          return {
            date: dateStr,
            sleep: !!d.sleep,
            food: foodCheck && parseInt(foodCheck.cnt) > 0,
            exercise: !!d.exercise,
            journal: !!d.journal,
            quiet_time: !!d.quiet_time,
            meditation: !!d.meditation,
          };
        })),
        exerciseCount: parseInt(exerciseCount?.cnt) || 0,
        journalCount: parseInt(journalCount?.cnt) || 0,
      },
      streak: {
        current: parseInt(user?.current_streak) || 0,
        longest: parseInt(user?.longest_streak) || 0,
      },
      nails: {
        currentStreak: nailsCurrentStreak,
      },
    });
  } catch (err) {
    console.error('[API] Weekly stats error:', err.message);
    res.status(500).json({ error: 'Failed to load stats' });
  }

// === Negative Habits API ===
router.get('/habits', async (req, res) => {
  try {
    const userId = req.user?.telegram_id || req.userPhone;
    const { getUserHabitStreaks } = require('./handlers/habits');
    const streaks = await getUserHabitStreaks(userId);
    res.json({ habits: streaks });
  } catch (err) {
    console.error('[API] Habits error:', err.message);
    res.status(500).json({ error: 'Failed to load habits' });
  }
});


});

// === Achievements API ===
router.get('/achievements', async (req, res) => {
  try {
    const userId = (req.user?.telegram_id || req.userPhone);

    // Get all badges with unlock status
    const allBadges = await getBadges(userId);

    // Get streak info
    const user = await db.queryOne(
      'SELECT current_streak, longest_streak, streak_paused_at FROM coach_users WHERE telegram_id = $1',
      [userId]
    );

    res.json({
      badges: allBadges.map(b => ({
        id: b.id,
        name: b.name,
        emoji: b.emoji,
        description: b.description,
        unlocked: b.unlocked,
        unlocked_at: b.unlocked_at,
      })),
      streak: {
        current: parseInt(user?.current_streak) || 0,
        longest: parseInt(user?.longest_streak) || 0,
        paused: !!user?.streak_paused_at,
      }
    });
  } catch (err) {
    console.error('[API] Achievements error:', err.message);
    res.status(500).json({ error: 'Failed to load achievements' });
  }
});

// Register POST /api/checkin (webapp Edit Today + Log Meditation)


module.exports = router;
