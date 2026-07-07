// routes/admin-curriculum.js — Admin endpoints for curriculum + quiz editing
const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const router = express.Router();

const CURRICULUM_DIR = path.join(__dirname, "..", "curriculum");

const WEEK_FILES = {
  1: "week1-activation.json",
  2: "week2-food.json",
  3: "week3-exercise.json",
  4: "week4-journal.json",
  5: "week5-journal-qt.json",
  6: "week6-meditation.json",
};

function adminAuth(req, res, next) {
  const token = (req.headers.authorization || "").replace("Bearer ", "");
  const adminToken = process.env.BILLY_ADMIN_TOKEN;
  if (!adminToken) {
    return res.status(500).json({ error: "BILLY_ADMIN_TOKEN not configured on server" });
  }
  if (!token) {
    return res.status(401).json({ error: "Invalid admin token" });
  }
  // Timing-safe comparison: hash both to ensure equal length
  const tokenHash = crypto.createHash("sha256").update(token).digest();
  const adminHash = crypto.createHash("sha256").update(adminToken).digest();
  if (!crypto.timingSafeEqual(tokenHash, adminHash)) {
    return res.status(401).json({ error: "Invalid admin token" });
  }
  next();
}

// CORS handled by api/router.js — removed duplicate


router.use(adminAuth);

