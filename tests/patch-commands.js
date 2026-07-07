// Patch script: adds SET command handler + enhanced STATUS to commands.js
const fs = require('fs');
const f = '/root/billy-engine/handlers/commands.js';
let code = fs.readFileSync(f, 'utf8');

// 1. Add SET handler before the switch statement
const setHandler = `
  // SET command: "set 1800 cal 150g protein" - override daily food targets
  if (command.startsWith('SET ')) {
    try {
      var raw = (input.extracted || input.message).trim();
      var calMatch = raw.match(/(\\d+)\\s*(?:cal|kcal|calories?)/i);
      var protMatch = raw.match(/(\\d+)\\s*(?:g\\s*)?(?:protein|prot|p)\\b/i);
      if (!calMatch && !protMatch) {
        return { response: 'Usage: set 1800 cal 150g protein', dbAction: null };
      }
      var setCal = calMatch ? parseInt(calMatch[1], 10) : null;
      var setProt = protMatch ? parseInt(protMatch[1], 10) : null;
      await db.query('DELETE FROM food_log WHERE user_id = $1 AND date = CURRENT_DATE', [userId]);
      var setMealName = 'Daily override';
      await db.query(
        'INSERT INTO food_log (user_id, date, meal_name, items, calories, protein_g, carbs_g, fat_g, logged_at) VALUES ($1, CURRENT_DATE, $2, $3, $4, $5, 0, 0, NOW())',
        [userId, setMealName, JSON.stringify([setMealName]), setCal || 0, setProt || 0]
      );
      var setParts = [];
      if (setCal) setParts.push(setCal + ' cal');
      if (setProt) setParts.push(setProt + 'g protein');
      return {
        response: 'Override set: ' + setParts.join(' / ') + ". Today's food log cleared and replaced. \\uD83D\\uDC10",
        dbAction: 'food_override',
      };
    } catch (err) {
      console.error('[Commands] SET failed:', err.message);
      return { response: 'SET failed. Try: set 1800 cal 150g protein', dbAction: null };
    }
  }

`;

code = code.replace('  switch (command) {', setHandler + '  switch (command) {');

// 2. Replace the STATUS case with a comprehensive one that shows all 6 Base 6 pillars + Life Score
var oldStatus = `    case 'STATUS': {
      try {
        var checkin = await db.queryOne(
          'SELECT score FROM coach_checkins WHERE telegram_id::text = $1 AND checkin_date = CURRENT_DATE',
          [userId]
        );
        var food = await db.queryOne(
          'SELECT COALESCE(SUM(calories), 0) as cal, COALESCE(SUM(protein_g), 0) as protein FROM food_log WHERE user_id = $1 AND date = CURRENT_DATE',
          [userId]
        );
        var metrics = await db.queryOne(
          'SELECT weight FROM daily_metrics WHERE user_id = $1 AND entry_date = CURRENT_DATE',
          [userId]
        );

        var calTarget = user.calorie_target || 2300;
        var proteinTarget = user.protein_target || 200;
        var b6 = checkin ? checkin.score + '/12' : '--';
        var cal = food ? Math.round(food.cal) + '/' + calTarget : '0/' + calTarget;
        var protein = food ? Math.round(food.protein) + '/' + proteinTarget + 'g' : '0/' + proteinTarget + 'g';
        var wt = metrics && metrics.weight ? metrics.weight + ' lbs' : '--';

        return {
          response: "Today's status for " + name + ':\\nBase 6: ' + b6 + '\\nCalories: ' + cal + '\\nProtein: ' + protein + '\\nWeight: ' + wt + ' \\uD83D\\uDC10',
          dbAction: null,
        };
      } catch (err) {
        console.error('[Commands] STATUS query failed:', err.message);
        return {
          response: "Couldn't pull today's status. Try again in a sec. \\uD83D\\uDC10",
          dbAction: null,
        };
      }
    }`;

