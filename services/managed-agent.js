// LAST MODIFIED: 2026-05-10 — Anthropic managed agent SSE streaming, custom tool loop, 30s timeout
// services/managed-agent.js — Managed Agents integration for BillyFit coaching
// Phase 2: SSE streaming + custom tools
// Uses Anthropic's Managed Agents API (beta: managed-agents-2026-04-01)
// Creates per-user memory stores for persistent coaching context
// Falls back gracefully if the API is unavailable

const fetch = require('node-fetch');
const config = require('../config');
const db = require('./db');
const { executeTool, TOOL_DEFINITIONS } = require('./coaching-tools');
const { getSettingsDescription } = require('./settings-manifest');

const API_BASE = 'https://api.anthropic.com/v1';
const BETA_HEADER = 'managed-agents-2026-04-01';

// Cache agent/environment IDs in memory (created once, reused)
let cachedAgentId = null;
let cachedAgentVersion = null;
let cachedEnvironmentId = null;

// Cache memory store IDs per user (telegram_id -> memstore_id)
const userMemoryStores = new Map();

// Cache active sessions per user (telegram_id -> {sessionId, createdAt})
const userSessions = new Map();
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes

// --- HTTP helpers ---

function apiHeaders(accept) {
  return {
    'x-api-key': config.anthropic.apiKey,
    'anthropic-version': '2023-06-01',
    'anthropic-beta': BETA_HEADER,
    'content-type': 'application/json',
    ...(accept ? { accept: accept } : {}),
  };
}

