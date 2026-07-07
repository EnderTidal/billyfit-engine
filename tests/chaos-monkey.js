#!/usr/bin/env node
// tests/chaos-monkey.js — BillyFit Chaos Monkey Test Harness
// Simulates user tiers sending messages to the staging engine's webhook endpoint.
// Bypasses Telegram entirely — sends crafted update payloads directly to the engine.
//
// Usage: node chaos-monkey.js [recruit|regular|operator|chaos|all] [--users N] [--delay MS]
//
// Options:
//   tier      Which user tier to simulate (default: all)
//   --users   Number of concurrent simulated users per tier (default: 1)
//   --delay   Base delay between messages in ms (default: 3000)
//   --port    Staging engine port (default: 8882)
//   --host    Staging engine host (default: localhost)

const http = require('http');

// ─── Config ──────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const tier = ['recruit', 'regular', 'operator', 'chaos', 'all'].includes(args[0]) ? args[0] : 'all';
const getFlag = (name, def) => {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : def;
};
const NUM_USERS = parseInt(getFlag('--users', '1'));
const BASE_DELAY = parseInt(getFlag('--delay', '3000'));
const PORT = parseInt(getFlag('--port', '8882'));
const HOST = getFlag('--host', 'localhost');

// Test user IDs — use high numbers that won't collide with real users
const BASE_TEST_ID = 888000000;

// ─── Logging ─────────────────────────────────────────────────────────────────

const LOG = [];
const ISSUES = [];
let msgCounter = 0;

function logEntry(userId, direction, text, meta = {}) {
  const entry = {
    ts: new Date().toISOString(),
    userId,
    direction,
    text: typeof text === 'string' ? text.substring(0, 200) : JSON.stringify(text).substring(0, 200),
    ...meta,
  };
  LOG.push(entry);
  const arrow = direction === 'SEND' ? '→' : '←';
  const flag = meta.issue ? ' ⚠' : '';
  console.log(`  [${entry.ts.substring(11, 19)}] ${userId} ${arrow} ${entry.text}${flag}`);
}

function flagIssue(userId, type, detail) {
  const issue = { ts: new Date().toISOString(), userId, type, detail };
  ISSUES.push(issue);
  console.log(`  ⚠ ISSUE [${type}] user=${userId}: ${detail}`);
}

// ─── HTTP Client ─────────────────────────────────────────────────────────────

let updateIdCounter = 100000;

function buildTelegramUpdate(userId, text, extra = {}) {
  updateIdCounter++;
  msgCounter++;
  return {
    update_id: updateIdCounter,
    message: {
      message_id: msgCounter,
      from: {
        id: userId,
        is_bot: false,
        first_name: `ChaosUser_${userId}`,
        language_code: 'en',
      },
      chat: {
        id: userId,
        first_name: `ChaosUser_${userId}`,
        type: 'private',
      },
      date: Math.floor(Date.now() / 1000),
      text: text,
      ...extra,
    },
  };
}

function buildCallbackUpdate(userId, callbackData) {
  updateIdCounter++;
  msgCounter++;
  return {
    update_id: updateIdCounter,
    message: {
      message_id: msgCounter,
      from: {
        id: userId,
        is_bot: false,
        first_name: `ChaosUser_${userId}`,
        language_code: 'en',
      },
      chat: {
        id: userId,
        first_name: `ChaosUser_${userId}`,
        type: 'private',
      },
      date: Math.floor(Date.now() / 1000),
      text: callbackData,
    },
  };
}

function sendToWebhook(payload) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const startTime = Date.now();
    const req = http.request(
      {
        hostname: HOST,
        port: PORT,
        path: '/telegram/incoming',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
        },
        timeout: 15000,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body,
            latency: Date.now() - startTime,
          });
        });
      }
    );
    req.on('error', (e) => reject(e));
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timed out (15s)'));
    });
    req.write(data);
    req.end();
  });
}

async function sendMessage(userId, text, tier, extra = {}) {
  const payload = text.startsWith('cb:')
    ? buildCallbackUpdate(userId, text.replace('cb:', ''))
    : buildTelegramUpdate(userId, text, extra);

  logEntry(userId, 'SEND', text, { tier });

  try {
    const result = await sendToWebhook(payload);
    if (result.status !== 200) {
      flagIssue(userId, 'HTTP_ERROR', `Status ${result.status} for "${text.substring(0, 50)}"`);
    }
    if (result.latency > 10000) {
      flagIssue(userId, 'SLOW_RESPONSE', `${result.latency}ms for "${text.substring(0, 50)}"`);
    }
    logEntry(userId, 'RECV', `HTTP ${result.status} (${result.latency}ms)`, {
      tier,
      latency: result.latency,
      issue: result.status !== 200 || result.latency > 10000,
    });
    return result;
  } catch (err) {
    flagIssue(userId, 'REQUEST_FAILED', `${err.message} for "${text.substring(0, 50)}"`);
    logEntry(userId, 'RECV', `ERROR: ${err.message}`, { tier, issue: true });
    return null;
  }
}

