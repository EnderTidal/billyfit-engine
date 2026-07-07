// api/routes/stats-routes.js -- Stats, checkins, weight, journal routes (extracted from server.js)
const express = require("express");
const router = express.Router();
const db = require("../../services/db");
const { calculateLifeScore, calculateFoodScore } = require("../../handlers/checkin");


// GET /api/checkins
router.get("/checkins", async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 7;
    const userId = req.userPhone;
    const result = await db.query(
      `SELECT checkin_date, sleep, food, exercise, journal, quiet_time, meditation, score
       FROM coach_checkins WHERE telegram_id::text = $1
       ORDER BY checkin_date DESC LIMIT $2`,
      [userId, days]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: "Failed to load check-ins" });
  }
});

// GET /api/weight
router.get("/weight", async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 30;
    const userId = req.userPhone;
    const result = await db.query(
      `SELECT TO_CHAR(entry_date, 'YYYY-MM-DD') as entry_date, weight FROM weight_log
       WHERE user_id = $1 AND source = 'billy'
       ORDER BY entry_date DESC LIMIT $2`,
      [userId, days]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: "Failed to load weight data" });
  }
});

// GET /api/journal
router.get("/journal", async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 7;
    const userId = req.userPhone;
    const result = await db.query(
      `SELECT checkin_date as entry_date, journal_text FROM coach_checkins
       WHERE telegram_id = $1::bigint AND journal_text IS NOT NULL
       ORDER BY checkin_date DESC LIMIT $2`,
      [userId, days]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: "Failed to load journal" });
  }
});

// POST /api/reset
router.post("/reset", async (req, res) => {
  try {
    const userId = req.userPhone;
    console.log("[API] Reset requested for user:", userId);
    await db.query("DELETE FROM coach_checkins WHERE telegram_id::text = $1", [userId]);
    await db.query("DELETE FROM response_log WHERE user_id = $1", [userId]);
    await db.query("DELETE FROM food_log WHERE user_id = $1", [userId]);
    await db.query("DELETE FROM food_sessions WHERE user_id = $1", [userId]);
    await db.query("DELETE FROM weight_log WHERE user_id = $1", [userId]);
    await db.query("DELETE FROM workout_sessions WHERE user_id = $1", [userId]);
    await db.query("DELETE FROM exercise_sets WHERE user_id = $1", [userId]);
    await db.query("DELETE FROM conversation_history WHERE user_id = $1", [userId]);
    await db.query("DELETE FROM scheduled_messages WHERE user_id = $1", [userId]);
    await db.query(`UPDATE coach_users SET
      curriculum_week = 1, curriculum_day = 1, active_pillars = 1,
      pending_handler = NULL, pending_handler_data = NULL,
      has_logged_food = false, has_logged_weight = false,
      xp = 0
      WHERE telegram_id::text = $1`, [userId]);
    res.json({ ok: true, message: "Account data reset. Profile preserved." });
  } catch (err) {
    console.error("[API] Reset failed:", err.message);
    res.status(500).json({ error: "Reset failed: " + err.message });
  }
});


