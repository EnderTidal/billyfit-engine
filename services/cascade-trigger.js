// MODIFIED: 2026-05-22 — Split into two phases: CHECK (saves pending) and DELIVERY (sends at wake_time+30)
// MODIFIED: 2026-05-18 — Removed curriculum_day/curriculum_week writes (sole owner: curriculum-auto-deliver.js)
// MODIFIED: 2026-05-18 — Uses sendScheduledMessage from scheduler-dedup.js instead of raw Telegram API
// services/cascade-trigger.js — Daily Cascade Academy trigger
// Runs once per day (from nightly maintenance at 3 AM Pacific).
// For each active user: check curriculum day, apply feature unlock flags, SAVE notifications to DB.
// Does NOT send Telegram messages directly — those are delivered by deliverPendingCascadeMessage().
// Does NOT advance curriculum pointer — that is exclusively owned by curriculum-auto-deliver.js.

const db = require('./db');
const {
  getCurriculumDay,
  getNewUnlockForDay,
  getActivePillarCount,
  getWeekNumber,
  FEATURE_UNLOCK_DAYS,
} = require('./cascade-schedule');
const { sendScheduledMessage } = require('./scheduler-dedup');

// ──────────────────────────────────────────────
// UNLOCK NOTIFICATION MESSAGES
// ──────────────────────────────────────────────

function buildUnlockMessage(unlock, user) {
  const firstName = user.first_name || 'friend';

  switch (unlock.unlock) {
    // ── BIG UNLOCKS ──
    case 'sleep':
      return {
        text: '\uD83D\uDC10 Welcome to the Cascade Academy, ' + firstName + '.\n\nFor the next 6 weeks, I\'m going to build your system one piece at a time. No overwhelm. No 47-step routine on Day 1.\n\nThis week: Sleep.\n\nThat\'s it. Just sleep. Log it every morning \u2014 how many hours, how you feel. I\'ll do the rest.\n\nOne pillar. One habit. Let\'s go.',
        keyboard: null,
      };

    case 'food_scoring':
      return {
        text: '\uD83D\uDC10 Week 2: Food is on the board.\n\nYou\'ve been logging food since Day 1 \u2014 good. Now I\'m going to start scoring it.\n\nI\'ll track your calories and protein against your targets and give you a daily food score. No guesswork, no guilt \u2014 just data.\n\nKeep logging your meals like usual. I\'ll handle the math.\n\nAction: Log your next meal and watch your food score appear in tonight\'s check-in.',
        keyboard: [[{ text: '\uD83D\uDCF8 Log Food', callback_data: 'log_food' }]],
      };

    case 'exercise':
      return {
        text: '\uD83D\uDC10 Week 3: Time to move, ' + firstName + '.\n\nTwo weeks of sleep and food in the bank. Your body has a rhythm now. Let\'s add exercise.\n\nI\'m not asking for a gym membership or a marathon. Tell me what kind of exercise you like, and I\'ll build something that fits your life.\n\nAction: Tap "Start Workout" to set up your exercise plan, or just tell me what you like to do.',
        keyboard: [[{ text: '\uD83C\uDFCB\uFE0F Start Workout', callback_data: 'exercise_setup' }]],
      };

    case 'journal':
      return {
        text: '\uD83D\uDC10 Week 4: The inner game.\n\nEverything so far has been external \u2014 sleep, food, exercise. You can see it, measure it, track it.\n\nNow we go inside.\n\nJournaling is how you process. Two minutes, stream of consciousness. No rules, no prompts (unless you want one). Just get what\'s in your head onto the screen.\n\nAction: Send me a journal entry anytime. Even one sentence counts.',
        keyboard: [[{ text: '\u270D\uFE0F Journal Now', callback_data: 'journal_entry' }]],
      };

    case 'meditation':
      return {
        text: '\uD83D\uDC10 Week 5: The anchor drops.\n\nSleep. Food. Exercise. Journal. Religious Meditation. Five pillars running.\n\nNow the sixth: Mindfulness.\n\nThis is the anchor. Everything else you\'ve built lands here. Five minutes. Sit. Breathe. Notice.\n\nYou don\'t have to be good at it. You just have to do it.\n\nAction: After your next religious meditation, add 5 minutes of eyes-closed breathing. Log it when you\'re done.',
        keyboard: null,
      };

    case 'mastery':
      return {
        text: '\uD83D\uDC10 Week 6: Full scorecard unlocked.\n\nSix pillars. Six weeks of building. You\'re running the complete BillyFit system now, ' + firstName + '.\n\nFrom here, I\'m tracking everything \u2014 your Life Score, your streaks, your consistency across all six pillars. The machine is built. Now we run it.\n\nThis is the part where most people quit. Not you. You\'ve got the data to prove it.',
        keyboard: null,
      };

    // ── SMALL UNLOCKS ──
    case 'steps':
      return {
        text: '\uD83D\uDC10 Steps tracking: ON.\n\nI\'ve been watching your movement. Your daily target is ' + (user.steps_target || 7000) + ' steps.\n\nLog your steps when you\'re ready \u2014 just drop the number anytime and I\'ll record it.\n\nSmall unlock, big impact. Steps are the easiest win on the board.',
        keyboard: null,
      };

    case 'weight_trending':
      return {
        text: '\uD83D\uDC10 Weight trending: ON.\n\n' + (user.current_weight ? 'You started at ' + (user.start_weight || user.current_weight) + ' lbs.' : 'Log your weight and I\'ll start tracking your trend.') + '\n\nI\'m now calculating your moving average and projecting when you\'ll hit your goal. The daily number bounces \u2014 the trend tells the truth.\n\nKeep logging. I\'ll show you the line.',
        keyboard: null,
      };

    case 'life_score':
      return {
        text: '\uD83D\uDC10 Life Score: UNLOCKED.\n\nYou now have enough pillars active for me to score your entire day. Sleep, Food, Exercise \u2014 weighted and combined into one number: your Life Score.\n\nCheck in tonight and you\'ll see it for the first time. As you unlock more pillars, the score gets more complete.\n\nThis is the number that tells you if today was a good day.',
        keyboard: null,
      };

    case 'quiet_time':
      return {
        text: '\uD83D\uDC10 Religious Meditation: UNLOCKED.\n\nJournal is output \u2014 getting thoughts out of your head. Religious Meditation is input \u2014 letting something in.\n\n5 minutes. Read something meaningful, pray, sit in silence. Whatever fills your cup.\n\nLog it with one tap after you\'re done. Pillar 5 is live.',
        keyboard: null,
      };

    case 'insights':
      return {
        text: '\uD83D\uDC10 Advanced Insights: ON.\n\nFour weeks of data. That\'s enough for me to see your patterns.\n\nI now know which day of the week you struggle most, whether your sleep affects your food the next day, and where your consistency drops off.\n\nAsk me "How am I doing?" anytime and I\'ll give you the real answer.',
        keyboard: null,
      };

    case 'goal_setting':
      return {
        text: '\uD83D\uDC10 Goal refresh available.\n\nYou\'ve been at this for 5+ weeks. Your original targets might need updating \u2014 you know more now than when you started.\n\nWant me to look at your actual data and suggest updated calorie, protein, and exercise targets based on what\'s actually working?\n\nJust say "update my plan" and I\'ll run the numbers.',
        keyboard: [[{ text: '\uD83C\uDFAF Update My Plan', callback_data: 'update_plan' }]],
      };

    default:
      return { text: unlock.message + ' \uD83D\uDC10', keyboard: null };
  }
}

