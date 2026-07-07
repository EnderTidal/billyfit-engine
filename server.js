// server.js — BillyFit Engine: Unified coaching server (SMS + Telegram)
// Express on port 8881. Two webhook routes + health check.
// Flow: Incoming request → Channel adapter → Orchestrator → Handler → Response → Channel adapter

const express = require('express');
const config = require('./config');
const { classifyIntent, getTimeOfDay } = require('./orchestrator');
const db = require('./services/db');
const { generateOTP, verifyOTP, verifyToken, generateMagicToken, authMiddleware } = require('./services/auth');
const { sendSMS, validateRequest } = require('./services/twilio');

// Channel adapters
const smsChannel = require('./channels/sms');
const telegramChannel = require('./channels/telegram');

// Handlers
const handlers = {
  food_log: require('./handlers/food'),
  food_confirm: require('./handlers/food'),
  food_edit_item: require('./handlers/food'),
  food_session: require('./handlers/food'),
  food_session_adding: require('./handlers/food'),
  food_log_view: require('./handlers/food'),
  check_in: require('./handlers/checkin'),
  coaching: require('./handlers/coaching-v2'),
  journal: require('./handlers/journal'),
  weight: require('./handlers/weight'),
  feedback: require('./handlers/feedback'),
  onboarding: require('./handlers/onboarding'),
  command: require('./handlers/commands'),
  greeting: require('./handlers/greeting'),
  crisis: require('./handlers/crisis'),
  quiz: require('./handlers/quiz'),
  faq: require("./handlers/faq"),
  exercise: require("./handlers/workout"),
  workout: require("./handlers/workout"),
  sleep: require("./handlers/sleep"),
  steps: require("./handlers/steps"),
  mindfulness: require("./handlers/mindfulness"),
  lessons: require("./handlers/lessons"),
  fix: require("./handlers/fix"),
  habit_track: require("./handlers/habits"),
  settings_change: require("./handlers/settings"),
  settings_confirm: require("./handlers/settings"),
  calorie_cycling: require("./handlers/settings"),
  gate: require("./handlers/gates"),
  nudge_manage: require("./handlers/nudges"),
  nudge_create: require("./handlers/nudges"),
  nudge_edit: require("./handlers/nudges"),
  workout_setup: require("./handlers/workout-setup"),
  workout_setup_update: require("./handlers/workout-setup"),
  workout_setup_list: require("./handlers/workout-setup"),
  workout_setup_conflict: require("./handlers/workout-setup"),
  workout_setup_name: require("./handlers/workout-setup"),
  food_save_ready: require("./handlers/food"),
  pj_reason: require("./handlers/pj-score"),
  coach_session_v2: require("./handlers/coaching-v2"),
};
const { handlePjScore, handlePjReasonAdd, handlePjReasonSkip, handle: handlePjReasonText } = require("./handlers/pj-score");
const { filterVoice } = require("./utils/voice-filter");
const { preprocessVoiceTranscript } = require("./utils/voice-preprocessor");
// Universal conversation logging pipe
const { logInbound, logOutbound } = require("./services/conversation-logger");
const { handleVoiceMessage, handlePhotoMessage, handleBadgeCheck, deliverResponse } = require('./services/message-pipeline');


// Abuse protection middleware
const { checkBadges, updateStreak, formatUnlock, getBadges, formatBadgeList, isPillarActive, getBadgeCardPath } = require('./handlers/achievements');
const { sanitize } = require('./middleware/sanitizer');
const { checkRateLimit } = require('./middleware/rate-limiter');
const { moderate } = require('./middleware/moderator');
const { checkTokenBudget, recordCall } = require('./middleware/token-budget');

// Scheduler
const scheduler = require('./scheduler');
// REMOVED (2026-05-18): nudge-scheduler absorbed into unified scheduler.js
// const nudgeScheduler = require("./services/nudge-scheduler");
const { handleWorkoutPlanCallback } = require('./services/daily-nudges');
const { generatePlan } = require('./services/plan-generator');

