// REWRITTEN: 2026-05-18 — Unified scheduler (consolidated from scheduler.js + nudge-scheduler.js)
// scheduler.js — ONE tick(), ONE setInterval, ONE getActiveUsers() per tick
//
// Dispatches to all event modules:
//   - Morning block (morning prompt, workout prompt, daily lesson)
//   - Meal nudges (breakfast, dinner)
//   - Workout reminders + followup
//   - BB1 midday
//   - Evening wrap + PJ score
//   - Engagement (48h silence, 72h re-engagement)
//   - Periodic (weekly scorecard)
//   - Trial conversion
//   - Custom nudges
//   - Onboarding stall nudges
//   - Nightly maintenance (3 AM: cleanup, rollup, insights, cascade)
//
// Dedup: scheduled_messages table (user_id, message_type, sent_date UNIQUE)
// All helpers imported from services/scheduler-dedup.js

const db = require('./services/db');
const { callHaiku } = require('./services/claude');
const { formatComplianceCard } = require('./services/compliance');
const { runMiddayNudge } = require('./patches/bb1-midday-nudge');
const { trialConversionTick } = require('./patches/trial-conversion-scheduler');
const { getTodayTargets } = require('./utils/daily-targets');
const { getWeeklyStats, getWeekStart, pluralDay } = require('./utils/weekly-stats');
const { matchesRecurring } = require('./handlers/nudges');

// Cascade delivery (Phase 2)
const { deliverPendingCascadeMessage } = require('./services/cascade-trigger');

// Daily nudge implementations (unchanged)
const {
  sendMorningPrompt,
  sendWorkoutPrompt,
  sendDailyLesson,
  sendMealNudge,
  sendWorkoutReminder,
  sendWorkoutFollowup,
  sendEveningWrap,
} = require('./services/daily-nudges');

// Shared helpers (extracted to single module)
const {
  nowPacific,
  isInWindow,
  isTimeWindow,
  isWithinMinutesOf,
  offsetTime,
  getUserWakeTime,
  getEveningWrapTime,
  getWorkoutTargetTime,
  wasSentToday,
  markSentToday,
  getActiveUsers,
  sendScheduledMessage,
  sendScheduledMessageLegacy,
  gatherUserContext,
  buildContextString,
} = require('./services/scheduler-dedup');

// ──────────────────────────────────────────────
// CUSTOM NUDGE CHECK
// ──────────────────────────────────────────────

async function checkCustomNudges(sendFns) {
  try {
    const now = nowPacific();
    const currentHHMM = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');

    const result = await db.query(
      `SELECT un.*, cu.telegram_id, cu.first_name FROM user_nudges un
       JOIN coach_users cu ON un.user_id = cu.telegram_id::text OR un.user_id = cu.phone_number
       WHERE un.active = true AND un.nudge_time = $1::time
       AND cu.telegram_id IS NOT NULL
       AND (cu.paused IS NULL OR cu.paused = false)
       AND (cu.blocked IS NULL OR cu.blocked = false)
       AND (cu.nudge_enabled IS NULL OR cu.nudge_enabled = true)`,
      [currentHHMM]
    );

    const nudges = result.rows || result;
    if (!nudges.length) return;

    for (const nudge of nudges) {
      try {
        if (!matchesRecurring(nudge)) continue;

        const dedupKey = 'custom_nudge_' + nudge.id;
        if (await wasSentToday(nudge.user_id, dedupKey)) continue;

        const chatId = nudge.telegram_id;
        if (!chatId) continue;

        await sendFns.send(chatId, '\u23F0 Custom Reminder: ' + nudge.message);

        await markSentToday(nudge.user_id, dedupKey);

        // Log to conversation_history
        db.query(
          'INSERT INTO conversation_history (user_id, role, message, timestamp) VALUES ($1, $2, $3, NOW())',
          [nudge.user_id, 'assistant', '[Custom Nudge] ' + nudge.message]
        ).catch(function(e) { console.error('[CustomNudge] conversation_history log failed:', e.message); });

        // Deactivate one-off nudges after firing
        if (nudge.recurring_type === 'one-off') {
          await db.query(
            'UPDATE user_nudges SET active = false, updated_at = NOW() WHERE id = $1',
            [nudge.id]
          );
          console.log('[CustomNudge] One-off nudge #' + nudge.id + ' fired and deactivated');
        }

        console.log('[CustomNudge] Sent nudge #' + nudge.id + ' to ' + chatId + ': ' + nudge.message.substring(0, 50));
      } catch (nudgeErr) {
        console.error('[CustomNudge] Error firing nudge #' + nudge.id + ':', nudgeErr.message);
      }
    }
  } catch (err) {
    console.error('[CustomNudge] Check failed:', err.message);
  }
}