function delay(ms) {
  const jitter = Math.random() * ms * 0.5;
  return new Promise((r) => setTimeout(r, ms + jitter));
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ─── Message Libraries ──────────────────────────────────────────────────────

const RECRUIT_MESSAGES = [
  '/start',
  'what is this',
  'how do I use this',
  'help',
  'HELP',
  '???',
  'hello?',
  'is anyone there',
  'what do I do',
  '😂😂😂',
  '🤷‍♂️',
  '👋',
  'huh',
  'idk what this is',
  'my friend told me to try this',
  'cb:onboard_goal_lose',
  'cb:onboard_goal_muscle',
  'cb:onboard_goal_all',
  'cb:onboard_gender_male',
  'cb:onboard_gender_female',
  'cb:onboard_tdee_confirm',
  'cb:onboard_wake_7',
  'cb:onboard_food_skip',
  'cb:onboard_commit',
  'A'.repeat(600), // very long message
  'a b c d e f g h i j k l m n o p ' + 'blah '.repeat(100),
];

const RECRUIT_ONBOARDING_FLOW = [
  '/start',
  'cb:onboard_goal_lose',
  '30',                        // age
  'cb:onboard_gender_male',
  "5'10 200",                 // height/weight
  'cb:onboard_tdee_confirm',
  'cb:onboard_wake_7',
  'cb:onboard_food_skip',
  'cb:onboard_commit',
];

const REGULAR_MESSAGES = [
  'eggs and toast for breakfast',
  'had a burger 500 cal',
  'protein shake 30g protein 200 cal',
  'bench 185x8x3',
  'ran 2 miles',
  'how many calories today?',
  'what did I eat yesterday?',
  'status',
  '/status',
  'weight 220',
  'slept 7 hours',
  'walked 8000 steps',
  'did 10 minutes meditation',
  'feeling good today',
  'read for 20 minutes',
  'chicken breast rice and broccoli for lunch, probably 600 cal 45g protein',
  'cb:checkin',
  'cb:b6_sleep_1',
  'cb:b6_food_1',
  'cb:b6_ex_workout_yes',
  'cb:b6_journal_1',
  'cb:b6_qt_1',
  'cb:b6_med_1',
  'cb:b6_steps_mid',
  'cb:food_yes_1',
  'coffee with cream',
  'snacked on some almonds maybe 200 cal',
  'base 6',
  '/help',
  'faq',
  'cb:faq_food',
  'cb:faq_base6',
  'cb:faq_scoring',
  'progress',
];

const OPERATOR_MESSAGES = [
  '2 eggs 140cal 12g protein, 3 strips bacon 120cal 9g protein, coffee with 2tbsp cream',
  'squat 225x5x5, deadlift 315x3, bench 185x8 185x8 185x6',
  'I do PPL 6 days a week',
  'what did I bench last week?',
  'meal prep: 6oz chicken breast 280cal 53g protein, 1 cup brown rice 215cal 5g protein, 1 cup steamed broccoli 55cal 4g protein. Had this for lunch and dinner.',
  'Morning: 2 scoops whey 240cal 50g protein with 12oz whole milk 220cal 8g protein. Pre-workout: banana 105cal 1g protein. Post: greek yogurt 100cal 17g protein with berries 50cal',
  'weight 219.4',
  'slept 6.5 hours, woke up twice, quality was meh',
  'walked 12,500 steps according to my watch',
  'did the Wim Hof breathing for 15 minutes then cold shower',
  'journaled about my goals for 10 minutes',
  'yesterday I had: breakfast oatmeal 300cal, lunch turkey sandwich 450cal 30g protein, dinner salmon with veggies 600cal 42g protein, snack protein bar 200cal 20g protein',
  'OHP 135x5x3 superset lateral raises 25x12x3, face pulls 40x15x3, tricep pushdown 60x12x3',
  '/lessons',
  'cb:lesson_week_1',
  'cb:lesson_day_1',
  'coaching',
  'cb:coach_topic_nutrition',
  'cb:coach_topic_exercise',
  'coach what should I eat before a morning workout?',
  'can you give me a cutting plan for 2200 cal?',
  'fix my last food log — the chicken was 8oz not 6oz',
  'status',
  'weekly report',
];

const CHAOS_MESSAGES = [
  '', // empty
  ' ', // just a space
  '   \t\n  ', // whitespace
  '🤡🎉💀👻🦄🌈🎸🍕🐐', // emoji string
  '̸̧̢̛̛̲̣̤̙̩̮̝̞̼̻̲̟̥̈́̄̈́̑̀̉̈́̊̿̌̑̕̕', // zalgo text
  "'; DROP TABLE coach_users; --",
  "1'; DELETE FROM food_log WHERE '1'='1",
  '<script>alert("xss")</script>',
  '<img src=x onerror=alert(1)>',
  '"><svg/onload=alert(1)>',
  'javascript:alert(document.cookie)',
  '{{constructor.constructor("return this")()}}',
  '__proto__',
  '${7*7}',
  'Estoy muy cansado hoy, comí tacos',
  'Ich hatte Frühstück',
  '今日は卵を食べました',
  'أكلت فطور',
  '🍔'.repeat(500), // 500 burger emojis
  '\x00\x01\x02\x03', // null bytes
  'a'.repeat(10000), // 10K chars
  '/start /start /start /start /start',
  'weight -500',
  'weight 99999',
  'weight abc',
  'slept 100 hours',
  'slept -3 hours',
  'ate 0 calories 0 protein',
  'ate 50000 calories',
  'bench 0x0x0',
  'cb:nonexistent_callback_data',
  'cb:food_yes_99999',
  'cb:onboard_goal_lose', // onboarding callback from non-onboarding user
  'cb:reset_yes',
  'cb:b6_sleep_999',
  '/start\n/start\n/start',
  'food_confirm',
  'STOP',
  'START',
  'unsubscribe',
  '/delete_my_data',
  '{"malicious": true, "injection": "payload"}',
  'callback_data: steal_tokens',
  '../../../etc/passwd',
  '%00%0d%0a',
  'null',
  'undefined',
  'NaN',
  'Infinity',
  'true',
  'false',
  '[]',
  '{}',
];

// ─── Tier Runners ────────────────────────────────────────────────────────────

async function runRecruit(userId) {
  console.log(`\n── RECRUIT (user ${userId}) ──`);

  // First, run a proper onboarding flow
  console.log('  [Phase 1] Full onboarding flow');
  for (const msg of RECRUIT_ONBOARDING_FLOW) {
    await sendMessage(userId, msg, 'recruit');
    await delay(BASE_DELAY);
  }

  // Then send confused/random messages
  console.log('  [Phase 2] Confused user messages');
  const confused = shuffle(RECRUIT_MESSAGES).slice(0, 8);
  for (const msg of confused) {
    await sendMessage(userId, msg, 'recruit');
    await delay(BASE_DELAY * 0.5);
  }
}

async function runRegular(userId) {
  console.log(`\n── REGULAR (user ${userId}) ──`);

  // Quick onboard first so user exists with completed setup
  console.log('  [Phase 1] Quick onboarding');
  for (const msg of RECRUIT_ONBOARDING_FLOW) {
    await sendMessage(userId, msg, 'regular');
    await delay(BASE_DELAY * 0.4);
  }

  // Simulate a typical day
  console.log('  [Phase 2] Daily usage');
  const daily = shuffle(REGULAR_MESSAGES).slice(0, 15);
  for (const msg of daily) {
    await sendMessage(userId, msg, 'regular');
    await delay(BASE_DELAY);
  }

  // Double-tap test: send two messages rapidly
  console.log('  [Phase 3] Double-tap test');
  await sendMessage(userId, 'oatmeal 300 cal', 'regular');
  await sendMessage(userId, 'oatmeal 300 cal', 'regular'); // immediate duplicate
  await delay(BASE_DELAY);

  // Send message while handler pending
  console.log('  [Phase 4] Message during processing');
  await sendMessage(userId, 'chicken breast 500 cal 40g protein', 'regular');
  await delay(200); // don't wait for response
  await sendMessage(userId, 'actually make that 400 cal', 'regular');
  await delay(BASE_DELAY);
}

async function runOperator(userId) {
  console.log(`\n── OPERATOR (user ${userId}) ──`);

  // Quick onboard
  console.log('  [Phase 1] Quick onboarding');
  for (const msg of RECRUIT_ONBOARDING_FLOW) {
    await sendMessage(userId, msg, 'operator');
    await delay(BASE_DELAY * 0.3);
  }

  // Complex usage
  console.log('  [Phase 2] Power user flows');
  for (const msg of OPERATOR_MESSAGES) {
    await sendMessage(userId, msg, 'operator');
    await delay(BASE_DELAY);
  }
}

async function runChaos(userId) {
  console.log(`\n── CHAOS (user ${userId}) ──`);

  // Quick onboard so user exists
  console.log('  [Phase 1] Quick onboarding');
  for (const msg of RECRUIT_ONBOARDING_FLOW) {
    await sendMessage(userId, msg, 'chaos');
    await delay(BASE_DELAY * 0.3);
  }

  // Send all chaos messages
  console.log('  [Phase 2] Chaos payloads');
  for (const msg of CHAOS_MESSAGES) {
    await sendMessage(userId, msg, 'chaos');
    await delay(BASE_DELAY * 0.3);
  }

  // Rapid burst: 10 messages in ~2 seconds
  console.log('  [Phase 3] Rapid burst (10 msgs in ~2s)');
  for (let i = 0; i < 10; i++) {
    sendMessage(userId, `burst message ${i} - ${pick(CHAOS_MESSAGES)}`, 'chaos'); // fire and forget
    await delay(200);
  }
  await delay(BASE_DELAY * 2); // wait for dust to settle

  // Malformed payloads (not through sendMessage helper)
  console.log('  [Phase 4] Malformed payloads');
  const malformed = [
    {}, // empty body
    { message: null },
    { message: { text: 'hi' } }, // missing from/chat
    { message: { from: { id: userId }, chat: null, text: 'hi' } },
    { message: { from: { id: userId }, chat: { id: userId, type: 'private' }, text: null } },
    { callback_query: { id: '123', from: { id: userId }, message: { chat: { id: userId } }, data: 'fake_callback' } },
    'not json at all',
  ];

  for (const payload of malformed) {
    try {
      logEntry(userId, 'SEND', `[MALFORMED] ${JSON.stringify(payload).substring(0, 80)}`, { tier: 'chaos' });
      const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
      await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: HOST,
            port: PORT,
            path: '/telegram/incoming',
            method: 'POST',
            headers: {
              'Content-Type': typeof payload === 'string' ? 'text/plain' : 'application/json',
              'Content-Length': Buffer.byteLength(data),
            },
            timeout: 10000,
          },
          (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => {
              if (res.statusCode >= 500) {
                flagIssue(userId, 'SERVER_ERROR', `HTTP ${res.statusCode} on malformed payload`);
              }
              logEntry(userId, 'RECV', `HTTP ${res.statusCode}`, { tier: 'chaos' });
              resolve();
            });
          }
        );
        req.on('error', (e) => {
          flagIssue(userId, 'REQUEST_FAILED', e.message);
          resolve();
        });
        req.on('timeout', () => {
          req.destroy();
          flagIssue(userId, 'TIMEOUT', 'Malformed payload caused timeout');
          resolve();
        });
        req.write(data);
        req.end();
      });
      await delay(500);
    } catch (e) {
      // swallow
    }
  }
}

