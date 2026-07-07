// LAST MODIFIED: 2026-04-24 — PostgreSQL connection pool, query helpers, pending handler CRUD
// services/db.js — PostgreSQL connection pool and query helper
const { Pool } = require('pg');
const config = require('../config');

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  statement_timeout: 15000,
  query_timeout: 15000,
});

pool.on('error', (err) => {
  console.error('[DB] Unexpected pool error:', err.message);
});

/**
 * Run a parameterized query
 * @param {string} text - SQL query with $1, $2, ... placeholders
 * @param {Array} params - Parameter values
 * @returns {Promise<import('pg').QueryResult>}
 */
async function query(text, params = []) {
  const start = Date.now();
  const result = await pool.query(text, params);
  const duration = Date.now() - start;
  if (duration > 500) {
    console.warn(`[DB] Slow query (${duration}ms):`, text.substring(0, 80));
  }
  return result;
}

/**
 * Get a single row or null
 */
async function queryOne(text, params = []) {
  const result = await query(text, params);
  return result.rows[0] || null;
}

/**
 * Get user by phone number or telegram ID
 */
async function getUser(userId) {
  return queryOne(
    'SELECT * FROM coach_users WHERE phone_number = $1 OR telegram_id::text = $1',
    [userId]
  );
}

/**
 * Upsert user record
 * For SMS users: userId is phone_number (E.164)
 * For Telegram users: userId is chat_id string, stored in telegram_id
 */
async function upsertUser(userId, channel, updates = {}) {
  const isTelegram = channel === 'telegram';
  const idColumn = isTelegram ? 'telegram_id' : 'phone_number';
  const cols = Object.keys(updates);

  if (cols.length === 0) {
    // Just ensure user exists
    await query(
      `INSERT INTO coach_users (${idColumn}, channel) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [userId, channel]
    );
    return getUser(userId);
  }

  const setClauses = cols.map((c, i) => `${c} = $${i + 3}`).join(', ');
  const values = cols.map((c) => updates[c]);
  await query(
    `INSERT INTO coach_users (${idColumn}, channel) VALUES ($1, $2)
     ON CONFLICT (${idColumn}) DO UPDATE SET ${setClauses}`,
    [userId, channel, ...values]
  );
  return getUser(userId);
}

/**
 * Set pending handler for a user (conversation state)
 */
async function setPendingHandler(userId, handler, data) {
  return pool.query(
    'UPDATE coach_users SET pending_handler = $2, pending_handler_data = $3 WHERE phone_number = $1 OR telegram_id::text = $1',
    [userId, handler, data || null]
  );
}

/**
 * Clear pending handler after processing
 */
async function clearPendingHandler(userId) {
  return pool.query(
    'UPDATE coach_users SET pending_handler = NULL, pending_handler_data = NULL WHERE phone_number = $1 OR telegram_id::text = $1',
    [userId]
  );
}

module.exports = { setPendingHandler, clearPendingHandler, pool, query, queryOne, getUser, upsertUser };
