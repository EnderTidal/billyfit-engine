// LAST MODIFIED: 2026-05-15 — Saved meal + additional items combo flow, per-line edit buttons on saved meals — Food logging, NLP+photo+barcode, OpenFoodFacts, saved meals, favorites, corrections, food log viewer
// DESIGN VERSION: v4 (May 10, 2026)
// Implements: NLP food parsing, saved meals, user corrections cache, calorie cycling targets, OpenFoodFacts brand lookup
// Missing: none — current
// Last reviewed: 2026-05-10
// handlers/food.js — Food logging handler
// Three paths: (1) raw cal/protein numbers, (2) photos handled in server.js, (3) NLP natural language food descriptions
// NLP path: Haiku extracts food items → USDA lookup via nutrition.js → confirm/reject buttons

const db = require('../services/db');
const { callSonnet } = require('../services/claude');
const { lookupNutrition, lookupNutritionBatch } = require('../services/nutrition');
const { saveCorrection } = require('../services/food-corrections');
const { getTodayTargets } = require('../utils/daily-targets');

const MAX_ITEMS = 10;

// Three-zone remaining display with absolute thresholds
function formatRemaining(current, target, label, showOverWarning = true) {
  const diff = target - current;
  const over = current - target;
  const isCalories = label.toLowerCase().includes("cal");
  const isProtein = label.toLowerCase().includes("protein");

  if (isCalories) {
    if (diff >= 0 && diff <= 200) return "✅ Nailed it! " + current + "/" + target + " cal";
    if (diff > 200) return "⬇️ Remaining: " + diff + " " + label;
    if (over >= 1 && over <= 100) return "✅ " + current + "/" + target + " cal — right on target";
    if (over > 100 && over <= 300) return "⚠️ " + over + " " + label + " over";
    if (over > 300) return "🔴 " + over + " " + label + " over";
  }

  if (isProtein) {
    if (Math.abs(diff) <= 20) return "✅ " + current + "/" + target + " " + label + " — on target";
    if (diff > 20) return "⬇️ Remaining: " + diff + " " + label;
    if (over > 20 && showOverWarning) return "⚠️ " + over + " " + label + " over";
    return "✅ " + current + "/" + target + " " + label;
  }

  // Fallback for other labels
  if (diff > 0) return "⬇️ Remaining: " + diff + " " + label;
  if (diff === 0) return "✅ " + current + "/" + target + " " + label;
  if (showOverWarning) return "⚠️ " + Math.abs(diff) + " " + label + " over";
  return "✅ " + current + "/" + target + " " + label;
}

// Regex to detect raw calorie/protein input like "360 cal 30g protein" or "360cal 30p"
const RAW_INPUT_REGEX = /^(?:log|ate|had|i\s+ate|just\s+had|i\s+had|add)?\s*(\d+)\s*(?:cal|kcal|calories?)\s*[,/]?\s*(\d+)\s*(?:g\s*)?(?:protein|prot|p)\b/i;
// Also match "meal name: 360 cal 30g protein"
const RAW_INPUT_WITH_NAME_REGEX = /^(?:log|ate|had|i\s+ate|just\s+had|i\s+had|add)?\s*(.+?):\s*(\d+)\s*(?:cal|kcal|calories?)\s*[,/]?\s*(\d+)\s*(?:g\s*)?(?:protein|prot|p)\b/i;
// Detect "food name 1,400 cal" or "food name 500 calories 30g protein" -- user-stated nutrition, skip API lookup
const FOOD_WITH_CAL_REGEX = /^(?:log|ate|had|i\s+ate|just\s+had|i\s+had|add)?\s*(.+?)\s+(\d[\d,]*)\s*(?:cal|kcal|calories?)(?:\s*[,\/]?\s*(\d+)\s*(?:g\s*)?(?:protein|prot|p))?\s*$/i;