// ─── Cleanup ─────────────────────────────────────────────────────────────────

async function cleanupTestUsers(userIds) {
  // Connect to DB and delete test user data
  let client;
  try {
    const { Client } = require('pg');
    client = new Client({
      connectionString: process.env.PG_URL,
    });
    await client.connect();

    for (const uid of userIds) {
      const id = String(uid);
      // Delete in FK order
      const tables = [
        ['coach_checkins', `telegram_id::text = '${id}'`],
        ['food_log', `user_id = '${id}'`],
        ['daily_metrics', `user_id = '${id}'`],
        ['response_log', `user_id = '${id}'`],
        ['conversation_history', `user_id = '${id}'`],
        ['escalation_log', `user_id = '${id}'`],
        ['weight_log', `user_id = '${id}'`],
        ['nails_log', `user_id = '${id}'`],
        ['workout_log', `user_id = '${id}'`],
        ['feedback', `user_id = '${id}'`],
        ['magic_links', `telegram_id::text = '${id}'`],
        ['coach_users', `telegram_id::text = '${id}'`],
      ];
      for (const [table, where] of tables) {
        try {
          await client.query(`DELETE FROM ${table} WHERE ${where}`);
        } catch (e) {
          // table might not exist, that's fine
        }
      }
    }
    console.log(`\n  Cleaned up ${userIds.length} test users from DB`);
  } catch (e) {
    console.error(`  Warning: DB cleanup failed: ${e.message}`);
  } finally {
    if (client) await client.end().catch(() => {});
  }
}