router.get('/stats', async (req, res) => {
  try {
    const userId = req.userPhone;
    const user = await db.getUser(userId);
    // calculateLifeScore already imported at top of file

    const today = "(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date";

    // --- Weight from weight_log (source='billy' ONLY) ---
    const currentWeightRow = await db.queryOne(
      `SELECT weight FROM weight_log WHERE user_id = $1 AND source = 'billy' ORDER BY entry_date DESC LIMIT 1`,
      [userId]
    );
    const prevWeightRow = await db.queryOne(
      `SELECT weight FROM weight_log WHERE user_id = $1 AND source = 'billy' ORDER BY entry_date DESC LIMIT 1 OFFSET 1`,
      [userId]
    );
    const startWeightRow = await db.queryOne(
      `SELECT weight FROM weight_log WHERE user_id = $1 AND source = 'billy' ORDER BY entry_date ASC LIMIT 1`,
      [userId]
    );

    // Weight trend (last 30 entries)
    const weightTrendResult = await db.query(
      `SELECT TO_CHAR(entry_date, 'YYYY-MM-DD') as date, weight FROM weight_log WHERE user_id = $1 AND source = 'billy' ORDER BY entry_date DESC LIMIT 30`,
      [userId]
    );
    const weight_trend = (weightTrendResult.rows || weightTrendResult).reverse();

    // --- Base 6 from coach_checkins + food_log ---
    const todayCheckin = await db.queryOne(
      `SELECT sleep_hours, exercise_logged, journal_text, quiet_time_logged, meditation_logged
       FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = ${today}`,
      [userId]
    );
    const foodLogged = await db.queryOne(
      `SELECT COUNT(*) as cnt FROM food_log WHERE user_id = $1 AND date = ${today}`,
      [userId]
    );

    // Individual pillar scores (graduated)
    const sleepScore = todayCheckin && todayCheckin.sleep_hours != null
      ? (todayCheckin.sleep_hours >= 7 ? 2 : todayCheckin.sleep_hours >= 5 ? 1 : 0) : null;
    const exerciseScore = todayCheckin && todayCheckin.exercise_logged ? 2 : null;
    const journalScore = todayCheckin && todayCheckin.journal_text ? 2 : null;
    const qtScore = todayCheckin && todayCheckin.quiet_time_logged ? 2 : null;
    const medScore = todayCheckin && todayCheckin.meditation_logged ? 2 : null;

    // Boolean base6 flags
    const b6_sleep = sleepScore != null && sleepScore > 0;
    const b6_food = parseInt(foodLogged?.cnt) > 0;
    const b6_exercise = exerciseScore != null && exerciseScore > 0;
    const b6_journal = journalScore != null && journalScore > 0;
    const b6_quiet = qtScore != null && qtScore > 0;
    const b6_meditation = medScore != null && medScore > 0;
    const b6_count = [b6_sleep, b6_food, b6_exercise, b6_journal, b6_quiet, b6_meditation].filter(Boolean).length;

    // Food totals for Life Score calculation
    const foodTotals = await db.queryOne(
      `SELECT COALESCE(SUM(calories),0) as cal, COALESCE(SUM(protein_g),0) as prot
       FROM food_log WHERE user_id = $1 AND date = ${today}`,
      [userId]
    );
    const foodCal = parseInt(foodTotals?.cal) || 0;
    const foodProt = parseInt(foodTotals?.prot) || 0;
    const calTarget = user?.calorie_target || 2300;
    const protTarget = user?.protein_target || 200;

    // Build scores object for calculateLifeScore
    const scores = {
      sleep: sleepScore != null ? sleepScore : 0,
      food: b6_food ? 2 : 0,
      exercise: exerciseScore != null ? exerciseScore : 0,
      journal: journalScore != null ? journalScore : 0,
      quiet_time: qtScore != null ? qtScore : 0,
      meditation: medScore != null ? medScore : 0,
    };

    const life_score = calculateLifeScore(scores, {
      foodCalories: foodCal,
      foodProtein: foodProt,
      calorieTarget: calTarget,
      proteinTarget: protTarget,
      sleepHours: todayCheckin?.sleep_hours || undefined,
      activePillarCount: user?.active_pillars || 6,
    });

    // --- Streak ---
    const streakResult = await db.query(
      `SELECT COUNT(*) as streak FROM (
        SELECT checkin_date, ROW_NUMBER() OVER (ORDER BY checkin_date DESC) as rn
        FROM coach_checkins WHERE telegram_id::text = $1
      ) sub WHERE checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - (rn - 1)::integer`,
      [userId]
    );

    // --- Average Base 6 (last 7 days) ---
    const avgResult = await db.query(
      `SELECT ROUND(AVG(score), 1) as avg_score FROM coach_checkins
       WHERE telegram_id::text = $1 AND checkin_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - 7`,
      [userId]
    );

    res.json({
      current_weight: currentWeightRow?.weight || user?.current_weight,
      previous_weight: prevWeightRow?.weight || currentWeightRow?.weight || user?.current_weight,
      start_weight: startWeightRow?.weight || user?.current_weight,
      goal_weight: user?.goal_weight,
      weight_trend: weight_trend,
      life_score: life_score,
      base6: {
        sleep: b6_sleep,
        food: b6_food,
        exercise: b6_exercise,
        journal: b6_journal,
        quiet_time: b6_quiet,
        meditation: b6_meditation,
        total: b6_count,
      },
      streak: parseInt(streakResult.rows[0]?.streak) || 0,
      avg_base6: parseFloat(avgResult.rows[0]?.avg_score) || 0,
      today_calories: foodCal,
      today_protein: foodProt,
      calorie_target: calTarget,
      protein_target: protTarget,
      // Weight projection
      weight_projection: (() => {
        const cw = parseFloat(currentWeightRow?.weight || user?.current_weight || 0);
        const gw = parseFloat(user?.goal_weight || 215);
        const remaining = cw - gw;
        if (remaining <= 0 || weight_trend.length < 2) return null;

        // Calculate rate from oldest to newest weight in trend
        const oldest = weight_trend[0];
        const newest = weight_trend[weight_trend.length - 1];
        if (!oldest || !newest) return null;

        const oldW = parseFloat(oldest.weight);
        const newW = parseFloat(newest.weight);
        const daysBetween = Math.max(1, Math.round((new Date(newest.date) - new Date(oldest.date)) / 86400000));
        const lbsPerDay = (oldW - newW) / daysBetween;

        if (lbsPerDay <= 0) return { rate_per_week: 0, projected_date: null, weeks_remaining: null, message: 'Weight trending up — need a deficit to project.' };

        const lbsPerWeek = lbsPerDay * 7;
        const daysToGoal = Math.ceil(remaining / lbsPerDay);
        const projDate = new Date();
        projDate.setDate(projDate.getDate() + daysToGoal);
        const weeksRemaining = Math.ceil(daysToGoal / 7);

        return {
          rate_per_week: Math.round(lbsPerWeek * 10) / 10,
          projected_date: projDate.toISOString().split('T')[0],
          weeks_remaining: weeksRemaining,
          lbs_remaining: Math.round(remaining * 10) / 10,
          message: null
        };
      })(),
      goal_text: user?.goal_type ? (user.goal_type === "lose_weight" ? "Lose weight" + (user.goal_weight ? " \u2014 " + user.goal_weight + " lbs" : "") : user.goal_type === "build_muscle" ? "Build muscle" : user.goal_type === "all" ? "Full body transformation" : "Feel better") : "",
      curriculum_week: user?.curriculum_week || 1,
      curriculum_day: user?.curriculum_day || 1,
      meal_plan: (() => { try { return user?.meal_plan ? JSON.parse(user.meal_plan) : null; } catch { return null; } })(),
    });
  } catch (err) {
    console.error('[API] Stats error:', err.message);
    res.status(500).json({ error: 'Failed to load stats' });
  }
});




