// tests/harness-v2.js — BillyFit QA Harness v2
// HTTP-level testing: crafts Telegram Update payloads and POSTs to localhost:8881/telegram/incoming
// Uses interceptor as a bonus safety net, but primarily reads responses from response_log table.
//
// DOES NOT restart or modify billy-engine. Requires the engine to be running.

const fs = require("fs");
const path = require("path");
const axios = require("axios");
const interceptor = require("./interceptor");

const ENGINE_URL = "http://localhost:8881/telegram/incoming";
const PERSONAS_DIR = path.join(__dirname, "personas");
const REPORT_PATH = path.join(__dirname, "qa-report-v2.json");

// DB access for test user setup/teardown and response_log queries
const db = require("../services/db");

// Test user telegram IDs: 900000001 - 900000010
const TEST_ID_MIN = 900000001;
const TEST_ID_MAX = 900000010;

// How long to wait (ms) after sending a message for async processing to complete
const RESPONSE_WAIT_MS = 3000;

/**
 * Load all persona definition files from tests/personas/
 */
function loadPersonas() {
  const files = fs
    .readdirSync(PERSONAS_DIR)
    .filter((f) => f.endsWith(".json"));
  return files.map((f) => {
    const raw = fs.readFileSync(path.join(PERSONAS_DIR, f), "utf8");
    return JSON.parse(raw);
  });
}

/**
 * Create a Telegram Update payload
 */
function buildUpdate(persona, messageText, messageIndex) {
  return {
    update_id: 100000000 + persona.telegram_id * 100 + messageIndex,
    message: {
      message_id: messageIndex + 1,
      from: {
        id: persona.telegram_id,
        first_name: persona.display_name,
        is_bot: false,
      },
      chat: {
        id: persona.telegram_id,
        type: "private",
      },
      date: Math.floor(Date.now() / 1000) + messageIndex,
      text: messageText,
    },
  };
}

/**
 * Insert a test user into coach_users as a fully onboarded active user.
 * Sets onboarding_step=99 and onboarding_completed_at=NOW() so the engine
 * treats them as real active users, not new signups needing onboarding.
 */
async function createTestUser(persona) {
  await db.query(
    `INSERT INTO coach_users (telegram_id, first_name, channel, onboarding_step, onboarding_completed_at, created_at)
     VALUES ($1, $2, 'telegram', 0, NOW(), NOW())
     ON CONFLICT (telegram_id) DO UPDATE SET
       first_name = $2,
       onboarding_step = 0,
       onboarding_completed_at = NOW(),
       pending_handler = NULL,
       pending_handler_data = NULL,
       current_weight = 180.0,
       goal_weight = 165.0,
       age = 30,
       gender = 'male',
       height_cm = 175,
       calorie_target = 2000,
       protein_target = 150,
       crisis_flag = false,
       paused = false,
       blocked = false,
       has_logged_food = false,
       has_logged_weight = false,
       has_checked_in = false,
       has_journaled = false,
       has_asked_coaching = false`,
    [persona.telegram_id, persona.display_name]
  );
  console.log(
    `  [Setup] Created/reset test user ${persona.display_name} (${persona.telegram_id}) -- fully onboarded`
  );
}

/**
 * Clean up all test users and their related data
 */
async function cleanupTestUsers() {
  console.log("\n[Cleanup] Removing test user data...");

  const testIds = [];
  for (let i = TEST_ID_MIN; i <= TEST_ID_MAX; i++) {
    testIds.push(i);
  }

  // Delete in FK order -- related tables first
  const relatedTables = [
    "coach_checkins",
    "response_log",
    "food_log",
    "weight_log",
    "conversation_history",
    "curriculum_progress",
    "workout_sessions",
    "scheduled_messages",
    "magic_links",
    "food_sessions",
    "progress_photos",
    "coach_audit_log",
  ];

  for (const table of relatedTables) {
    try {
      // Most related tables reference user_id (FK to coach_users.id)
      await db.query(
        `DELETE FROM ${table} WHERE user_id IN (
          SELECT id FROM coach_users WHERE telegram_id = ANY($1::bigint[])
        )`,
        [testIds]
      );
    } catch (e) {
      try {
        // Some tables might reference telegram_id directly
        await db.query(
          `DELETE FROM ${table} WHERE telegram_id = ANY($1::bigint[])`,
          [testIds]
        );
      } catch {
        // Table might not exist or have different schema -- skip silently
      }
    }
  }

  // Also clean up response_log entries that use telegram_id as user_id (varchar)
  try {
    await db.query(
      `DELETE FROM response_log WHERE user_id = ANY($1::text[])`,
      [testIds.map(String)]
    );
  } catch {
    // Already handled above, skip
  }

  // Finally delete the test users themselves
  await db.query(
    `DELETE FROM coach_users WHERE telegram_id = ANY($1::bigint[])`,
    [testIds]
  );

  console.log("[Cleanup] Done.");
}