// === Processing lock: prevent double-tap confusion during LLM calls ===
// === Per-user message queue: messages processed sequentially per user, concurrently across users ===
const messageQueues = new Map(); // userId -> Promise chain
const QUEUE_TIMEOUT_MS = 30000; // 30s safety valve

function enqueueMessage(userId, processFn) {
  const prev = messageQueues.get(userId) || Promise.resolve();
  const next = prev.then(() => {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        console.error(`[Engine] Queue timeout for ${userId} after ${QUEUE_TIMEOUT_MS}ms, force-clearing`);
        reject(new Error("Queue timeout"));
      }, QUEUE_TIMEOUT_MS);
      processFn().then(resolve).catch(reject).finally(() => clearTimeout(timer));
    });
  }).catch(err => {
    console.error(`[Engine] Queue error for ${userId}:`, err.message);
  });
  messageQueues.set(userId, next);
  next.finally(() => {
    if (messageQueues.get(userId) === next) {
      messageQueues.delete(userId);
    }
  });
  return next;
}



// === STARTUP VALIDATION: Tool definitions ===
const { TOOL_DEFINITIONS } = require('./services/coaching-tools');
const invalidTools = TOOL_DEFINITIONS.map((t, i) => ({ idx: i, valid: t && typeof t === 'object' && t.name && t.input_schema })).filter(t => !t.valid);
if (invalidTools.length > 0) {
  console.error('[FATAL] Invalid tool definitions at indices:', invalidTools.map(t => t.idx).join(', '));
  console.error('[FATAL] Fix coaching-tools.js before starting. Refusing to start with broken tools.');
  process.exit(1);
}
console.log('[Startup] All', TOOL_DEFINITIONS.length, 'coaching tools validated OK');

const app = express();

// Stripe webhook must be mounted BEFORE global body parsers (needs raw body for signature verification)
const stripeWebhookRouter = require('./routes/stripe');
app.use('/api/stripe', stripeWebhookRouter);

// Parse Twilio webhook (URL-encoded) and JSON bodies
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(express.static("public"));


// === Health Check ===
// === Weekly Stats API ===

// === Dashboard Stats (weekly-stats, habits, achievements) — pre-auth ===
const dashboardStatsRoutes = require('./api/routes/dashboard-stats-routes');
app.use('/api', dashboardStatsRoutes);

require('./checkin-route').registerCheckinRoute(app);

app.get('/health', async (req, res) => {
  let dbOk = false;
  try {
    await db.query('SELECT 1');
    dbOk = true;
  } catch (e) { /* db down */ }

  res.json({
    status: 'ok',
    engine: 'billy',
    version: '1.0.0',
    uptime: process.uptime(),
    db: dbOk ? 'connected' : 'disconnected',
    timestamp: new Date().toISOString(),
  });
});

// === Short magic link redirect ===
app.get('/go/:code', async (req, res) => {
  try {
    const result = await db.query('SELECT token FROM magic_links WHERE code = $1 AND expires_at > NOW()', [req.params.code]);
    if (result.rows.length === 0) return res.redirect(process.env.WEBAPP_URL || '/');
    res.redirect(`${process.env.WEBAPP_URL || ''}/?token=${result.rows[0].token}`);
  } catch (err) {
    res.status(500).send('Error loading dashboard.');
  }
});

// === SMS Incoming (Twilio Webhook) ===
app.post('/sms/incoming', async (req, res) => {
  // Validate Twilio webhook signature to prevent spoofing
  if (config.TWILIO_AUTH_TOKEN && config.TWILIO_AUTH_TOKEN !== 'your_twilio_auth_token') {
    const url = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
    const signature = req.headers['x-twilio-signature'] || '';
    if (!validateRequest(signature, url, req.body)) {
      console.warn('[SMS] Invalid Twilio signature — rejecting spoofed webhook');
      return res.status(403).send('Forbidden');
    }
  }

  // Respond to Twilio immediately with empty TwiML to avoid timeout
  res.type('text/xml').send('<Response></Response>');

  try {
    const smsUserId = req.body?.From || 'unknown_sms';
    await enqueueMessage(smsUserId, () => processMessage(smsChannel, req));
  } catch (err) {
    console.error('[SMS] Unhandled error:', err);
  }
});