var newStatus = `    case 'STATUS': {
      try {
        var checkin = await db.queryOne(
          'SELECT sleep, food, exercise, journal, quiet_time, meditation, score FROM coach_checkins WHERE telegram_id::text = $1 AND checkin_date = CURRENT_DATE',
          [userId]
        );
        var foodTotals = await db.queryOne(
          'SELECT COALESCE(SUM(calories), 0) as cal, COALESCE(SUM(protein_g), 0) as protein FROM food_log WHERE user_id = $1 AND date = CURRENT_DATE',
          [userId]
        );
        var metrics = await db.queryOne(
          'SELECT weight, steps, sleep_hours, exercise, journal_text FROM daily_metrics WHERE user_id = $1 AND entry_date = CURRENT_DATE',
          [userId]
        );

        var calTarget = user.calorie_target || 2300;
        var proteinTarget = user.protein_target || 200;
        var stepsTarget = user.steps_target || 10000;

        // Base 6 pillar scores from checkin
        var b6Score = checkin ? checkin.score + '/12' : '--';
        var sleepScore = checkin && checkin.sleep !== null ? checkin.sleep : (metrics && metrics.sleep_hours ? (metrics.sleep_hours >= 7 ? 2 : metrics.sleep_hours >= 5 ? 1 : 0) : null);
        var foodScore = checkin && checkin.food !== null ? checkin.food : null;
        var exerciseScore = checkin && checkin.exercise !== null ? checkin.exercise : (metrics && metrics.exercise !== null ? (metrics.exercise ? 2 : 0) : null);
        var journalScore = checkin && checkin.journal !== null ? checkin.journal : (metrics && metrics.journal_text ? 2 : null);
        var qtScore = checkin && checkin.quiet_time !== null ? checkin.quiet_time : null;
        var medScore = checkin && checkin.meditation !== null ? checkin.meditation : null;

        function pillarEmoji(score) {
          if (score === null || score === undefined) return '\\u26AA';
          if (score >= 2) return '\\uD83D\\uDFE2';
          if (score >= 1) return '\\uD83D\\uDFE1';
          return '\\uD83D\\uDD34';
        }

        // Food data
        var calStr = foodTotals ? Math.round(foodTotals.cal) + '/' + calTarget : '0/' + calTarget;
        var protStr = foodTotals ? Math.round(foodTotals.protein) + '/' + proteinTarget + 'g' : '0/' + proteinTarget + 'g';

        // Weight
        var wt = metrics && metrics.weight ? metrics.weight + ' lbs' : '--';

        // Steps
        var stepsStr = metrics && metrics.steps ? metrics.steps.toLocaleString() + '/' + stepsTarget.toLocaleString() : '--/' + stepsTarget.toLocaleString();

        // Sleep
        var sleepStr = metrics && metrics.sleep_hours ? metrics.sleep_hours + 'h' : '--';

        // Life Score = sum of non-null pillars
        var lifeTotal = 0;
        var lifePillars = 0;
        [sleepScore, foodScore, exerciseScore, journalScore, qtScore, medScore].forEach(function(s) {
          if (s !== null && s !== undefined) { lifeTotal += s; lifePillars++; }
        });
        var lifeScoreStr = lifePillars > 0 ? lifeTotal + '/12' : '--/12';

        var statusMsg = "Today's numbers for " + name + ':\\n\\n' +
          pillarEmoji(sleepScore) + ' Sleep: ' + sleepStr + '\\n' +
          '\\uD83C\\uDF7D\\uFE0F Calories: ' + calStr + '\\n' +
          '\\uD83E\\uDD69 Protein: ' + protStr + '\\n' +
          pillarEmoji(exerciseScore) + ' Exercise: ' + (metrics && metrics.exercise !== null ? (metrics.exercise ? 'Yes' : 'No') : (exerciseScore !== null ? (exerciseScore >= 1 ? 'Yes' : 'No') : '--')) + '\\n' +
          '\\uD83D\\uDC63 Steps: ' + stepsStr + '\\n' +
          pillarEmoji(journalScore) + ' Journal: ' + (metrics && metrics.journal_text ? 'Done' : '--') + '\\n' +
          pillarEmoji(qtScore) + ' Religious Meditation: ' + (qtScore !== null ? (qtScore >= 1 ? 'Done' : 'Not yet') : '--') + '\\n' +
          pillarEmoji(medScore) + ' Meditation: ' + (medScore !== null ? (medScore >= 1 ? 'Done' : 'Not yet') : '--') + '\\n' +
          '\\u2696\\uFE0F Weight: ' + wt + '\\n\\n' +
          '\\uD83C\\uDFC6 Life Score: ' + lifeScoreStr + ' \\uD83D\\uDC10';

        return {
          response: statusMsg,
          dbAction: null,
        };
      } catch (err) {
        console.error('[Commands] STATUS query failed:', err.message);
        return {
          response: "Couldn't pull today's status. Try again in a sec. \\uD83D\\uDC10",
          dbAction: null,
        };
      }
    }`;

code = code.replace(oldStatus, newStatus);

fs.writeFileSync(f, code);
console.log('Patches applied successfully');