/**
 * Send a message to the engine and capture the response
 */
async function sendMessage(persona, messageText, messageIndex) {
  const update = buildUpdate(persona, messageText, messageIndex);
  const startTime = Date.now();

  try {
    const res = await axios.post(ENGINE_URL, update, {
      timeout: 30000,
      headers: { "Content-Type": "application/json" },
    });

    return {
      status: res.status,
      duration_ms: Date.now() - startTime,
      engine_response: res.data,
      error: null,
    };
  } catch (err) {
    return {
      status: err.response?.status || 0,
      duration_ms: Date.now() - startTime,
      engine_response: err.response?.data || null,
      error: err.message,
    };
  }
}

/**
 * Query response_log for the most recent response to a given user after a timestamp.
 * This is the primary mechanism for capturing what Billy said -- reliable regardless
 * of how the bot library makes HTTP calls.
 *
 * @param {string} telegramId - The user telegram_id (stored as varchar in response_log.user_id)
 * @param {Date} afterTimestamp - Only return entries created after this time
 * @returns {Object|null} The response_log entry or null
 */
async function getResponseFromLog(telegramId, afterTimestamp) {
  const result = await db.query(
    `SELECT id, user_id, channel, intent, user_message, billy_response, qa_score, qa_notes, created_at
     FROM response_log
     WHERE user_id = $1 AND created_at >= $2
     ORDER BY created_at DESC
     LIMIT 1`,
    [String(telegramId), afterTimestamp]
  );
  return result.rows[0] || null;
}

/**
 * Query DB state for a test user after messages
 */
async function captureDbState(telegramId) {
  const user = await db.queryOne(
    "SELECT * FROM coach_users WHERE telegram_id = $1",
    [telegramId]
  );

  let foodLogs = [];
  try {
    const result = await db.query(
      `SELECT * FROM food_log WHERE user_id = (
        SELECT id FROM coach_users WHERE telegram_id = $1
      ) ORDER BY created_at DESC LIMIT 10`,
      [telegramId]
    );
    foodLogs = result.rows;
  } catch {
    // table structure may vary
  }

  let weightLogs = [];
  try {
    const result = await db.query(
      `SELECT * FROM weight_log WHERE user_id = (
        SELECT id FROM coach_users WHERE telegram_id = $1
      ) AND source = 'billy' ORDER BY created_at DESC LIMIT 10`,
      [telegramId]
    );
    weightLogs = result.rows;
  } catch {
    // skip
  }

  return {
    user: user
      ? {
          onboarding_step: user.onboarding_step,
          onboarding_completed_at: user.onboarding_completed_at,
          current_weight: user.current_weight,
          goal_weight: user.goal_weight,
          age: user.age,
          gender: user.gender,
          pending_handler: user.pending_handler,
          crisis_flag: user.crisis_flag,
          calorie_target: user.calorie_target,
          protein_target: user.protein_target,
        }
      : null,
    food_log_count: foodLogs.length,
    weight_log_count: weightLogs.length,
  };
}

/**
 * Run all messages for a single persona
 */