// ──────────────────────────────────────────────
// ONBOARDING STALL NUDGES
// ──────────────────────────────────────────────

async function checkOnboardingStalls(sendFns) {
  try {
    const stalledResult = await db.query(
      `SELECT * FROM coach_users
       WHERE onboarding_step > 0
         AND onboarding_completed_at IS NULL
         AND (paused IS NULL OR paused = false)
         AND (blocked IS NULL OR blocked = false)
         AND last_message_at IS NOT NULL`
    );

    for (const stalledUser of stalledResult.rows) {
      const stalledId = stalledUser.phone_number || stalledUser.telegram_id?.toString();
      if (!stalledId) continue;
      const lastMsg = new Date(stalledUser.last_message_at).getTime();
      const minutesAgo = (Date.now() - lastMsg) / (1000 * 60);

      if (minutesAgo >= 30 && minutesAgo < 120 && !(await wasSentToday(stalledId, 'onboarding_nudge_30m'))) {
        await sendScheduledMessage(stalledUser, "Still there? No rush. Tap a button when you're ready. \uD83D\uDC10", sendFns);
        await markSentToday(stalledId, 'onboarding_nudge_30m');
      }

      if (minutesAgo >= 120 && minutesAgo < 1440 && !(await wasSentToday(stalledId, 'onboarding_nudge_2h'))) {
        await sendScheduledMessage(stalledUser, "Hey, Billy's still here whenever you want to continue. Pick up where you left off.", sendFns);
        await markSentToday(stalledId, 'onboarding_nudge_2h');
      }

      if (minutesAgo >= 1440 && !(await wasSentToday(stalledId, 'onboarding_nudge_1d'))) {
        await sendScheduledMessage(stalledUser, "You started setting up yesterday. Want to finish? Takes a few more minutes. Or type /reset to start fresh.", sendFns);
        await markSentToday(stalledId, 'onboarding_nudge_1d');
      }
    }
  } catch (err) {
    console.error('[UnifiedScheduler] Onboarding stall check error:', err.message);
  }
}

// ──────────────────────────────────────────────
// NIGHTLY MAINTENANCE (3 AM Pacific)
// ──────────────────────────────────────────────

async function runNightlyMaintenance(sendFns) {
  try {
    const maintenanceCheck = await db.query(
      "SELECT 1 FROM scheduled_messages WHERE user_id='system' AND message_type='nightly_maintenance' AND sent_date=(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date"
    );
    if (maintenanceCheck.rows.length > 0) return;

    console.log('[UnifiedScheduler] Running nightly maintenance...');

    // Conversation history cleanup (>7 days)
    const cleanupResult = await db.query(
      "DELETE FROM conversation_history WHERE timestamp < NOW() - INTERVAL '7 days'"
    );
    console.log('[UnifiedScheduler] Cleaned ' + (cleanupResult.rowCount || 0) + ' old conversation_history rows');

    // Memory rollup
    try {
      const { execSync } = require('child_process');
      execSync('node /root/billy-engine/scripts/rollup-memories.js', { timeout: 120000 });
      console.log('[UnifiedScheduler] Memory rollup complete');
    } catch (rollupErr) {
      console.error('[UnifiedScheduler] Memory rollup failed:', rollupErr.message);
    }

    // Daily LLM cost summary
    try {
      const costResult = await db.query(
        `SELECT model, caller, COUNT(*) as calls, SUM(input_tokens) as total_input, SUM(output_tokens) as total_output, SUM(estimated_cost) as total_cost
         FROM llm_cost_log WHERE timestamp::date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - 1
         GROUP BY model, caller ORDER BY total_cost DESC`
      );
      if (costResult.rows.length > 0) {
        let report = '=== LLM Cost Report (Yesterday) ===\n';
        let grandTotal = 0;
        for (const r of costResult.rows) {
          report += r.caller + ' (' + r.model + '): ' + r.calls + ' calls, $' + parseFloat(r.total_cost).toFixed(4) + '\n';
          grandTotal += parseFloat(r.total_cost);
        }
        report += '--- Total: $' + grandTotal.toFixed(4) + ' ---';
        console.log('[UnifiedScheduler] ' + report);
      }
    } catch (costErr) {
      console.error('[UnifiedScheduler] Cost report failed:', costErr.message);
    }

    // Mark maintenance as done
    await db.query(
      "INSERT INTO scheduled_messages (user_id, message_type, sent_date) VALUES ('system', 'nightly_maintenance', (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date) ON CONFLICT DO NOTHING"
    );

    // Nightly user insights computation
    try {
      const { runNightlyInsights } = require('./services/nightly-insights');
      await runNightlyInsights();
    } catch (insightsErr) {
      console.error('[UnifiedScheduler] Nightly insights failed:', insightsErr.message);
    }

    // Cascade Academy trigger (unlocks ONLY — no curriculum pointer advancement)
    try {
      const { runCascadeTrigger } = require('./services/cascade-trigger');
      await runCascadeTrigger();
    } catch (cascadeErr) {
      console.error('[UnifiedScheduler] Cascade trigger failed:', cascadeErr.message);
    }

    console.log('[UnifiedScheduler] Nightly maintenance complete');
  } catch (maintErr) {
    console.error('[UnifiedScheduler] Maintenance error:', maintErr.message);
  }
}