async function apiPost(path, body) {
  const res = await fetch(API_BASE + path, {
    method: 'POST',
    headers: apiHeaders(),
    body: JSON.stringify(body),
    timeout: 30000,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error('API ' + path + ' failed (' + res.status + '): ' + text);
  }
  return res.json();
}

async function apiGet(path) {
  const res = await fetch(API_BASE + path, {
    method: 'GET',
    headers: apiHeaders(),
    timeout: 30000,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error('API ' + path + ' failed (' + res.status + '): ' + text);
  }
  return res.json();
}

async function apiDelete(path) {
  const res = await fetch(API_BASE + path, {
    method: 'DELETE',
    headers: apiHeaders(),
    timeout: 10000,
  });
  return res;
}

// --- Billy system prompt (imported dynamically to avoid circular deps) ---

function getBillySystemPrompt() {
  const { BILLY_COACHING_SYSTEM } = require('../handlers/coaching-v2');
  return BILLY_COACHING_SYSTEM;
}

// --- Custom Tool Definitions for Managed Agent ---

function getCustomToolDefinitions() {
  // Convert TOOL_DEFINITIONS from Messages API format to Managed Agent custom tool format
  return TOOL_DEFINITIONS.map(function(tool) {
    return {
      type: 'custom',
      name: tool.name,
      description: tool.description,
      input_schema: tool.input_schema,
    };
  });
}

// --- Agent & Environment Setup (one-time) ---

async function ensureAgent() {
  if (cachedAgentId) return { id: cachedAgentId, version: cachedAgentVersion };

  // Check if we already have an agent stored in the DB
  try {
    const stored = await db.queryOne(
      "SELECT value FROM billyfit_config WHERE key = 'managed_agent_id'"
    );
    if (stored && stored.value) {
      const parsed = JSON.parse(stored.value);
      try {
        const agent = await apiGet('/agents/' + parsed.id);
        cachedAgentId = agent.id;
        cachedAgentVersion = agent.version;
        console.log('[ManagedAgent] Loaded existing agent: ' + cachedAgentId + ' v' + cachedAgentVersion);

        // Update the agent with custom tools if it was created without them (Phase 1 upgrade)
        try {
          await updateAgentWithCustomTools(cachedAgentId);
        } catch (e) {
          console.warn('[ManagedAgent] Could not update agent with custom tools:', e.message);
        }

        return { id: cachedAgentId, version: cachedAgentVersion };
      } catch (e) {
        console.log('[ManagedAgent] Stored agent not found, creating new one');
      }
    }
  } catch (e) {
    // Table might not exist yet
  }

  // Create a new agent with custom tools
  const systemPrompt = getBillySystemPrompt() +
    '\n\n=== MANAGED AGENT CONTEXT ===\n' +
    'You are running as a Managed Agent with custom tools. You have direct access to the BillyFit database\n' +
    'through your tools. Use them actively to pull user data before coaching.\n\n' +
    'Available custom tools:\n' +
    '- read_user_profile: Get user profile, goals, targets, streak\n' +
    '- query_food_log: Get food intake history (daily totals)\n' +
    '- search_conversation_memory: Semantic search past conversations & knowledge\n' +
    '- check_base6_status: Get Base 6 scores (Sleep, Food, Exercise, Journal, Religious Meditation, Mindfulness)\n' +
    '- get_next_lesson: Get next curriculum lesson\n' +
    '- advance_curriculum: Mark current lesson complete\n' +
    '- cascade_diagnostic: Run cascade analysis on Base 6 pillars\n' +
    '- get_guarantee_status: Check 10-in-6 guarantee compliance\n' +
    '- read_today: LIVE data — today\'s calories, protein, weight, sleep, targets (ALWAYS call first!)\n' +
    '- read_trends: CACHED nightly trends — 7-day averages, weight trajectory (use for patterns only)\n' +
    '- mutate_db: Update user settings, log food, log weight (preview first with confirmed=false)\n\n' +
    '=== SETTINGS CHANGES ===\n' +
    'Users can change their settings by asking naturally (e.g. "change my breakfast nudge to 10am").\n' +
    'Configurable fields: calorie_target, protein_target, cal_schedule, protein_schedule, goal_weight, step_goal, goal_type, wake_time, bed_time, week_start_day, nudge_enabled, breakfast_nudge_time, lunch_nudge_time, dinner_nudge_time, first_name, email, exercise_coaching_mode.\n' +
    'Use mutate_db to update these. Validate before confirming.\n\n' +
    'IMPORTANT: Call read_user_profile and read_today FIRST in every conversation.\n' +
    'You have two data tools: read_today (LIVE, always current) and read_trends (cached nightly, may be stale). ALWAYS call read_today first. Only use read_trends for weekly/monthly pattern analysis. If they contradict, trust read_today.\n' +
    'Then use cascade_diagnostic to identify coaching priorities.\n\n' +
    'Your memory store at /mnt/memory/ persists across sessions. Use it to remember:\n' +
    '- Important things the user told you (injuries, preferences, life events)\n' +
    '- Coaching patterns that worked or did not work\n' +
    '- Notes about their personality and communication style\n' +
    'Keep memories concise and organized by topic.';

  const customTools = getCustomToolDefinitions();
  const allTools = [
    { type: 'agent_toolset_20260401', default_config: { enabled: true } },
  ].concat(customTools);

  const newAgent = await apiPost('/agents', {
    name: 'Billy - BillyFit Coach v2',
    model: 'claude-sonnet-4-6',
    system: systemPrompt,
    tools: allTools,
  });

  cachedAgentId = newAgent.id;
  cachedAgentVersion = newAgent.version;
  console.log('[ManagedAgent] Created agent with custom tools: ' + cachedAgentId + ' v' + cachedAgentVersion);

  // Persist for reuse across restarts
  await ensureConfigTable();
  try {
    await db.query(
      "INSERT INTO billyfit_config (key, value) VALUES ('managed_agent_id', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
      [JSON.stringify({ id: cachedAgentId, version: cachedAgentVersion })]
    );
  } catch (e) {
    console.warn('[ManagedAgent] Could not persist agent ID:', e.message);
  }

  return { id: cachedAgentId, version: cachedAgentVersion };
}

async function updateAgentWithCustomTools(agentId) {
  const customTools = getCustomToolDefinitions();
  const allTools = [
    { type: 'agent_toolset_20260401', default_config: { enabled: true } },
  ].concat(customTools);

  const res = await fetch(API_BASE + '/agents/' + agentId, {
    method: 'PATCH',
    headers: apiHeaders(),
    body: JSON.stringify({ tools: allTools }),
    timeout: 15000,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error('Agent update failed (' + res.status + '): ' + text);
  }

  const updated = await res.json();
  cachedAgentVersion = updated.version;
  console.log('[ManagedAgent] Updated agent with custom tools, v' + cachedAgentVersion);

  // Update persisted version
  try {
    await db.query(
      "INSERT INTO billyfit_config (key, value) VALUES ('managed_agent_id', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
      [JSON.stringify({ id: cachedAgentId, version: cachedAgentVersion })]
    );
  } catch (e) { /* non-critical */ }
}

async function ensureEnvironment() {
  if (cachedEnvironmentId) return cachedEnvironmentId;

  // Check stored
  try {
    const stored = await db.queryOne(
      "SELECT value FROM billyfit_config WHERE key = 'managed_env_id'"
    );
    if (stored && stored.value) {
      try {
        await apiGet('/environments/' + stored.value);
        cachedEnvironmentId = stored.value;
        console.log('[ManagedAgent] Loaded existing environment: ' + cachedEnvironmentId);
        return cachedEnvironmentId;
      } catch (e) {
        console.log('[ManagedAgent] Stored environment not found, creating new one');
      }
    }
  } catch (e) { /* fine */ }

  const env = await apiPost('/environments', {
    name: 'billyfit-coaching',
    config: {
      type: 'cloud',
      networking: { type: 'unrestricted' },
    },
  });

  cachedEnvironmentId = env.id;
  console.log('[ManagedAgent] Created environment: ' + cachedEnvironmentId);

  await ensureConfigTable();
  try {
    await db.query(
      "INSERT INTO billyfit_config (key, value) VALUES ('managed_env_id', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
      [cachedEnvironmentId]
    );
  } catch (e) {
    console.warn('[ManagedAgent] Could not persist env ID:', e.message);
  }

  return cachedEnvironmentId;
}

// --- Config table helper ---

async function ensureConfigTable() {
  try {
    await db.query('CREATE TABLE IF NOT EXISTS billyfit_config (key TEXT PRIMARY KEY, value TEXT)');
  } catch (e) {
    // Already exists or permissions issue, move on
  }
}

// --- Per-User Memory Store ---

async function ensureUserMemoryStore(userId, userName) {
  if (userMemoryStores.has(userId)) return userMemoryStores.get(userId);

  // Check stored
  try {
    const stored = await db.queryOne(
      'SELECT value FROM billyfit_config WHERE key = $1',
      ['memstore_' + userId]
    );
    if (stored && stored.value) {
      try {
        await apiGet('/memory_stores/' + stored.value);
        userMemoryStores.set(userId, stored.value);
        console.log('[ManagedAgent] Loaded memory store for ' + userId + ': ' + stored.value);
        return stored.value;
      } catch (e) {
        console.log('[ManagedAgent] Stored memory store for ' + userId + ' not found, creating new one');
      }
    }
  } catch (e) { /* fine */ }

  // Create new memory store for this user
  const store = await apiPost('/memory_stores', {
    name: 'BillyFit User ' + (userName || userId),
    description: 'Coaching memory for BillyFit user ' + (userName || userId) + '. Contains personal notes, preferences, coaching history, and observations about this user.',
  });

  const storeId = store.id;
  userMemoryStores.set(userId, storeId);
  console.log('[ManagedAgent] Created memory store for ' + userId + ': ' + storeId);

  // Seed initial memory
  try {
    await apiPost('/memory_stores/' + storeId + '/memories', {
      path: '/user_context.md',
      content: '# User: ' + (userName || 'Unknown') + '\n' +
        '- User ID: ' + userId + '\n' +
        '- Coach: Billy (BillyFit)\n' +
        '- System: Base 6 (Sleep, Food, Exercise, Journal, Religious Meditation, Mindfulness)\n' +
        '- Notes: New user. Observe and learn their patterns.',
    });
  } catch (e) {
    console.warn('[ManagedAgent] Could not seed memory:', e.message);
  }

  // Persist
  await ensureConfigTable();
  try {
    await db.query(
      'INSERT INTO billyfit_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
      ['memstore_' + userId, storeId]
    );
  } catch (e) {
    console.warn('[ManagedAgent] Could not persist memory store ID:', e.message);
  }

  return storeId;
}

// --- SSE Stream Parser ---

/**
 * Parse SSE events from a readable stream (node-fetch body).
 * Yields {type, data} objects for each complete SSE event.
 */
async function* parseSSE(stream) {
  let buffer = '';

  for await (const chunk of stream) {
    buffer += chunk.toString();

    // SSE events are separated by double newlines
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const rawEvent = buffer.substring(0, boundary);
      buffer = buffer.substring(boundary + 2);

      let eventType = null;
      let eventData = '';

      const lines = rawEvent.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.startsWith('event:')) {
          eventType = line.substring(6).trim();
        } else if (line.startsWith('data:')) {
          const d = line.substring(5).trim();
          eventData += (eventData ? '\n' : '') + d;
        }
        // ignore id:, retry:, comments (:)
      }

      if (eventData) {
        try {
          const parsed = JSON.parse(eventData);
          yield { type: eventType || parsed.type, data: parsed };
        } catch (e) {
          // Non-JSON data line, skip
          console.warn('[ManagedAgent] SSE parse error:', e.message, 'raw:', eventData.substring(0, 100));
        }
      }

      boundary = buffer.indexOf('\n\n');
    }
  }
}