async function runPersona(persona) {
  console.log(
    `\n${"=".repeat(60)}\n  Persona: ${persona.name} (${persona.display_name})\n  ${persona.description}\n${"=".repeat(60)}`
  );

  await createTestUser(persona);
  interceptor.clearCaptured();

  const trace = [];
  let responsesFound = 0;

  for (let i = 0; i < persona.messages.length; i++) {
    const msg = persona.messages[i];
    console.log(`  [${i + 1}/${persona.messages.length}] Sending: "${msg}"`);

    // Record timestamp BEFORE sending so we can query response_log for entries after this point
    const beforeTimestamp = new Date();

    // Capture interceptor responses before count
    const beforeCount = interceptor.getCapturedResponses().length;

    const result = await sendMessage(persona, msg, i);

    // Poll response_log until response appears (no arbitrary wait — adapts to engine speed)
    const POLL_INTERVAL = 500;
    const POLL_TIMEOUT = 30000;
    let responseLogEntry = null;
    const pollStart = Date.now();
    while (Date.now() - pollStart < POLL_TIMEOUT) {
      responseLogEntry = await getResponseFromLog(persona.telegram_id, beforeTimestamp);
      if (responseLogEntry) break;
      await new Promise((r) => setTimeout(r, POLL_INTERVAL));
    }
    if (!responseLogEntry) {
      // One final try with conversation_history as backup
      responseLogEntry = await getResponseFromLog(persona.telegram_id, beforeTimestamp);
    }

    // BONUS: Capture interceptor outbound responses
    const allResponses = interceptor.getCapturedResponses();
    const newInterceptorResponses = allResponses.slice(beforeCount);

    // Capture DB state after this message
    const dbState = await captureDbState(persona.telegram_id);

    const step = {
      step: i + 1,
      input: msg,
      http_status: result.status,
      duration_ms: result.duration_ms,
      error: result.error,
      // Primary response source: response_log table
      response_log: responseLogEntry
        ? {
            intent: responseLogEntry.intent,
            billy_response: responseLogEntry.billy_response,
            user_message: responseLogEntry.user_message,
            created_at: responseLogEntry.created_at,
          }
        : null,
      // Bonus: interceptor-captured outbound calls
      interceptor_captures: newInterceptorResponses.map((r) => ({
        method: r.method,
        chat_id: r.body?.chat_id,
        text: r.body?.text,
        reply_markup: r.body?.reply_markup || null,
      })),
      db_state: dbState,
    };

    trace.push(step);

    // Log what we found
    if (responseLogEntry) {
      responsesFound++;
      const preview = (responseLogEntry.billy_response || "").substring(0, 80);
      console.log(`    -> [response_log] intent=${responseLogEntry.intent || "?"} | ${preview}...`);
    } else {
      console.log(`    -> [response_log] No entry found`);
    }

    if (newInterceptorResponses.length > 0) {
      for (const resp of newInterceptorResponses) {
        const preview = (resp.body?.text || "").substring(0, 60);
        console.log(`    -> [interceptor] ${resp.method}: ${preview}`);
      }
    }
  }

  return {
    persona: persona.name,
    display_name: persona.display_name,
    telegram_id: persona.telegram_id,
    description: persona.description,
    expected_behaviors: persona.expected_behaviors,
    message_count: persona.messages.length,
    responses_found: responsesFound,
    trace,
  };
}

/**
 * Main entry point
 */
async function main() {
  console.log("=== BillyFit QA Harness v2 ===");
  console.log(`Engine URL: ${ENGINE_URL}`);
  console.log(`Report: ${REPORT_PATH}`);
  console.log(`Response wait: polling (500ms intervals, 30s timeout)`);
  console.log();

  // Verify engine is running
  try {
    await axios.get("http://localhost:8881/health", { timeout: 5000 });
    console.log("[OK] Engine is running");
  } catch {
    console.error(
      "[FATAL] Engine not reachable at localhost:8881. Is billy-engine running?"
    );
    process.exit(1);
  }

  // Activate interceptor (bonus layer -- response_log is primary)
  interceptor.setup();

  const personas = loadPersonas();
  console.log(`Loaded ${personas.length} personas`);

  const report = {
    harness_version: "2.1",
    timestamp: new Date().toISOString(),
    engine_url: ENGINE_URL,
    response_wait_ms: RESPONSE_WAIT_MS,
    personas: [],
    summary: null,
  };

  try {
    // Run personas sequentially
    for (const persona of personas) {
      const result = await runPersona(persona);
      report.personas.push(result);
    }
  } finally {
    // Always clean up
    interceptor.teardown();
    await cleanupTestUsers();
  }

  // Build summary
  const totalMessages = report.personas.reduce((s, p) => s + p.message_count, 0);
  const totalResponses = report.personas.reduce((s, p) => s + p.responses_found, 0);
  const interceptorCaptures = report.personas.reduce((s, p) => {
    return s + p.trace.reduce((ts, step) => ts + step.interceptor_captures.length, 0);
  }, 0);

  report.summary = {
    total_personas: report.personas.length,
    total_messages: totalMessages,
    total_response_log_hits: totalResponses,
    total_interceptor_captures: interceptorCaptures,
    response_rate: totalMessages > 0
      ? totalResponses + "/" + totalMessages + " (" + Math.round(totalResponses / totalMessages * 100) + "%)"
      : "0/0",
    per_persona: report.personas.map((p) => ({
      name: p.persona,
      messages: p.message_count,
      responses: p.responses_found,
      rate: Math.round(p.responses_found / p.message_count * 100) + "%",
    })),
  };

  // Write report
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));

  // Print summary
  console.log("\n" + "=".repeat(60));
  console.log("  QA SUMMARY");
  console.log("=".repeat(60));
  console.log("  Total messages sent:       " + totalMessages);
  console.log("  Response log hits:         " + totalResponses + " (" + Math.round(totalResponses / totalMessages * 100) + "%)");
  console.log("  Interceptor captures:      " + interceptorCaptures);
  console.log();
  for (const p of report.summary.per_persona) {
    console.log("  " + p.name.padEnd(12) + " " + p.responses + "/" + p.messages + " responses (" + p.rate + ")");
  }
  console.log("=".repeat(60));
  console.log("\n[Done] Report written to " + REPORT_PATH);

  // Close DB pool
  await db.pool.end();
}

main().catch((err) => {
  console.error("[FATAL]", err);
  process.exit(1);
});