async function handle(input, user, _db) {
  const userId = user.phone_number || user.telegram_id;
  // Prefer input.message for regex matching — extracted can be a JSON object from the classifier
  const rawMsg = input.message || (typeof input.extracted === 'string' ? input.extracted : '');
  const message = (typeof rawMsg === 'string') ? rawMsg : String(rawMsg);

  // Button tap prompt — tell them how to log food
  if (message === 'food_prompt' || message === '\uD83D\uDCF8 Food') {
    await db.setPendingHandler(userId, 'food');
    return {
      response: "How to log food:\n\uD83D\uDCDD Type: 500 cal 30g protein\n\uD83D\uDCF8 Photo: snap your meal or nutrition label\n\uD83D\uDCF1 Screenshot: send your MyFitnessPal or app totals\n\uD83D\uDCAC Describe it: \"I ate 2 eggs and toast\"\n\nBilly reads photos, numbers, and descriptions. No guessing. \uD83D\uDC10",
      dbAction: null,
    };
  }


  // === FOOD LOG VIEWER ===
  if (input.extracted === "food_log_view" || /^food_(editentry|deleteentry)_/.test(message)) {
    return await showFoodLog(userId, user, message);
  }

  // === FOOD LOG EDIT ENTRY (pending handler: user typed new cal/protein) ===
  if (user.pending_handler === "food_editentry") {
    const pendingData = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
    if (!pendingData || !pendingData.foodLogId) {
      await db.clearPendingHandler(userId);
      return { response: "That edit expired. Type \"food log\" to see your entries. \uD83D\uDC10", dbAction: null };
    }
    const calMatch = message.match(/(\\d{1,5})\\s*(?:cal|kcal|calories?)/i);
    const protMatch = message.match(/(\\d{1,4})\\s*(?:g\\s*)?(?:protein|prot|p)/i);
    const commaMatch = message.match(/^(\\d{1,5})\\s*[,\\/]\\s*(\\d{1,4})$/);
    let newCal, newProt;
    if (commaMatch) { newCal = parseInt(commaMatch[1], 10); newProt = parseInt(commaMatch[2], 10); }
    else if (calMatch || protMatch) { newCal = calMatch ? parseInt(calMatch[1], 10) : null; newProt = protMatch ? parseInt(protMatch[1], 10) : null; }
    else { return { response: "Type the corrected values like: 500 cal 35g protein\nOr just: 500/35", dbAction: null }; }
    try {
      const updates = []; const vals = []; let idx = 1;
      if (newCal !== null) { updates.push("calories = $" + idx); vals.push(newCal); idx++; }
      if (newProt !== null) { updates.push("protein_g = $" + idx); vals.push(newProt); idx++; }
      vals.push(pendingData.foodLogId, userId);
      await db.query("UPDATE food_log SET " + updates.join(", ") + " WHERE id = $" + idx + " AND user_id = $" + (idx + 1), vals);
      await db.clearPendingHandler(userId);
      return await showFoodLog(userId, user, "food_log_view");
    } catch (err) {
      console.error("[Food] Edit entry failed:", err.message);
      await db.clearPendingHandler(userId);
      return { response: "Something went wrong updating that entry. \uD83D\uDC10", dbAction: null };
    }
  }

  // === SAVE MEAL NAME HANDLER ===
  if (user.pending_handler === "food_confirm") {
    const pendingData = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
    if (pendingData && pendingData.saveMealMode) {
      const mealName = message.trim();
      if (!mealName || mealName.length < 2 || mealName.length > 100) {
        return { response: "Give me a name between 2-100 characters. What do you want to call this meal?", dbAction: null };
      }
      try {
        await db.query(
          `INSERT INTO user_meals (user_id, meal_name, items, total_cal, total_protein, total_carbs, total_fat)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (user_id, meal_name) DO UPDATE SET items = $3, total_cal = $4, total_protein = $5, total_carbs = $6, total_fat = $7, updated_at = NOW()`,
          [userId, mealName, JSON.stringify(pendingData.savedItems), pendingData.savedCal, pendingData.savedProtein, pendingData.savedCarbs || 0, pendingData.savedFat || 0]
        );
        await db.clearPendingHandler(userId);
        return { response: "\u2705 Saved '" + mealName + "' (" + pendingData.savedCal + " cal / " + pendingData.savedProtein + "g protein). Next time just say 'ate my " + mealName.toLowerCase() + "'. \uD83D\uDC10", dbAction: null };
      } catch (err) {
        console.error("[Food] Save meal failed:", err.message);
        await db.clearPendingHandler(userId);
        return { response: "Couldn't save that meal. Try again later. \uD83D\uDC10", dbAction: null };
      }
    }
  }
  // Editing a specific food item — user typed new values
  if (user.pending_handler === 'food_edit_item') {
    const pendingData = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
    if (!pendingData || !pendingData.itemDetails || pendingData.editingIndex === undefined) {
      await db.clearPendingHandler(userId);
      return { response: "That edit expired. Log your food again. \uD83D\uDC10", dbAction: null };
    }

    const idx = pendingData.editingIndex;

    // Handle "remove"
    if (/^remove$/i.test(message.trim())) {
      const removed = pendingData.itemDetails.splice(idx, 1)[0];
      pendingData.itemNames.splice(idx, 1);
      pendingData.totalCal -= removed.cal;
      pendingData.totalProtein -= removed.prot;
      pendingData.totalCarbs -= (removed.carbs || 0);
      pendingData.totalFat -= (removed.fat || 0);
      pendingData.mealName = pendingData.itemNames.join(' + ').substring(0, 100);
      delete pendingData.editingIndex;

      if (pendingData.itemDetails.length === 0) {
        await db.clearPendingHandler(userId);
        return { response: "All items removed. Start over \u2014 type what you ate or send a photo. \uD83D\uDC10", dbAction: null };
      }

      await db.setPendingHandler(userId, 'food_confirm', JSON.stringify(pendingData));

      let itemLines = '';
      pendingData.itemDetails.forEach((d, i) => {
        itemLines += (i+1) + '. ' + d.name + '\n   ' + d.cal + ' cal | ' + d.prot + 'g protein | ' + (d.carbs||0) + 'g carbs | ' + (d.fat||0) + 'g fat\n';
      });
      let response = '\uD83D\uDDD1\uFE0F Removed ' + removed.name + '.\n\n' + itemLines;
      if (pendingData.itemDetails.length > 1) {
        response += '\n\uD83D\uDCCA Total: ' + pendingData.totalCal + ' cal | ' + pendingData.totalProtein + 'g protein';
      }
      response += '\n\nIs this right now?';

      const ts = Date.now();
      const keyboard = [];
      {
        const editRow = [];
        for (let i = 0; i < Math.min(pendingData.itemDetails.length, MAX_ITEMS); i++) {
          editRow.push({ text: 'Edit #' + (i+1), callback_data: 'food_edit_' + i + '_' + ts });
          if (editRow.length === 4) { keyboard.push([...editRow]); editRow.length = 0; }
        }
        if (editRow.length > 0) keyboard.push([...editRow]);
      }
      keyboard.push([
        { text: '\u2705 Looks right', callback_data: 'food_yes_' + ts },
        { text: '\u26A0\uFE0F That doesn\'t look right', callback_data: 'food_no_' + ts },
      ]);

      return { response, keyboard, dbAction: null };
    }

// Cancel / escape    if (/^(cancel|nevermind|done|back|stop|exit|quit)$/i.test(message.trim())) {      await db.clearPendingHandler(userId);      return { response: "Edit cancelled. uD83DuDC10", dbAction: null };    }
    // Parse new cal/protein values
    // Parse edit: '380 cal 24g protein' or '380 cal' or '380, 24' or just '380'
    const calMatch = message.match(/(\d{1,5})\s*(?:cal|kcal|calories?)/i);
    const protMatch = message.match(/(\d{1,4})\s*(?:g\s*)?(?:protein|prot|p)/i);
    const commaMatch = message.match(/^(\d{1,5})\s*[,\/]\s*(\d{1,4})$/);
    
    let newCal, newProt;
    if (commaMatch) {
      newCal = parseInt(commaMatch[1], 10);
      newProt = parseInt(commaMatch[2], 10);
    } else if (calMatch || protMatch) {
      newCal = calMatch ? parseInt(calMatch[1], 10) : null;
      newProt = protMatch ? parseInt(protMatch[1], 10) : null;
    } else {
      return { response: "Type the corrected values like: 380 cal 24g protein\nOr type 'remove' to delete this item.", dbAction: null };
    }
    
    if (newCal === null) newCal = pendingData.itemDetails[idx].cal;
    if (newProt === null) newProt = pendingData.itemDetails[idx].prot;
    const old = pendingData.itemDetails[idx];

    pendingData.totalCal = pendingData.totalCal - old.cal + newCal;
    pendingData.totalProtein = pendingData.totalProtein - old.prot + newProt;
    old.cal = newCal;
    old.prot = newProt;
    delete pendingData.editingIndex;

    // Save user correction to cache for future lookups
    saveCorrection(old.name, newCal, newProt, old.carbs || 0, old.fat || 0).catch(e => console.error('[Food] Correction save failed:', e.message));

    await db.setPendingHandler(userId, 'food_confirm', JSON.stringify(pendingData));

    let itemLines = '';
    pendingData.itemDetails.forEach((d, i) => {
      const marker = i === idx ? '\u270F\uFE0F' : (i+1) + '.';
      itemLines += marker + ' ' + d.name + '\n   ' + d.cal + ' cal | ' + d.prot + 'g protein | ' + (d.carbs||0) + 'g carbs | ' + (d.fat||0) + 'g fat\n';
    });
    let response = itemLines;
    if (pendingData.itemDetails.length > 1) {
      response += '\n\uD83D\uDCCA Total: ' + pendingData.totalCal + ' cal | ' + pendingData.totalProtein + 'g protein';
    }
    response += '\n\nUpdated! Is this right now?';

    const ts = Date.now();
    const keyboard = [];
    {
      const editRow = [];
      for (let i = 0; i < Math.min(pendingData.itemDetails.length, MAX_ITEMS); i++) {
        editRow.push({ text: 'Edit #' + (i+1), callback_data: 'food_edit_' + i + '_' + ts });
        if (editRow.length === 4) { keyboard.push([...editRow]); editRow.length = 0; }
      }
      if (editRow.length > 0) keyboard.push([...editRow]);
    }
    keyboard.push([
      { text: '\u2705 Looks right', callback_data: 'food_yes_' + ts },
      { text: '\u26A0\uFE0F That doesn\'t look right', callback_data: 'food_no_' + ts },
    ]);

    return { response, keyboard, dbAction: null };
  }

    // === CALLBACKS ===

  // "Looks right" on manual cal/protein entries — food already logged, just acknowledge
  if (/^food_ok_/.test(message)) {
    return { response: "Got it! \uD83D\uDC10", dbAction: null };
  }


  // === SAVE MEAL CALLBACK ===
    // Handle "Save to favorites" callback — prompt for name
  if (/^food_fav_/.test(message)) {
    const pendingData = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
    if (pendingData && pendingData.itemDetails && pendingData.itemDetails.length === 1) {
      const item = pendingData.itemDetails[0];
      // Store fav data and prompt for name
      const favData = JSON.stringify({ saving_favorite: true, name: item.name, cal: item.cal, prot: item.prot, carbs: item.carbs || 0, fat: item.fat || 0 });
      await db.setPendingHandler(userId, 'food_fav_name', favData);
      return { response: '\u2b50 Name this favorite?\nDefault: "' + item.name + '"\n\nType a name or tap the button below.', dbAction: null, keyboard: [[{ text: '\u2705 Use "' + item.name.substring(0, 30) + '"', callback_data: 'fav_name_default_' + Date.now() }]] };
    }
    await db.clearPendingHandler(userId);
    return { response: 'Use "Save as meal" for multi-item meals, or "Save to favorites" for single items.', dbAction: null };
  }

  // Handle favorite name confirmation (default name button)
  if (/^fav_name_default_/.test(message)) {
    const pendingData = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
    if (pendingData && pendingData.saving_favorite) {
      try {
        await db.query(
          `INSERT INTO favorite_foods (user_id, name, cal, protein, carbs, fat, created_at, updated_at)
           VALUES ($6, $1, $2, $3, $4, $5, NOW(), NOW())
           ON CONFLICT (user_id, name) DO UPDATE SET cal=$2, protein=$3, carbs=$4, fat=$5, updated_at=NOW()`,
          [pendingData.name, pendingData.cal, pendingData.prot, pendingData.carbs, pendingData.fat, userId]
        );
      } catch (e) { console.error('[Food] Save favorite failed:', e.message); }
      await db.clearPendingHandler(userId);
      return { response: '\u2b50 Saved "' + pendingData.name + '" to favorites! (' + pendingData.cal + ' cal / ' + pendingData.prot + 'g protein)\nType "favorites" to see your list.', dbAction: null };
    }
    await db.clearPendingHandler(userId);
    return { response: 'That expired. Log food again and tap Save to favorites.', dbAction: null };
  }

  // Handle custom name input for favorites (pending handler: food_fav_name)
  if (user.pending_handler === 'food_fav_name' && message && !/^food_|^save_meal|^fav_name/.test(message)) {
    const pendingData = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
    if (pendingData && pendingData.saving_favorite) {
      const customName = message.trim().substring(0, 100);
      try {
        await db.query(
          `INSERT INTO favorite_foods (user_id, name, cal, protein, carbs, fat, created_at, updated_at)
           VALUES ($6, $1, $2, $3, $4, $5, NOW(), NOW())
           ON CONFLICT (user_id, name) DO UPDATE SET cal=$2, protein=$3, carbs=$4, fat=$5, updated_at=NOW()`,
          [customName, pendingData.cal, pendingData.prot, pendingData.carbs, pendingData.fat, userId]
        );
      } catch (e) { console.error('[Food] Save favorite failed:', e.message); }
      await db.clearPendingHandler(userId);
      return { response: '\u2b50 Saved "' + customName + '" to favorites! (' + pendingData.cal + ' cal / ' + pendingData.prot + 'g protein)\nType "favorites" to see your list.', dbAction: null };
    }
  }


  // Favorites management commands
  if (/^(my )?favou?rites?$/i.test(message.trim()) || /^(show |list )?favs?$/i.test(message.trim())) {
    try {
      const favs = await db.query(
        "SELECT id, name as food_name, cal as corrected_cal, protein as corrected_protein FROM favorite_foods WHERE user_id = $1 ORDER BY name",
        [userId]
      );
      if (favs.rows.length === 0) return { response: 'No favorites saved yet. Log a food, then tap "\u2b50 Save to favorites" to add one.', dbAction: null };
      const lines = favs.rows.map(function(r, i) { return (i+1) + '. ' + r.food_name + ' (' + r.corrected_cal + ' cal / ' + r.corrected_protein + 'g protein)'; });
      return { response: '\u2b50 Your favorites:\n' + lines.join('\n') + '\n\nTo log: just type the name\nTo rename: "rename fav 1 to new name"\nTo delete: "delete fav 1"', dbAction: null };
    } catch (e) { console.error('[Food] Favorites list failed:', e.message); }
  }

  // Rename favorite: "rename fav 2 to afternoon protein bar"
  if (/^rename\s+favou?rites?\s+(\d+)\s+to\s+(.+)/i.test(message.trim()) || /^rename\s+favs?\s+(\d+)\s+to\s+(.+)/i.test(message.trim())) {
    const m = message.trim().match(/^rename\s+(?:favou?rites?|favs?)\s+(\d+)\s+to\s+(.+)/i);
    if (m) {
      const idx = parseInt(m[1]) - 1;
      const newName = m[2].trim().substring(0, 100);
      try {
        const favs = await db.query("SELECT id, name as food_name FROM favorite_foods WHERE user_id = $1 ORDER BY name", [userId]);
        if (idx < 0 || idx >= favs.rows.length) return { response: 'Invalid number. You have ' + favs.rows.length + ' favorites. Type "favorites" to see them.', dbAction: null };
        const oldName = favs.rows[idx].food_name;
        await db.query("UPDATE favorite_foods SET name = $1, updated_at = NOW() WHERE id = $2", [newName, favs.rows[idx].id]);
        return { response: '\u2705 Renamed "' + oldName + '" to "' + newName + '"', dbAction: null };
      } catch (e) { console.error('[Food] Rename favorite failed:', e.message); }
    }
  }

  // Delete favorite: "delete fav 2" or "remove fav 2"
  if (/^(delete|remove)\s+favou?rites?\s+(\d+)/i.test(message.trim()) || /^(delete|remove)\s+favs?\s+(\d+)/i.test(message.trim())) {
    const m = message.trim().match(/^(?:delete|remove)\s+(?:favou?rites?|favs?)\s+(\d+)/i);
    if (m) {
      const idx = parseInt(m[1]) - 1;
      try {
        const favs = await db.query("SELECT id, name as food_name FROM favorite_foods WHERE user_id = $1 ORDER BY name", [userId]);
        if (idx < 0 || idx >= favs.rows.length) return { response: 'Invalid number. You have ' + favs.rows.length + ' favorites. Type "favorites" to see them.', dbAction: null };
        const name = favs.rows[idx].food_name;
        await db.query("DELETE FROM favorite_foods WHERE id = $1", [favs.rows[idx].id]);
        return { response: '\u274c Removed "' + name + '" from favorites.', dbAction: null };
      } catch (e) { console.error('[Food] Delete favorite failed:', e.message); }
    }
  }

  if (/^save_meal_/.test(message)) {
    const pendingData = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
    if (!pendingData || (!pendingData.itemDetails && !pendingData.itemNames)) {
      return { response: "That expired. Log your food again to save it. \uD83D\uDC10", dbAction: null };
    }
    // Expire after 5 minutes
    if (pendingData.savedAt && (Date.now() - pendingData.savedAt) > 5 * 60 * 1000) {
      await db.clearPendingHandler(userId);
      return { response: "That expired. Log your food again to save it. \uD83D\uDC10", dbAction: null };
    }
    const saveData = {
      saveMealMode: true,
      savedItems: pendingData.itemDetails || pendingData.itemNames.map((n) => ({ name: n, cal: pendingData.totalCal, prot: pendingData.totalProtein, carbs: 0, fat: 0 })),
      savedCal: pendingData.totalCal,
      savedProtein: pendingData.totalProtein,
      savedCarbs: pendingData.totalCarbs || 0,
      savedFat: pendingData.totalFat || 0,
    };
    await db.setPendingHandler(userId, 'food_confirm', JSON.stringify(saveData));
    return { response: "What do you want to call this meal? (e.g. 'Morning Shake', 'Matt\'s Breakfast')", dbAction: null };
  }

  // === SAVED MEAL PICK CALLBACK ===
  if (/^saved_pick_\d+_/.test(message)) {
    const mealId = parseInt(message.split('_')[2], 10);
    try {
      const meal = await db.queryOne("SELECT id, meal_name, items, total_cal, total_protein, total_carbs, total_fat FROM user_meals WHERE id = $1 AND user_id = $2", [mealId, userId]);
      if (!meal) {
        return { response: "That meal was deleted. \uD83D\uDC10", dbAction: null };
      }
      const items = typeof meal.items === 'string' ? JSON.parse(meal.items) : meal.items;
      const smPendingData = {
        mealName: meal.meal_name,
        itemNames: items.map(it => it.item_name || it.name),
        itemDetails: items.map(it => ({ name: it.item_name || it.name, cal: it.calories || it.cal, prot: it.protein || it.prot || 0, carbs: it.carbs || 0, fat: it.fat || 0 })),
        totalCal: meal.total_cal,
        totalProtein: meal.total_protein,
        totalCarbs: meal.total_carbs || 0,
        totalFat: meal.total_fat || 0,
        source: 'saved_meal',
        savedMealId: meal.id,
        sessionStartedAt: Date.now(),
      };
      await db.setPendingHandler(userId, 'food_session', JSON.stringify(smPendingData));

      // Build detailed response with per-line edit buttons
      let pickResp = '\uD83D\uDCBE ' + meal.meal_name + '\n\n';
      items.forEach((it, i) => {
        pickResp += (i+1) + '. ' + (it.item_name || it.name) + '\n   ' + (it.calories || it.cal) + ' cal | ' + (it.protein || it.prot || 0) + 'g protein | ' + (it.carbs || 0) + 'g carbs | ' + (it.fat || 0) + 'g fat\n';
      });
      if (items.length > 1) pickResp += '\n\uD83D\uDCCA Total: ' + meal.total_cal + ' cal | ' + meal.total_protein + 'g protein\n';

      const ts = Date.now();
      const keyboard = [];
      const editRow = [];
      for (let i = 0; i < Math.min(items.length, 10); i++) {
        editRow.push({ text: 'Edit #' + (i+1), callback_data: 'food_edit_' + i + '_' + ts });
        if (editRow.length === 4) { keyboard.push([...editRow]); editRow.length = 0; }
      }
      if (editRow.length > 0) keyboard.push([...editRow]);
      keyboard.push([
        { text: '\u2705 Log all', callback_data: 'food_yes_' + ts },
        { text: '\u2795 Add more', callback_data: 'food_addmore_' + ts },
      ]);
      keyboard.push([
        { text: '\u274C Nope', callback_data: 'food_no_' + ts },
      ]);

      return { response: pickResp, keyboard, dbAction: null };
    } catch (err) {
      console.error('[Food] Saved pick failed:', err.message);
      return { response: "Something went wrong. Try typing the meal name directly. \uD83D\uDC10", dbAction: null };
    }
  }
  // === BARCODE QUANTITY SELECTION ===
  // User selected how many servings after barcode scan
  if (/^barcode_qty_\d+$/.test(message)) {
    try {
      const perServing = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
      if (!perServing || !perServing.perCal) {
        await db.clearPendingHandler(userId);
        return { response: "That selection expired. Scan the barcode again. \uD83D\uDC10", dbAction: null };
      }
      const qty = parseInt(message.replace('barcode_qty_', ''), 10);
      const pendingData = {
        mealName: perServing.mealName + (qty > 1 ? ' (x' + qty + ')' : ''),
        itemNames: perServing.itemNames,
        totalCal: Math.round(perServing.perCal * qty),
        totalProtein: Math.round(perServing.perProtein * qty),
        totalCarbs: Math.round(perServing.perCarbs * qty),
        totalFat: Math.round(perServing.perFat * qty),
      };
      await db.setPendingHandler(userId, 'food_confirm', JSON.stringify(pendingData));
      const confirmTs = Date.now();
      const confirmMsg = (qty > 1 ? qty + " servings — " : "") + "Log this?\n\n1. " + pendingData.mealName + "\n\uD83D\uDD25 " + pendingData.totalCal + " cal | " + pendingData.totalProtein + "g protein | " + pendingData.totalCarbs + "g carbs | " + pendingData.totalFat + "g fat";
      const confirmKeyboard = [
        [
          { text: "\u2705 Yes", callback_data: "food_yes_" + confirmTs },
          { text: "\u274C No, I'll type it", callback_data: "food_no_" + confirmTs },
        ]
      ];
      return { response: confirmMsg, keyboard: confirmKeyboard, dbAction: null };
    } catch (err) {
      console.error('[Food] Barcode qty handler failed:', err.message);
      await db.clearPendingHandler(userId);
      return { response: "Something went wrong. Try scanning again? \uD83D\uDC10", dbAction: null };
    }
  }

  // User wants a custom quantity for barcode scan
  if (message === 'barcode_qty_other') {
    try {
      const perServing = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
      if (!perServing || !perServing.perCal) {
        await db.clearPendingHandler(userId);
        return { response: "That selection expired. Scan the barcode again. \uD83D\uDC10", dbAction: null };
      }
      await db.setPendingHandler(userId, 'barcode_qty_custom', JSON.stringify(perServing));
      return { response: "How many servings? Type a number (e.g. 1.5 or 4):", dbAction: null };
    } catch (err) {
      console.error('[Food] Barcode qty other failed:', err.message);
      await db.clearPendingHandler(userId);
      return { response: "Something went wrong. Try scanning again? \uD83D\uDC10", dbAction: null };
    }
  }

  // User typed a custom serving count after "Other amount"
  if (user.pending_handler === 'barcode_qty_custom') {
    try {
      const perServing = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
      if (!perServing || !perServing.perCal) {
        await db.clearPendingHandler(userId);
        return { response: "That selection expired. Scan the barcode again. \uD83D\uDC10", dbAction: null };
      }
      const qty = parseFloat(message);
      if (isNaN(qty) || qty <= 0 || qty > 99) {
        return { response: "Give me a number between 0.1 and 99. How many servings?", dbAction: null };
      }
      const pendingData = {
        mealName: perServing.mealName + (qty !== 1 ? ' (x' + qty + ')' : ''),
        itemNames: perServing.itemNames,
        totalCal: Math.round(perServing.perCal * qty),
        totalProtein: Math.round(perServing.perProtein * qty),
        totalCarbs: Math.round(perServing.perCarbs * qty),
        totalFat: Math.round(perServing.perFat * qty),
      };
      await db.setPendingHandler(userId, 'food_confirm', JSON.stringify(pendingData));
      const confirmTs = Date.now();
      const confirmMsg = qty + " servings — Log this?\n\n1. " + pendingData.mealName + "\n\uD83D\uDD25 " + pendingData.totalCal + " cal | " + pendingData.totalProtein + "g protein | " + pendingData.totalCarbs + "g carbs | " + pendingData.totalFat + "g fat";
      const confirmKeyboard = [
        [
          { text: "\u2705 Yes", callback_data: "food_yes_" + confirmTs },
          { text: "\u274C No, I'll type it", callback_data: "food_no_" + confirmTs },
        ]
      ];
      return { response: confirmMsg, keyboard: confirmKeyboard, dbAction: null };
    } catch (err) {
      console.error('[Food] Barcode custom qty failed:', err.message);
      await db.clearPendingHandler(userId);
      return { response: "Something went wrong. Try scanning again? \uD83D\uDC10", dbAction: null };
    }
  }

  // User confirmed photo-based or NLP food entry — log it
  if (/^food_yes_/.test(message)) {
    try {
      const pendingData = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
      if (!pendingData) {
        await db.clearPendingHandler(userId);
        return { response: "That confirmation expired. Send another photo or type the numbers. \uD83D\uDC10", dbAction: null };
      }
      await db.query(
        `INSERT INTO food_log (user_id, date, meal_name, items, calories, protein_g, carbs_g, fat_g, data_source, logged_at) VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2, $3, $4, $5, $6, $7, $8, NOW())`,
        [userId, pendingData.mealName.substring(0, 100), JSON.stringify(pendingData.itemNames), pendingData.totalCal, pendingData.totalProtein, pendingData.totalCarbs || 0, pendingData.totalFat || 0, pendingData.source || 'nlp']
      );
      // Close any open food sessions for this user
      await db.query("UPDATE food_sessions SET status = 'closed', closed_at = NOW() WHERE user_id = $1 AND status = 'open'", [userId]);
      await db.clearPendingHandler(userId);
      // Preserve pending data for "Save as meal" / "Save to favorites" buttons (5-min window)
      if (!pendingData.savedMealId) {
        const saveReadyData = JSON.stringify({
          itemDetails: pendingData.itemDetails,
          itemNames: pendingData.itemNames,
          totalCal: pendingData.totalCal,
          totalProtein: pendingData.totalProtein,
          totalCarbs: pendingData.totalCarbs || 0,
          totalFat: pendingData.totalFat || 0,
          mealName: pendingData.mealName,
          source: pendingData.source || 'nlp',
          savedAt: Date.now(),
        });
        await db.setPendingHandler(userId, 'food_save_ready', saveReadyData);
      }
      // Set first-time food logging flag
      db.query("UPDATE coach_users SET has_logged_food = true WHERE phone_number = $1 OR telegram_id::text = $1", [userId]).catch(() => {});
      // Increment use_count if saved meal
      if (pendingData.savedMealId) {
        db.query("UPDATE user_meals SET use_count = use_count + 1, updated_at = NOW() WHERE id = $1", [pendingData.savedMealId]).catch(() => {});
      }
      // Clean confirmation — no buildResponse (it adds buttons + food keywords that re-trigger)
      let dayCal = pendingData.totalCal, dayProt = pendingData.totalProtein;
      try {
        const totals = await db.queryOne(`SELECT COALESCE(SUM(calories),0) as cal, COALESCE(SUM(protein_g),0) as protein FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`, [userId]);
        if (totals) { dayCal = Math.round(totals.cal); dayProt = Math.round(totals.protein); }
      } catch (e) {}
      const { cal: calT, protein: _protT } = { cal: (getTodayTargets(user).cal || 2300), protein: (getTodayTargets(user).protein || 200) };
      const protT = _protT;
      return { response: '\u2705 Logged: ' + pendingData.mealName + '.\n' + pendingData.totalCal + ' cal / ' + pendingData.totalProtein + 'g protein.\n\uD83D\uDCCA Today: ' + dayCal + '/' + calT + ' cal | ' + dayProt + '/' + protT + 'g protein.\n' + formatRemaining(dayCal, calT, 'cal') + ' | ' + formatRemaining(dayProt, protT, 'g protein', false), dbAction: 'food_logged', keyboard: pendingData.savedMealId ? [] : (pendingData.itemDetails && pendingData.itemDetails.length === 1) ? [[{ text: '\u2B50 Save to favorites', callback_data: 'food_fav_' + Date.now() }, { text: '\u274C No thanks', callback_data: 'food_dismiss_' + Date.now() }]] : [[{ text: '\uD83D\uDCBE Save as meal', callback_data: 'save_meal_' + Date.now() }, { text: '\u274C No thanks', callback_data: 'food_dismiss_' + Date.now() }]] };
    } catch (err) {
      console.error('[Food] Confirm save failed:', err.message);
      await db.clearPendingHandler(userId);
      return { response: "Something went wrong saving that. Try logging it again? \uD83D\uDC10", dbAction: null };
    }
  }

  // User wants to edit a specific food item
  if (/^food_edit_\d+_/.test(message)) {
    const itemIndex = parseInt(message.split('_')[2], 10);
    const pendingData = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
    if (!pendingData || !pendingData.itemDetails) {
      await db.clearPendingHandler(userId);
      return { response: "That edit expired. Log your food again. \uD83D\uDC10", dbAction: null };
    }
    const item = pendingData.itemDetails[itemIndex];
    if (!item) {
      return { response: "Invalid item number. Try again. \uD83D\uDC10", dbAction: null };
    }
    pendingData.editingIndex = itemIndex;
    await db.setPendingHandler(userId, 'food_edit_item', JSON.stringify(pendingData));
    return {
      response: "Editing: " + item.name + " (" + item.cal + " cal / " + item.prot + "g protein)\n\nType the correct values:\n360 cal 30g protein\n\nOr type 'remove' to delete this item.",
      dbAction: null,
    };
  }

    // User rejected photo-based or NLP food entry
  if (/^food_no_/.test(message)) {
    await db.clearPendingHandler(userId);
    return {
      response: "No problem. Just type the real numbers:\n500 cal 30g protein\n\nOr send another photo. \uD83D\uDC10",
      dbAction: null,
    };
  }

  // "That doesn't look right" button callback (for already-logged entries)
  if (message === 'food_wrong' || /^food_wrong_/.test(message)) {
    try {
      await db.query(
        `DELETE FROM food_log WHERE ctid = (SELECT ctid FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date ORDER BY logged_at DESC LIMIT 1)`,
        [userId]
      );
    } catch (err) {
      console.error('[Food] Delete last entry failed:', err.message);
    }
    // Clear any pending food state so user starts fresh
    await db.clearPendingHandler(userId);
    return {
      response: "Removed that last entry. \uD83D\uDC10\n\nTo log it correctly, just type the real numbers:\n360 cal 30g protein\n\nOr with a name:\nTortillas: 360 cal 30g protein",
      dbAction: null,
    };
  }

  try {
    // Check for raw calorie/protein input — log directly, no confirmation needed
    const commaMatch = message.match(/^(\d{1,4})\s*[,\/]\s*(\d{1,3})$/);
    const rawMatch = commaMatch ? null : message.match(RAW_INPUT_REGEX);
    const rawWithNameMatch = message.match(RAW_INPUT_WITH_NAME_REGEX);

    if (commaMatch || rawMatch || rawWithNameMatch) {
      let mealName, totalCal, totalProtein;
      if (commaMatch) {
        mealName = 'Quick log';
        totalCal = parseInt(commaMatch[1], 10);
        totalProtein = parseInt(commaMatch[2], 10);
      } else if (rawWithNameMatch) {
        mealName = rawWithNameMatch[1].trim();
        totalCal = parseInt(rawWithNameMatch[2], 10);
        totalProtein = parseInt(rawWithNameMatch[3], 10);
      } else {
        mealName = 'Manual entry';
        totalCal = parseInt(rawMatch[1], 10);
        totalProtein = parseInt(rawMatch[2], 10);
      }

      try {
        await db.query(
          `INSERT INTO food_log (user_id, date, meal_name, items, calories, protein_g, carbs_g, fat_g, data_source, logged_at) VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2, $3, $4, $5, 0, 0, 'user_stated', NOW())`,
          [userId, mealName.substring(0, 100), JSON.stringify([mealName]), totalCal, totalProtein]
        );
      } catch (err) {
        console.error('[Food] DB save failed:', err.message);
      }

      // Set first-time food logging flag
      db.query("UPDATE coach_users SET has_logged_food = true WHERE phone_number = $1 OR telegram_id::text = $1", [userId]).catch(() => {});

      await db.clearPendingHandler(userId);
      // Clean logging response — no coaching, no questions
      let dayCal = totalCal, dayProt = totalProtein;
      try {
        const totals = await db.queryOne(`SELECT COALESCE(SUM(calories),0) as cal, COALESCE(SUM(protein_g),0) as protein FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`, [userId]);
        if (totals) { dayCal = Math.round(totals.cal); dayProt = Math.round(totals.protein); }
      } catch (e) {}
      const { cal: calT, protein: _protT } = { cal: (getTodayTargets(user).cal || 2300), protein: (getTodayTargets(user).protein || 200) };
      const protT = _protT;
      const confirmTs = Date.now();
      return {
        response: '\u2705 Logged: ' + mealName + '.\n' + totalCal + ' cal / ' + totalProtein + 'g protein.\n\uD83D\uDCCA Today: ' + dayCal + '/' + calT + ' cal | ' + dayProt + '/' + protT + 'g protein.\n' + formatRemaining(dayCal, calT, 'cal') + ' | ' + formatRemaining(dayProt, protT, 'g protein', false),
        dbAction: 'food_logged',
        keyboard: [
          [
            { text: "\u2705 Looks right", callback_data: 'food_ok_' + confirmTs },
            { text: "\u26A0\uFE0F That doesn't look right", callback_data: 'food_wrong_' + confirmTs },
          ]
        ]
      };
    }

    // === USER-STATED CALORIES PRE-CHECK ===
    // Catches: "Pizza 1400 cal", "Whole meat lovers Pizza 1,400 Cal 60g protein"
    // Skips API lookup entirely -- uses the user's own numbers
    const foodWithCalMatch = message.match(FOOD_WITH_CAL_REGEX);
    if (foodWithCalMatch) {
      const foodName = foodWithCalMatch[1].trim();
      const totalCal = parseInt(foodWithCalMatch[2].replace(/,/g, ''), 10);
      const totalProtein = foodWithCalMatch[3] ? parseInt(foodWithCalMatch[3], 10) : 0;

      // Sanity: food name should have at least 2 chars and cal should be reasonable
      if (foodName.length >= 2 && totalCal > 0 && totalCal <= 10000) {
        console.log('[Food] User-stated cal detected: ' + foodName + ' = ' + totalCal + ' cal, ' + totalProtein + 'g protein');

        const pendingData = {
          mealName: foodName.substring(0, 100),
          itemNames: [foodName],
          itemDetails: [{ name: foodName, cal: totalCal, prot: totalProtein, carbs: 0, fat: 0 }],
          totalCal,
          totalProtein,
          totalCarbs: 0,
          totalFat: 0,
          source: 'user_stated',
          sessionStartedAt: Date.now(),
        };
        await db.setPendingHandler(userId, 'food_session', JSON.stringify(pendingData));

        await db.query(
          'INSERT INTO food_sessions (user_id, items, status) VALUES ($1, $2, $3)',
          [userId, JSON.stringify(pendingData.itemDetails), 'open']
        );

        // Get daily totals
        let dayCal = 0, dayProtein = 0;
        try {
          const totals = await db.queryOne(
            "SELECT COALESCE(SUM(calories), 0) as cal, COALESCE(SUM(protein_g), 0) as protein FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
            [userId]
          );
          if (totals) { dayCal = Math.round(totals.cal); dayProtein = Math.round(totals.protein); }
        } catch (e) {}

        const calTarget = getTodayTargets(user).cal || 2300;
        const proteinTarget = getTodayTargets(user).protein || 200;
        const projectedCal = dayCal + totalCal;
        const projectedProtein = dayProtein + totalProtein;

        let sourceLabel = pendingData?.source === 'user_stated' ? '📝 User estimate' : '🔬 Edamam API';
        let response = '1. ' + foodName + '\n   ' + totalCal + ' cal | ' + totalProtein + 'g protein | ' + totalCarbs + 'g carbs | ' + totalFat + 'g fat\n\n';
        response += 'Daily total: ' + projectedCal + '/' + calTarget + ' cal | ' + projectedProtein + '/' + proteinTarget + 'g protein.\n' + formatRemaining(projectedCal, calTarget, 'cal') + ' | ' + formatRemaining(projectedProtein, proteinTarget, 'g protein', false);

        const ts = Date.now();
        const keyboard = [
          [{ text: 'Edit #1', callback_data: 'food_edit_0_' + ts }],
          [
            { text: '\u2705 Looks right', callback_data: 'food_yes_' + ts },
            { text: '\u2795 Add more', callback_data: 'food_addmore_' + ts },
          ],
          [{ text: '\u26A0\uFE0F That doesn\'t look right', callback_data: 'food_no_' + ts }],
        ];

        return { response, keyboard, dbAction: null };
      }
    }

    // === SAVED MEAL QUICK-LOG ===
    const savedMealMatch = await checkSavedMeals(message, userId);
    if (savedMealMatch) {
      if (savedMealMatch.type === 'list' || savedMealMatch.type === 'delete') {
        return savedMealMatch.result;
      }
      if (savedMealMatch.type === 'match') {
        const meal = savedMealMatch.meal;
        const items = meal.items;
        const remainderText = savedMealMatch.remainder || '';

        // Build saved meal item details
        const savedItemDetails = items.map(it => ({ name: it.item_name || it.name, cal: it.calories || it.cal, prot: it.protein || it.prot || 0, carbs: it.carbs || 0, fat: it.fat || 0, section: 'saved' }));

        let allItemDetails = [...savedItemDetails];
        let smTotalCal = meal.total_cal;
        let smTotalProtein = meal.total_protein;
        let smTotalCarbs = meal.total_carbs || 0;
        let smTotalFat = meal.total_fat || 0;

        // If there is remainder text, parse it via NLP and add those items
        if (remainderText && remainderText.length >= 2) {
          console.log('[Food] Saved meal + additional items. Remainder: ' + remainderText);
          try {
            const extractPrompt = 'Extract food items from this message. Return ONLY a JSON array of objects.\nEach object: {"food": "food name", "quantity": number, "unit": "g|oz|cups|pieces|servings", "raw_description": "what user said"}\n\nRules:\n- "2 eggs" = {"food": "egg", "quantity": 2, "unit": "pieces"}\n- "398 grams of Cosmic Crisp apple" = {"food": "apple", "quantity": 398, "unit": "g"}\n- "toast" with no quantity = {"food": "bread toast", "quantity": 1, "unit": "pieces"}\n- For generic/whole foods: keep names simple and searchable\n- IMPORTANT: If the food description mentions a SPECIFIC BRAND, preserve the brand name EXACTLY.\n- Return ONLY the JSON array, nothing else.';

            const raw = await callSonnet(extractPrompt, remainderText, 800, 'food-extract');
            const cleaned = raw.trim().replace(/```json\n?/g, '').replace(/```/g, '').trim();

            let additionalItems;
            try {
              additionalItems = JSON.parse(cleaned);
            } catch (parseErr) {
              const arrayMatch = cleaned.match(/\[\s*\{[\s\S]*\}\s*\]/);
              if (arrayMatch) additionalItems = JSON.parse(arrayMatch[0]);
              else additionalItems = [];
            }

            if (Array.isArray(additionalItems) && additionalItems.length > 0) {
              // Look up nutrition for additional items
              const batchIngredients = additionalItems.map(item => {
                const qty = item.quantity || 1;
                const unit = item.unit || 'pieces';
                if (unit === 'g') return qty + 'g ' + item.food;
                if (unit === 'oz') return qty + 'oz ' + item.food;
                if (unit === 'cups') return qty + ' cups ' + item.food;
                if (qty > 1) return qty + ' ' + item.food;
                return item.raw_description || item.food;
              });

              let batchResults = null;
              try { batchResults = await lookupNutritionBatch(batchIngredients); } catch (e) {}

              for (let i = 0; i < additionalItems.length && allItemDetails.length < MAX_ITEMS; i++) {
                const item = additionalItems[i];
                let cal, prot, carbs = 0, fat = 0;
                if (batchResults && batchResults[i] && batchResults[i].parsed) {
                  cal = batchResults[i].calories;
                  prot = Math.round(batchResults[i].protein);
                  carbs = Math.round(batchResults[i].carbs);
                  fat = Math.round(batchResults[i].fat);
                } else {
                  const fallback = await lookupSingleItemFallback(item);
                  cal = fallback.cal; prot = fallback.prot; carbs = fallback.carbs; fat = fallback.fat;
                }
                allItemDetails.push({ name: item.raw_description || item.food, cal, prot, carbs, fat, section: 'additional' });
                smTotalCal += cal;
                smTotalProtein += prot;
                smTotalCarbs += carbs;
                smTotalFat += fat;
              }

              // Sanity check the additional items
              try {
                const addlItems = allItemDetails.filter(d => d.section === 'additional');
                if (addlItems.length > 0) {
                  const sanityPrompt = 'You are a nutrition expert. Review these food items and their calorie/protein values. For each item, is the nutrition value REASONABLE? If any value is clearly wrong, provide your best estimate.\nReturn ONLY a JSON object: {"approved": true/false, "corrections": [{"index": 0, "cal": 150, "protein": 2, "carbs": 35, "fat": 1, "reason": "brief"}], "note": ""}';
                  const itemSummary = addlItems.map((d, i) => (i+1) + '. ' + d.name + ': ' + d.cal + ' cal, ' + d.prot + 'g protein, ' + (d.carbs||0) + 'g carbs, ' + (d.fat||0) + 'g fat').join('\n');
                  const sanityRaw = await callSonnet(sanityPrompt, itemSummary, 400, 'food-sanity-nlp');
                  const sanityCleaned = sanityRaw.trim().replace(/```json\n?/g, '').replace(/```/g, '').trim();
                  try {
                    const sanity = JSON.parse(sanityCleaned);
                    if (!sanity.approved && sanity.corrections && sanity.corrections.length > 0) {
                      const addlStartIdx = savedItemDetails.length;
                      for (const corr of sanity.corrections) {
                        const globalIdx = addlStartIdx + corr.index;
                        if (globalIdx >= 0 && globalIdx < allItemDetails.length) {
                          const old = allItemDetails[globalIdx];
                          smTotalCal = smTotalCal - old.cal + corr.cal;
                          smTotalProtein = smTotalProtein - old.prot + (corr.protein || old.prot);
                          smTotalCarbs = smTotalCarbs - (old.carbs || 0) + (corr.carbs || old.carbs || 0);
                          smTotalFat = smTotalFat - (old.fat || 0) + (corr.fat || old.fat || 0);
                          old.cal = corr.cal;
                          old.prot = corr.protein || old.prot;
                          old.carbs = corr.carbs || old.carbs;
                          old.fat = corr.fat || old.fat;
                        }
                      }
                      smTotalCal = Math.round(smTotalCal);
                      smTotalProtein = Math.round(smTotalProtein);
                      smTotalCarbs = Math.round(smTotalCarbs);
                      smTotalFat = Math.round(smTotalFat);
                    }
                  } catch (e) {}
                }
              } catch (e) {}
            }
          } catch (nlpErr) {
            console.error('[Food] Additional items NLP failed:', nlpErr.message);
          }
        }

        // Build the pending session data
        const smPending = {
          mealName: meal.meal_name + (allItemDetails.length > savedItemDetails.length ? ' + extras' : ''),
          itemNames: allItemDetails.map(it => it.name),
          itemDetails: allItemDetails.map(d => ({ name: d.name, cal: d.cal, prot: d.prot, carbs: d.carbs || 0, fat: d.fat || 0, section: d.section })),
          totalCal: smTotalCal,
          totalProtein: smTotalProtein,
          totalCarbs: smTotalCarbs,
          totalFat: smTotalFat,
          source: 'saved_meal',
          savedMealId: meal.id,
          savedMealItemCount: savedItemDetails.length,
          sessionStartedAt: Date.now(),
        };
        await db.setPendingHandler(userId, 'food_session', JSON.stringify(smPending));

        // Build response with receipt-style delineation
        let smResp = '';
        const hasBothSections = allItemDetails.some(d => d.section === 'saved') && allItemDetails.some(d => d.section === 'additional');

        if (hasBothSections) {
          smResp += '\u2500\u2500\u2500 \uD83D\uDCBE ' + meal.meal_name + ' \u2500\u2500\u2500\n';
        } else {
          smResp += '\uD83D\uDCBE ' + meal.meal_name + '\n\n';
        }

        let itemNum = 1;
        let switchedToAdditional = false;
        for (const d of allItemDetails) {
          if (hasBothSections && d.section === 'additional' && !switchedToAdditional) {
            smResp += '\n\u2500\u2500\u2500 \u2795 Additional \u2500\u2500\u2500\n';
            switchedToAdditional = true;
          }
          smResp += itemNum + '. ' + d.name + '\n   ' + d.cal + ' cal | ' + d.prot + 'g protein | ' + (d.carbs || 0) + 'g carbs | ' + (d.fat || 0) + 'g fat\n';
          itemNum++;
        }

        smResp += '\n\uD83D\uDCCA Total: ' + smTotalCal + ' cal | ' + smTotalProtein + 'g protein\n';

        // Daily totals
        let dayCal2 = 0, dayProtein2 = 0;
        try {
          const totals2 = await db.queryOne("SELECT COALESCE(SUM(calories), 0) as cal, COALESCE(SUM(protein_g), 0) as protein FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date", [userId]);
          if (totals2) { dayCal2 = Math.round(totals2.cal); dayProtein2 = Math.round(totals2.protein); }
        } catch (e) {}
        const calTarget2 = getTodayTargets(user).cal || 2300;
        const protTarget2 = getTodayTargets(user).protein || 200;

        smResp += '\nDaily total: ' + (dayCal2 + smTotalCal) + '/' + calTarget2 + ' cal | ' + (dayProtein2 + smTotalProtein) + '/' + protTarget2 + 'g protein.\n' + formatRemaining(dayCal2 + smTotalCal, calTarget2, 'cal') + ' | ' + formatRemaining(dayProtein2 + smTotalProtein, protTarget2, 'g protein', false);

        // Build keyboard with per-line edit buttons
        const smTs = Date.now();
        const keyboard = [];
        const editRow = [];
        for (let i = 0; i < Math.min(allItemDetails.length, MAX_ITEMS); i++) {
          editRow.push({ text: 'Edit #' + (i+1), callback_data: 'food_edit_' + i + '_' + smTs });
          if (editRow.length === 4) { keyboard.push([...editRow]); editRow.length = 0; }
        }
        if (editRow.length > 0) keyboard.push([...editRow]);
        keyboard.push([
          { text: '\u2705 Log all', callback_data: 'food_yes_' + smTs },
          { text: '\u2795 Add more', callback_data: 'food_addmore_' + smTs },
        ]);
        keyboard.push([
          { text: '\u274C Nope', callback_data: 'food_no_' + smTs },
        ]);

        return { response: smResp, keyboard, dbAction: null };
      }
      if (savedMealMatch.type === 'pick') {
        return savedMealMatch.result;
      }
    }
    // NLP food description — use Haiku to extract food items, then look up via USDA
    return handleNLPFood(message, userId, user);

  } catch (err) {
    console.error('[Food] Handler error:', err.message);
    return {
      response: "Couldn't log that meal \u2014 try again? Just type the numbers:\n360 cal 30g protein\n\nOr send a photo. \uD83D\uDC10",
      dbAction: null,
    };
  }
}


