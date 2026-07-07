// scripts/nightly-maintenance.js — Nightly health check, backup, and cleanup
// Runs at 3:00 AM Pacific (10:00 UTC) daily via cron
// Checks: PostgreSQL, message_log, embedding lag, Qdrant, Billy engine, CF sites
// Backups: key tables to /root/backups/ as JSON, keeps last 7 days
// Cleanup: removes embedded message_log entries older than 14 days

require('dotenv').config({ path: '/root/billy-engine/.env' });
const db = require('/root/billy-engine/services/db');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const BACKUP_DIR = '/root/backups';
const KEEP_DAYS = 7;

const BACKUP_TABLES = [
  'coach_users', 'food_log', 'daily_metrics', 'routine_items',
  'exercise_sets', 'workout_sessions', 'workout_programs',
  'operational_state', 'gok_tasks', 'negative_habits',
  'negative_habit_logs', 'routine_gates', 'food_sessions'
];

// Secrets — export metadata only (name, service, description), NOT encrypted values
const SECRETS_QUERY = 'SELECT name, service, description, created_at, updated_at FROM secrets';

const CF_SITES = [
  { name: 'smbox.pages.dev', url: 'https://smbox.pages.dev' },
  { name: 'billyfit', url: 'https://billyfit.pages.dev' },
];

const report = { checks: {}, backup: {}, cleanup: {} };

// --- Utility ---