// ──────────────────────────────────────────────
// WEIGHT GURUS AUTO-PULL (8:00 AM Pacific)
// ──────────────────────────────────────────────

async function syncWeightGurus() {
  try {
    // Dedup: only run once per day
    const dedupCheck = await db.query(
      "SELECT 1 FROM scheduled_messages WHERE user_id='system' AND message_type='wg_auto_pull' AND sent_date=(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date"
    );
    if (dedupCheck.rows.length > 0) return;

    console.log("[WeightGurus] Running auto-pull...");

    const wgEmail = process.env.WG_EMAIL;
    const wgPassword = process.env.WG_PASSWORD;
    if (!wgEmail || !wgPassword) {
      console.error("[WeightGurus] WG_EMAIL or WG_PASSWORD not set in .env");
      return;
    }

    // Login to Weight Gurus
    const loginResp = await fetch("https://api.weightgurus.com/v3/account/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: wgEmail, password: wgPassword })
    });
    const loginData = await loginResp.json();
    const token = loginData.accessToken;
    if (!token) {
      console.error("[WeightGurus] Login failed — no accessToken returned");
      return;
    }

    // Fetch all operations
    const opsResp = await fetch("https://api.weightgurus.com/v3/operation/", {
      headers: { Authorization: "Bearer " + token }
    });
    const opsData = await opsResp.json();
    const ops = opsData.operations || [];
    const creates = ops.filter(o => o.operationType === "create")
      .sort((a, b) => new Date(b.entryTimestamp) - new Date(a.entryTimestamp));

    // Find today's entry (Pacific time)
    const now = nowPacific();
    const todayStr = now.getFullYear() + "-" +
      String(now.getMonth() + 1).padStart(2, "0") + "-" +
      String(now.getDate()).padStart(2, "0");

    const todayEntry = creates.find(e => {
      const d = new Date(e.entryTimestamp);
      const dp = new Date(d.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
      const dateStr = dp.getFullYear() + "-" +
        String(dp.getMonth() + 1).padStart(2, "0") + "-" +
        String(dp.getDate()).padStart(2, "0");
      return dateStr === todayStr;
    });

    if (!todayEntry) {
      console.log("[WeightGurus] No entry found for today (" + todayStr + ") — will retry next tick");
      return;
    }

    const weight = (todayEntry.weight / 10).toFixed(1);
    const userId = process.env.TELEGRAM_ADMIN_CHAT_ID;

    // Upsert into weight_log
    await db.query(
      "INSERT INTO weight_log (user_id, entry_date, weight, source, logged_at) VALUES ($1, $2, $3, 'billy', NOW()) ON CONFLICT (user_id, entry_date, source) DO UPDATE SET weight = $3, logged_at = NOW()",
      [userId, todayStr, parseFloat(weight)]
    );

    // Update coach_users current_weight
    await db.query(
      "UPDATE coach_users SET current_weight = $2 WHERE telegram_id::text = $1",
      [userId, parseFloat(weight)]
    );

    console.log("[WeightGurus] Auto-synced: " + weight + " lbs for " + todayStr);

    // Mark as done for today
    await db.query(
      "INSERT INTO scheduled_messages (user_id, message_type, sent_date) VALUES ('system', 'wg_auto_pull', (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date) ON CONFLICT DO NOTHING"
    );
  } catch (err) {
    console.error("[WeightGurus] Auto-pull error:", err.message);
  }
}

// ──────────────────────────────────────────────
// MAIN TICK — runs every 60 seconds
// ──────────────────────────────────────────────