/**
 * Single-item nutrition fallback (used when batch API fails or misses an item).
 * Delegates to lookupNutrition which checks COMMON_FOODS first, then Edamam/FatSecret/USDA.
 */
async function lookupSingleItemFallback(item) {
  let searchQuery = item.food;
  if (item.quantity && item.unit === 'g') {
    searchQuery = item.food + ' ' + item.quantity + 'g';
  } else if (item.quantity && item.unit === 'oz') {
    searchQuery = item.food + ' ' + item.quantity + 'oz';
  }

  const results = await lookupNutrition(searchQuery);

  if (results && results.length > 0) {
    let r = results[0];
    let cal = r.calories;
    let prot = r.protein_g;
    let carbs = r.carbohydrates_total_g;
    let fat = r.fat_total_g;

    if (item.unit === 'pieces' || item.unit === 'servings') {
      const qty = item.quantity || 1;
      if (qty > 1) {
        cal = Math.round(cal * qty);
        prot = Math.round(prot * qty * 10) / 10;
        carbs = Math.round(carbs * qty * 10) / 10;
        fat = Math.round(fat * qty * 10) / 10;
      }
    }
    if (item.unit === 'cups') {
      const qty = item.quantity || 1;
      const cupMult = qty * 2.5;
      cal = Math.round(cal * cupMult);
      prot = Math.round(prot * cupMult * 10) / 10;
      carbs = Math.round(carbs * cupMult * 10) / 10;
      fat = Math.round(fat * cupMult * 10) / 10;
    }

    const qtyLabel = item.quantity ? item.quantity + (item.unit === 'g' ? 'g' : item.unit === 'oz' ? 'oz' : 'x') : '';
    return {
      name: item.raw_description || item.food,
      cal, prot: Math.round(prot), carbs: Math.round(carbs), fat: Math.round(fat),
      qtyLabel,
      dataSource: r.source || 'edamam',
    };
  } else {
    console.warn('[Food/NLP] No results for:', searchQuery);
    return {
      name: item.raw_description || item.food,
      cal: 0, prot: 0, carbs: 0, fat: 0, qtyLabel: '?',
      notFound: true,
    };
  }
}