function httpGet(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', (err) => reject(err));
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function log(msg) {
  const ts = new Date().toISOString();
  console.log('[' + ts + '] ' + msg);
}

// --- Health Checks ---

async function checkPostgres() {
  try {
    const r = await db.query('SELECT NOW() as ts, pg_database_size(current_database()) as db_size');
    const row = r.rows[0];
    const sizeMB = (parseInt(row.db_size) / 1024 / 1024).toFixed(1);
    report.checks.postgres = { status: 'OK', time: row.ts, sizeMB };
    log('PostgreSQL: OK (' + sizeMB + ' MB)');
  } catch (err) {
    report.checks.postgres = { status: 'FAIL', error: err.message };
    log('PostgreSQL: FAIL - ' + err.message);
  }
}

async function checkMessageLog() {
  try {
    const total = await db.query('SELECT COUNT(*) as cnt FROM message_log');
    const recent = await db.query("SELECT COUNT(*) as cnt FROM message_log WHERE timestamp > NOW() - INTERVAL '24 hours'");
    const oldest = await db.query('SELECT MIN(timestamp) as oldest FROM message_log');
    report.checks.messageLog = {
      status: 'OK',
      totalRows: parseInt(total.rows[0].cnt),
      last24h: parseInt(recent.rows[0].cnt),
      oldestEntry: oldest.rows[0].oldest,
    };
    log('Message log: ' + total.rows[0].cnt + ' total, ' + recent.rows[0].cnt + ' in last 24h');
  } catch (err) {
    report.checks.messageLog = { status: 'FAIL', error: err.message };
    log('Message log: FAIL - ' + err.message);
  }
}

async function checkEmbeddingLag() {
  try {
    const r = await db.query('SELECT COUNT(*) as cnt FROM message_log WHERE embedded = false');
    const lag = parseInt(r.rows[0].cnt);
    report.checks.embeddingLag = { status: lag > 500 ? 'WARN' : 'OK', unembedded: lag };
    log('Embedding lag: ' + lag + ' unembedded messages' + (lag > 500 ? ' (WARNING)' : ''));
  } catch (err) {
    report.checks.embeddingLag = { status: 'FAIL', error: err.message };
    log('Embedding lag: FAIL - ' + err.message);
  }
}

async function checkQdrant() {
  try {
    const qdrantUrl = process.env.QDRANT_HOST || 'localhost';
    const qdrantPort = process.env.QDRANT_PORT || '32771';
    const apiKey = process.env.QDRANT_API_KEY || '';
    const url = 'http://' + qdrantUrl + ':' + qdrantPort + '/collections';

    const res = await new Promise((resolve, reject) => {
      const headers = apiKey ? { 'api-key': apiKey } : {};
      const req = http.get(url, { headers, timeout: 10000 }, (r) => {
        let data = '';
        r.on('data', (c) => (data += c));
        r.on('end', () => resolve({ status: r.statusCode, body: data }));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    });

    const parsed = JSON.parse(res.body);
    const collections = parsed.result?.collections?.map(c => c.name) || [];
    report.checks.qdrant = { status: 'OK', collections };
    log('Qdrant: OK - ' + collections.length + ' collections (' + collections.join(', ') + ')');
  } catch (err) {
    report.checks.qdrant = { status: 'FAIL', error: err.message };
    log('Qdrant: FAIL - ' + err.message);
  }
}

async function checkBillyEngine() {
  try {
    const res = await httpGet('http://localhost:8881/health', 5000);
    const ok = res.status === 200;
    report.checks.billyEngine = { status: ok ? 'OK' : 'WARN', httpStatus: res.status };
    log('Billy Engine: ' + (ok ? 'OK' : 'WARN') + ' (HTTP ' + res.status + ')');
  } catch (err) {
    report.checks.billyEngine = { status: 'DOWN', error: err.message };
    log('Billy Engine: DOWN - ' + err.message);
  }
}

async function checkCFSites() {
  for (const site of CF_SITES) {
    try {
      const res = await httpGet(site.url, 10000);
      const ok = res.status >= 200 && res.status < 400;
      report.checks[site.name] = { status: ok ? 'OK' : 'WARN', httpStatus: res.status };
      log('CF ' + site.name + ': ' + (ok ? 'OK' : 'WARN') + ' (HTTP ' + res.status + ')');
    } catch (err) {
      report.checks[site.name] = { status: 'DOWN', error: err.message };
      log('CF ' + site.name + ': DOWN - ' + err.message);
    }
  }
}

// --- Backup ---

async function runBackup() {
  const dateStamp = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const backupDir = path.join(BACKUP_DIR, dateStamp);

  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });

  let totalRows = 0;
  let tableResults = {};

  for (const table of BACKUP_TABLES) {
    try {
      const r = await db.query('SELECT * FROM ' + table);
      const filePath = path.join(backupDir, table + '.json');
      fs.writeFileSync(filePath, JSON.stringify(r.rows, null, 2));
      tableResults[table] = { rows: r.rows.length, status: 'OK' };
      totalRows += r.rows.length;
      log('Backup ' + table + ': ' + r.rows.length + ' rows');
    } catch (err) {
      tableResults[table] = { status: 'FAIL', error: err.message };
      log('Backup ' + table + ': FAIL - ' + err.message);
    }
  }

  // Secrets metadata (no encrypted values)
  try {
    const r = await db.query(SECRETS_QUERY);
    const filePath = path.join(backupDir, 'secrets_metadata.json');
    fs.writeFileSync(filePath, JSON.stringify(r.rows, null, 2));
    tableResults['secrets_metadata'] = { rows: r.rows.length, status: 'OK' };
    log('Backup secrets_metadata: ' + r.rows.length + ' rows');
  } catch (err) {
    tableResults['secrets_metadata'] = { status: 'FAIL', error: err.message };
    log('Backup secrets_metadata: FAIL - ' + err.message);
  }

  report.backup = { date: dateStamp, dir: backupDir, totalRows, tables: tableResults };

  // Prune old backups (keep last KEEP_DAYS)
  try {
    const dirs = fs.readdirSync(BACKUP_DIR)
      .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort()
      .reverse();

    const toDelete = dirs.slice(KEEP_DAYS);
    for (const old of toDelete) {
      const oldPath = path.join(BACKUP_DIR, old);
      fs.rmSync(oldPath, { recursive: true, force: true });
      log('Pruned old backup: ' + old);
    }
    report.backup.pruned = toDelete.length;
  } catch (err) {
    log('Prune error: ' + err.message);
  }
}

// --- Cleanup ---

async function cleanupMessageLog() {
  try {
    const r = await db.query(
      "DELETE FROM message_log WHERE timestamp < NOW() - INTERVAL '14 days' AND embedded = true RETURNING id"
    );
    const deleted = r.rowCount || 0;
    report.cleanup = { status: 'OK', deletedRows: deleted };
    log('Message log cleanup: deleted ' + deleted + ' embedded rows older than 14 days');
  } catch (err) {
    report.cleanup = { status: 'FAIL', error: err.message };
    log('Message log cleanup: FAIL - ' + err.message);
  }
}

// --- Update operational_state ---

async function updateOperationalState() {
  const healthSummary = JSON.stringify(report.checks);
  const backupSummary = JSON.stringify(report.backup.date + ' - ' + report.backup.totalRows + ' rows across ' + BACKUP_TABLES.length + ' tables');

  try {
    await db.query(
      "INSERT INTO operational_state (key, value, updated_at) VALUES ('health_check', $1, NOW()) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()",
      [healthSummary]
    );
    await db.query(
      "INSERT INTO operational_state (key, value, updated_at) VALUES ('last_backup', $1, NOW()) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()",
      [backupSummary]
    );
    log('Updated operational_state: health_check, last_backup');
  } catch (err) {
    log('Failed to update operational_state: ' + err.message);
  }
}

// --- Main ---

async function main() {
  log('=== Nightly Maintenance Starting ===');
  const startTime = Date.now();

  // Health checks (parallel)
  await Promise.all([
    checkPostgres(),
    checkMessageLog(),
    checkEmbeddingLag(),
    checkQdrant(),
    checkBillyEngine(),
    checkCFSites(),
  ]);

  // Backup (sequential - table by table)
  await runBackup();

  // Cleanup
  await cleanupMessageLog();

  // Update operational state
  await updateOperationalState();

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  log('=== Nightly Maintenance Complete (' + elapsed + 's) ===');
  log(JSON.stringify(report, null, 2));

  // Close DB pool
  await db.pool.end();
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