async function tick(sendFns) {
  try {
    const now = nowPacific();
    const hour = now.getHours();
    const minute = now.getMinutes();
    const dayOfWeek = now.getDay();

    // ─── ACTIVE USERS (ONE query per tick) ───
    const activeUsers = await getActiveUsers();

    // ─── PER-USER EVENTS ───
    for (const user of activeUsers) {
      try {
        const userId = user.phone_number || user.telegram_id?.toString();
        if (!userId) continue;

        const wakeTime = getUserWakeTime(user);
        const eveningWrapTime = getEveningWrapTime(user);
        const nudgeEnabled = user.nudge_enabled !== false;
        const isTelegram = user.channel !== 'sms' && user.telegram_id;

        // ═══════════════════════════════════════
        // MORNING BLOCK (nudge-scheduler events)
        // ═══════════════════════════════════════
        if (nudgeEnabled && isTelegram) {
          if (isInWindow(wakeTime)) {
            await sendMorningPrompt(user, sendFns);
          }
          if (isInWindow(offsetTime(wakeTime, 5))) {
            await sendWorkoutPrompt(user, sendFns);
          }
          if (isInWindow(offsetTime(wakeTime, 10))) {
            await sendDailyLesson(user, sendFns);
          }
        }

        // ═══════════════════════════════════════
        // CASCADE DELIVERY (wake_time + 30 min)
        // ═══════════════════════════════════════
        if (isTelegram && user.cascade_pending_message && isInWindow(offsetTime(wakeTime, 30))) {
          try {
            await deliverPendingCascadeMessage(user, sendFns);
          } catch (cascErr) {
            console.error('[UnifiedScheduler] FAILED event=cascade_delivery user=' + userId + ' error=' + cascErr.message);
          }
        }

        // ═══════════════════════════════════════
        // MEAL NUDGES
        // ═══════════════════════════════════════
        if (nudgeEnabled && isTelegram) {
          if (isInWindow('09:00')) {
            await sendMealNudge(user, sendFns, 'breakfast');
          }
          if (isInWindow('18:00') && !isWithinMinutesOf(eveningWrapTime, 30)) {
            await sendMealNudge(user, sendFns, 'dinner');
          }
        }

        // ═══════════════════════════════════════
        // WORKOUT REMINDERS
        // ═══════════════════════════════════════
        if (nudgeEnabled && isTelegram) {
          const workoutTime = getWorkoutTargetTime(user.planned_workout_time);
          if (workoutTime && isInWindow(workoutTime)) {
            await sendWorkoutReminder(user, sendFns);
          }
          if (workoutTime && isInWindow(offsetTime(workoutTime, 30))) {
            await sendWorkoutFollowup(user, sendFns);
          }
        }

        // ═══════════════════════════════════════
        // EVENING BLOCK
        // ═══════════════════════════════════════
        if (nudgeEnabled && isTelegram && isInWindow(eveningWrapTime)) {
          await sendEveningWrap(user, sendFns);
          // PJ score fires inside sendEveningWrap with 2s delay
        }

        // ═══════════════════════════════════════
        // 48-HOUR SILENCE NUDGE (10:30am)
        // ═══════════════════════════════════════
        if (isTimeWindow('10:30') && !(await wasSentToday(userId, 'nudge_48h'))) {
          try {
            const lastMsg = await db.query(
              'SELECT created_at FROM response_log WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
              [userId]
            );
            if (lastMsg.rows.length > 0) {
              const hoursSilent = (Date.now() - new Date(lastMsg.rows[0].created_at).getTime()) / (1000 * 60 * 60);
              if (hoursSilent >= 48 && hoursSilent < 72) {
                const ctx = await gatherUserContext(userId, user);
                const contextStr = buildContextString(ctx);
                const systemPrompt = `You are Billy, an AI fitness coach. ${ctx.name} has not messaged in about 2 days. Send a brief check-in (2 sentences).

Rules:
- No judgment, no guilt
- Reference something from their last conversation if possible
- Just ask how they are doing, like a friend who noticed they have been quiet
- NO em dashes, NO stats
- End with the goat emoji`;
                const nudgeMsg = await callHaiku(systemPrompt, contextStr, 100, 'scheduler');
                await sendScheduledMessage(user, nudgeMsg, sendFns);
              }
            }
          } catch (err) {
            console.error('[UnifiedScheduler] FAILED event=48h_silence user=' + userId + ' error=' + err.message);
          }
          await markSentToday(userId, 'nudge_48h');
        }

        // ═══════════════════════════════════════
        // 3-DAY SILENCE RE-ENGAGEMENT (10:30am)
        // ═══════════════════════════════════════
        if (isTimeWindow('10:30') && !(await wasSentToday(userId, 'reengagement'))) {
          try {
            const lastMsg = await db.query(
              'SELECT created_at, user_message FROM response_log WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
              [userId]
            );
            if (lastMsg.rows.length > 0) {
              const daysSilent = (Date.now() - new Date(lastMsg.rows[0].created_at).getTime()) / (1000 * 60 * 60 * 24);
              if (daysSilent >= 3) {
                const name = user.first_name || 'friend';
                const msg = 'Hey ' + name + '. Been a few days. No pressure, just checking in. One text is all it takes to pick back up. How are you? \uD83D\uDC10';
                await sendScheduledMessage(user, msg, sendFns);
              }
            }
          } catch (err) {
            console.error('[UnifiedScheduler] FAILED event=reengagement user=' + userId + ' error=' + err.message);
          }
          await markSentToday(userId, 'reengagement');
        }

        // ═══════════════════════════════════════
        // WEEKLY SCORECARD
        // ═══════════════════════════════════════
        {
          const DAY_MAP = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
          const userDay = (user.weekly_scorecard_day || 'sunday').toLowerCase();
          const userTime = user.weekly_scorecard_time || '18:00';
          const targetDayNum = DAY_MAP[userDay];

          if (targetDayNum !== undefined && dayOfWeek === targetDayNum && isTimeWindow(userTime) && !(await wasSentToday(userId, 'weekly_scorecard'))) {
            try {
              const name = user.first_name || 'friend';
              const _userTargets = getTodayTargets(user);
              const calTarget = _userTargets.weeklyAvgCal || user.calorie_target || 2300;
              const protTarget = _userTargets.weeklyAvgProtein || user.protein_target || 200;
              const stepsTarget = user.steps_target || 10000;
              const exerciseDaysTarget = user.exercise_days || 5;

              // Pull from user_insights (pre-computed nightly)
              let insightsData = null;
              try {
                const insightRow = await db.queryOne(
                  'SELECT insights FROM user_insights WHERE user_id = $1 ORDER BY insight_date DESC LIMIT 1',
                  [userId]
                );
                if (insightRow) insightsData = insightRow.insights;
              } catch (e) { console.error('[UnifiedScheduler] Weekly insights query failed:', e.message); }

              // Pull raw week data (Sat-Fri window)
              const scorecardWeekStart = getWeekStart();
              const metricsResult = await db.query(
                `SELECT c.checkin_date as entry_date, c.score, c.life_score, c.sleep_hours,
                 COALESCE(c.exercise_logged, false) as exercise_done,
                 wl.weight,
                 COALESCE(f.cal, 0) as calories, COALESCE(f.prot, 0) as protein
                 FROM coach_checkins c
                 LEFT JOIN weight_log wl ON wl.user_id = $1 AND wl.entry_date = c.checkin_date AND wl.source = 'billy'
                 LEFT JOIN (SELECT date, SUM(calories) as cal, SUM(protein_g) as prot FROM food_log WHERE user_id = $1 GROUP BY date) f ON f.date = c.checkin_date
                 WHERE c.telegram_id = $1::bigint
                   AND c.checkin_date >= $2::date
                   AND c.checkin_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date
                 ORDER BY c.checkin_date ASC`,
                [userId, scorecardWeekStart]
              );

              if (metricsResult.rows.length > 0) {
                const rows = metricsResult.rows;
                const daysLogged = rows.length;

                const calsArr = rows.filter(r => parseInt(r.calories) > 0).map(r => parseInt(r.calories));
                const protArr = rows.filter(r => parseInt(r.protein) > 0).map(r => parseInt(r.protein));
                const sleepArr = rows.filter(r => r.sleep_hours).map(r => parseFloat(r.sleep_hours));
                const workoutCount = rows.filter(r => r.exercise_done).length;

                const avgCal = calsArr.length > 0 ? Math.round(calsArr.reduce((a,b) => a+b, 0) / calsArr.length) : 0;
                const avgProt = protArr.length > 0 ? Math.round(protArr.reduce((a,b) => a+b, 0) / protArr.length) : 0;
                const avgSleep = sleepArr.length > 0 ? (sleepArr.reduce((a,b) => a+b, 0) / sleepArr.length).toFixed(1) : '--';

                const calPct = avgCal > 0 ? Math.round((avgCal / calTarget) * 100) : 0;
                const protPct = avgProt > 0 ? Math.round((avgProt / protTarget) * 100) : 0;

                // Weight delta
                const weights = rows.filter(r => r.weight).map(r => parseFloat(r.weight));
                let weightLine = '';
                if (weights.length >= 2) {
                  const wStart = weights[0];
                  const wEnd = weights[weights.length - 1];
                  const delta = (wEnd - wStart).toFixed(1);
                  const sign = delta > 0 ? '+' : '';
                  weightLine = '\n\u2696\uFE0F Weight: ' + wStart + ' \u2192 ' + wEnd + ' (' + sign + delta + ' lbs)';
                } else if (weights.length === 1) {
                  weightLine = '\n\u2696\uFE0F Weight: ' + weights[0] + ' lbs';
                }

                // Pace line from insights
                let paceLine = '';
                if (insightsData && insightsData.weight && insightsData.weight.projected_goal_date) {
                  paceLine = '\n\uD83D\uDCC8 Pace: goal by ' + insightsData.weight.projected_goal_date;
                }

                // Weakest / strongest from insights
                let weakest = '--';
                let strongest = '--';
                if (insightsData && insightsData.base6) {
                  const wp = insightsData.base6.weakest_pillar || null;
                  const sp = insightsData.base6.strongest_pillar || null;
                  if (wp && sp && wp !== sp) {
                    weakest = wp;
                    strongest = sp;
                  } else if (wp && sp && wp === sp) {
                    weakest = '--';
                    strongest = '--';
                  } else {
                    weakest = wp || '--';
                    strongest = sp || '--';
                  }
                }

                const streak = user.current_streak || 0;

                const scorecard = '\u2501\u2501 Week in Review (Sat-Fri) \u2501\u2501\n' +
                  '\uD83D\uDCCA Logged ' + daysLogged + '/7 days\n\n' +
                  (user.cal_schedule ? '\uD83C\uDF7D\uFE0F Calorie Adherence:\n' + (function() { var dayNames = ['sun','mon','tue','wed','thu','fri','sat']; var dayLabels = {sun:'Sun',mon:'Mon',tue:'Tue',wed:'Wed',thu:'Thu',fri:'Fri',sat:'Sat'}; var dayLines = []; rows.forEach(function(r) { var d = new Date(r.entry_date); var dayKey = dayNames[d.getDay()]; var dayTarget = user.cal_schedule[dayKey] || user.calorie_target || 2300; var actual = parseInt(r.calories) || 0; var marker = actual === 0 ? '--' : (Math.abs(actual - dayTarget) <= dayTarget * 0.1 ? '\u2713' : (actual > dayTarget ? '\u2191' : '\u2193')); if (actual > 0) dayLines.push('  ' + dayLabels[dayKey] + ' ' + actual + '/' + dayTarget + ' ' + marker); }); var totalActual = rows.reduce(function(s, r) { return s + (parseInt(r.calories) || 0); }, 0); var totalTarget = Object.values(user.cal_schedule).reduce(function(s, v) { return s + v; }, 0); var weekPct = totalTarget > 0 ? Math.round((totalActual / totalTarget) * 100) : 0; return dayLines.join(' | ') + '\n  Weekly: ' + totalActual + '/' + totalTarget + ' (' + weekPct + '%)\n'; })() : '\uD83C\uDF7D\uFE0F Avg Cal: ' + avgCal + '/' + calTarget + ' (' + calPct + '%)\n') +
                  '\uD83E\uDD69 Avg Protein: ' + avgProt + '/' + protTarget + 'g (' + protPct + '%)\n' +
                  '\uD83D\uDE34 Avg Sleep: ' + avgSleep + 'h\n' +
                  '\uD83C\uDFCB\uFE0F Workouts: ' + workoutCount + '/' + exerciseDaysTarget +
                  weightLine +
                  paceLine + '\n\n' +
                  '\uD83C\uDFC6 Weakest: ' + weakest + '\n' +
                  '\uD83D\uDCAA Strongest: ' + strongest + '\n\n' +
                  '\uD83D\uDD25 Streak: ' + streak + ' days\n' +
                  '\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501';

                // Enhanced weekly stats
                let weeklyEnhancement = '';
                try {
                  const ws = await getWeeklyStats(userId, user);
                  const totalCal = ws.weekCal.toLocaleString();
                  const proratedTarget = ws.proratedCalTarget.toLocaleString();
                  const overUnder = ws.netCalories >= 0 ? (ws.netCalories.toLocaleString() + ' cal under budget') : (Math.abs(ws.netCalories).toLocaleString() + ' cal over budget');
                  weeklyEnhancement += '\n\n\uD83D\uDCCA Weekly Totals (' + ws.daysLogged + '/7 days logged):\n';
                  weeklyEnhancement += '  Calories: ' + totalCal + '/' + proratedTarget + ' (' + ws.weekPct + '%)' + '\n';
                  weeklyEnhancement += '  Protein: ' + ws.weekProtein + '/' + ws.proratedProtTarget + 'g (' + ws.weekProtPct + '%)' + '\n';
                  weeklyEnhancement += '  ' + ws.daysUnder + ' ' + pluralDay(ws.daysUnder) + ' under, ' + ws.daysOver + ' ' + pluralDay(ws.daysOver) + ' over. Net: ' + overUnder + '.';
                  if (ws.daysLogged < 7) weeklyEnhancement += '\n  (Targets prorated to ' + ws.daysLogged + ' logged ' + pluralDay(ws.daysLogged) + ')';
                  if (ws.weeklyWeightAvg) {
                    weeklyEnhancement += '\n\n\u2696\uFE0F Avg weight: ' + ws.weeklyWeightAvg + ' lbs';
                    if (ws.lastWeekWeightAvg) {
                      const delta = (ws.weeklyWeightAvg - ws.lastWeekWeightAvg).toFixed(1);
                      const sign = delta > 0 ? '+' : '';
                      weeklyEnhancement += ' (last week: ' + ws.lastWeekWeightAvg + ' \u2192 ' + sign + delta + ')';
                    }
                  }
                  // Bi-weekly recalibration check
                  if (ws.lastWeekWeightAvg && ws.weekPct > 0) {
                    try {
                      const lastWeekStart = new Date(ws.weekStart + 'T12:00:00');
                      lastWeekStart.setDate(lastWeekStart.getDate() - 7);
                      const lwStartStr = lastWeekStart.toISOString().split('T')[0];
                      const lwEndDate = new Date(ws.weekStart + 'T12:00:00');
                      lwEndDate.setDate(lwEndDate.getDate() - 1);
                      const lwEndStr = lwEndDate.toISOString().split('T')[0];
                      const lwFood = await db.queryOne(
                        "SELECT COALESCE(SUM(calories), 0) as cal FROM food_log WHERE user_id = $1 AND date >= $2::date AND date <= $3::date",
                        [userId, lwStartStr, lwEndStr]
                      );
                      if (lwFood) {
                        const lwCal = parseInt(lwFood.cal);
                        const lwTarget = ws.weekTarget;
                        const lwPct = lwTarget > 0 ? Math.round((lwCal / lwTarget) * 100) : 0;
                        if (ws.weekPct > 115 && lwPct > 115) {
                          weeklyEnhancement += "\n\n\uD83D\uDCA1 You've been consistently over target for 2 weeks. Consider adjusting your daily target up if this intake feels sustainable.";
                        } else if (ws.weekPct < 85 && lwPct < 85) {
                          weeklyEnhancement += "\n\n\uD83D\uDCA1 You've been consistently under target for 2 weeks. If you're feeling low energy, consider whether your target is too aggressive.";
                        }
                      }
                    } catch (recalErr) {
                      console.error('[UnifiedScheduler] Recalibration check failed (non-fatal):', recalErr.message);
                    }
                  }
                } catch (wsErr) {
                  console.error('[UnifiedScheduler] Weekly stats enhancement failed (non-fatal):', wsErr.message);
                }

                const enhancedScorecard = scorecard.replace(
                  '\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501',
                  weeklyEnhancement + '\n\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501'
                );

                await sendScheduledMessage(user, enhancedScorecard, sendFns);

                // Coaching message
                const overallAdherence = daysLogged / 7;
                let coachingMsg = '';
                if (overallAdherence >= 0.8 && calPct >= 70 && protPct >= 70) {
                  coachingMsg = "Solid week. Keep doing what you're doing. \uD83D\uDC10";
                } else {
                  try {
                    const summaryContext = name + "'s week: " + daysLogged + '/7 days logged. Avg cal: ' + avgCal + '/' + calTarget + '. Avg protein: ' + avgProt + '/' + protTarget + 'g. Avg sleep: ' + avgSleep + 'h. Workouts: ' + workoutCount + '/' + exerciseDaysTarget + '. Weakest pillar: ' + weakest + '.';
                    const summaryPrompt = "You are Billy, an AI fitness coach. Write a 2-sentence coaching take on " + name + "'s week. Be specific, reference their actual numbers. Give ONE specific action item for next week. Under 250 chars. End with goat emoji. NO em dashes. NO \"journey\" or \"crushing it\".";
                    coachingMsg = await callHaiku(summaryPrompt, summaryContext, 120, 'scheduler');
                  } catch (coachErr) {
                    console.error('[UnifiedScheduler] Weekly coaching failed:', coachErr.message);
                    coachingMsg = "Numbers say there's room to tighten up. Pick your weakest pillar and own it this week. \uD83D\uDC10";
                  }
                }

                if (coachingMsg) {
                  await sendScheduledMessage(user, coachingMsg, sendFns);
                }

                // Compliance card
                try {
                  const complianceCard = await formatComplianceCard(userId);
                  if (complianceCard && !complianceCard.startsWith('Compliance unavailable')) {
                    await sendScheduledMessage(user, complianceCard, sendFns);
                  }
                } catch (compErr) {
                  console.error('[UnifiedScheduler] Compliance card failed:', compErr.message);
                }
              }
            } catch (err) {
              console.error('[UnifiedScheduler] FAILED event=weekly_scorecard user=' + userId + ' error=' + err.message);
            }
            await markSentToday(userId, 'weekly_scorecard');
          }
        }


      } catch (userErr) {
        console.error('[UnifiedScheduler] FAILED user=' + (user.telegram_id || 'unknown') + ' error=' + userErr.message);
      }
    }

    // ═══════════════════════════════════════
    // BB1 MIDDAY NUDGE (1:00 PM Pacific)
    // ═══════════════════════════════════════
    if (isTimeWindow('13:00', 0, 2)) {
      try {
        await runMiddayNudge(sendFns.send, sendFns.sendReplyKeyboard);
      } catch (err) {
        console.error('[UnifiedScheduler] FAILED event=bb1_midday error=' + err.message);
      }
    }

    // ═══════════════════════════════════════
    // TRIAL CONVERSION CHECKS
    // ═══════════════════════════════════════
    try {
      await trialConversionTick(sendFns.send, sendFns.sendReplyKeyboard);
    } catch (err) {
      console.error('[UnifiedScheduler] FAILED event=trial_conversion error=' + err.message);
    }

    // ═══════════════════════════════════════
    // CUSTOM NUDGES
    // ═══════════════════════════════════════
    await checkCustomNudges(sendFns);

    // ═══════════════════════════════════════
    // ONBOARDING STALL NUDGES
    // ═══════════════════════════════════════
    await checkOnboardingStalls(sendFns);

    // ═══════════════════════════════════════
    // WEIGHT GURUS AUTO-PULL (8:00 AM)
    // ═══════════════════════════════════════
    if (hour >= 8 && hour <= 10) {
      await syncWeightGurus();
    }

    // ═══════════════════════════════════════
    // NIGHTLY MAINTENANCE (3:00 AM)
    // ═══════════════════════════════════════
    if (hour === 3 && minute <= 1) {
      await runNightlyMaintenance(sendFns);
    }

    // ═══════════════════════════════════════
    // ═══════════════════════════════════════
    // WHITELIST SYNC — DEPRECATED (2026-06-24): disabled
    // ═══════════════════════════════════════
    /*
    if (hour === 5 && minute <= 1) {
      try {
        const { main: syncWhitelist } = require("./scripts/sync-whitelist");
        console.log("[UnifiedScheduler] Running whitelist sync...");
        await syncWhitelist();
      } catch (wlErr) {
        console.error("[UnifiedScheduler] Whitelist sync failed:", wlErr.message);
      }
      // Sync closure hours from Closures tab
      try {
        const { syncClosures } = require("./scripts/sync-whitelist");
        console.log("[UnifiedScheduler] Running closure hours sync...");
        await syncClosures();
      } catch (clErr) {
        console.error("[UnifiedScheduler] Closure sync failed:", clErr.message);
      }
    }
    */

  } catch (err) {
    console.error('[UnifiedScheduler] Tick error:', err.message);
  }
}

