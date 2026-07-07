// api/routes/food-routes.js — Food API routes (extracted from server.js)
const express = require("express");
const router = express.Router();
const db = require("../../services/db");

// GET /api/food — Food log (today or specific date)
router.get("/", async (req, res) => {
  try {
    const date = req.query.date || "TODAY_PACIFIC";
    const userId = req.userPhone;
    const result = await db.query(
      "SELECT meal_name, calories, protein_g, carbs_g, fat_g, logged_at FROM food_log WHERE user_id = $1 AND date = " +
        (date === "TODAY_PACIFIC" ? "(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date" : "$2") +
        " ORDER BY logged_at ASC",
      date === "TODAY_PACIFIC" ? [userId] : [userId, date]
    );
    const totals = await db.query(
      "SELECT COALESCE(SUM(calories),0) as total_cal, COALESCE(SUM(protein_g),0) as total_protein FROM food_log WHERE user_id = $1 AND date = " +
        (date === "TODAY_PACIFIC" ? "(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date" : "$2"),
      date === "TODAY_PACIFIC" ? [userId] : [userId, date]
    );
    res.json({ meals: result.rows, totals: totals.rows[0] });
  } catch (err) {
    res.status(500).json({ error: "Failed to load food log" });
  }
});

// DELETE /api/food/:id
router.delete("/:id", async (req, res) => {
  try {
    await db.query("DELETE FROM food_log WHERE id = $1 AND user_id = $2", [req.params.id, req.userPhone]);
    res.json({ ok: true });
  } catch (err) {
    console.error("[API] Delete food entry failed:", err.message);
    res.status(500).json({ error: "Failed to delete" });
  }
});

// POST /api/food/log — Quick-log from favorite or meal
router.post("/log", async (req, res) => {
  try {
    const userId = req.userPhone;
    const { meal_name, calories, protein, carbs, fat, source } = req.body;
    await db.query(
      "INSERT INTO food_log (user_id, date, meal_name, items, calories, protein_g, carbs_g, fat_g, data_source, logged_at) VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2, $3, $4, $5, $6, $7, $8, NOW())",
      [userId, meal_name || "Quick log", JSON.stringify([{name: meal_name, cal: calories || 0, prot: protein || 0}]), calories || 0, protein || 0, carbs || 0, fat || 0, source || "webapp"]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("[API] Quick log failed:", err.message);
    res.status(500).json({ error: "Failed to log" });
  }
});

// GET /api/food/favorites
router.get("/favorites", async (req, res) => {
  try {
    const result = await db.query(
      "SELECT id, name, cal as calories, protein, carbs, fat FROM favorite_foods WHERE user_id = $1 ORDER BY name",
      [req.userPhone]
    );
    res.json(result.rows);
  } catch (err) {
    console.error("[API] Favorites list failed:", err.message);
    res.status(500).json({ error: "Failed to load favorites" });
  }
});

// POST /api/food/favorites
router.post("/favorites", async (req, res) => {
  try {
    const userId = req.userPhone;
    const { food_name, calories, protein, carbs, fat } = req.body;
    if (!food_name) return res.status(400).json({ error: "food_name required" });
    await db.query(
      "INSERT INTO favorite_foods (user_id, name, cal, protein, carbs, fat, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW()) ON CONFLICT (user_id, name) DO UPDATE SET cal=$3, protein=$4, carbs=$5, fat=$6, updated_at=NOW()",
      [userId, food_name.substring(0, 100), calories || 0, protein || 0, carbs || 0, fat || 0]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("[API] Create favorite failed:", err.message);
    res.status(500).json({ error: "Failed to create favorite" });
  }
});

// PUT /api/food/favorites/:id
router.put("/favorites/:id", async (req, res) => {
  try {
    const { food_name, name } = req.body;
    const newName = food_name || name;
    if (!newName) return res.status(400).json({ error: "food_name or name required" });
    await db.query("UPDATE favorite_foods SET name = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3", [newName.substring(0, 100), req.params.id, req.userPhone]);
    res.json({ ok: true });
  } catch (err) {
    console.error("[API] Rename favorite failed:", err.message);
    res.status(500).json({ error: "Failed to rename" });
  }
});

// DELETE /api/food/favorites/:id
router.delete("/favorites/:id", async (req, res) => {
  try {
    await db.query("DELETE FROM favorite_foods WHERE id = $1 AND user_id = $2", [req.params.id, req.userPhone]);
    res.json({ ok: true });
  } catch (err) {
    console.error("[API] Delete favorite failed:", err.message);
    res.status(500).json({ error: "Failed to delete" });
  }
});

// GET /api/food/meals
router.get("/meals", async (req, res) => {
  try {
    const result = await db.query(
      "SELECT id, meal_name, items, total_cal as total_calories, total_protein, total_carbs, total_fat, use_count, jsonb_array_length(COALESCE(items, '[]'::jsonb)) as item_count FROM user_meals WHERE user_id = $1 ORDER BY use_count DESC, meal_name",
      [req.userPhone]
    );
    res.json(result.rows);
  } catch (err) {
    console.error("[API] Meals list failed:", err.message);
    res.status(500).json({ error: "Failed to load meals" });
  }
});

// POST /api/food/meals
router.post("/meals", async (req, res) => {
  try {
    const userId = req.userPhone;
    const { meal_name, items, total_calories, total_protein } = req.body;
    if (!meal_name || !items || !items.length) return res.status(400).json({ error: "meal_name and items required" });
    const result = await db.query(
      "INSERT INTO user_meals (user_id, meal_name, items, total_cal, total_protein, use_count, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 0, NOW(), NOW()) ON CONFLICT (user_id, meal_name) DO UPDATE SET items=$3, total_cal=$4, total_protein=$5, use_count=user_meals.use_count, updated_at=NOW() RETURNING id",
      [userId, meal_name.substring(0, 100), JSON.stringify(items), total_calories || 0, total_protein || 0]
    );
    res.json({ ok: true, id: result.rows[0]?.id });
  } catch (err) {
    console.error("[API] Create meal failed:", err.message);
    res.status(500).json({ error: "Failed to create meal" });
  }
});

// PUT /api/food/meals/:id
router.put("/meals/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { meal_name, items, total_calories, total_protein } = req.body;
    if (!meal_name) return res.status(400).json({ error: "meal_name required" });
    if (items) {
      await db.query("UPDATE user_meals SET meal_name = $1, items = $2, total_cal = $3, total_protein = $4, updated_at = NOW() WHERE id = $5 AND user_id = $6",
        [meal_name.substring(0, 100), JSON.stringify(items), total_calories || 0, total_protein || 0, id, req.userPhone]);
    } else {
      await db.query("UPDATE user_meals SET meal_name = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3", [meal_name.substring(0, 100), id, req.userPhone]);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("[API] Rename meal failed:", err.message);
    res.status(500).json({ error: "Failed to rename" });
  }
});

// DELETE /api/food/meals/:id
router.delete("/meals/:id", async (req, res) => {
  try {
    await db.query("DELETE FROM user_meals WHERE id = $1 AND user_id = $2", [req.params.id, req.userPhone]);
    res.json({ ok: true });
  } catch (err) {
    console.error("[API] Delete meal failed:", err.message);
    res.status(500).json({ error: "Failed to delete" });
  }
});

module.exports = router;
