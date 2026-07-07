// LAST MODIFIED: 2026-05-10 — User corrections cache with UPSERT and correction_count
// services/food-corrections.js — User corrections cache for food nutrition data
// When users correct nutrition values, we save them here for future lookups.
// food_corrections table checked BEFORE any API call.
const db = require('./db');

/**
 * Look up a food in the corrections cache
 * @param {string} foodName - The food description to look up
 * @returns {Promise<Object|null>} - { food_name, cal, protein, carbs, fat, correction_count } or null
 */
async function lookupCorrection(foodName) {
  if (!foodName) return null;
  const normalized = foodName.toLowerCase().trim();
  try {
    const result = await db.queryOne(
      "SELECT food_name, corrected_cal, corrected_protein, corrected_carbs, corrected_fat, correction_count FROM food_corrections WHERE LOWER(food_name) = $1",
      [normalized]
    );
    if (result) {
      console.log('[FoodCorrections] Cache hit: "' + foodName + '" (corrected ' + result.correction_count + 'x) -> ' +
        result.corrected_cal + ' cal, ' + result.corrected_protein + 'g prot');
      return {
        food_name: result.food_name,
        cal: parseInt(result.corrected_cal),
        protein: parseFloat(result.corrected_protein),
        carbs: parseFloat(result.corrected_carbs || 0),
        fat: parseFloat(result.corrected_fat || 0),
        correction_count: result.correction_count,
        source: 'user_correction',
      };
    }
    return null;
  } catch (err) {
    console.error('[FoodCorrections] Lookup error:', err.message);
    return null;
  }
}

/**
 * Save or update a food correction
 * UPSERT: if same food_name exists, update values and increment correction_count
 * @param {string} foodName - The food description
 * @param {number} cal - Corrected calories
 * @param {number} protein - Corrected protein (g)
 * @param {number} carbs - Corrected carbs (g)
 * @param {number} fat - Corrected fat (g)
 */
async function saveCorrection(foodName, cal, protein, carbs, fat) {
  if (!foodName) return;
  const normalized = foodName.toLowerCase().trim();
  try {
    await db.query(
      `INSERT INTO food_corrections (food_name, corrected_cal, corrected_protein, corrected_carbs, corrected_fat, correction_count, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 1, NOW(), NOW())
       ON CONFLICT (food_name) DO UPDATE SET
         corrected_cal = $2,
         corrected_protein = $3,
         corrected_carbs = $4,
         corrected_fat = $5,
         correction_count = food_corrections.correction_count + 1,
         updated_at = NOW()`,
      [normalized, cal, protein, carbs || 0, fat || 0]
    );
    console.log('[FoodCorrections] Saved correction: "' + foodName + '" -> ' + cal + ' cal, ' + protein + 'g prot');
  } catch (err) {
    console.error('[FoodCorrections] Save error:', err.message);
  }
}

module.exports = { lookupCorrection, saveCorrection };
