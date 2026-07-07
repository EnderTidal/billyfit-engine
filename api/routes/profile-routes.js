// api/routes/profile-routes.js — Profile API routes (extracted from server.js)
const express = require("express");
const router = express.Router();
const db = require("../../services/db");

// GET /api/profile
router.get("/", async (req, res) => {
  try {
    const user = await db.getUser(req.userPhone);
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json({
      first_name: user.first_name,
      goal_type: user.goal_type,
      current_weight: user.current_weight,
      goal_weight: user.goal_weight,
      start_weight: user.start_weight || user.current_weight,
      wake_time: user.wake_time,
      bed_time: user.bed_time,
      interactivity_level: user.interactivity_level,
      curriculum_week: user.curriculum_week,
      curriculum_day: user.curriculum_day,
      active_pillars: user.active_pillars || 1,
      calorie_target: user.calorie_target,
      protein_target: user.protein_target,
      cal_schedule: user.cal_schedule,
      protein_schedule: user.protein_schedule,
      step_goal: user.step_goal,
      channel: user.channel,
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to load profile" });
  }
});

// PUT /api/profile
router.put("/", async (req, res) => {
  try {
    const userId = req.userPhone;
    const allowed = ["first_name", "goal_weight", "wake_time", "bed_time", "interactivity_level"];
    const updates = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: "No valid fields to update" });
    }
    const setClauses = [];
    const values = [userId];
    let idx = 2;
    for (const [key, val] of Object.entries(updates)) {
      setClauses.push(key + " = $" + idx);
      values.push(val);
      idx++;
    }
    await db.query(
      "UPDATE coach_users SET " + setClauses.join(", ") + " WHERE phone_number = $1 OR telegram_id::text = $1",
      values
    );
    res.json({ success: true, updated: Object.keys(updates) });
  } catch (err) {
    res.status(500).json({ error: "Failed to update profile" });
  }
});

module.exports = router;