// Saved Meals: List
router.get('/saved-meals', async (req, res) => {
  try {
    const userId = req.userPhone;
    const { rows } = await db.query(
      'SELECT id, name, calories, protein_g, carbs_g, fat_g, items FROM saved_meals WHERE user_id = $1 ORDER BY sort_order, name',
      [userId]
    );
    res.json(rows);
  } catch (err) {
    console.error('[API] Saved meals error:', err.message);
    res.status(500).json({ error: 'Failed to load saved meals' });
  }
});

// Saved Meals: Quick log (logs a saved meal to food_log)
router.post('/saved-meals/:id/log', async (req, res) => {
  try {
    const userId = req.userPhone;
    const { rows: meals } = await db.query('SELECT * FROM saved_meals WHERE id = $1 AND user_id = $2', [req.params.id, userId]);
    if (meals.length === 0) return res.status(404).json({ error: 'Meal not found' });
    const meal = meals[0];

    await db.query(
      "INSERT INTO food_log (user_id, date, meal_name, items, calories, protein_g, carbs_g, fat_g, data_source, logged_at) VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2, $3, $4, $5, $6, $7, 'webapp', NOW())",
      [userId, meal.name, meal.items, meal.calories, meal.protein_g, meal.carbs_g || 0, meal.fat_g || 0]
    );

    // Get updated totals
    const { rows: totals } = await db.query(
      "SELECT COALESCE(SUM(calories),0) as cal, COALESCE(SUM(protein_g),0) as prot FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
      [userId]
    );

    res.json({
      logged: meal.name,
      calories: meal.calories,
      protein: meal.protein_g,
      todayTotal: { calories: parseInt(totals.rows ? totals.rows[0].cal : totals[0]?.cal || '0'), protein: parseFloat(totals.rows ? totals.rows[0].prot : totals[0]?.prot || '0') }
    });
  } catch (err) {
    console.error('[API] Quick log error:', err.message);
    res.status(500).json({ error: 'Failed to log meal' });
  }
});

module.exports = router;
