// handlers/commands.js — STOP, START, HELP, STATUS, SCORECARD, MENU, TEST_CURRICULUM, TEST_CHECKIN, BLOCK/UNBLOCK/VIEW_ABUSE
// All template responses — no LLM needed

const db = require('../services/db');
const { calculateLifeScore, calculateFoodScore, foodScoreEmoji } = require('./checkin');
const { isFeatureUnlocked, shouldShowLifeScore } = require('../services/cascade-schedule');
const { PERSISTENT_KEYBOARD } = require('./onboarding');

const ADMIN_USER_ID = process.env.TELEGRAM_ADMIN_CHAT_ID;

const HELP_TEXT = "Here's what I can do:\n\n\uD83D\uDCF8 Log Food \u2014 text what you ate or send a photo\n\u2696\uFE0F Log Weight \u2014 send your weight number\n\uD83D\uDCCA Today's Numbers \u2014 see your daily stats\n\uD83D\uDCF1 Dashboard \u2014 view your progress online\n\u270D\uFE0F Journal \u2014 write what's on your mind\n\nCommands:\n/help \u2014 this message\n/override \u2014 if Billy gets stuck or keeps repeating himself\nSCORECARD \u2014 your 7-day Base 6 report\nSTOP \u2014 pause coaching\nSTART \u2014 resume coaching\n\nStuck? Just type /override and I'll reset. \uD83D\uDC10";

/**
 * Handle command messages
 * @param {{ message: string, extracted: string }} input
 * @param {Object} user - coach_users row
 * @returns {Promise<{ response: string, dbAction: string|null }>}
 */