// ──────────────────────────────────────────────
// [SAVED FOR PORTING] Bi-weekly weight review decision matrix
// Port this logic into the weekly scorecard when ready.
//
// Inputs: weeklyPctLoss (% body weight/week from 2-week avg comparison), avgPj (14-day PJ score avg)
//
// if (weeklyPctLoss > 1.0) → Losing too fast. Increase intake by 100-200 cal to protect muscle.
// if (weeklyPctLoss >= 0.7 && avgPj >= 3) → On pace and feeling good. Autopilot.
// if (weeklyPctLoss >= 0.7 && avgPj < 3) → Numbers good but enjoyment low. Protocol needs change.
// if (weeklyPctLoss >= 0 && weeklyPctLoss < 0.5 && avgPj >= 3) → Slow progress but happy. Drop 100 cal or add daily walk.
// if (weeklyPctLoss >= 0 && weeklyPctLoss < 0.5 && avgPj < 3) → Slow progress and low enjoyment. Reset conversation needed.
// if (weeklyPctLoss >= 0.5 && weeklyPctLoss < 0.7 && avgPj >= 3) → Slightly under pace but okay. Minor tweak.
// if (weeklyPctLoss >= 0.5 && weeklyPctLoss < 0.7 && avgPj < 3) → Under pace and not enjoying it. Protocol adjustment needed.
// else → Weight trending up. Time for honest conversation.
//
// Calculation:
//   curAvg = avg weight last 14 days, prevAvg = avg weight 14 days before that
//   weeklyPctLoss = ((prevAvg - curAvg) / prevAvg) * 100 / 2
//   avgPj = AVG(pj_score) from coach_checkins last 13 days
//   Minimum 4 weigh-ins required in current period
// ──────────────────────────────────────────────

// ──────────────────────────────────────────────
// START / EXPORTS
// ──────────────────────────────────────────────

function start(smsSend, telegramSend, telegramKeyboardSend, telegramReplyKeyboardSend) {
  const sendFns = {
    send: telegramSend,
    sendKeyboard: telegramKeyboardSend,
    sendReplyKeyboard: telegramReplyKeyboardSend,
  };

  console.log('[UnifiedScheduler] Starting unified scheduler (60s interval, all events consolidated)');

  tick(sendFns);
  const intervalId = setInterval(() => tick(sendFns), 60 * 1000);

  return { intervalId };
}

module.exports = { start, tick };