// === Telegram Incoming (Webhook — kept for future migration from polling) ===
app.post('/telegram/incoming', async (req, res) => {
  // SECURITY: Accept from localhost (QA) + Telegram webhook IPs
  const clientIp = req.ip || req.connection.remoteAddress;
  const cleanIp = clientIp.replace('::ffff:', '');
  const isLocalhost = ['127.0.0.1', '::1'].includes(cleanIp);
  const isTelegram = (ip => {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4) return false;
    // 149.154.160.0/20
    if (parts[0] === 149 && parts[1] === 154 && parts[2] >= 160 && parts[2] <= 175) return true;
    // 91.108.4.0/22
    if (parts[0] === 91 && parts[1] === 108 && parts[2] >= 4 && parts[2] <= 7) return true;
    return false;
  })(cleanIp);
  if (!isLocalhost && !isTelegram) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  res.sendStatus(200);

  try {
    const msg = req.body?.message;
    if (!msg) return;
    const tgUserId = String(msg?.from?.id || msg?.chat?.id || 'unknown_tg');
    await enqueueMessage(tgUserId, () => processMessage(telegramChannel, { body: msg }, true));
  } catch (err) {
    console.error('[Telegram] Unhandled error:', err);
  }
});

/**
 * Core message processing pipeline
 * Channel adapter → Orchestrator → Handler → Response → Channel adapter
 *
 * @param {Object} channel - Channel adapter (sms or telegram)
 * @param {Object} req - Express request or message object
 * @param {boolean} [isTelegram=false] - Whether this is a Telegram message
 */