/**
 * Handle natural language food descriptions
 * Uses Haiku to extract food items + quantities, then Edamam batch API for nutrition
 */
async function handleNLPFood(message, userId, user) {
  try {
    // Pre-process: if message has multiple comma-separated items, split them
    // "Log one cheeseburger, 5 servings of chips, 1 taquito" → 3 separate items
    const commaCount = (message.match(/,/g) || []).length;
    if (commaCount >= 2) {
      // Strip "log" prefix
      let cleaned = message.replace(/^(?:log|ate|had|i\s+ate|just\s+had|add)\s+/i, '').trim();
      // Split on commas and "and"
      const parts = cleaned.split(/\s*,\s*|\s+and\s+/i).map(p => p.trim()).filter(p => p.length > 0);
      if (parts.length >= 2) {
        // Rejoin as a numbered list for Haiku — clearer extraction
        message = parts.map((p, i) => (i + 1) + '. ' + p).join('\n');
        console.log('[Food/NLP] Comma-split ' + commaCount + ' commas into ' + parts.length + ' items');
      }
    }

    // Step 1: Use Haiku to extract structured food data from natural language
    const extractPrompt = `Extract food items from this message. Return ONLY a JSON array of objects.
Each object: {"food": "food name", "quantity": number, "unit": "g|oz|cups|pieces|servings", "raw_description": "what user said"}

Rules:
- "2 eggs" = {"food": "egg", "quantity": 2, "unit": "pieces"}
- "398 grams of Cosmic Crisp apple" = {"food": "apple", "quantity": 398, "unit": "g"}
- "toast" with no quantity = {"food": "bread toast", "quantity": 1, "unit": "pieces"}
- "chicken breast with rice" = two items: chicken breast + rice, each quantity 1 serving
- For generic/whole foods: keep names simple and searchable (e.g. "apple" not "Cosmic Crisp apple")
- IMPORTANT: If the food description mentions a SPECIFIC BRAND (e.g., Kirkland, Quest, Fairlife, Chobani, Premier Protein, Factor, Clif, KIND), preserve the brand name EXACTLY in the "food" field. Do NOT generalize "Kirkland brownie protein bar" to "brownie" or "protein bar". Brand names are critical for accurate nutrition lookup.
- Return ONLY the JSON array, nothing else.`;

    const raw = await callSonnet(extractPrompt, message, 800, 'food-extract');
    const cleaned = raw.trim().replace(/```json\n?/g, '').replace(/```/g, '').trim();

    let items;
    try {
      // Try direct parse first
      items = JSON.parse(cleaned);
    } catch (parseErr) {
      // Fallback: extract JSON array from response using regex
      try {
        const arrayMatch = cleaned.match(/\[\s*\{[\s\S]*\}\s*\]/);
        if (arrayMatch) {
          items = JSON.parse(arrayMatch[0]);
          console.log('[Food/NLP] Extracted JSON array via regex fallback');
        } else {
          throw new Error('No JSON array found');
        }
      } catch (fallbackErr) {
        console.error('[Food/NLP] Haiku extraction parse failed:', cleaned);
        return {
          response: "Couldn't parse that food description. Try typing it like:\n500 cal 30g protein\n\nOr send a photo. \uD83D\uDC10",
          dbAction: null,
        };
      }
    }

    if (!Array.isArray(items) || items.length === 0) {
      return {
        response: "Didn't catch any specific foods there. Try something like:\n\"I ate 2 eggs and toast\"\nor\n500 cal 30g protein \uD83D\uDC10",
        dbAction: null,
      };
    }

    // Cap at MAX_ITEMS
    let truncatedWarning = '';
    if (items.length > MAX_ITEMS) {
      console.log('[Food/NLP] Truncating from ' + items.length + ' to ' + MAX_ITEMS + ' items');
      truncatedWarning = "\n\n\u26A0\uFE0F That's a lot of food! Billy can handle up to 10 items at once. I got the first 10 \u2014 log the rest in a second message. \uD83D\uDC10";
      items = items.slice(0, MAX_ITEMS);
    }

    console.log('[Food/NLP] Extracted items:', JSON.stringify(items));

    // Step 2: Look up nutrition -- batch via Edamam Nutrition Analysis API (one call)
    // For single items, COMMON_FOODS is checked first inside lookupNutrition (instant, no API).
    let totalCal = 0, totalProtein = 0, totalCarbs = 0, totalFat = 0;
    const itemDetails = [];

    // Build natural-language ingredient strings for the batch API
    const batchIngredients = items.map(item => {
      const qty = item.quantity || 1;
      const unit = item.unit || 'pieces';
      if (unit === 'g') return qty + 'g ' + item.food;
      if (unit === 'oz') return qty + 'oz ' + item.food;
      if (unit === 'cups') return qty + ' cups ' + item.food;
      if (qty > 1) return qty + ' ' + item.food;
      return item.raw_description || item.food;
    });

    let batchResults = null;
    let usedBatch = false;

    try {
      batchResults = await lookupNutritionBatch(batchIngredients);
      usedBatch = true;
      console.log('[Food/NLP] Batch API succeeded for ' + batchIngredients.length + ' items');
    } catch (batchErr) {
      console.warn('[Food/NLP] Batch API failed, falling back to per-item lookup:', batchErr.message);
    }

    if (usedBatch && batchResults) {
      // Use batch results
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const br = batchResults[i];
        if (br && br.parsed) {
          totalCal += br.calories;
          totalProtein += br.protein;
          totalCarbs += br.carbs;
          totalFat += br.fat;
          itemDetails.push({
            name: item.raw_description || item.food,
            cal: br.calories, prot: Math.round(br.protein), carbs: Math.round(br.carbs), fat: Math.round(br.fat),
            qtyLabel: '',
            dataSource: 'edamam',
          });
        } else {
          // Batch failed for this item -- try per-item fallback via lookupNutrition
          console.warn('[Food/NLP] Batch missed "' + batchIngredients[i] + '", trying per-item fallback');
          const fallback = await lookupSingleItemFallback(item);
          totalCal += fallback.cal;
          totalProtein += fallback.prot;
          totalCarbs += fallback.carbs;
          totalFat += fallback.fat;
          itemDetails.push(fallback);
        }
      }
    } else {
      // Full fallback: per-item lookup (old flow)
      for (const item of items) {
        const result = await lookupSingleItemFallback(item);
        totalCal += result.cal;
        totalProtein += result.prot;
        totalCarbs += result.carbs;
        totalFat += result.fat;
        itemDetails.push(result);
      }
    }

    totalCal = Math.round(totalCal);
    totalProtein = Math.round(totalProtein);
    totalCarbs = Math.round(totalCarbs);
    totalFat = Math.round(totalFat);

    // Step 2.5: Sonnet sanity check — validate nutrition values
    
    try {
      const sanityPrompt = `You are a nutrition expert. Review these food items and their calorie/protein values. For each item, is the nutrition value REASONABLE? If any value is clearly wrong (e.g., 900 cal for 2 pieces of fruit, or 0 cal for a cheeseburger), provide your best estimate instead.

Return ONLY a JSON object: {"approved": true/false, "corrections": [{"index": 0, "cal": 150, "protein": 2, "carbs": 35, "fat": 1, "reason": "pineapple is ~80cal per cup, 2 pieces ≈ 150 cal"}], "note": "optional brief note"}

If all values look reasonable, return: {"approved": true, "corrections": [], "note": ""}`;

      const itemSummary = itemDetails.map((d, i) => (i+1) + '. ' + d.name + ': ' + d.cal + ' cal, ' + d.prot + 'g protein, ' + d.carbs + 'g carbs, ' + d.fat + 'g fat').join('\n');
      const sanityRaw = await callSonnet(sanityPrompt, itemSummary, 400, 'food-sanity-nlp');
      const sanityCleaned = sanityRaw.trim().replace(/\`\`\`json\n?/g, '').replace(/\`\`\`/g, '').trim();

      try {
        const sanity = JSON.parse(sanityCleaned);
        if (!sanity.approved && sanity.corrections && sanity.corrections.length > 0) {
          console.log('[Food/NLP] Sonnet corrections:', JSON.stringify(sanity.corrections));
          // Apply corrections
          for (const corr of sanity.corrections) {
            if (corr.index >= 0 && corr.index < itemDetails.length) {
              const old = itemDetails[corr.index];
              console.log('[Food/NLP] Correcting ' + old.name + ': ' + old.cal + ' cal → ' + corr.cal + ' cal (' + corr.reason + ')');
              // Adjust totals
              totalCal = totalCal - old.cal + corr.cal;
              totalProtein = totalProtein - old.prot + (corr.protein || old.prot);
              totalCarbs = totalCarbs - old.carbs + (corr.carbs || old.carbs);
              totalFat = totalFat - old.fat + (corr.fat || old.fat);
              // Update item
              old.cal = corr.cal;
              old.prot = corr.protein || old.prot;
              old.carbs = corr.carbs || old.carbs;
              old.fat = corr.fat || old.fat;
              old.corrected = true;
              old.reason = corr.reason;
            }
          }
          totalCal = Math.round(totalCal);
          totalProtein = Math.round(totalProtein);
          totalCarbs = Math.round(totalCarbs);
          totalFat = Math.round(totalFat);
        }
      } catch (sanityParseErr) {
        console.warn('[Food/NLP] Sonnet sanity parse failed, using original values');
      }
    } catch (sanityErr) {
      console.warn('[Food/NLP] Sonnet sanity check failed:', sanityErr.message);
      // Continue with original values — sanity check is optional
    }

    // Step 3: Build a meal name from items
    const mealName = itemDetails.map(d => d.name).join(' + ');
    const itemNames = itemDetails.map(d => d.name);

    // Step 4: Save to pending_handler_data (not to food_log yet — wait for confirmation)
    const pendingData = {
      mealName: mealName.substring(0, 100),
      itemNames,
      itemDetails: itemDetails.map(d => ({ name: d.name, cal: d.cal, prot: d.prot, carbs: d.carbs, fat: d.fat, dataSource: d.dataSource || 'edamam' })),
      totalCal,
      totalProtein,
      totalCarbs,
      totalFat,
      source: (function() {
        var sources = itemDetails.map(function(d) { return d.dataSource || 'edamam'; });
        if (sources.includes('user_correction')) return 'user_correction';
        if (sources.includes('openfoodfacts')) return 'openfoodfacts';
        if (sources.includes('common_foods')) return 'common_foods';
        return 'nlp';
      })(),
      sessionStartedAt: Date.now(),
    };
    await db.setPendingHandler(userId, 'food_session', JSON.stringify(pendingData));

    // Store session in DB
    await db.query(
      'INSERT INTO food_sessions (user_id, items, status) VALUES ($1, $2, $3)',
      [userId, JSON.stringify(pendingData.itemDetails), 'open']
    );

    // Step 5: Build response with nutrition breakdown
    let itemLines = '';
    for (let idx = 0; idx < itemDetails.length; idx++) {
      const d = itemDetails[idx];
      if (d.notFound) {
        itemLines += (idx+1) + '. \u26A0\uFE0F ' + d.name + ' (not found in database)\n';
      } else {
        itemLines += (idx+1) + '. ' + d.name + '\n';
        itemLines += '   ' + d.cal + ' cal | ' + d.prot + 'g protein | ' + d.carbs + 'g carbs | ' + d.fat + 'g fat\n';
      }
    }

    // Get daily totals (what's already logged today)
    let dayCal = 0, dayProtein = 0;
    try {
      const totals = await db.queryOne(
        `SELECT COALESCE(SUM(calories), 0) as cal, COALESCE(SUM(protein_g), 0) as protein FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`,
        [userId]
      );
      if (totals) {
        dayCal = Math.round(totals.cal);
        dayProtein = Math.round(totals.protein);
      }
    } catch (err) {
      console.error('[Food/NLP] Totals query failed:', err.message);
    }

    const calTarget = getTodayTargets(user).cal || 2300;
    const proteinTarget = getTodayTargets(user).protein || 200;
    const projectedCal = dayCal + totalCal;
    const projectedProtein = dayProtein + totalProtein;

    // Add source label
    let sourceLabel = '';
    if (itemDetails.length > 0) {
      const sources = new Set(itemDetails.map(d => d.dataSource || 'edamam'));
      const sourceNames = {
        'common_foods': 'Common Foods DB',
        'edamam': 'Edamam API',
        'edamam_hint': 'Edamam API',
        'openfoodfacts': 'OpenFoodFacts',
        'user_correction': 'User correction',
        'fatsecret': 'FatSecret',
        'usda': 'USDA',
      };
      const sourceList = [...sources].map(s => sourceNames[s] || s).join(' + ');
      sourceLabel = '\n🔬 Source: ' + sourceList;
    }
    let response = itemLines + sourceLabel + '\n';
    if (itemDetails.length > 1) {
      response += '\uD83D\uDCCA Total: ' + totalCal + ' cal | ' + totalProtein + 'g protein | ' + totalCarbs + 'g carbs | ' + totalFat + 'g fat\n\n';
    }
    response += 'Daily total: ' + projectedCal + '/' + calTarget + ' cal | ' + projectedProtein + '/' + proteinTarget + 'g protein.\n' + formatRemaining(projectedCal, calTarget, 'cal') + ' | ' + formatRemaining(projectedProtein, proteinTarget, 'g protein', false);

    if (truncatedWarning) {
      response += truncatedWarning;
    }

        const notFoundItems = itemDetails.filter(d => d.notFound);
    if (notFoundItems.length > 0) {
      response += '\n\n\u26A0\uFE0F Could not find nutrition for ' + notFoundItems.length + ' item(s). You can correct with: 500 cal 30g protein';
    }

    const ts = Date.now();
    const keyboard = [];
    // Add edit buttons for each item (max 4 per row, max 8 items)
    {
      const editRow = [];
      for (let i = 0; i < Math.min(itemDetails.length, MAX_ITEMS); i++) {
        editRow.push({ text: 'Edit #' + (i+1), callback_data: 'food_edit_' + i + '_' + ts });
        if (editRow.length === 4) {
          keyboard.push([...editRow]);
          editRow.length = 0;
        }
      }
      if (editRow.length > 0) keyboard.push([...editRow]);
    }
    keyboard.push([
      { text: '\u2705 Looks right', callback_data: 'food_yes_' + ts },
      { text: '\u2795 Add more', callback_data: 'food_addmore_' + ts },
    ]);
    keyboard.push([
      { text: '\u26A0\uFE0F That doesn\'t look right', callback_data: 'food_no_' + ts },
    ]);


    return { response, dbAction: null, keyboard };
  } catch (err) {
    console.error('[Food/NLP] Handler error:', err.message, err.stack);
    return {
      response: "Had trouble looking that up. Try typing the numbers directly:\n500 cal 30g protein\n\nOr send a photo. \uD83D\uDC10",
      dbAction: null,
    };
  }
}

async function buildResponse(userId, user, mealName, totalCal, totalProtein, totalCarbs, totalFat, isRawInput) {
  let dayCal = totalCal, dayProtein = totalProtein;
  try {
    const totals = await db.queryOne(
      `SELECT COALESCE(SUM(calories), 0) as cal, COALESCE(SUM(protein_g), 0) as protein FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`,
      [userId]
    );
    if (totals) {
      dayCal = Math.round(totals.cal);
      dayProtein = Math.round(totals.protein);
    }
  } catch (err) {
    console.error('[Food] Totals query failed:', err.message);
  }



  const calTarget = getTodayTargets(user).cal || 2300;
  const proteinTarget = getTodayTargets(user).protein || 200;

  const response =
    '\u2705 Logged: ' + mealName + '.\n' +
    totalCal + ' cal / ' + totalProtein + 'g protein.\n' +
    '\uD83D\uDCCA Today: ' + dayCal + '/' + calTarget + ' cal | ' + dayProtein + '/' + proteinTarget + 'g protein.\n' + formatRemaining(projectedCal, calTarget, 'cal') + ' | ' + formatRemaining(projectedProtein, proteinTarget, 'g protein', false);

  const keyboard = [
    [
      { text: "\u2705 Looks right", callback_data: 'food_ok_' + Date.now() },
      { text: "\u26A0\uFE0F That doesn't look right", callback_data: 'food_wrong_' + Date.now() },
    ]
  ];

  return { response, dbAction: 'food_logged', keyboard };
}

/**
 * Handle pre-parsed food items from voice transcript preprocessor
 * Skips the NLP extraction step since items are already structured
 */
async function handleVoiceFoodItems(voiceItems, rawTranscript, userId, user) {
  const { lookupNutrition, lookupNutritionBatch } = require('../services/nutrition');

  try {
    // Convert voice items to the format expected by nutrition lookup
    const items = voiceItems.map(vi => ({
      food: vi.name,
      quantity: vi.quantity ? parseFloat(vi.quantity) || 1 : 1,
      unit: 'servings',
      raw_description: vi.name + (vi.quantity ? ' (' + vi.quantity + ')' : ''),
      voice_cal: vi.calories,
      voice_prot: vi.protein,
    }));

    // Cap at MAX_ITEMS
    const cappedItems = items.slice(0, MAX_ITEMS);

    // Build ingredient strings for batch lookup
    const batchIngredients = cappedItems.map(item => {
      return item.raw_description || item.food;
    });

    let totalCal = 0, totalProtein = 0, totalCarbs = 0, totalFat = 0;
    const itemDetails = [];

    // Try batch nutrition lookup
    let batchResults = null;
    try {
      batchResults = await lookupNutritionBatch(batchIngredients);
      console.log('[Food/Voice] Batch API succeeded for ' + batchIngredients.length + ' items');
    } catch (batchErr) {
      console.warn('[Food/Voice] Batch API failed:', batchErr.message);
    }

    for (let i = 0; i < cappedItems.length; i++) {
      const item = cappedItems[i];
      let cal, prot, carbs = 0, fat = 0;

      if (batchResults && batchResults[i] && batchResults[i].parsed) {
        cal = batchResults[i].calories;
        prot = Math.round(batchResults[i].protein);
        carbs = Math.round(batchResults[i].carbs);
        fat = Math.round(batchResults[i].fat);
      } else {
        // Fallback to single item lookup
        const fallback = await lookupSingleItemFallback(item);
        cal = fallback.cal;
        prot = fallback.prot;
        carbs = fallback.carbs;
        fat = fallback.fat;
      }

      // If nutrition lookup returned 0 but voice had estimates, use voice estimates
      if (cal === 0 && item.voice_cal) cal = item.voice_cal;
      if (prot === 0 && item.voice_prot) prot = item.voice_prot;

      totalCal += cal;
      totalProtein += prot;
      totalCarbs += carbs;
      totalFat += fat;
      itemDetails.push({
        name: item.raw_description || item.food,
        cal, prot, carbs, fat,
      });
    }

    totalCal = Math.round(totalCal);
    totalProtein = Math.round(totalProtein);
    totalCarbs = Math.round(totalCarbs);
    totalFat = Math.round(totalFat);

    // Sanity check with Opus
    try {
      const sanityPrompt = `You are a nutrition expert. Review these food items and their calorie/protein values. For each item, is the nutrition value REASONABLE? If any value is clearly wrong (e.g., 900 cal for 2 pieces of fruit, or 0 cal for a cheeseburger), provide your best estimate instead.

Return ONLY a JSON object: {"approved": true/false, "corrections": [{"index": 0, "cal": 150, "protein": 2, "carbs": 35, "fat": 1, "reason": "pineapple is ~80cal per cup"}], "note": ""}`;

      const itemSummary = itemDetails.map((d, i) => (i+1) + '. ' + d.name + ': ' + d.cal + ' cal, ' + d.prot + 'g protein, ' + d.carbs + 'g carbs, ' + d.fat + 'g fat').join('\n');
      const sanityRaw = await callSonnet(sanityPrompt, itemSummary, 400, 'food-sanity');
      const sanityCleaned = sanityRaw.trim().replace(/```json\n?/g, '').replace(/```/g, '').trim();

      try {
        const sanity = JSON.parse(sanityCleaned);
        if (!sanity.approved && sanity.corrections && sanity.corrections.length > 0) {
          for (const corr of sanity.corrections) {
            if (corr.index >= 0 && corr.index < itemDetails.length) {
              const old = itemDetails[corr.index];
              totalCal = totalCal - old.cal + corr.cal;
              totalProtein = totalProtein - old.prot + (corr.protein || old.prot);
              totalCarbs = totalCarbs - old.carbs + (corr.carbs || old.carbs);
              totalFat = totalFat - old.fat + (corr.fat || old.fat);
              old.cal = corr.cal;
              old.prot = corr.protein || old.prot;
              old.carbs = corr.carbs || old.carbs;
              old.fat = corr.fat || old.fat;
            }
          }
          totalCal = Math.round(totalCal);
          totalProtein = Math.round(totalProtein);
          totalCarbs = Math.round(totalCarbs);
          totalFat = Math.round(totalFat);
        }
      } catch (e) { /* sanity parse failed, use original */ }
    } catch (e) { /* sanity check failed, use original */ }

    // Build response
    const mealName = itemDetails.map(d => d.name).join(' + ');
    const itemNames = itemDetails.map(d => d.name);

    // Open a food session
    const pendingData = {
      mealName: mealName.substring(0, 100),
      itemNames,
      itemDetails: itemDetails.map(d => ({ name: d.name, cal: d.cal, prot: d.prot, carbs: d.carbs, fat: d.fat, dataSource: d.dataSource || 'edamam' })),
      totalCal, totalProtein, totalCarbs, totalFat,
      source: 'voice',
      sessionStartedAt: Date.now(),
    };
    await db.setPendingHandler(userId, 'food_session', JSON.stringify(pendingData));

    // Store session in DB
    await db.query(
      'INSERT INTO food_sessions (user_id, items, status) VALUES ($1, $2, $3)',
      [userId, JSON.stringify(pendingData.itemDetails), 'open']
    );

    // Build display
    let itemLines = '';
    for (let idx = 0; idx < itemDetails.length; idx++) {
      const d = itemDetails[idx];
      itemLines += (idx+1) + '. ' + d.name + '\n   ' + d.cal + ' cal | ' + d.prot + 'g protein | ' + d.carbs + 'g carbs | ' + d.fat + 'g fat\n';
    }

    let dayCal = 0, dayProtein = 0;
    try {
      const totals = await db.queryOne(
        "SELECT COALESCE(SUM(calories), 0) as cal, COALESCE(SUM(protein_g), 0) as protein FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
        [userId]
      );
      if (totals) { dayCal = Math.round(totals.cal); dayProtein = Math.round(totals.protein); }
    } catch (e) {}

    const calTarget = getTodayTargets(user).cal || 2300;
    const proteinTarget = getTodayTargets(user).protein || 200;
    const projectedCal = dayCal + totalCal;
    const projectedProtein = dayProtein + totalProtein;

    let response = itemLines + '\n';
    if (itemDetails.length > 1) {
      response += '\uD83D\uDCCA Total: ' + totalCal + ' cal | ' + totalProtein + 'g protein | ' + totalCarbs + 'g carbs | ' + totalFat + 'g fat\n\n';
    }
    response += 'Daily total: ' + projectedCal + '/' + calTarget + ' cal | ' + projectedProtein + '/' + proteinTarget + 'g protein.\n' + formatRemaining(projectedCal, calTarget, 'cal') + ' | ' + formatRemaining(projectedProtein, proteinTarget, 'g protein', false);

    const ts = Date.now();
    const keyboard = [];
    const editRow = [];
    for (let i = 0; i < Math.min(itemDetails.length, MAX_ITEMS); i++) {
      editRow.push({ text: 'Edit #' + (i+1), callback_data: 'food_edit_' + i + '_' + ts });
      if (editRow.length === 4) { keyboard.push([...editRow]); editRow.length = 0; }
    }
    if (editRow.length > 0) keyboard.push([...editRow]);
    keyboard.push([
      { text: '\u2705 Looks right', callback_data: 'food_yes_' + ts },
      { text: '\u2795 Add more', callback_data: 'food_addmore_' + ts },
    ]);
    keyboard.push([
      { text: '\u26A0\uFE0F That doesn\'t look right', callback_data: 'food_no_' + ts },
    ]);

    return { response, keyboard, dbAction: null };
  } catch (err) {
    console.error('[Food/Voice] Handler error:', err.message, err.stack);
    return {
      response: "Had trouble processing that voice note. Try typing the numbers directly:\n500 cal 30g protein \uD83D\uDC10",
      dbAction: null,
    };
  }
}

/**
 * Handle messages while a food session is open
 * Checks if the message is more food to add, a correction, or something unrelated
 */
async function handleFoodSessionMessage(message, userId, user) {
  const pendingData = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
  if (!pendingData || !pendingData.itemDetails) {
    await db.clearPendingHandler(userId);
    return { response: "That food session expired. Log your food again. \uD83D\uDC10", dbAction: null };
  }

  // Check session timeout (30 minutes)
  if (pendingData.sessionStartedAt && (Date.now() - pendingData.sessionStartedAt > 30 * 60 * 1000)) {
    console.log('[Food/Session] Session timed out for ' + userId + ', auto-confirming');
    return autoConfirmSession(pendingData, userId, user);
  }

  // "Add more" button callback
  if (/^food_addmore_/.test(message)) {
    await db.setPendingHandler(userId, 'food_session_adding', JSON.stringify(pendingData));
    return {
      response: "What else did you eat? Type it, send a voice note, or snap a photo. \uD83D\uDC10",
      dbAction: null,
    };
  }

  // If we get here during food_session (not food_session_adding), the user sent something
  // Check if it looks like food — if so, treat as add-more
  // If it's a callback we know (food_yes, food_no, food_edit), let the normal flow handle it
  if (/^food_yes_/.test(message) || /^food_no_/.test(message) || /^food_edit_/.test(message)) {
    // Let normal callback handlers in handle() process this
    // We need to switch pending_handler back to food_confirm so existing logic works
    await db.setPendingHandler(userId, 'food_confirm', JSON.stringify(pendingData));
    // Re-route — the orchestrator will send it back here but with food_confirm handler
    // Actually, let's just return null so the main handle() continues
    return null;
  }

  // Default: treat as if they want to interact with the session
  return { response: "Tap a button above, or type what else you ate. \uD83D\uDC10", dbAction: null };
}

/**
 * Auto-confirm a food session (on timeout or when user moves to something else)
 */
async function autoConfirmSession(pendingData, userId, user) {
  try {
    await db.query(
      "INSERT INTO food_log (user_id, date, meal_name, items, calories, protein_g, carbs_g, fat_g, data_source, logged_at) VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2, $3, $4, $5, $6, $7, $8, NOW())",
      [userId, pendingData.mealName.substring(0, 100), JSON.stringify(pendingData.itemNames), pendingData.totalCal, pendingData.totalProtein, pendingData.totalCarbs || 0, pendingData.totalFat || 0, pendingData.source || "nlp"]
    );
    await db.query("UPDATE food_sessions SET status = 'closed', closed_at = NOW() WHERE user_id = $1 AND status = 'open'", [userId]);
    // Set first-time food logging flag
    db.query("UPDATE coach_users SET has_logged_food = true WHERE phone_number = $1 OR telegram_id::text = $1", [userId]).catch(() => {});
    await db.clearPendingHandler(userId);

    let dayCal = pendingData.totalCal, dayProt = pendingData.totalProtein;
    try {
      const totals = await db.queryOne("SELECT COALESCE(SUM(calories),0) as cal, COALESCE(SUM(protein_g),0) as protein FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date", [userId]);
      if (totals) { dayCal = Math.round(totals.cal); dayProt = Math.round(totals.protein); }
    } catch (e) {}
    const { cal: calT, protein: _protT } = { cal: (getTodayTargets(user).cal || 2300), protein: (getTodayTargets(user).protein || 200) };
    const protT = _protT;
    return { response: '\u2705 Logged: ' + pendingData.mealName + '.\n' + pendingData.totalCal + ' cal / ' + pendingData.totalProtein + 'g protein.\n\uD83D\uDCCA Today: ' + dayCal + '/' + calT + ' cal | ' + dayProt + '/' + protT + 'g protein.\n' + formatRemaining(dayCal, calT, 'cal') + ' | ' + formatRemaining(dayProt, protT, 'g protein', false), dbAction: 'food_logged' };
  } catch (err) {
    console.error('[Food/Session] Auto-confirm failed:', err.message);
    await db.clearPendingHandler(userId);
    return { response: "Something went wrong saving that. Try logging it again? \uD83D\uDC10", dbAction: null };
  }
}



/**
 * Handle adding more food to an existing food session
 * Runs the new food through NLP extraction and merges with existing session
 */
async function handleAddMoreFood(message, userId, user) {
  const { lookupNutrition, lookupNutritionBatch } = require('../services/nutrition');

  const pendingData = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
  if (!pendingData || !pendingData.itemDetails) {
    await db.clearPendingHandler(userId);
    return { response: "That food session expired. Log your food again. \uD83D\uDC10", dbAction: null };
  }

  try {
    // Use Opus to extract food items from the new message
    const extractPrompt = 'Extract food items from this message. Return ONLY a JSON array of objects.' +
      '\nEach object: {"food": "food name", "quantity": number, "unit": "g|oz|cups|pieces|servings", "raw_description": "what user said"}' +
      '\n\nRules:' +
      '\n- "2 eggs" = {"food": "egg", "quantity": 2, "unit": "pieces"}' +
      '\n- "toast" with no quantity = {"food": "bread toast", "quantity": 1, "unit": "pieces"}' +
      '\n- For generic foods: keep names simple and searchable' +
      '\n- IMPORTANT: If a BRAND name is mentioned (Kirkland, Quest, Fairlife, etc.), preserve it EXACTLY in the food field.' +
      '\n- Return ONLY the JSON array, nothing else.';

    const raw = await callSonnet(extractPrompt, message, 800, 'food-extract');
    const cleaned = raw.trim().replace(/```json\n?/g, '').replace(/```/g, '').trim();

    let items;
    try {
      items = JSON.parse(cleaned);
    } catch (parseErr) {
      const arrayMatch = cleaned.match(/\[\s*\{[\s\S]*\}\s*\]/);
      if (arrayMatch) {
        items = JSON.parse(arrayMatch[0]);
      } else {
        return { response: "Couldn't parse those foods. Try again or tap a button above. \uD83D\uDC10", dbAction: null };
      }
    }

    if (!Array.isArray(items) || items.length === 0) {
      // Not food - close the session and pass through
      await db.setPendingHandler(userId, 'food_confirm', JSON.stringify(pendingData));
      await db.query("UPDATE food_sessions SET status = 'closed', closed_at = NOW() WHERE user_id = $1 AND status = 'open'", [userId]);
      return { response: "No food items found. Here's what I have so far - confirm or edit:", dbAction: null };
    }

    // Look up nutrition for new items
    const batchIngredients = items.map(item => {
      const qty = item.quantity || 1;
      const unit = item.unit || 'pieces';
      if (unit === 'g') return qty + 'g ' + item.food;
      if (unit === 'oz') return qty + 'oz ' + item.food;
      if (qty > 1) return qty + ' ' + item.food;
      return item.raw_description || item.food;
    });

    let batchResults = null;
    try {
      batchResults = await lookupNutritionBatch(batchIngredients);
    } catch (e) { /* fallback below */ }

    for (let i = 0; i < items.length && pendingData.itemDetails.length < MAX_ITEMS; i++) {
      const item = items[i];
      let cal, prot, carbs = 0, fat = 0;

      if (batchResults && batchResults[i] && batchResults[i].parsed) {
        cal = batchResults[i].calories;
        prot = Math.round(batchResults[i].protein);
        carbs = Math.round(batchResults[i].carbs);
        fat = Math.round(batchResults[i].fat);
      } else {
        const fallback = await lookupSingleItemFallback(item);
        cal = fallback.cal;
        prot = fallback.prot;
        carbs = fallback.carbs;
        fat = fallback.fat;
      }

      const newItem = {
        name: item.raw_description || item.food,
        cal, prot, carbs, fat,
      };
      pendingData.itemDetails.push(newItem);
      pendingData.itemNames.push(newItem.name);
      pendingData.totalCal += cal;
      pendingData.totalProtein += prot;
      pendingData.totalCarbs = (pendingData.totalCarbs || 0) + carbs;
      pendingData.totalFat = (pendingData.totalFat || 0) + fat;
    }

    pendingData.mealName = pendingData.itemNames.join(' + ').substring(0, 100);
    pendingData.totalCal = Math.round(pendingData.totalCal);
    pendingData.totalProtein = Math.round(pendingData.totalProtein);

    // Switch back to food_session (not food_session_adding)
    await db.setPendingHandler(userId, 'food_session', JSON.stringify(pendingData));

    // Update food_sessions table
    await db.query("UPDATE food_sessions SET items = $1, updated_at = NOW() WHERE user_id = $2 AND status = 'open'",
      [JSON.stringify(pendingData.itemDetails), userId]);

    // Build updated display
    let itemLines = '';
    for (let idx = 0; idx < pendingData.itemDetails.length; idx++) {
      const d = pendingData.itemDetails[idx];
      itemLines += (idx+1) + '. ' + d.name + '\n   ' + d.cal + ' cal | ' + d.prot + 'g protein | ' + (d.carbs||0) + 'g carbs | ' + (d.fat||0) + 'g fat\n';
    }

    let dayCal = 0, dayProtein = 0;
    try {
      const totals = await db.queryOne(
        "SELECT COALESCE(SUM(calories), 0) as cal, COALESCE(SUM(protein_g), 0) as protein FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
        [userId]
      );
      if (totals) { dayCal = Math.round(totals.cal); dayProtein = Math.round(totals.protein); }
    } catch (e) {}

    const calTarget = getTodayTargets(user).cal || 2300;
    const proteinTarget = getTodayTargets(user).protein || 200;

    let response = '\u2795 Added! Updated list:\n\n' + itemLines + '\n';
    if (pendingData.itemDetails.length > 1) {
      response += '\uD83D\uDCCA Total: ' + pendingData.totalCal + ' cal | ' + pendingData.totalProtein + 'g protein\n\n';
    }
    response += 'Daily total: ' + (dayCal + pendingData.totalCal) + '/' + calTarget + ' cal | ' + (dayProtein + pendingData.totalProtein) + '/' + proteinTarget + 'g protein.\n' + formatRemaining(projectedCal, calTarget, 'cal') + ' | ' + formatRemaining(projectedProtein, proteinTarget, 'g protein', false);

    const ts = Date.now();
    const keyboard = [];
    const editRow = [];
    for (let i = 0; i < Math.min(pendingData.itemDetails.length, MAX_ITEMS); i++) {
      editRow.push({ text: 'Edit #' + (i+1), callback_data: 'food_edit_' + i + '_' + ts });
      if (editRow.length === 4) { keyboard.push([...editRow]); editRow.length = 0; }
    }
    if (editRow.length > 0) keyboard.push([...editRow]);
    keyboard.push([
      { text: '\u2705 Looks right', callback_data: 'food_yes_' + ts },
      { text: '\u2795 Add more', callback_data: 'food_addmore_' + ts },
    ]);
    keyboard.push([
      { text: '\u26A0\uFE0F That doesn\'t look right', callback_data: 'food_no_' + ts },
    ]);

    return { response, keyboard, dbAction: null };
  } catch (err) {
    console.error('[Food/AddMore] Error:', err.message, err.stack);
    await db.setPendingHandler(userId, 'food_session', JSON.stringify(pendingData));
    return { response: "Had trouble adding those items. Tap a button to confirm what's there, or try again. \uD83D\uDC10", dbAction: null };
  }
}


/**
 * Check if message matches saved meals or is a meal management command
 */
async function checkSavedMeals(message, userId) {
  const lower = message.toLowerCase().trim();

  // Management: show saved meals
  if (/^(show\s+)?(my\s+)?(saved\s+)?meals$/i.test(lower) || lower === 'my meals' || lower === 'saved meals' || lower === 'show my saved meals') {
    const meals = await db.query("SELECT meal_name, total_cal, total_protein, use_count FROM user_meals WHERE user_id = $1 ORDER BY use_count DESC, updated_at DESC", [userId]);
    if (!meals || meals.rows.length === 0) {
      return { type: 'list', result: { response: "You don't have any saved meals yet. Log some food and tap 'Save as meal' to create one. \uD83D\uDC10", dbAction: null } };
    }
    let list = '\uD83D\uDCBE Your saved meals:\n\n';
    meals.rows.forEach((m, i) => {
      list += (i+1) + '. ' + m.meal_name + ' \u2014 ' + m.total_cal + ' cal / ' + m.total_protein + 'g protein' + (m.use_count > 0 ? ' (used ' + m.use_count + 'x)' : '') + '\n';
    });
    list += '\nJust say the meal name to quick-log it.';
    return { type: 'list', result: { response: list, dbAction: null } };
  }

  // Management: delete meal
  const deleteMatch = lower.match(/^delete\s+(?:meal\s+)?(.+)$/i);
  if (deleteMatch) {
    const nameToDelete = deleteMatch[1].trim();
    const deleted = await db.query("DELETE FROM user_meals WHERE user_id = $1 AND LOWER(meal_name) = $2 RETURNING meal_name", [userId, nameToDelete]);
    if (deleted && deleted.rows.length > 0) {
      return { type: 'delete', result: { response: "\uD83D\uDDD1\uFE0F Deleted '" + deleted.rows[0].meal_name + "' from your saved meals.", dbAction: null } };
    }
    return { type: 'delete', result: { response: "Couldn't find a saved meal called '" + nameToDelete + "'. Type 'my meals' to see your list.", dbAction: null } };
  }

  // "had the usual" / "the usual" / "my usual"
  if (/^(had\s+)?(the|my)\s+usual$/i.test(lower)) {
    const meals = await db.query("SELECT id, meal_name, items, total_cal, total_protein, total_carbs, total_fat FROM user_meals WHERE user_id = $1 ORDER BY use_count DESC, updated_at DESC LIMIT 5", [userId]);
    if (!meals || meals.rows.length === 0) return null;
    let list = 'Which one? Pick a saved meal:\n\n';
    const keyboard = [];
    meals.rows.forEach((m, i) => {
      list += (i+1) + '. ' + m.meal_name + ' \u2014 ' + m.total_cal + ' cal / ' + m.total_protein + 'g protein\n';
      keyboard.push([{ text: m.meal_name, callback_data: 'saved_pick_' + m.id + '_' + Date.now() }]);
    });
    return { type: 'pick', result: { response: list, keyboard, dbAction: null } };
  }

  // Fuzzy match against saved meals — also extract remainder text
  let searchTerm = lower.replace(/^(ate|had|log|i\s+ate|i\s+had|just\s+had|add)\s+(my\s+)?/i, '').trim();
  if (!searchTerm || searchTerm.length < 2) return null;

  const meals = await db.query("SELECT id, meal_name, items, total_cal, total_protein, total_carbs, total_fat FROM user_meals WHERE user_id = $1", [userId]);
  if (!meals || meals.rows.length === 0) return null;

  let match = null;
  let remainder = '';

  // Exact match first (full search term = meal name, no remainder)
  match = meals.rows.find(m => m.meal_name.toLowerCase() === searchTerm);

  if (!match) {
    // Check if any saved meal name appears within the search term
    // Sort by name length descending to match longest first (avoid partial matches)
    const sortedMeals = [...meals.rows].sort((a, b) => b.meal_name.length - a.meal_name.length);
    for (const m of sortedMeals) {
      const mealLower = m.meal_name.toLowerCase();
      // Check if search term starts with the meal name
      if (searchTerm.startsWith(mealLower) && (searchTerm.length === mealLower.length || /[\s,]/.test(searchTerm[mealLower.length]))) {
        match = m;
        remainder = searchTerm.substring(mealLower.length).replace(/^[\s,]+and\s+/i, '').replace(/^[\s,]+/, '').trim();
        break;
      }
      // Check if search term contains the meal name
      const mealPos = searchTerm.indexOf(mealLower);
      if (mealPos >= 0) {
        // Verify it's at a word boundary (start of string or preceded by space/comma)
        const charBefore = mealPos > 0 ? searchTerm[mealPos - 1] : ' ';
        const charAfter = mealPos + mealLower.length < searchTerm.length ? searchTerm[mealPos + mealLower.length] : ' ';
        if ((charBefore === ' ' || charBefore === ',' || mealPos === 0) && (charAfter === ' ' || charAfter === ',' || mealPos + mealLower.length === searchTerm.length)) {
          match = m;
          const before = searchTerm.substring(0, mealPos).replace(/[\s,]+$/, '').trim();
          const after = searchTerm.substring(mealPos + mealLower.length).replace(/^[\s,]+and\s+/i, '').replace(/^[\s,]+/, '').trim();
          remainder = [before, after].filter(x => x).join(', ');
          break;
        }
      }
    }
  }

  // If no match yet, try partial includes (original behavior, no remainder extraction)
  if (!match) {
    match = meals.rows.find(m => m.meal_name.toLowerCase().includes(searchTerm) || searchTerm.includes(m.meal_name.toLowerCase()));
    if (match && searchTerm !== match.meal_name.toLowerCase() && searchTerm.includes(match.meal_name.toLowerCase())) {
      const mealLower = match.meal_name.toLowerCase();
      const idx = searchTerm.indexOf(mealLower);
      if (idx >= 0) {
        const before = searchTerm.substring(0, idx).replace(/[\s,]+$/, '').trim();
        const after = searchTerm.substring(idx + mealLower.length).replace(/^[\s,]+and\s+/i, '').replace(/^[\s,]+/, '').trim();
        remainder = [before, after].filter(x => x).join(', ');
      }
    }
  }

  if (match) {
    const items = typeof match.items === 'string' ? JSON.parse(match.items) : match.items;
    // Reconstruct remainder from original message (preserve original casing/quantities)
    if (remainder) {
      const originalStripped = message.replace(/^(ate|had|log|i\s+ate|i\s+had|just\s+had|add)\s+(my\s+)?/i, '').trim();
      const mealLower = match.meal_name.toLowerCase();
      const origLower = originalStripped.toLowerCase();
      const mealIdx = origLower.indexOf(mealLower);
      if (mealIdx >= 0) {
        const beforeOrig = originalStripped.substring(0, mealIdx).replace(/[\s,]+$/, '').trim();
        const afterOrig = originalStripped.substring(mealIdx + match.meal_name.length).replace(/^[\s,]+and\s+/i, '').replace(/^[\s,]+/, '').trim();
        remainder = [beforeOrig, afterOrig].filter(x => x).join(', ');
      }
    }
    return { type: 'match', meal: { ...match, items }, remainder: remainder || '' };
  }

  return null;
}

async function showFoodLog(userId, user, message) {
  // Handle delete callback
  if (/^food_deleteentry_/.test(message)) {
    const entryId = parseInt(message.replace("food_deleteentry_", ""), 10);
    if (entryId) {
      try {
        await db.query("DELETE FROM food_log WHERE id = $1 AND user_id = $2", [entryId, userId]);
      } catch (err) {
        console.error("[Food] Delete entry failed:", err.message);
        return { response: "Couldn't delete that entry. \uD83D\uDC10", dbAction: null };
      }
    }
  }

  // Handle edit callback — set pending handler and prompt
  if (/^food_editentry_/.test(message)) {
    const entryId = parseInt(message.replace("food_editentry_", ""), 10);
    if (entryId) {
      try {
        const entry = await db.queryOne("SELECT id, meal_name, calories, protein_g FROM food_log WHERE id = $1 AND user_id = $2", [entryId, userId]);
        if (!entry) {
          return { response: "That entry doesn't exist anymore. \uD83D\uDC10", dbAction: null };
        }
        await db.setPendingHandler(userId, "food_editentry", JSON.stringify({ foodLogId: entryId }));
        return {
          response: "\u270F\uFE0F Editing: " + entry.meal_name + " (" + entry.calories + " cal / " + Math.round(entry.protein_g) + "g protein)\n\nType the correct values:\n500 cal 35g protein\nOr just: 500/35",
          dbAction: null,
        };
      } catch (err) {
        console.error("[Food] Edit entry lookup failed:", err.message);
        return { response: "Couldn't find that entry. \uD83D\uDC10", dbAction: null };
      }
    }
  }

  // Query today's food log
  try {
    const rows = await db.query(
      "SELECT id, meal_name, calories, protein_g, logged_at FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date ORDER BY logged_at",
      [userId]
    );

    if (!rows.rows || rows.rows.length === 0) {
      return {
        response: "\uD83D\uDCCB No food logged today yet.\n\nLog something: type what you ate, send a photo, or enter numbers like 500 cal 30g protein. \uD83D\uDC10",
        dbAction: null,
      };
    }

    const { cal: calTarget, protein: protTarget } = getTodayTargets(user);
    let totalCal = 0;
    let totalProt = 0;
    const lines = [];

    rows.rows.forEach(function(r, i) {
      const cal = Math.round(r.calories || 0);
      const prot = Math.round(r.protein_g || 0);
      totalCal += cal;
      totalProt += prot;
      lines.push((i + 1) + ". " + (r.meal_name || "Quick log") + " \u2014 " + cal + " cal / " + prot + "g P");
    });

    // Zone-based remaining (uses formatRemaining helper)

    let response = "\uD83D\uDCCB Today's food log:\n\n" + lines.join("\n") + "\n\n";
    response += "\uD83D\uDCCA Total: " + totalCal + "/" + calTarget + " cal | " + totalProt + "/" + protTarget + "g P\n";
    response += '\n' + formatRemaining(totalCal, calTarget, 'cal') + ' | ' + formatRemaining(totalProt, protTarget, 'g P');

    // Build inline keyboard: one row per entry with edit + delete
    const keyboard = [];
    rows.rows.forEach(function(r, i) {
      const name = (r.meal_name || "Quick log").substring(0, 20);
      keyboard.push([
        { text: "\u270F\uFE0F " + (i + 1) + ". " + name, callback_data: "food_editentry_" + r.id },
        { text: "\u274C " + (i + 1), callback_data: "food_deleteentry_" + r.id },
      ]);
    });

    return { response, keyboard, dbAction: null };
  } catch (err) {
    console.error("[Food] Show food log failed:", err.message);
    return { response: "Something went wrong loading your food log. \uD83D\uDC10", dbAction: null };
  }
}

module.exports = { handle };
