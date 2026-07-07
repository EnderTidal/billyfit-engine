// api/routes/settings-routes.js — Settings API routes (extracted from server.js)
const express = require("express");
const router = express.Router();
const db = require("../../services/db");

// GET /api/settings
router.get("/", async (req, res) => {
  try {
    const user = await db.getUser(req.userPhone);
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

// PUT /api/settings
router.put("/", async (req, res) => {
  try {
    const userId = req.userPhone;
    const updates = {};
    if (req.body.display_name !== undefined) updates.first_name = req.body.display_name;
    if (req.body.goal_weight !== undefined) updates.goal_weight = req.body.goal_weight;
    if (req.body.calorie_target !== undefined) updates.calorie_target = req.body.calorie_target;
    if (req.body.protein_target !== undefined) updates.protein_target = req.body.protein_target;
    if (req.body.steps_target !== undefined) updates.steps_target = req.body.steps_target;
    if (req.body.wake_time !== undefined) updates.wake_time = req.body.wake_time;
    if (req.body.bed_time !== undefined) updates.bed_time = req.body.bed_time;
    if (req.body.learn_time !== undefined) updates.learn_time = req.body.learn_time;
    if (req.body.interactivity !== undefined) updates.interactivity_level = req.body.interactivity;
    if (req.body.cal_schedule !== undefined) updates.cal_schedule = JSON.stringify(req.body.cal_schedule);
    if (req.body.protein_schedule !== undefined) updates.protein_schedule = JSON.stringify(req.body.protein_schedule);
    if (req.body.step_goal !== undefined) updates.step_goal = req.body.step_goal;
    // BUG FIX: curriculum toggles were silently dropped — now persisted
    if (req.body.base6_curriculum !== undefined) updates.curriculum_base6_enabled = !!req.body.base6_curriculum;
    if (req.body.color_curriculum !== undefined) updates.curriculum_color_enabled = !!req.body.color_curriculum;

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
    console.error("[API] PUT Settings error:", err.message);
    res.status(500).json({ error: "Failed to update settings" });
  }
});

module.exports = router;
