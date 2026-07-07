// api/routes/curriculum-routes.js -- Curriculum API routes (extracted from server.js)
const express = require("express");
const router = express.Router();
const db = require("../../services/db");
const curriculumData = require("../../curriculum/cascade-curriculum.json");

// GET /api/curriculum
router.get("/", async (req, res) => {
  try {
    const user = await db.getUser(req.userPhone);
    const userDay = user?.curriculum_day || 1;
    const index = curriculumData.weeks.map(w => ({
      week: w.week,
      title: w.title,
      days: w.days.map(d => ({
        day: d.day,
        title: d.title,
        locked: d.day > userDay,
        completed: d.day < userDay,
        current: d.day === userDay,
      })),
    }));
    res.json({ weeks: index, current_day: userDay });
  } catch (err) {
    console.error("[Curriculum] Index error:", err.message);
    res.status(500).json({ error: "Failed to load curriculum" });
  }
});

// GET /api/curriculum/day/:day
router.get("/day/:day", async (req, res) => {
  try {
    const dayNum = parseInt(req.params.day);
    if (isNaN(dayNum) || dayNum < 1 || dayNum > 42) {
      return res.status(400).json({ error: "Invalid day number (1-42)" });
    }
    const user = await db.getUser(req.userPhone);
    const userDay = user?.curriculum_day || 1;
    let lesson = null;
    let weekInfo = null;
    for (const w of curriculumData.weeks) {
      const found = w.days.find(d => d.day === dayNum);
      if (found) {
        lesson = found;
        weekInfo = { week: w.week, title: w.title };
        break;
      }
    }
    if (!lesson) return res.status(404).json({ error: "Day not found" });
    res.json({
      ...lesson,
      week: weekInfo.week,
      week_title: weekInfo.title,
      total_days: 42,
      locked: dayNum > userDay,
      completed: dayNum < userDay,
      current: dayNum === userDay,
      current_day: userDay,
    });
  } catch (err) {
    console.error("[Curriculum] Day error:", err.message);
    res.status(500).json({ error: "Failed to load lesson" });
  }
});

module.exports = router;