async function processMessage(channel, req, isTelegram = false) {
  // Step 1: Extract message via channel adapter
  const incoming = isTelegram
    ? channel.handleIncoming(req.body)
    : channel.handleIncoming(req);

  const userId = incoming.from;
  const replyTo = incoming.replyTo || userId;
  let messageText = incoming.body;

  if (!userId) {
    console.log('[Engine] Missing sender, skipping');
    return;
  }

  // Step 2: Handle voice messages
  if (!messageText && incoming.hasMedia && (incoming.mediaType === 'voice' || incoming.mediaType === 'audio')) {
    const voiceText = await handleVoiceMessage(incoming, channel, replyTo, telegramChannel);
    if (voiceText === 'VOICE_ERROR') return;
    if (voiceText) messageText = voiceText;
  }

  // Step 3: Handle photo messages
  if (incoming.hasMedia && incoming.mediaType === 'photo') {
    const handled = await handlePhotoMessage(incoming, userId, channel, replyTo, telegramChannel);
    if (handled) return;
  }

  if (!messageText) {
    console.log('[Engine] Empty message, skipping');
    return;
  }

  console.log(`[Engine] ${incoming.channel} from ${userId}: "${messageText.substring(0, 80)}"`);

  try {

  // Step 4: Get or create user
  let user = await db.getUser(userId);
  if (!user) {
    user = await db.upsertUser(userId, incoming.channel, { onboarding_step: 0 });
    user = await db.getUser(userId);
  }

  // Step 5: Check paused/crisis/blocked states
  if (user.paused) {
    const lower = messageText.trim().toLowerCase();
    if (lower === 'start' || lower === 'yes' || lower === 'join') {
      await db.query(
        `UPDATE coach_users SET paused = false WHERE phone_number = $1 OR telegram_id::text = $1`,
        [userId]
      );
      const welcomeBack = `Welcome back, ${user.first_name || 'friend'}! \u{1F410} Billy missed you. Text anything to pick up where you left off.`;
      try {
        await db.query(
          `INSERT INTO response_log (user_id, channel, intent, user_message, billy_response, created_at)
           VALUES ($1, $2, 'command', $3, $4, NOW())`,
          [userId, incoming.channel, messageText, welcomeBack]
        );
      } catch (logErr) { /* non-critical */ }
      await channel.sendMessage(replyTo, welcomeBack);
    }
    return;
  }

  if (user.crisis_flag) {
    const result = await handlers.crisis.handle(
      { message: messageText, extracted: messageText },
      user
    );
    await channel.sendMessage(replyTo, result.response);
    return;
  }

  // === ABUSE PROTECTION MIDDLEWARE ===
  if (user.blocked) {
    console.log(`[Engine] Blocked user ${userId}, ignoring message`);
    return;
  }

  messageText = sanitize(messageText);
  if (!messageText) {
    console.log('[Engine] Message empty after sanitization, skipping');
    return;
  }

  const isOnboarding = user.onboarding_step > 0 || (user.onboarding_step === 0 && !user.first_name);
  const rateLimitResult = isOnboarding ? { allowed: true } : checkRateLimit(userId);
  if (!rateLimitResult.allowed) {
    console.warn(`[Engine] Rate limited user ${userId}`);
    await channel.sendMessage(replyTo, rateLimitResult.response);
    return;
  }

  const modResult = await moderate(userId, messageText, user.first_name);
  if (!modResult.allowed) {
    await channel.sendMessage(replyTo, modResult.response);
    return;
  }

  const budgetResult = checkTokenBudget(userId);
  if (!budgetResult.allowed) {
    await channel.sendMessage(replyTo, budgetResult.response);
    return;
  }
  // === END ABUSE PROTECTION ===

  // Log inbound + update last_message_at
  logInbound(userId, messageText, { channel: incoming.channel }).catch(() => {});
  db.query(
    'UPDATE coach_users SET last_message_at = NOW() WHERE phone_number = $1 OR telegram_id::text = $1',
    [userId]
  ).catch(() => {});

  // Step 6: Determine user state
  let userState = 'active';
  if (user.onboarding_step > 0 || (user.onboarding_step === 0 && !user.first_name)) {
    userState = `onboarding_step_${user.onboarding_step || 0}`;
  }
  if (user.paused) userState = 'paused';

  const pendingState = user.pending_handler ? `pending:${user.pending_handler}` : null;

  // Step 6b: Pending journal handler — route voice messages directly
  if (user.pending_handler === "journal" && messageText) {
    console.log("[Engine] Routing to journal handler (pending_handler=journal)");
    const journalResult = await handlers.journal.handle(
      { message: messageText, extracted: messageText },
      user,
      db
    );
    if (journalResult && journalResult.response) {
      await channel.sendMessage(replyTo, journalResult.response);
      logOutbound(userId, journalResult.response, { handler: 'journal' }).catch(() => {});
    }
    return;
  }

  // Step 6c: Voice food pre-processor
  if (incoming._isVoice) {
    try {
      const voiceResult = await preprocessVoiceTranscript(messageText);
      if (voiceResult && voiceResult.is_food_log && voiceResult.items && voiceResult.items.length > 0) {
        console.log('[Engine] Voice preprocessor detected food log with ' + voiceResult.items.length + ' items');
        const foodResult = await handlers.food_log.handle(
          { message: messageText, extracted: messageText, voiceItems: voiceResult.items, isVoiceFood: true },
          user,
          db
        );

        await handleBadgeCheck(userId, foodResult, 'food_log', channel, replyTo, checkBadges, updateStreak, formatUnlock, getBadgeCardPath);

        if (foodResult.response) {
          const msg = await filterVoice(foodResult.response, 'food_log');
          try {
            await db.query(
              'INSERT INTO response_log (user_id, channel, intent, user_message, billy_response, created_at) VALUES ($1, $2, $3, $4, $5, NOW())',
              [userId, incoming.channel, 'food_log', messageText, msg]
            );
          } catch (logErr) { console.error('[Engine] Response log failed:', logErr.message); }
          if (foodResult.keyboard && incoming.channel === 'telegram') {
            await channel.sendMessageWithKeyboard(replyTo, msg, foodResult.keyboard);
          } else {
            await channel.sendMessage(replyTo, msg);
          }
          logOutbound(userId, typeof foodResult.response === 'string' ? foodResult.response : foodResult.response.join('\n'), { handler: 'food_log' }).catch(() => {});
        }
        console.log('[Engine] Voice food log processed for ' + userId);
        return;
      }
    } catch (voiceErr) {
      console.error('[Engine] Voice preprocessor failed:', voiceErr.message);
    }
  }

  // Step 7: Classify intent
  const classification = await classifyIntent(
    messageText, pendingState || userState,
    null,
    getTimeOfDay(),
    userId
  );

  console.log(`[Engine] Intent: ${classification.intent} (${classification.confidence})`);

  // Handle keyboard_swap intent
  if (classification.intent === 'keyboard_swap') {
    const extracted = classification.extracted;
    if (extracted === 'log_entry_menu') {
      const logKb = [
        ['\u{1F4F8} Log Food', '\u{2696}\u{FE0F} Log Weight'],
        ['\u{1F634} Log Sleep', '\u{1F3CB}\u{FE0F} Exercise'],
        ['\u{1F463} Steps', '\u{270D}\u{FE0F} Journal'],
        ['\u{1F64F} Religious Meditation', '\u{1F9D8} Mindfulness'],
        ['\u{2190} Back']
      ];
      await channel.sendMessageWithReplyKeyboard(replyTo, '\u{1F4CA} Log \u2014 pick a metric:', logKb);
      return;
    } else if (extracted === 'main_menu') {
      const mainKb = [
        ['\u{1F4DD} Log Entry', '\u{1F4CA} Today\'s Numbers'],
        ['\u{1F4F1} Dashboard', '\u{1F3AF} Coach Me'],
        ['\u{1F4DA} Lessons', '\u{2753} FAQ'],
        ['\u{1F4AC} Feedback']
      ];
      await channel.sendMessageWithReplyKeyboard(replyTo, '\u{2699}\u{FE0F} Main menu', mainKb);
      return;
    }
  }

  // Handle show_settings inline
  if (classification.intent === "show_settings") {
    const { handleShowSettings } = require("./handlers/settings");
    const settingsResult = await handleShowSettings({ message: messageText, extracted: classification.extracted }, user);
    await channel.sendMessage(replyTo, settingsResult.response);
    return;
  }

  // Handle nudge_workout_plan callbacks
  if (classification.intent === 'nudge_workout_plan') {
    const choice = classification.extracted.replace('nudge_workout_plan_', '');
    const nudgeResult = await handleWorkoutPlanCallback(userId, choice);
    await channel.sendMessage(replyTo, nudgeResult.response);
    return;
  }

  const handler = handlers[classification.intent];

  // Handle PJ Score callbacks
  if (classification.intent === 'pj_score') {
    const scoreNum = parseInt(classification.extracted.replace('pj_score_', ''));
    if (scoreNum >= 1 && scoreNum <= 5) {
      const pjResult = await handlePjScore(userId, scoreNum);
      if (pjResult.keyboard) {
        await channel.sendMessageWithKeyboard(replyTo, pjResult.response, pjResult.keyboard);
      } else {
        await channel.sendMessage(replyTo, pjResult.response);
      }
    }
    return;
  }

  // Handle PJ Reason callbacks
  if (classification.intent === 'pj_reason' && (classification.extracted === 'pj_reason_add' || classification.extracted === 'pj_reason_skip')) {
    if (classification.extracted === 'pj_reason_add') {
      const addResult = await handlePjReasonAdd(userId);
      await channel.sendMessage(replyTo, addResult.response);
    } else {
      const skipResult = await handlePjReasonSkip(userId);
      await channel.sendMessage(replyTo, skipResult.response);
    }
    return;
  }

  if (classification.intent === "pj_reason" && classification.extracted !== "pj_reason_add" && classification.extracted !== "pj_reason_skip") {
    const pjReasonResult = await handlePjReasonText({ message: messageText, extracted: classification.extracted }, user);
    await channel.sendMessage(replyTo, pjReasonResult.response);
    return;
  }

  if (!handler) {
    console.error(`[Engine] No handler for intent: ${classification.intent}`);
    await channel.sendMessage(replyTo, "I didn't quite get that. Text HELP for options.");
    return;
  }

  // Step 8: Execute handler
  let result;
  try {
    result = await handler.handle(
      { message: messageText, extracted: classification.extracted },
      user,
      db
    );
  } catch (handlerErr) {
    console.error(`[Engine] Handler ${classification.intent} failed for ${userId}:`, handlerErr.message);
    db.query(
      'INSERT INTO response_log (user_id, channel, intent, user_message, billy_response, created_at) VALUES ($1, $2, $3, $4, $5, NOW())',
      [userId, incoming.channel, 'error_' + classification.intent, messageText, 'Handler error: ' + handlerErr.message]
    ).catch(() => {});
    db.query(
      "UPDATE coach_users SET pending_handler = NULL, pending_handler_data = NULL WHERE telegram_id::text = $1 OR phone_number = $1",
      [userId]
    ).catch(() => {});
    result = { response: "Something went sideways on my end. Try that again? \u{1F410}", dbAction: 'error' };
  }

  // Settings fallthrough
  if (classification.intent === 'settings_change' && result === null) {
    console.log('[Engine] Settings handler could not parse, falling through to coaching');
    result = await handlers.coaching.handle(
      { message: messageText, extracted: classification.extracted },
      user,
      db
    );
  }

  // Step 9: Badge/streak check
  await handleBadgeCheck(userId, result, classification.intent, channel, replyTo, checkBadges, updateStreak, formatUnlock, getBadgeCardPath);

  // Record LLM call for budget tracking
  const LLM_INTENTS = ['coaching', 'food_log', 'check_in', 'onboarding', 'exercise', 'journal', 'sleep', 'crisis', 'faq'];
  if (LLM_INTENTS.includes(classification.intent)) {
    recordCall(userId);
  }

  // FAQ fallthrough
  if (classification.intent === 'faq' && !result.response) {
    console.log('[Engine] FAQ no pattern match, falling through to coaching');
    result = await handlers.coaching.handle(
      { message: messageText, extracted: classification.extracted },
      user,
      db
    );
    if (result.response && classification.confidence < 0.7) {
      const { escalate } = require('./utils/escalate');
      await escalate(userId, user.first_name || 'friend', messageText, 'FAQ miss + low-confidence coaching');
    }
  }

  // Step 10: Execute DB actions
  if (result.dbAction === 'pause_user') {
    await db.query(
      `UPDATE coach_users SET paused = true WHERE phone_number = $1 OR telegram_id::text = $1`,
      [userId]
    );
  }

  // Step 11: Deliver response
  await deliverResponse(result, userId, messageText, classification?.intent, incoming, channel, replyTo);

  console.log(`[Engine] Processed ${classification.intent} for ${userId} | dbAction: ${result.dbAction || 'none'}`);
  } catch (pipelineErr) {
    console.error(`[Engine] Unhandled pipeline error for ${userId}:`, pipelineErr.message);
  }
}