router.get("/curriculum", (req, res) => {
  try {
    const weeks = {};
    for (const [num, file] of Object.entries(WEEK_FILES)) {
      const filePath = path.join(CURRICULUM_DIR, file);
      if (fs.existsSync(filePath)) {
        const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
        weeks[num] = { pillar: data.pillar, title: data.title, days: data.days ? data.days.length : 0 };
      }
    }
    res.json(weeks);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/curriculum/:week", (req, res) => {
  try {
    const weekNum = parseInt(req.params.week);
    const file = WEEK_FILES[weekNum];
    if (!file) return res.status(404).json({ error: "Invalid week number (1-6)" });
    const filePath = path.join(CURRICULUM_DIR, file);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Curriculum file not found" });
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/curriculum/:week/:day", (req, res) => {
  try {
    const weekNum = parseInt(req.params.week);
    const dayNum = parseInt(req.params.day);
    const file = WEEK_FILES[weekNum];
    if (!file) return res.status(404).json({ error: "Invalid week number (1-6)" });
    const filePath = path.join(CURRICULUM_DIR, file);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Curriculum file not found" });
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const day = data.days ? data.days.find(function(d) { return d.day === dayNum; }) : null;
    if (!day) return res.status(404).json({ error: "Day " + dayNum + " not found in week " + weekNum });
    res.json(day);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put("/curriculum/:week", (req, res) => {
  try {
    const weekNum = parseInt(req.params.week);
    const file = WEEK_FILES[weekNum];
    if (!file) return res.status(400).json({ error: "Invalid week number (1-6)" });
    const filePath = path.join(CURRICULUM_DIR, file);
    if (fs.existsSync(filePath)) {
      fs.copyFileSync(filePath, filePath + ".bak");
    }
    fs.writeFileSync(filePath, JSON.stringify(req.body, null, 2), "utf8");
    res.json({ success: true, file: file });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put("/curriculum/:week/:day", (req, res) => {
  try {
    const weekNum = parseInt(req.params.week);
    const dayNum = parseInt(req.params.day);
    const file = WEEK_FILES[weekNum];
    if (!file) return res.status(400).json({ error: "Invalid week number (1-6)" });
    const filePath = path.join(CURRICULUM_DIR, file);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Curriculum file not found" });
    var data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    var dayIdx = data.days ? data.days.findIndex(function(d) { return d.day === dayNum; }) : -1;
    if (dayIdx === -1) return res.status(404).json({ error: "Day " + dayNum + " not found" });
    fs.copyFileSync(filePath, filePath + ".bak");
    data.days[dayIdx] = Object.assign({}, req.body, { day: dayNum });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/quizzes", (req, res) => {
  try {
    const filePath = path.join(CURRICULUM_DIR, "quizzes.json");
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "quizzes.json not found" });
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/quizzes/:week", (req, res) => {
  try {
    const filePath = path.join(CURRICULUM_DIR, "quizzes.json");
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "quizzes.json not found" });
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const week = data[req.params.week];
    if (!week) return res.status(404).json({ error: "Week " + req.params.week + " not found" });
    res.json(week);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put("/quizzes/:week", (req, res) => {
  try {
    const filePath = path.join(CURRICULUM_DIR, "quizzes.json");
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: "quizzes.json not found" });
    var data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    fs.copyFileSync(filePath, filePath + ".bak");
    data[req.params.week] = req.body;
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
    res.json({ success: true, week: req.params.week });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});



// ═══════════════════════════════════════════════════════
// Admin Dashboard API endpoints
// ═══════════════════════════════════════════════════════

const db = require("../services/db");

// GET /api/admin/users — list all users with stats
router.get("/users", async (req, res) => {
  try {
    const result = await db.query(`
      SELECT
        cu.first_name,
        cu.telegram_id,
        cu.onboarding_step,
        cu.curriculum_week,
        cu.curriculum_day,
        cu.last_message_at,
        cu.created_at,
        COALESCE(streak.cnt, 0) as current_streak
      FROM coach_users cu
      LEFT JOIN LATERAL (
        SELECT COUNT(*) as cnt FROM (
          SELECT checkin_date, ROW_NUMBER() OVER (ORDER BY checkin_date DESC) as rn
          FROM coach_checkins WHERE telegram_id = cu.telegram_id
        ) sub WHERE checkin_date = CURRENT_DATE - (rn - 1)::integer
      ) streak ON true
      ORDER BY cu.last_message_at DESC NULLS LAST
    `);

    const onboarded = result.rows.filter(r => r.onboarding_step === 0 && r.first_name).length;
    const active24h = result.rows.filter(r => {
      if (!r.last_message_at) return false;
      return (Date.now() - new Date(r.last_message_at).getTime()) < 86400000;
    }).length;

    res.json({
      total_users: result.rows.length,
      onboarded_count: onboarded,
      active_24h: active24h,
      users: result.rows,
    });
  } catch (err) {
    console.error("[Admin] Users query failed:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/activity — recent activity feed
router.get("/activity", async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 20;
    const result = await db.query(`
      SELECT
        rl.created_at as timestamp,
        cu.first_name as user_name,
        rl.user_id,
        rl.intent,
        rl.user_message,
        rl.billy_response
      FROM response_log rl
      LEFT JOIN coach_users cu ON (cu.telegram_id::text = rl.user_id OR cu.phone_number = rl.user_id)
      ORDER BY rl.created_at DESC
      LIMIT $1
    `, [limit]);
    res.json(result.rows);
  } catch (err) {
    console.error("[Admin] Activity query failed:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/escalations — open escalations
router.get("/escalations", async (req, res) => {
  try {
    const result = await db.query(`
      SELECT
        el.*,
        cu.first_name
      FROM escalation_log el
      LEFT JOIN coach_users cu ON (cu.telegram_id::text = el.user_id OR cu.phone_number = el.user_id)
      WHERE el.resolved_at IS NULL
      ORDER BY el.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error("[Admin] Escalations query failed:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/stats — dashboard overview stats
router.get("/stats", async (req, res) => {
  try {
    const [users, waitlist, foodToday, escalations] = await Promise.all([
      db.query("SELECT COUNT(*) as total, COUNT(CASE WHEN onboarding_step = 0 AND first_name IS NOT NULL THEN 1 END) as onboarded, COUNT(CASE WHEN last_message_at > NOW() - INTERVAL '24 hours' THEN 1 END) as active_24h FROM coach_users"),
      db.query("SELECT COUNT(*) as cnt FROM beta_waitlist"),
      db.query("SELECT COUNT(*) as cnt, COALESCE(SUM(calories), 0) as total_cal FROM food_log WHERE date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date"),
      db.query("SELECT COUNT(*) as cnt FROM escalation_log WHERE resolved_at IS NULL"),
    ]);

    res.json({
      total_users: parseInt(users.rows[0].total),
      onboarded: parseInt(users.rows[0].onboarded),
      active_24h: parseInt(users.rows[0].active_24h),
      waitlist: parseInt(waitlist.rows[0].cnt),
      food_logs_today: parseInt(foodToday.rows[0].cnt),
      total_calories_today: parseInt(foodToday.rows[0].total_cal),
      open_escalations: parseInt(escalations.rows[0].cnt),
    });
  } catch (err) {
    console.error("[Admin] Stats query failed:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/feedback — list all feedback
router.get("/feedback", async (req, res) => {
  try {
    const result = await db.query(
      "SELECT * FROM feedback ORDER BY created_at DESC LIMIT 50"
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
