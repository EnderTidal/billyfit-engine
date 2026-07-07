// api-routes.js — Dashboard API routes for BillyFit webapp
// Mounted at /api/dash on the Billy Engine Express app
// All routes expect auth via Bearer token or user_id query param

const express = require('express');
const router = express.Router();
const db = require('../../services/db');
const { verifyToken } = require('../../services/auth');

// CORS handled by api/router.js — removed duplicate


// === Auth middleware (skip for /go/:code redirect, skip if outer apiAuth already set userId) ===
router.use((req, res, next) => {
  if (req.path.startsWith("/go/")) return next();
  if (req.userId) return next(); // Already authenticated by outer api-auth middleware
  let token = null;
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7);
  }
  if (!token && req.query.token) {
    console.warn("[Auth] DEPRECATED: token passed via query param from", req.ip, "path:", req.path, "— Migrate to Authorization header.");
    token = req.query.token;
  }

  if (token) {
    const identity = verifyToken(token);
    if (identity) {
      req.userId = identity.telegramId || identity.phone;
    }
  }

  // Allow user_id query param ONLY if already authenticated via API key
  if (!req.userId && req.query.user_id && req.apiKeyPermissions) {
    req.userId = req.query.user_id;
  }

  if (!req.userId) {
    return res.status(401).json({ error: 'Authentication required. Pass token or user_id.' });
  }
  next();
});