// ──────────────────────────────────────────────
// UNLOCK COLUMN MAPPING
// ──────────────────────────────────────────────

function getDbUpdatesForUnlock(unlock, day) {
  const updates = {};
  const pillarCount = getActivePillarCount(day);
  updates.active_pillars = pillarCount;

  switch (unlock.unlock) {
    case 'food_scoring':
      updates.food_scoring_unlocked = true;
      break;
    case 'life_score':
      updates.life_score_unlocked = true;
      break;
    case 'steps':
      updates.steps_unlocked = true;
      break;
  }

  return updates;
}

// ──────────────────────────────────────────────
// PHASE 1: CASCADE CHECK (runs at 3 AM — DB updates only, no messages sent)
// ──────────────────────────────────────────────

async function runCascadeTrigger(sendFns) {
  console.log('[CascadeTrigger] Starting daily cascade check (Phase 1: DB flags + queue messages)...');

  let processed = 0;
  let queued = 0;
  let reviews = 0;

  try {
    const { rows: users } = await db.query(`
      SELECT id, telegram_id, phone_number, first_name, current_weight, start_weight,
             goal_weight, steps_target, calorie_target, protein_target,
             curriculum_start_date, curriculum_day, curriculum_week,
             active_pillars, food_scoring_unlocked, life_score_unlocked, steps_unlocked
      FROM coach_users
      WHERE curriculum_start_date IS NOT NULL
        AND paused = false
        AND blocked = false
    `);

    console.log('[CascadeTrigger] Found ' + users.length + ' users with active curriculum');

    for (const user of users) {
      try {
        const day = getCurriculumDay(user);
        const week = getWeekNumber(day);

        if (day <= 0) continue;
        if (day > 42) continue;

        processed++;

        // Check for today's unlock
        const unlock = getNewUnlockForDay(day);
        if (!unlock) continue;

        // Dedup
        const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
        const alreadySent = await db.queryOne(
          `SELECT 1 FROM scheduled_messages
           WHERE user_id = $1 AND message_type = $2 AND sent_date = $3::date`,
          [String(user.telegram_id), 'cascade_day_' + day, today]
        );
        if (alreadySent) continue;

        if (unlock.type === 'review') {
          // Weekly review — also queue for delivery
          try {
            const { generateWeeklyReview } = require('./weekly-review');
            const reviewMsg = await generateWeeklyReview(user, day, week);
            if (reviewMsg && user.telegram_id) {
              // Save to pending columns for delivery at wake_time + 30
              await db.query(
                'UPDATE coach_users SET cascade_pending_message = $1, cascade_pending_keyboard = NULL, updated_at = NOW() WHERE id = $2',
                [reviewMsg, user.id]
              );
              reviews++;
              console.log('[CascadeTrigger] Queued weekly review for user ' + user.id + ' (day ' + day + ')');
            }
          } catch (revErr) {
            console.error('[CascadeTrigger] Weekly review failed for user ' + user.id + ':', revErr.message);
          }
        } else {
          // Feature unlock — update DB flags
          const dbUpdates = getDbUpdatesForUnlock(unlock, day);
          const setClauses = Object.entries(dbUpdates)
            .map(([col, _], i) => col + ' = $' + (i + 2))
            .join(', ');
          const values = Object.values(dbUpdates);

          if (setClauses) {
            await db.query(
              'UPDATE coach_users SET ' + setClauses + ', updated_at = NOW() WHERE id = $1',
              [user.id, ...values]
            );
          }

          // Save notification to pending columns (NOT sent yet)
          if (user.telegram_id) {
            const { text, keyboard } = buildUnlockMessage(unlock, user);
            await db.query(
              'UPDATE coach_users SET cascade_pending_message = $1, cascade_pending_keyboard = $2, updated_at = NOW() WHERE id = $3',
              [text, keyboard ? JSON.stringify(keyboard) : null, user.id]
            );
            queued++;
            console.log('[CascadeTrigger] Queued unlock message for user ' + user.id + ' (day ' + day + ', unlock: ' + unlock.unlock + ')');
          }
        }

        // Log dedup key (marks this cascade day as processed for this user)
        await db.query(
          `INSERT INTO scheduled_messages (user_id, message_type, sent_date)
           VALUES ($1, $2, $3::date)
           ON CONFLICT DO NOTHING`,
          [String(user.telegram_id), 'cascade_day_' + day, today]
        );

        // Audit log
        await db.query(
          `INSERT INTO coach_audit_log (action, actor, target_user_id, details)
           VALUES ($1, $2, $3, $4)`,
          [
            'cascade_unlock',
            'system',
            String(user.id),
            JSON.stringify({ day, week, unlock: unlock.unlock || 'review', type: unlock.type, phase: 'queued' }),
          ]
        ).catch(() => {}); // audit log is non-critical

      } catch (userErr) {
        console.error('[CascadeTrigger] Error processing user ' + user.id + ':', userErr.message);
      }
    }
  } catch (err) {
    console.error('[CascadeTrigger] Fatal error:', err.message);
  }

  console.log('[CascadeTrigger] Phase 1 done. Processed: ' + processed + ', Queued: ' + queued + ', Reviews: ' + reviews);
  return { processed, queued, reviews };
}

