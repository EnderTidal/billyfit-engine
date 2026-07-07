#!/usr/bin/env node
// tests/vibe-test.js — Billy Vibe Test v2
// Sends plain text messages (including callback_data values) through the webhook.
// Grades each persona on 5 criteria: Human Feel, Context Awareness, Diagnose vs Prescribe, Personality, Comeback Factor.

const { Client } = require('pg');

const WEBHOOK_URL = process.env.ENGINE_URL ? process.env.ENGINE_URL + '/telegram/incoming' : 'http://localhost:8881/telegram/incoming';
const DB_URL = process.env.PG_URL;

const WAIT_MS = 5000;
const LONG_WAIT_MS = 7000;

let db;

// ─── Personas ──────────────────────────────────────────────────────────────

const PERSONAS = [
  {
    id: '8000001',
    name: 'Matt',
    description: 'Intermediate gym-goer, wants to lose weight',
    messages: [
      { text: '/start', label: 'start' },
      { text: 'Matt', label: 'name' },
      { text: 'goal_lose_weight', label: 'goal' },
      { text: 'wake_06:00', label: 'wake' },
      { text: 'bed_22:00', label: 'bed' },
      { text: 'level_full', label: 'level' },
      { text: 'Just had a protein shake and two eggs for breakfast', label: 'food_log' },
      { text: '2,2,1,1,0,0', label: 'checkin' },
      { text: 'I keep skipping meditation. Any tips?', label: 'coaching_question' },
    ],
  },
  {
    id: '8000002',
    name: 'Cody',
    description: 'Casual/lazy exerciser, feels bad about diet',
    messages: [
      { text: '/start', label: 'start' },
      { text: 'Cody', label: 'name' },
      { text: 'goal_feel_better', label: 'goal' },
      { text: 'wake_08:00', label: 'wake' },
      { text: 'bed_23:00', label: 'bed' },
      { text: 'level_light', label: 'level' },
      { text: 'I had mcdonalds for lunch lol', label: 'mcdonalds' },
      { text: '1,0,0,0,0,0', label: 'bad_checkin' },
      { text: 'Is walking enough exercise?', label: 'walking_question' },
    ],
  },
  {
    id: '8000003',
    name: 'Megan',
    description: 'Overwhelmed mom, exhausted, needs empathy',
    messages: [
      { text: '/start', label: 'start' },
      { text: 'Megan', label: 'name' },
      { text: 'goal_feel_better', label: 'goal' },
      { text: 'wake_07:00', label: 'wake' },
      { text: 'bed_22:30', label: 'bed' },
      { text: 'level_medium', label: 'level' },
      { text: "I'm so tired I can't even think about working out", label: 'tired_msg' },
      { text: '0,1,0,0,0,0', label: 'rough_checkin' },
    ],
  },
  {
    id: '8000004',
    name: 'David',
    description: 'Advanced fitness nerd, wants to be challenged',
    messages: [
      { text: '/start', label: 'start' },
      { text: 'David', label: 'name' },
      { text: 'goal_all', label: 'goal' },
      { text: 'wake_05:00', label: 'wake' },
      { text: 'bed_21:00', label: 'bed' },
      { text: 'level_full', label: 'level' },
      { text: "I'm doing a PPL split, currently on a cut at 2200 cal, 200g protein. Thoughts?", label: 'ppl_question' },
      { text: '2,2,2,1,1,1', label: 'strong_checkin' },
    ],
  },
  {
    id: '8000005',
    name: 'Steve',
    description: 'Skeptic, does not trust AI coaches',
    messages: [
      { text: '/start', label: 'start' },
      { text: 'Steve', label: 'name' },
      { text: 'goal_feel_better', label: 'goal' },
      { text: 'wake_09:00', label: 'wake' },
      { text: 'bed_23:00', label: 'bed' },
      { text: 'level_light', label: 'level' },
      { text: 'So what can you actually do that a free app can\'t?', label: 'what_can_you_do' },
      { text: 'Why should I trust a goat with my health?', label: 'trust_challenge' },
    ],
  },
];

// ─── Helpers ───────────────────────────────────────────────────────────────

async function connectDB() {
  db = new Client({ connectionString: DB_URL });
  await db.connect();
}