// === Auth Routes (extracted to api/routes/auth-routes.js) ===
const authRoutes = require('./api/routes/auth-routes');
app.use('/auth', authRoutes);

const dashboardRoutes = require("./api-routes");
app.use("/api/dash", dashboardRoutes);
// === API v1 (clean split — headless/FaaS interface) ===
const apiV1 = require("./api/router");
app.use("/api/v1", apiV1);

// === Admin curriculum + quiz editor routes (self-contained auth + CORS) ===
const adminCurriculumRoutes = require("./routes/admin-curriculum");
app.use("/api/admin", adminCurriculumRoutes);

// === CORS for webapp (must be before auth middleware for preflight) ===
app.use('/api', (req, res, next) => {
  // Prevent browser caching of API responses — forces fresh data on every request
  res.header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.header('Pragma', 'no-cache');
  res.header('Expires', '0');
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// === Protect /api/* routes with auth middleware ===
app.use('/api', (req, res, next) => {
  // Allow specific endpoints that use their own auth
  if (req.path === '/wg-pull' && req.query.secret === process.env.WG_SYNC_SECRET) {
    req.userPhone = 'system';
    return next();
  }
  return authMiddleware(req, res, next);
});

// === Workout CSV Import ===
// === Workout Flow Mode ===
const workoutFlowRoutes = require("./routes/workout-flow");
app.use("/api/workout/flow", workoutFlowRoutes);

const workoutImportRoutes = require("./routes/workout-import");
app.use("/api/workout/import", workoutImportRoutes);

// === API Routes (authenticated — req.userPhone available) ===

// GET /api/settings — settings for webapp Settings page

// === Extracted API Routes (from inline routes) ===
const settingsRoutes = require('./api/routes/settings-routes');
const profileRoutes = require('./api/routes/profile-routes');
const foodRoutes = require('./api/routes/food-routes');
const workoutRoutes = require('./api/routes/workout-routes');
const statsRoutes = require('./api/routes/stats-routes');
const curriculumRoutes = require('./api/routes/curriculum-routes');
const exportRoutes = require('./api/routes/export-routes');
const miscRoutes = require('./api/routes/misc-routes');

app.use('/api/settings', settingsRoutes);
app.use('/api/profile', profileRoutes);
app.use('/api/food', foodRoutes);
app.use('/api/workouts', workoutRoutes);
app.use('/api', statsRoutes);
app.use('/api/curriculum', curriculumRoutes);
app.use('/api/export', exportRoutes);
app.use('/api', miscRoutes);

// === Start Server ===
const PORT = config.port;

app.listen(PORT, () => {
  console.log(`\n=== Billy Engine v1.0.0 ===`);
  console.log(`Listening on port ${PORT}`);
  console.log(`Health:   http://localhost:${PORT}/health`);
  console.log(`SMS:      POST http://localhost:${PORT}/sms/incoming`);
  console.log(`Telegram: POST http://localhost:${PORT}/telegram/incoming`);
  console.log(`===========================\n`);

  // Start Telegram polling — Billy bot listens for messages and runs them
  // through the same processMessage pipeline as SMS
  if (process.env.DISABLE_TELEGRAM_BOT === 'true') {
    console.log('[Telegram] Bot polling DISABLED via DISABLE_TELEGRAM_BOT env var');
  } else {
  telegramChannel.startPolling(async (msg) => {
    try {
      const pollUserId = String(msg?.from?.id || msg?.chat?.id || 'unknown_poll');
      await enqueueMessage(pollUserId, () => processMessage(telegramChannel, { body: msg }, true));
    } catch (err) {
      console.error('[Telegram] Error in polling handler:', err);
    }
  });
  } // end DISABLE_TELEGRAM_BOT check

  // Start the per-user scheduler
  scheduler.start(
    async (to, text) => {
      const { sendSMS } = require('./services/twilio');
      return sendSMS(to, text);
    },
    async (chatId, text) => {
      return telegramChannel.sendMessage(chatId, text);
    },
    async (chatId, text, keyboard) => {
      return telegramChannel.sendMessageWithKeyboard(chatId, text, keyboard);
    },
    async (chatId, text, replyKeyboard) => {
      return telegramChannel.sendMessageWithReplyKeyboard(chatId, text, replyKeyboard);
    }
  );

  // REMOVED (2026-05-18): nudge-scheduler absorbed into unified scheduler.js
  // nudgeScheduler.start() no longer called — all events dispatched from scheduler.js tick()
});

module.exports = app;