// ──────────────────────────────────────────────
// PHASE 2: CASCADE DELIVERY (called from scheduler at wake_time + 30 min)
// Sends any pending cascade messages for a specific user
// ──────────────────────────────────────────────

async function deliverPendingCascadeMessage(user, sendFns) {
  if (!user.cascade_pending_message) return false;

  try {
    const text = user.cascade_pending_message;
    const keyboard = user.cascade_pending_keyboard || null;

    // Send the message
    await sendScheduledMessage(user, text, sendFns, keyboard);

    // Clear the pending columns
    await db.query(
      'UPDATE coach_users SET cascade_pending_message = NULL, cascade_pending_keyboard = NULL, updated_at = NOW() WHERE id = $1',
      [user.id]
    );

    console.log('[CascadeTrigger] Delivered pending cascade message to user ' + user.id);

    // Audit log
    await db.query(
      `INSERT INTO coach_audit_log (action, actor, target_user_id, details)
       VALUES ($1, $2, $3, $4)`,
      [
        'cascade_delivery',
        'system',
        String(user.id),
        JSON.stringify({ phase: 'delivered', message_preview: text.substring(0, 80) }),
      ]
    ).catch(() => {});

    return true;
  } catch (err) {
    console.error('[CascadeTrigger] Delivery failed for user ' + user.id + ':', err.message);
    return false;
  }
}

// Fallback for when called without sendFns (e.g., standalone testing)
async function sendTelegramMessageFallback(chatId, text, inlineKeyboard) {
  const BOT_TOKEN = process.env.BILLY_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
  const TELEGRAM_API = 'https://api.telegram.org/bot' + BOT_TOKEN;
  const body = {
    chat_id: chatId,
    text: text,
    parse_mode: 'HTML',
  };
  if (inlineKeyboard) {
    body.reply_markup = JSON.stringify({ inline_keyboard: inlineKeyboard });
  }
  try {
    const resp = await fetch(TELEGRAM_API + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const err = await resp.text();
      console.error('[CascadeTrigger] Telegram fallback send failed for ' + chatId + ':', err);
    }
  } catch (e) {
    console.error('[CascadeTrigger] Telegram fallback send error for ' + chatId + ':', e.message);
  }
}

module.exports = { runCascadeTrigger, buildUnlockMessage, deliverPendingCascadeMessage };