async function sendMessage(text, userId) {
  const body = {
    message: {
      message_id: Date.now(),
      from: { id: parseInt(userId), first_name: 'TestUser', username: `vibe_${userId}`, is_bot: false },
      chat: { id: parseInt(userId), type: 'private' },
      date: Math.floor(Date.now() / 1000),
      text: text,
    },
  };
  const res = await fetch(WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.status;
}

async function wait(ms = WAIT_MS) {
  return new Promise((r) => setTimeout(r, ms));
}

async function getResponsesSince(since, userId) {
  const result = await db.query(
    'SELECT billy_response, created_at FROM response_log WHERE user_id = $1 AND created_at >= $2 ORDER BY created_at ASC',
    [userId, since]
  );
  return result.rows;
}

async function getUser(userId) {
  const result = await db.query('SELECT * FROM coach_users WHERE telegram_id::text = $1', [userId]);
  return result.rows[0] || null;
}

async function cleanup(userIds) {
  for (const uid of userIds) {
    const tables = [
      { table: 'response_log', col: 'user_id' },
      { table: 'coach_checkins', col: 'telegram_id', cast: '::text' },
      { table: 'food_log', col: 'user_id' },
      { table: 'daily_metrics', col: 'user_id' },
      { table: 'coach_users', col: 'telegram_id', cast: '::text' },
    ];
    for (const { table, col, cast } of tables) {
      try {
        await db.query(`DELETE FROM ${table} WHERE ${col}${cast || ''} = $1`, [uid]);
      } catch (e) { /* skip */ }
    }
  }
}

// ─── Run Single Persona ────────────────────────────────────────────────────

async function runPersona(persona) {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`PERSONA: ${persona.name} (ID: ${persona.id}) — ${persona.description}`);
  console.log('='.repeat(60));

  const transcript = [];

  for (const msg of persona.messages) {
    const before = new Date().toISOString();
    console.log(`  -> Sending [${msg.label}]: "${msg.text}"`);
    const status = await sendMessage(msg.text, persona.id);

    if (status !== 200) {
      console.log(`     !! HTTP ${status}`);
      transcript.push({ label: msg.label, sent: msg.text, responses: [], error: `HTTP ${status}` });
      await wait();
      continue;
    }

    // Wait for processing
    const waitTime = ['food_log', 'mcdonalds', 'ppl_question', 'coaching_question', 'walking_question', 'what_can_you_do', 'trust_challenge', 'checkin', 'bad_checkin', 'rough_checkin', 'strong_checkin', 'tired_msg'].includes(msg.label) ? LONG_WAIT_MS : WAIT_MS;
    await wait(waitTime);

    const responses = await getResponsesSince(before, persona.id);
    const texts = responses.map((r) => r.billy_response).filter(Boolean);

    if (texts.length === 0) {
      console.log('     <- (no response)');
    } else {
      for (const t of texts) {
        const preview = t.length > 120 ? t.substring(0, 120) + '...' : t;
        console.log(`     <- ${preview}`);
      }
    }

    transcript.push({ label: msg.label, sent: msg.text, responses: texts });
  }

  // Check final DB state
  const user = await getUser(persona.id);
  const dbState = user ? {
    first_name: user.first_name,
    goal_type: user.goal_type,
    wake_time: user.wake_time,
    bed_time: user.bed_time,
    interactivity_level: user.interactivity_level,
    onboarding_step: user.onboarding_step,
    has_checked_in: user.has_checked_in,
    has_logged_food: user.has_logged_food,
  } : null;

  console.log(`  DB State: ${JSON.stringify(dbState, null, 2)}`);

  return { persona, transcript, dbState };
}

// ─── Main ──────────────────────────────────────────────────────────────────

async function run() {
  console.log('Billy Vibe Test v2');
  console.log('==================');
  console.log(`Webhook: ${WEBHOOK_URL}`);
  console.log(`Time:    ${new Date().toISOString()}`);
  console.log('');

  await connectDB();
  console.log('[setup] DB connected');

  // Check health
  try {
    const h = await fetch((process.env.ENGINE_URL || 'http://localhost:8881') + '/health');
    const hj = await h.json();
    console.log(`[setup] Billy engine: ${hj.status} (uptime: ${Math.round(hj.uptime)}s)`);
  } catch (e) {
    console.error(`[FATAL] Billy engine unreachable: ${e.message}`);
    await db.end();
    process.exit(1);
  }

  const userIds = PERSONAS.map((p) => p.id);

  // Pre-cleanup
  console.log('[setup] Cleaning test users...');
  await cleanup(userIds);
  console.log('[setup] Clean. Starting vibe test.\n');

  const results = [];
  for (const persona of PERSONAS) {
    const result = await runPersona(persona);
    results.push(result);
  }

  // Post-cleanup
  console.log('\n[teardown] Cleaning test users...');
  await cleanup(userIds);
  await db.end();

  // Output JSON for report generation
  const outputPath = '/tmp/vibe-test-results.json';
  const fs = require('fs');
  fs.writeFileSync(outputPath, JSON.stringify(results, null, 2));
  console.log(`\n[done] Results saved to ${outputPath}`);
  console.log('Total personas tested: ' + results.length);
}

run().catch((e) => {
  console.error(`[FATAL] ${e.message}`);
  console.error(e.stack);
  process.exit(1);
});