// --- SSE Event Stream ---

/**
 * Stream events from a session via SSE.
 * Handles custom tool calls by executing locally and sending results back.
 * Returns collected text response when agent goes idle.
 *
 * @param {string} sessionId
 * @param {string} userId - For tool execution context
 * @param {number} maxWaitMs - Maximum wall-clock time
 * @returns {Promise<string>} - Agent text response
 */
async function streamEvents(sessionId, userId, maxWaitMs) {
  maxWaitMs = maxWaitMs || 45000;
  const deadline = Date.now() + maxWaitMs;
  const textParts = [];
  let done = false;

  while (!done && Date.now() < deadline) {
    let stream = null;

    try {
      // Open SSE connection
      const res = await fetch(API_BASE + '/sessions/' + sessionId + '/events/stream', {
        method: 'GET',
        headers: apiHeaders('text/event-stream'),
        // No timeout — SSE is long-lived. We enforce deadline manually.
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error('SSE stream failed (' + res.status + '): ' + errText.substring(0, 200));
      }

      stream = res.body;
      const toolCalls = [];

      for await (const event of parseSSE(stream)) {
        // Check wall-clock deadline
        if (Date.now() > deadline) {
          console.warn('[ManagedAgent] SSE deadline exceeded, breaking');
          done = true;
          break;
        }

        const evt = event.data;
        const evtType = event.type || evt.type;

        switch (evtType) {
          case 'agent.message':
            // Collect text blocks
            if (evt.content) {
              for (let j = 0; j < evt.content.length; j++) {
                if (evt.content[j].type === 'text' && evt.content[j].text) {
                  textParts.push(evt.content[j].text);
                }
              }
            }
            break;

          case 'agent.custom_tool_use':
            // Agent wants us to execute a custom tool
            console.log('[ManagedAgent] Custom tool call: ' + (evt.tool_name || evt.name) +
              ' input: ' + JSON.stringify(evt.input || {}).substring(0, 200));
            toolCalls.push({
              id: evt.id,
              tool_name: evt.tool_name || evt.name,
              input: evt.input || {},
            });
            break;

          case 'agent.thinking':
            // Debugging only
            break;

          case 'agent.tool_use':
          case 'agent.tool_result':
          case 'agent.mcp_tool_use':
          case 'agent.mcp_tool_result':
            // Built-in tool activity — let it flow
            break;

          case 'session.status_idle':
            // Agent is done or paused for tool results
            if (toolCalls.length > 0) {
              // Execute tools, send results, then re-open stream
              await handleCustomToolCalls(sessionId, userId, toolCalls);
              toolCalls.length = 0;
              break; // Break for-await to re-open stream
            }
            // No pending tool calls — truly done
            done = true;
            break;

          case 'session.status_terminated':
            console.warn('[ManagedAgent] Session terminated');
            done = true;
            break;

          case 'session.error':
            console.error('[ManagedAgent] Session error:', JSON.stringify(evt).substring(0, 200));
            done = true;
            break;

          default:
            // span events, status_running, etc
            break;
        }

        if (done) break;
      }

      // If tool calls collected but inner loop ended without handling
      if (toolCalls.length > 0 && !done) {
        await handleCustomToolCalls(sessionId, userId, toolCalls);
        toolCalls.length = 0;
        // Continue while loop to re-open stream
      }

    } catch (e) {
      console.error('[ManagedAgent] SSE error: ' + e.message.substring(0, 200));
      if (stream && typeof stream.destroy === 'function') {
        stream.destroy();
      }
      // If we have partial text, return it
      if (textParts.length > 0) {
        console.warn('[ManagedAgent] Returning partial response after SSE error');
        break;
      }
      throw e;
    }
  }

  if (textParts.length === 0) {
    throw new Error('No response received from managed agent via SSE within timeout');
  }

  return textParts.join('');
}

/**
 * Execute custom tool calls locally and send results back to the session.
 */
async function handleCustomToolCalls(sessionId, userId, toolCalls) {
  const resultEvents = [];

  for (let i = 0; i < toolCalls.length; i++) {
    const call = toolCalls[i];
    let resultText = '';
    let isError = false;

    try {
      // Inject user_id into tool input if not present
      const input = Object.assign({}, call.input);
      if (!input.user_id) {
        input.user_id = userId;
      }

      console.log('[ManagedAgent] Executing tool: ' + call.tool_name + ' for user ' + userId);
      const result = await executeTool(call.tool_name, input);
      resultText = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      console.log('[ManagedAgent] Tool result (' + call.tool_name + '): ' + resultText.substring(0, 150) + '...');
    } catch (e) {
      console.error('[ManagedAgent] Tool execution error (' + call.tool_name + '):', e.message);
      resultText = JSON.stringify({ error: e.message });
      isError = true;
    }

    resultEvents.push({
      type: 'user.custom_tool_result',
      custom_tool_use_id: call.id,
      content: [{ type: 'text', text: resultText }],
      is_error: isError,
    });
  }

  // Send all tool results back to the session
  await apiPost('/sessions/' + sessionId + '/events', {
    events: resultEvents,
  });

  console.log('[ManagedAgent] Sent ' + resultEvents.length + ' tool result(s) back to session');
}

// --- Main: Send message to Managed Agent ---

/**
 * Send a coaching message through the Managed Agent.
 * Uses SSE streaming + custom tools for real-time, two-way interaction.
 *
 * @param {string} userId - User identifier (telegram_id or phone)
 * @param {string} message - User message
 * @param {Object} userContext - Pre-built context {name, activePillars, contextString}
 * @param {string} sessionAddendum - Optional coaching session addendum
 * @returns {Promise<{response: string, path: string}>}
 */
async function sendToAgent(userId, message, userContext, sessionAddendum) {
  sessionAddendum = sessionAddendum || '';

  // 1. Ensure infrastructure exists
  const results = await Promise.all([
    ensureAgent(),
    ensureEnvironment(),
    ensureUserMemoryStore(userId, userContext.name),
  ]);

  const agent = results[0];
  const environmentId = results[1];
  const memoryStoreId = results[2];

  // 2. Build user message — LEANER since agent has tools to fetch its own data
  // Fetch user settings description for this user
  var settingsDesc = '';
  try { settingsDesc = await getSettingsDescription(userId); } catch (e) { settingsDesc = '(settings unavailable)'; }

  const contextBlock = [
    '=== USER CONTEXT ===',
    'User ID: ' + userId,
    'Name: ' + (userContext.name || 'Unknown'),
    'Active Pillars: ' + (userContext.activePillars || 'sleep,food,exercise').split(',').join(', '),
    userContext.contextString || '',
    sessionAddendum ? ('\n' + sessionAddendum) : '',
    '',
    settingsDesc,
    '',
    '=== USER MESSAGE ===',
    message,
  ].join('\n');

  // 3. Get or create session (reuse within TTL for native conversation continuity)
  var sessionId;
  var sessionReused = false;
  var cached = userSessions.get(userId);

  if (cached && (Date.now() - cached.createdAt) < SESSION_TTL_MS) {
    sessionId = cached.sessionId;
    sessionReused = true;
    console.log('[ManagedAgent] Reusing session ' + sessionId + ' for ' + userId + ' (age ' + Math.round((Date.now() - cached.createdAt) / 1000) + 's)');
  } else {
    if (cached) {
      try { await apiDelete('/sessions/' + cached.sessionId); } catch (e) { /* cleanup */ }
      userSessions.delete(userId);
    }
    var session = await apiPost('/sessions', {
      agent: agent.id,
      environment_id: environmentId,
      resources: [
        {
          type: 'memory_store',
          memory_store_id: memoryStoreId,
          access: 'read_write',
          instructions: 'This is the coaching memory for user ' + (userContext.name || userId) +
            '. Check /mnt/memory/ for past notes about this user before coaching. Update it with important observations after each interaction.',
        },
      ],
    });
    sessionId = session.id;
    userSessions.set(userId, { sessionId: sessionId, createdAt: Date.now() });
    console.log('[ManagedAgent] New session: ' + sessionId + ' for ' + userId);
  }

  // 4. Send user message
  await apiPost('/sessions/' + sessionId + '/events', {
    events: [
      {
        type: 'user.message',
        content: [{ type: 'text', text: contextBlock }],
      },
    ],
  });

  // 5. Stream events (with custom tool handling)
  let responseText;
  try {
    responseText = await streamEvents(sessionId, userId, 45000);
  } catch (sseError) {
    console.error('[ManagedAgent] SSE streaming failed:', sseError.message);
    userSessions.delete(userId);
    try { await apiDelete('/sessions/' + sessionId); } catch (e2) { /* cleanup */ }
    throw sseError;
  }

  // 6. Keep session alive for reuse (deleted on error or TTL expiry)

  return { response: responseText, path: 'managed-agent' };
}

/**
 * Fallback polling — used only if SSE stream fails entirely.
 * Does NOT handle custom tools (agent will not get tool results).
 */
async function pollForResponseFallback(sessionId, maxWaitMs) {
  maxWaitMs = maxWaitMs || 30000;
  const startTime = Date.now();
  const textParts = [];
  const seenEventIds = new Set();
  let done = false;
  let consecutiveErrors = 0;

  while (!done && (Date.now() - startTime) < maxWaitMs) {
    try {
      const eventsResponse = await apiGet('/sessions/' + sessionId + '/events');
      const events = eventsResponse.data || [];
      consecutiveErrors = 0;

      for (let i = 0; i < events.length; i++) {
        const event = events[i];
        if (seenEventIds.has(event.id)) continue;
        seenEventIds.add(event.id);

        if (event.type === 'agent.message') {
          const content = event.content || [];
          for (let j = 0; j < content.length; j++) {
            if (content[j].type === 'text' && content[j].text) {
              textParts.push(content[j].text);
            }
          }
        }

        if (event.type === 'session.status_idle' || event.type === 'session.status_terminated') {
          done = true;
          break;
        }
      }

      if (!done) {
        await new Promise(function(resolve) { setTimeout(resolve, 2000); });
      }
    } catch (e) {
      consecutiveErrors++;
      console.error('[ManagedAgent] Poll fallback error (' + consecutiveErrors + '/3): ' + e.message.substring(0, 100));
      if (consecutiveErrors >= 3) {
        throw new Error('Managed Agent polling fallback failed 3 times: ' + e.message.substring(0, 100));
      }
      await new Promise(function(resolve) { setTimeout(resolve, 2000); });
    }
  }

  if (textParts.length === 0) {
    throw new Error('No response received from managed agent (polling fallback) within timeout');
  }

  return textParts.join('');
}

/**
 * Quick health check: can we reach the Managed Agents API?
 */
async function isAvailable() {
  try {
    const res = await fetch(API_BASE + '/agents', {
      method: 'GET',
      headers: apiHeaders(),
      timeout: 5000,
    });
    return res.ok || res.status === 200;
  } catch (e) {
    return false;
  }
}

module.exports = {
  sendToAgent,
  isAvailable,
  ensureAgent,
  ensureEnvironment,
  ensureUserMemoryStore,
};