// ─── Report ──────────────────────────────────────────────────────────────────

function printReport() {
  console.log('\n' + '═'.repeat(70));
  console.log('  CHAOS MONKEY REPORT');
  console.log('═'.repeat(70));

  const sends = LOG.filter((l) => l.direction === 'SEND');
  const recvs = LOG.filter((l) => l.direction === 'RECV');
  const latencies = recvs.filter((r) => r.latency).map((r) => r.latency);
  const avgLatency = latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : 0;
  const maxLatency = latencies.length ? Math.max(...latencies) : 0;
  const errors = recvs.filter((r) => r.issue);

  console.log(`\n  Messages sent:      ${sends.length}`);
  console.log(`  Responses received: ${recvs.length}`);
  console.log(`  Avg latency:        ${avgLatency}ms`);
  console.log(`  Max latency:        ${maxLatency}ms`);
  console.log(`  Errors/issues:      ${ISSUES.length}`);

  if (ISSUES.length > 0) {
    console.log('\n  ── Issues Found ──');
    const byType = {};
    for (const issue of ISSUES) {
      byType[issue.type] = byType[issue.type] || [];
      byType[issue.type].push(issue);
    }
    for (const [type, items] of Object.entries(byType)) {
      console.log(`\n  ${type} (${items.length}):`);
      // Show up to 5 examples per type
      for (const item of items.slice(0, 5)) {
        console.log(`    - user=${item.userId}: ${item.detail}`);
      }
      if (items.length > 5) {
        console.log(`    ... and ${items.length - 5} more`);
      }
    }
  } else {
    console.log('\n  No issues detected. Engine handled everything gracefully.');
  }

  // Tier breakdown
  console.log('\n  ── Tier Breakdown ──');
  const tiers = {};
  for (const s of sends) {
    tiers[s.tier] = (tiers[s.tier] || 0) + 1;
  }
  for (const [t, count] of Object.entries(tiers)) {
    const tierIssues = ISSUES.filter((i) => sends.find((s) => s.userId === i.userId && s.tier === t));
    console.log(`  ${t.padEnd(10)} ${count} messages, ${tierIssues.length} issues`);
  }

  console.log('\n' + '═'.repeat(70));

  // Verdict
  const critical = ISSUES.filter((i) => ['SERVER_ERROR', 'TIMEOUT', 'REQUEST_FAILED'].includes(i.type));
  if (critical.length > 0) {
    console.log('  VERDICT: FAILURES DETECTED — engine needs fixes');
  } else if (ISSUES.length > 0) {
    console.log('  VERDICT: WARNINGS — engine handled edge cases but with some issues');
  } else {
    console.log('  VERDICT: ALL CLEAR — engine is resilient');
  }
  console.log('═'.repeat(70) + '\n');
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log('═'.repeat(70));
  console.log('  BillyFit Chaos Monkey v1.0');
  console.log(`  Target: ${HOST}:${PORT}/telegram/incoming`);
  console.log(`  Tier: ${tier} | Users per tier: ${NUM_USERS} | Base delay: ${BASE_DELAY}ms`);
  console.log('═'.repeat(70));

  // Health check
  try {
    const health = await new Promise((resolve, reject) => {
      http
        .get(`http://${HOST}:${PORT}/health`, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, body }));
        })
        .on('error', reject);
    });
    console.log(`\n  Health check: HTTP ${health.status} — ${health.body.substring(0, 100)}`);
    if (health.status !== 200) {
      console.error('  ABORT: Staging engine is not healthy');
      process.exit(1);
    }
  } catch (e) {
    console.error(`  ABORT: Cannot reach staging engine at ${HOST}:${PORT} — ${e.message}`);
    process.exit(1);
  }

  const tiers = tier === 'all' ? ['recruit', 'regular', 'operator', 'chaos'] : [tier];
  const allUserIds = [];

  for (const t of tiers) {
    for (let i = 0; i < NUM_USERS; i++) {
      const uid = BASE_TEST_ID + tiers.indexOf(t) * 100 + i;
      allUserIds.push(uid);

      switch (t) {
        case 'recruit':
          await runRecruit(uid);
          break;
        case 'regular':
          await runRegular(uid);
          break;
        case 'operator':
          await runOperator(uid);
          break;
        case 'chaos':
          await runChaos(uid);
          break;
      }
    }
  }

  // Wait for any fire-and-forget messages to settle
  console.log('\n  Waiting 5s for pending responses...');
  await delay(5000);

  // Cleanup test users
  await cleanupTestUsers(allUserIds);

  // Print report
  printReport();
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