// === GET /dashboard ===
router.get('/dashboard', async (req, res) => {
  try {
    const userId = req.userId;
    const user = await db.getUser(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const today = new Date().toLocaleDateString('en-CA', {timeZone: 'America/Los_Angeles'});

    // Today metrics
    let metricsResult = await db.queryOne(
      `SELECT checkin_date as entry_date, sleep_hours, steps, exercise_logged as exercise, journal_text, quiet_time_logged as quiet_time, meditation_logged as meditation, life_score, sleep, food, exercise as exercise_score, journal, quiet_time as qt_score, meditation as med_score, score FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`,
      [userId]
    );

    // Yesterday weight for trend
    const yesterdayWeight = await db.queryOne(
      `SELECT weight FROM weight_log WHERE user_id = $1 AND source = 'billy' AND entry_date < (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date ORDER BY entry_date DESC LIMIT 1`,
      [userId]
    );

    // Today food totals
    const foodTotals = await db.queryOne(
      `SELECT COALESCE(SUM(calories),0) as total_cal, COALESCE(SUM(protein_g),0) as total_protein, COALESCE(SUM(carbs_g),0) as total_carbs, COALESCE(SUM(fat_g),0) as total_fat, COUNT(*) as meal_count FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`,
      [userId]
    );

    // Base 6 from coach_checkins scores
    // Today's weight from weight_log
    const weightResult = await db.queryOne(
      `SELECT weight FROM weight_log WHERE user_id = $1 AND source = 'billy' AND entry_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date ORDER BY entry_date DESC LIMIT 1`,
      [userId]
    );
    if (metricsResult) metricsResult.weight = weightResult ? weightResult.weight : null;
    else if (weightResult) { metricsResult = { weight: weightResult.weight }; }
    const base6 = {
      sleep: (metricsResult && (metricsResult.sleep_hours >= 7 || metricsResult.sleep >= 2)) || false,
      nutrition: (foodTotals && parseInt(foodTotals.meal_count) > 0) || false,
      exercise: (metricsResult && (metricsResult.exercise || metricsResult.exercise_score >= 1)) || false,
      journal: (metricsResult && (metricsResult.journal_text || metricsResult.journal >= 1)) || false,
      quiet_time: (metricsResult && (metricsResult.quiet_time || metricsResult.qt_score >= 1)) || false,
      meditation: (metricsResult && (metricsResult.meditation || metricsResult.med_score >= 1)) || false,
    };
    const base6Score = Object.values(base6).filter(Boolean).length;

    res.json({
      user: {
        first_name: user.first_name,
        telegram_id: user.telegram_id,
        calorie_target: user.calorie_target || 2300,
        protein_target: user.protein_target || 200,
        steps_target: user.steps_target || 10000,
        goal_weight: user.goal_weight,
        wake_time: user.wake_time,
        bed_time: user.bed_time,
        learn_time: user.learn_time,
        wig_text: user.wig_text,
        dream_outcome: user.dream_outcome,
      },
      today: {
        date: today,
        life_score: (metricsResult && metricsResult.life_score) || null,
        weight: (metricsResult && metricsResult.weight) || user.current_weight || null,
        weight_yesterday: (yesterdayWeight && yesterdayWeight.weight) || null,
        steps: (metricsResult && metricsResult.steps) || 0,
        sleep_hours: (metricsResult && metricsResult.sleep_hours) || null,
        calories: parseInt(foodTotals && foodTotals.total_cal) || 0,
        protein: parseInt(foodTotals && foodTotals.total_protein) || 0,
        carbs: parseInt(foodTotals && foodTotals.total_carbs) || 0,
        fat: parseInt(foodTotals && foodTotals.total_fat) || 0,
        meal_count: parseInt(foodTotals && foodTotals.meal_count) || 0,
        base6: base6,
        base6_score: base6Score,
      },
    });
  } catch (err) {
    console.error('[API] Dashboard error:', err.message);
    res.status(500).json({ error: 'Failed to load dashboard data' });
  }
});

// === GET /weekly ===
router.get('/weekly', async (req, res) => {
  try {
    const userId = req.userId;

    const metrics = await db.query(
      `SELECT c.checkin_date as entry_date, c.sleep_hours, c.steps, wl.weight, c.exercise_logged as exercise, c.journal_text,
             c.life_score, c.sleep, c.food, c.exercise as exercise_score, c.journal, c.quiet_time as qt_score, c.meditation as med_score,
             COALESCE(f.cal, 0) as calories, COALESCE(f.prot, 0) as protein
             FROM coach_checkins c
             -- daily_metrics removed (TLB table)
             LEFT JOIN (SELECT date, SUM(calories) as cal, SUM(protein_g) as prot FROM food_log WHERE user_id = $1 GROUP BY date) f ON f.date = c.checkin_date
             LEFT JOIN weight_log wl ON wl.user_id = $1 AND wl.entry_date = c.checkin_date AND wl.source = 'billy'
             WHERE c.telegram_id = $1::bigint AND c.checkin_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - 14
             ORDER BY c.checkin_date ASC`,
      [userId]
    );

    const days = metrics.rows.map(function(row) {
      var b6 = [
        row.sleep_hours >= 7 || (row.sleep && row.sleep >= 2),
        row.exercise || (row.exercise_score && row.exercise_score >= 1),
        row.food && row.food >= 1,
        row.journal && row.journal >= 1,
        row.qt_score && row.qt_score >= 1,
        row.med_score && row.med_score >= 1,
      ];
      return {
        date: row.entry_date,
        base6_score: b6.filter(Boolean).length,
        life_score: row.life_score,
        weight: row.weight,
        steps: row.steps,
        calories: row.calories,
        protein: row.protein,
        sleep_hours: row.sleep_hours,
      };
    });

    var last7 = days.slice(-7);
    var avgLifeScore = last7.length > 0
      ? Math.round(last7.reduce(function(s, d) { return s + (d.life_score || 0); }, 0) / last7.length)
      : 0;
    var avgBase6 = last7.length > 0
      ? (last7.reduce(function(s, d) { return s + d.base6_score; }, 0) / last7.length).toFixed(1)
      : 0;

    res.json({
      days: days,
      summary: {
        avg_life_score: avgLifeScore,
        avg_base6: parseFloat(avgBase6),
        days_tracked: last7.length,
      },
    });
  } catch (err) {
    console.error('[API] Weekly error:', err.message);
    res.status(500).json({ error: 'Failed to load weekly data' });
  }
});

// === GET /settings ===
router.get("/settings", async (req, res) => {
  try {
    var userId = req.userId;
    var user = await db.queryOne(
      "SELECT first_name, goal_weight, calorie_target, protein_target, steps_target, wake_time, bed_time, learn_time, curriculum_base6_enabled, curriculum_color_enabled, interactivity_level FROM coach_users WHERE telegram_id::text = $1 OR phone_number = $1",
      [userId]
    );
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json({
      display_name: user.first_name || "",
      goal_weight: user.goal_weight,
      calorie_target: user.calorie_target,
      protein_target: user.protein_target,
      steps_target: user.steps_target,
      wake_time: user.wake_time || "07:00",
      bed_time: user.bed_time || "22:00",
      learn_time: user.learn_time || "07:30",
      base6_curriculum: user.curriculum_base6_enabled !== false,
      color_curriculum: user.curriculum_color_enabled === true,
      interactivity: user.interactivity_level || "medium",
    });
  } catch (err) {
    console.error("[API] GET Settings error:", err.message);
    res.status(500).json({ error: "Failed to load settings" });
  }
});

// === PATCH /settings ===
router.patch('/settings', async (req, res) => {
  try {
    var userId = req.userId;
    var allowed = [
      'wake_time', 'bed_time', 'learn_time',
      'calorie_target', 'protein_target', 'steps_target',
      'wig_text', 'goal_weight', 'first_name'
    ];

    var updates = {};
    for (var i = 0; i < allowed.length; i++) {
      var key = allowed[i];
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }

    var setClauses = [];
    var values = [userId];
    var idx = 2;
    var keys = Object.keys(updates);
    for (var j = 0; j < keys.length; j++) {
      setClauses.push(keys[j] + ' = $' + idx);
      values.push(updates[keys[j]]);
      idx++;
    }

    await db.query(
      'UPDATE coach_users SET ' + setClauses.join(', ') + ', updated_at = NOW() WHERE telegram_id::text = $1 OR phone_number = $1',
      values
    );

    res.json({ success: true, updated: keys });
  } catch (err) {
    console.error('[API] Settings error:', err.message);
    res.status(500).json({ error: 'Failed to update settings' });
  }
});


// === PATCH /edit-today ===
router.patch("/edit-today", async (req, res) => {
  try {
    const userId = req.userId;
    const b = req.body;

    // Input validation bounds
    const bounds = {
      sleep_hours: [0, 24], weight: [50, 600], steps: [0, 200000],
      calories: [0, 10000], protein: [0, 1000],
    };
    for (const [field, [min, max]] of Object.entries(bounds)) {
      if (b[field] != null) {
        const val = parseFloat(b[field]);
        if (isNaN(val) || val < min || val > max) {
          return res.status(400).json({ error: field + " must be between " + min + " and " + max });
        }
      }
    }

    // Collect metric fields
    const metricFields = {};
    if (b.sleep_hours != null) metricFields.sleep_hours = parseFloat(b.sleep_hours);
    if (b.steps != null) metricFields.steps = parseInt(b.steps);
    if (b.weight != null) metricFields.weight = parseFloat(b.weight);
    if (b.exercise != null) metricFields.exercise = !!b.exercise;
    if (b.journal != null) metricFields.journal = !!b.journal;
    if (b.quiet_time != null) metricFields.quiet_time = !!b.quiet_time;
    if (b.meditation != null) metricFields.meditation = !!b.meditation;
    if (b.calories != null) metricFields.calories = parseInt(b.calories);
    if (b.protein != null) metricFields.protein = parseInt(b.protein);

    const cols = Object.keys(metricFields);
    if (cols.length === 0) {
      return res.status(400).json({ error: "No valid fields provided" });
    }

    const vals = cols.map(c => metricFields[c]);

    // Build parameterized UPSERT: $1=userId, $2..$N+1=values
    const insertCols = ["user_id", "entry_date"].concat(cols);
    const insertVals = ["$1", "(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date"].concat(cols.map((_, i) => "$" + (i + 2)));
    const updateSet = cols.map((c, i) => c + " = $" + (i + 2)).join(", ");

    // Write to coach_checkins (Billy-owned)
    // Separate weight (goes to coach_users) from other fields (go to coach_checkins)
    if (metricFields.weight) {
      await db.query(`UPDATE coach_users SET current_weight = $2 WHERE phone_number = $1 OR telegram_id::text = $1`, [userId, metricFields.weight]);
      delete metricFields.weight;
    }

    // Map field names to coach_checkins columns
    const ccMapping = {
      sleep_hours: 'sleep_hours',
      steps: 'steps',
      exercise: 'exercise_logged',
      journal_text: 'journal_text',
      quiet_time: 'quiet_time_logged',
      meditation: 'meditation_logged',
    };

    const ccCols = Object.keys(metricFields).filter(k => ccMapping[k]);
    if (ccCols.length > 0) {
      const ccInsertCols = ["telegram_id", "checkin_date"].concat(ccCols.map(k => ccMapping[k]));
      const ccInsertVals = ["$1::bigint", "(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date"].concat(ccCols.map((_, i) => "$" + (i + 2)));
      const ccUpdateSet = ccCols.map((k, i) => ccMapping[k] + " = $" + (i + 2)).join(", ");
      const ccVals = ccCols.map(k => metricFields[k]);

      const ccSql = "INSERT INTO coach_checkins (" + ccInsertCols.join(", ") + ") " +
        "VALUES (" + ccInsertVals.join(", ") + ") " +
        "ON CONFLICT (telegram_id, checkin_date) DO UPDATE SET " + ccUpdateSet;

      await db.query(ccSql, [userId].concat(ccVals));
    }

    // If calories or protein were set, also upsert food_log as "Manual Override"
    if (b.calories != null || b.protein != null) {
      const cal = b.calories != null ? parseInt(b.calories) : 0;
      const prot = b.protein != null ? parseInt(b.protein) : 0;
      // Delete existing manual override for today, then insert fresh
      await db.query(
        "DELETE FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AND meal_name = $2",
        [userId, "Manual Override"]
      );
      // Get current food_log totals (non-manual) for today
      const existing = await db.queryOne(
        "SELECT COALESCE(SUM(calories),0) as cal, COALESCE(SUM(protein_g),0) as prot FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AND meal_name != $2",
        [userId, "Manual Override"]
      );
      const diffCal = cal - (parseInt(existing.cal) || 0);
      const diffProt = prot - (parseInt(existing.prot) || 0);
      if (diffCal > 0 || diffProt > 0) {
        await db.query(
          "INSERT INTO food_log (user_id, date, meal_name, items, calories, protein_g, carbs_g, fat_g) VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2, $3, $4, $5, 0, 0)",
          [userId, "Manual Override", "Dashboard edit", Math.max(0, diffCal), Math.max(0, diffProt)]
        );
      }
    }

    // If weight was set, also update coach_users.current_weight
    if (b.weight != null) {
      await db.query(
        "UPDATE coach_users SET current_weight = $2, updated_at = NOW() WHERE telegram_id::text = $1 OR phone_number = $1",
        [userId, parseFloat(b.weight)]
      );
    }

    console.log("[API] Edit-today saved for user", userId, "fields:", cols.join(", "));
    res.json({ success: true, updated: cols });
  } catch (err) {
    console.error("[API] Edit-today error:", err.message);
    res.status(500).json({ error: "Failed to save today data" });
  }
});

module.exports = router;

// Magic link redirect (proxied from Cloudflare Pages)
router.get('/go/:code', async (req, res) => {
  try {
    const result = await db.query('SELECT token FROM magic_links WHERE code = $1 AND expires_at > NOW()', [req.params.code]);
    if (result.rows.length === 0) return res.redirect('https://billyfitcoach.com/');
    res.redirect('https://billyfitcoach.com/?token=' + result.rows[0].token);
  } catch (err) {
    res.redirect('https://billyfitcoach.com/');
  }
});

// === Data Export ===
router.get('/export', async (req, res) => {
  try {
    const userId = req.userId;
    const user = await db.queryOne('SELECT first_name, goal_type, current_weight, calorie_target, protein_target, steps_target, wig_text, onboarding_completed_at FROM coach_users WHERE phone_number = $1 OR telegram_id::text = $1', [userId]);
    const metrics = await db.query(`SELECT c.checkin_date as entry_date, c.sleep_hours, c.steps, wl.weight, c.exercise_logged as exercise, c.journal_text, COALESCE(f.cal, 0) as calories, COALESCE(f.prot, 0) as protein, c.score as life_score, c.sleep, c.food, c.journal, c.quiet_time, c.meditation FROM coach_checkins c LEFT JOIN weight_log wl ON wl.user_id = $1 AND wl.entry_date = c.checkin_date AND wl.source = 'billy' LEFT JOIN (SELECT date, SUM(calories) as cal, SUM(protein_g) as prot FROM food_log WHERE user_id = $1 GROUP BY date) f ON f.date = c.checkin_date WHERE c.telegram_id::text = $1 ORDER BY c.checkin_date DESC LIMIT 90`, [userId]);;
    const food = await db.query('SELECT date, meal_name, items, calories, protein_g, carbs_g, fat_g FROM food_log WHERE user_id = $1 ORDER BY date DESC, logged_at DESC LIMIT 500', [userId]);
    const checkins = await db.query('SELECT checkin_date, sleep, food, exercise, journal, quiet_time, meditation, score FROM coach_checkins WHERE telegram_id::text = $1 ORDER BY checkin_date DESC LIMIT 90', [userId]);

    res.json({
      exported_at: new Date().toISOString(),
      user: user || {},
      daily_metrics: metrics.rows,
      food_log: food.rows,
      checkins: checkins.rows,
    });
  } catch (err) {
    console.error('[Export] Failed:', err.message);
    res.status(500).json({ error: 'Export failed' });
  }
});

// CSV export
router.get('/export/csv', async (req, res) => {
  try {
    const userId = req.userId;
    const metrics = await db.query(`SELECT c.checkin_date as entry_date, c.sleep_hours, c.steps, wl.weight, c.exercise_logged as exercise, COALESCE(f.cal, 0) as calories, COALESCE(f.prot, 0) as protein, c.score as life_score FROM coach_checkins c LEFT JOIN weight_log wl ON wl.user_id = $1 AND wl.entry_date = c.checkin_date AND wl.source = 'billy' LEFT JOIN (SELECT date, SUM(calories) as cal, SUM(protein_g) as prot FROM food_log WHERE user_id = $1 GROUP BY date) f ON f.date = c.checkin_date WHERE c.telegram_id::text = $1 ORDER BY c.checkin_date ASC`, [userId]);;

    let csv = 'date,sleep_hours,steps,weight,exercise,calories,protein,life_score\n';
    metrics.rows.forEach(r => {
      csv += [r.entry_date, r.sleep_hours||'', r.steps||'', r.weight||'', r.exercise||'', r.calories||'', r.protein||'', r.life_score||''].join(',') + '\n';
    });

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=billyfit-export.csv');
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: 'CSV export failed' });
  }
});