async function handle(input, user) {
  const command = (input.extracted || input.message).toUpperCase().trim();
  const userId = user.phone_number || user.telegram_id;
  const name = user && user.first_name ? user.first_name : 'friend';

  // Admin commands — extract target from message
  const rawMessage = (input.message || '').trim();


  // SET command: "set 1800 cal 150g protein" - override daily food targets
  if (command.startsWith('SET ')) {
    try {
      var raw = (input.extracted || input.message).trim();
      var calMatch = raw.match(/(\d+)\s*(?:cal|kcal|calories?)/i);
      var protMatch = raw.match(/(\d+)\s*(?:g\s*)?(?:protein|prot|p)\b/i);
      if (!calMatch && !protMatch) {
        return { response: 'Usage: set 1800 cal 150g protein', dbAction: null };
      }
      var setCal = calMatch ? parseInt(calMatch[1], 10) : null;
      var setProt = protMatch ? parseInt(protMatch[1], 10) : null;
      await db.query(`DELETE FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`, [userId]);
      var setMealName = 'Daily override';
      await db.query(
        `INSERT INTO food_log (user_id, date, meal_name, items, calories, protein_g, carbs_g, fat_g, logged_at) VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2, $3, $4, $5, 0, 0, NOW())`,
        [userId, setMealName, JSON.stringify([setMealName]), setCal || 0, setProt || 0]
      );
      var setParts = [];
      if (setCal) setParts.push(setCal + ' cal');
      if (setProt) setParts.push(setProt + 'g protein');
      return {
        response: 'Override set: ' + setParts.join(' / ') + ". Today's food log cleared and replaced. \uD83D\uDC10",
        dbAction: 'food_override',
      };
    } catch (err) {
      console.error('[Commands] SET failed:', err.message);
      return { response: 'SET failed. Try: set 1800 cal 150g protein', dbAction: null };
    }
  }

  switch (command) {
    case 'STOP':
      return {
        response: "You've been unsubscribed. Text START anytime to resume. Take care. \uD83D\uDC10",
        dbAction: 'pause_user',
      };

    case 'START': {
      try {
        await db.query(
          'UPDATE coach_users SET paused = false WHERE phone_number = $1 OR telegram_id::text = $1',
          [userId]
        );
      } catch (err) {
        console.error('[Commands] START reactivation failed:', err.message);
      }
      return {
        response: 'Welcome back, ' + name + '! Coaching is live again. How about a check-in? Send your Base 6 scores. \uD83D\uDC10',
        dbAction: null,
      };
    }

    case 'HELP':
    case 'MENU':
      return { response: HELP_TEXT, dbAction: null, replyKeyboard: PERSISTENT_KEYBOARD };

    case 'DASHBOARD': {
      var tgId = user.telegram_id;
      if (tgId) {
        try {
          var genToken = require('../services/auth').generateMagicToken;
          var token = genToken(String(tgId));
          return { response: '\uD83D\uDCF1 Your dashboard:\nhttps://billyfitcoach.com/?token=' + token, dbAction: null };
        } catch (err) {
          console.error('[Commands] Dashboard token failed:', err.message);
        }
      }
      return { response: '\uD83D\uDCF1 https://billyfitcoach.com', dbAction: null };
    }

    case 'STATUS': {
      try {
        var checkin = await db.queryOne(
          `SELECT sleep, food, exercise, journal, quiet_time, meditation, score FROM coach_checkins WHERE telegram_id::text = $1 AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`,
          [userId]
        );
        var foodTotals = await db.queryOne(
          `SELECT COALESCE(SUM(calories), 0) as cal, COALESCE(SUM(protein_g), 0) as protein FROM food_log WHERE user_id = $1 AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`,
          [userId]
        );
        // Read raw data from coach_checkins (Billy-owned) + weight from weight_log
        var metrics = await db.queryOne(
          `SELECT sleep_hours, steps, exercise_logged as exercise, journal_text, quiet_time_logged as quiet_time, meditation_logged as meditation FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date`,
          [userId]
        );
        var weightRow = await db.queryOne(
          `SELECT weight FROM weight_log WHERE user_id = $1 AND entry_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date AND source = 'billy' AND weight IS NOT NULL`,
          [userId]
        );
        if (!metrics) metrics = {};
        metrics.weight = weightRow ? weightRow.weight : null;

        var calTarget = user.calorie_target || 2300;
        var proteinTarget = user.protein_target || 200;
        var stepsTarget = user.steps_target || 10000;

        // Base 6 pillar scores from checkin
        var b6Score = checkin ? checkin.score + '/12' : '--';
        // Display scores from ACTUAL DATA ONLY — never fall back to Base 6 pillar scores
        // Base 6 pillar scores (0-2) are for Life Score calculation only, not display
        var sleepScore = metrics && metrics.sleep_hours ? (metrics.sleep_hours >= 7 ? 2 : metrics.sleep_hours >= 5 ? 1 : 0) : null;
        var foodScore = null; // computed below from food_log
        var exerciseScore = metrics && metrics.exercise !== null && metrics.exercise !== undefined ? (metrics.exercise ? 2 : 0) : null;
        var journalScore = metrics && metrics.journal_text ? 2 : null;
        var qtScore = metrics && metrics.quiet_time ? 2 : null;
        var medScore = metrics && metrics.meditation ? 2 : null;

        function pillarEmoji(score) {
          if (score === null || score === undefined) return '\u26AA';
          if (score >= 2) return '\uD83D\uDFE2';
          if (score >= 1) return '\uD83D\uDFE1';
          return '\uD83D\uDD34';
        }

        // Food data
        var calStr = foodTotals ? Math.round(foodTotals.cal) + '/' + calTarget : '0/' + calTarget;
        var protStr = foodTotals ? Math.round(foodTotals.protein) + '/' + proteinTarget + 'g' : '0/' + proteinTarget + 'g';

        // Weight
        var wt = metrics && metrics.weight ? metrics.weight + ' lbs' : '--';

        // Steps
        var stepsStr = metrics && metrics.steps ? String(metrics.steps) + ' of ' + String(stepsTarget) : '-- of ' + String(stepsTarget);

        // Sleep
        var sleepStr = metrics && metrics.sleep_hours ? metrics.sleep_hours + 'h' : '--';

        // Graduated food scoring for Life Score
        var foodCal = foodTotals ? Math.round(parseFloat(foodTotals.cal)) : 0;
        var foodProt = foodTotals ? Math.round(parseFloat(foodTotals.protein)) : 0;
        var computedFoodScore = calculateFoodScore({
          foodCalories: foodCal,
          foodProtein: foodProt,
          calorieTarget: calTarget,
          proteinTarget: proteinTarget,
        });

        // Life Score = weighted /100 via calculateLifeScore
        var lifeScoreVal = calculateLifeScore({
          sleep: sleepScore,
          food: foodScore,
          exercise: exerciseScore,
          journal: journalScore,
          quiet_time: qtScore,
          meditation: medScore,
        }, {
          foodCalories: foodCal,
          foodProtein: foodProt,
          calorieTarget: calTarget,
          proteinTarget: proteinTarget,
        });
        var lifeScoreStr = (sleepScore !== null || foodScore !== null || exerciseScore !== null || journalScore !== null || qtScore !== null || medScore !== null) ? lifeScoreVal + '/100' : '--/100';

        // Build status lines gated by cascade unlock schedule
        var statusLines = ["Today's numbers for " + name + ':\n'];
        // Sleep: always unlocked (day 1)
        statusLines.push(pillarEmoji(sleepScore) + ' Sleep: ' + sleepStr);
        // Calories & Protein: day 8 (food_scoring)
        if (isFeatureUnlocked(user, 'food_scoring')) {
          statusLines.push('🍽️ Calories: ' + calStr);
          statusLines.push('🥩 Protein: ' + protStr);
        }
        // Steps: day 4
        if (isFeatureUnlocked(user, 'steps')) {
          statusLines.push('👣 Steps: ' + stepsStr);
        }
        // Exercise: day 15
        if (isFeatureUnlocked(user, 'exercise')) {
          statusLines.push(pillarEmoji(exerciseScore) + ' Exercise: ' + (exerciseScore !== null ? (exerciseScore >= 1 ? 'Yes' : 'No') : '--'));
        }
        // Weight: day 11 (weight_trending)
        if (isFeatureUnlocked(user, 'weight_trending')) {
          statusLines.push('⚖️ Weight: ' + wt);
        }
        // Journal: day 22
        if (isFeatureUnlocked(user, 'journal')) {
          statusLines.push(pillarEmoji(journalScore) + ' Journal: ' + (metrics && metrics.journal_text ? 'Done' : '--'));
        }
        // Religious Meditation: day 25 (quiet_time)
        if (isFeatureUnlocked(user, 'quiet_time')) {
          statusLines.push(pillarEmoji(qtScore) + ' 🙏 Religious Meditation: ' + (qtScore !== null ? (qtScore >= 1 ? 'Done' : 'Not yet') : '--'));
        }
        // Mindfulness: day 29 (meditation)
        if (isFeatureUnlocked(user, 'meditation')) {
          statusLines.push(pillarEmoji(medScore) + ' 🧘 Mindfulness: ' + (medScore !== null ? (medScore >= 1 ? 'Done' : 'Not yet') : '--'));
        }
        // Life Score: day 18
        if (shouldShowLifeScore(user)) {
          statusLines.push('');
          statusLines.push('🏆 Life Score: ' + lifeScoreStr);
        }
        statusLines.push('🐐');
        var statusMsg = statusLines.join('\n');

        return {
          response: statusMsg,
          dbAction: null,
        };
      } catch (err) {
        console.error('[Commands] STATUS query failed:', err.message);
        return {
          response: "Couldn't pull today's status. Try again in a sec. \uD83D\uDC10",
          dbAction: null,
        };
      }
    }

    case 'SCORECARD': {
      try {
        var result = await db.query(
          'SELECT checkin_date as date, sleep, food, exercise, journal, quiet_time, meditation, score FROM coach_checkins WHERE telegram_id::text = $1 ORDER BY checkin_date DESC LIMIT 7',
          [userId]
        );

        if (result.rows.length === 0) {
          return {
            response: 'No check-ins yet, ' + name + '. Do your first Base 6 to start tracking. \uD83D\uDC10',
            dbAction: null,
          };
        }

        var rows = result.rows.reverse();
        var lines = rows.map(function(r) {
          var day = new Date(r.date).toLocaleDateString('en-US', { weekday: 'short' });
          var bar = '\u2588'.repeat(r.score) + '\u2591'.repeat(12 - r.score);
          return day + ' ' + bar + ' ' + r.score + '/12';
        });

        var avgScore = rows.reduce(function(sum, r) { return sum + r.score; }, 0) / rows.length;

        var scorecard =
          name + "'s 7-Day Scorecard:\n" +
          lines.join('\n') +
          '\nAvg: ' + avgScore.toFixed(1) + '/12\n' +
          'Consistency > perfection. \uD83D\uDC10';

        return { response: scorecard, dbAction: null };
      } catch (err) {
        console.error('[Commands] SCORECARD query failed:', err.message);
        return {
          response: "Couldn't build your scorecard. Try again shortly. \uD83D\uDC10",
          dbAction: null,
        };
      }
    }

    case 'RESET': {
      return {
        response: '\u26A0\uFE0F This will DELETE all your data and restart from scratch. Weight history, food logs, check-ins, goals \u2014 everything gone.\n\nAre you sure?',
        dbAction: null,
        keyboard: [
          [
            { text: '\u2705 Yes, reset everything', callback_data: 'reset_yes' },
            { text: '\u274C Never mind', callback_data: 'reset_no' },
          ],
        ],
      };
    }

    case 'RESET_YES': {
      try {
        await db.query('DELETE FROM food_log WHERE user_id = $1', [userId]);
        await db.query(`DELETE FROM weight_log WHERE user_id = $1 AND source = 'billy'`, [userId]);
        await db.query('DELETE FROM coach_checkins WHERE telegram_id::text = $1', [userId]);
        await db.query('DELETE FROM response_log WHERE user_id = $1', [userId]);
        await db.query('DELETE FROM escalation_log WHERE user_id = $1', [userId]);
        await db.query('DELETE FROM magic_links WHERE telegram_id = $1', [userId]);
        await db.query('DELETE FROM feedback WHERE user_id = $1', [userId]);

        await db.query(
          `UPDATE coach_users SET
            onboarding_step = 0, first_name = NULL, goal_type = NULL, dream_outcome = NULL,
            age = NULL, gender = NULL, current_weight = NULL, height_cm = NULL,
            calorie_target = NULL, protein_target = NULL, wake_time = NULL, bed_time = NULL,
            learn_time = NULL, wig_text = NULL, exercise_baseline = NULL, steps_target = NULL,
            steps_tracking = NULL, personal_why = NULL, pending_handler = NULL,
            pending_handler_data = NULL, onboarding_completed_at = NULL, day1_sent = false,
            has_logged_weight = NULL
          WHERE phone_number = $1 OR telegram_id::text = $1`,
          [userId]
        );

        return {
          response: 'Done. Everything wiped. Send /start to begin fresh. \uD83D\uDC10',
          dbAction: 'user_reset',
        };
      } catch (err) {
        console.error('[Commands] RESET failed:', err.message);
        return {
          response: 'Something went wrong with the reset. Try again or contact support. \uD83D\uDC10',
          dbAction: null,
        };
      }
    }

    case 'RESET_NO': {
      return {
        response: 'Crisis averted. Your data is safe. \uD83D\uDC10',
        dbAction: null,
      };
    }

    case 'OVERRIDE': {
      try {
        var step = user.onboarding_step || 0;
        if (step > 0 && step < 25) {
          var nextStep = Math.min(step + 1, 25);
          await db.query(
            'UPDATE coach_users SET onboarding_step = $2 WHERE phone_number = $1 OR telegram_id::text = $1',
            [userId, nextStep]
          );
          return {
            response: "Got it \u2014 skipping that step. Let's keep going. \uD83D\uDC10",
            dbAction: 'override_skip',
          };
        } else {
          await db.clearPendingHandler(userId);
          return {
            response: "Reset. Whatever was happening, we're past it now. What do you need? \uD83D\uDC10",
            dbAction: null,
            replyKeyboard: PERSISTENT_KEYBOARD,
          };
        }
      } catch (err) {
        console.error('[Commands] OVERRIDE failed:', err.message);
        return {
          response: 'Something went wrong with the reset. Try sending /start. \uD83D\uDC10',
          dbAction: null,
        };
      }
    }

    // === ADMIN COMMANDS (admin only) ===

    case 'BLOCK_USER': {
      if (String(userId) !== ADMIN_USER_ID) {
        return { response: HELP_TEXT, dbAction: null };
      }
      var blockParts = rawMessage.split(/\s+/);
      var blockTarget = blockParts[1];
      if (!blockTarget) {
        return { response: 'Usage: BLOCK_USER <userId>', dbAction: null };
      }
      try {
        var blockResult = await db.query(
          'UPDATE coach_users SET blocked = true WHERE phone_number = $1 OR telegram_id::text = $1 RETURNING first_name, telegram_id, phone_number',
          [blockTarget]
        );
        if (blockResult.rowCount === 0) {
          return { response: 'User ' + blockTarget + ' not found.', dbAction: null };
        }
        var blockedUser = blockResult.rows[0];
        return { response: 'User blocked: ' + (blockedUser.first_name || blockTarget), dbAction: null };
      } catch (err) {
        console.error('[Commands] BLOCK_USER failed:', err.message);
        return { response: 'Block failed: ' + err.message, dbAction: null };
      }
    }

    case 'UNBLOCK_USER': {
      if (String(userId) !== ADMIN_USER_ID) {
        return { response: HELP_TEXT, dbAction: null };
      }
      var unblockParts = rawMessage.split(/\s+/);
      var unblockTarget = unblockParts[1];
      if (!unblockTarget) {
        return { response: 'Usage: UNBLOCK_USER <userId>', dbAction: null };
      }
      try {
        var unblockResult = await db.query(
          'UPDATE coach_users SET blocked = false WHERE phone_number = $1 OR telegram_id::text = $1 RETURNING first_name',
          [unblockTarget]
        );
        if (unblockResult.rowCount === 0) {
          return { response: 'User ' + unblockTarget + ' not found.', dbAction: null };
        }
        return { response: 'User unblocked: ' + (unblockResult.rows[0].first_name || unblockTarget), dbAction: null };
      } catch (err) {
        console.error('[Commands] UNBLOCK_USER failed:', err.message);
        return { response: 'Unblock failed: ' + err.message, dbAction: null };
      }
    }

    case 'VIEW_ABUSE': {
      if (String(userId) !== ADMIN_USER_ID) {
        return { response: HELP_TEXT, dbAction: null };
      }
      try {
        var abuseResult = await db.query(
          'SELECT user_id, user_name, flag_type, action_taken, message, created_at FROM abuse_log ORDER BY created_at DESC LIMIT 5'
        );
        if (abuseResult.rows.length === 0) {
          return { response: 'No abuse logs found. Clean slate.', dbAction: null };
        }
        var abuseLines = abuseResult.rows.map(function(r) {
          var ts = new Date(r.created_at).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
          return ts + ' | ' + r.user_name + ' (' + r.user_id + ') | ' + r.flag_type + ' | ' + r.action_taken + '\n  "' + (r.message || '').substring(0, 60) + '"';
        });
        return { response: 'Last 5 abuse logs:\n\n' + abuseLines.join('\n\n'), dbAction: null };
      } catch (err) {
        console.error('[Commands] VIEW_ABUSE failed:', err.message);
        return { response: 'Failed to query abuse log: ' + err.message, dbAction: null };
      }
    }

    case 'TEST_CURRICULUM': {
      try {
        var week = user.curriculum_week || 1;
        var day = user.curriculum_day || 1;
        var path = require('path');
        var fs = require('fs');
        var PILLAR_ORDER = ['activation', 'food', 'exercise', 'journal', 'journal-qt', 'meditation'];
        var pillar = PILLAR_ORDER[week - 1] || 'activation';
        var filePath = path.join(__dirname, '..', 'curriculum', 'week' + week + '-' + pillar + '.json');
        var curriculum = JSON.parse(fs.readFileSync(filePath, 'utf-8'));

        if (curriculum && curriculum.days && day <= 5 && curriculum.days[day - 1]) {
          var lesson = curriculum.days[day - 1];
          var lessonText;
          if (lesson.action) {
            lessonText = '\uD83D\uDCD6 Week ' + week + ', Day ' + day + ': ' + lesson.title + '\n\n' + lesson.action + '\n\n' + lesson.lesson + '\n\n\uD83C\uDFAF Challenge: ' + lesson.challenge;
          } else {
            lessonText = '\uD83D\uDCD6 Week ' + week + ', Day ' + day + ': ' + lesson.title + '\n\n' + lesson.lesson;
          }
          return { response: '[TEST] ' + lessonText, dbAction: null };
        } else if (day === 6) {
          return { response: '[TEST] Rest day \u2014 no lesson for day 6.', dbAction: null };
        } else {
          return { response: '[TEST] No curriculum found for week ' + week + ' day ' + day + '.', dbAction: null };
        }
      } catch (err) {
        console.error('[Commands] TEST_CURRICULUM failed:', err.message);
        return { response: '[TEST] Curriculum load failed: ' + err.message, dbAction: null };
      }
    }

    case 'TEST_CHECKIN': {
      var eveningText = "Winding down? Quick end-of-day Base 6: text your scores (S,F,E,J,Q,M)";
      var eveningKeyboard = [
        [
          { text: '\u2705 Quick check-in', callback_data: 'checkin' },
          { text: '\u23ED Skip tonight', callback_data: 'skip' },
        ],
      ];
      return {
        response: '[TEST] ' + eveningText,
        dbAction: null,
        keyboard: eveningKeyboard,
      };
    }


    case 'SKIP_CHECKIN': {
      return {
        response: "Skipped. See you tomorrow. \ud83d\udc10",
        dbAction: null,
      };
    }

    default:
      break;
  }
}

module.exports = { handle };
