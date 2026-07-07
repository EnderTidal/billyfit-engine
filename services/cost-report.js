// LAST MODIFIED: 2026-05-18 — LLM cost summary helper for morning brief
// services/cost-report.js — Queries llm_cost_log for formatted cost summaries
const db = require('./db');

/**
 * Get a formatted cost summary suitable for Telegram morning brief
 * Returns a string with 24h and 7d cost breakdowns
 */
async function getCostSummary() {
  const now = "(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')";

  // Last 24h totals + top callers
  const day = await db.query(`
    SELECT
      COALESCE(SUM(estimated_cost), 0) AS total_cost,
      COUNT(*) AS call_count
    FROM llm_cost_log
    WHERE timestamp >= ${now} - INTERVAL '24 hours'
  `);

  const dayTop = await db.query(`
    SELECT caller, SUM(estimated_cost) AS cost
    FROM llm_cost_log
    WHERE timestamp >= ${now} - INTERVAL '24 hours'
    GROUP BY caller
    ORDER BY cost DESC
    LIMIT 3
  `);

  // Last 7d totals
  const week = await db.query(`
    SELECT
      COALESCE(SUM(estimated_cost), 0) AS total_cost,
      COUNT(*) AS call_count
    FROM llm_cost_log
    WHERE timestamp >= ${now} - INTERVAL '7 days'
  `);

  const d = day.rows[0];
  const w = week.rows[0];
  const topStr = dayTop.rows
    .map(r => `${r.caller} $${Number(r.cost).toFixed(2)}`)
    .join(', ');

  const avgPerDay = w.call_count > 0
    ? (Number(w.total_cost) / 7).toFixed(2)
    : '0.00';

  return [
    'LLM Costs (last 24h):',
    `Total: $${Number(d.total_cost).toFixed(2)} | Calls: ${d.call_count}`,
    topStr ? `Top: ${topStr}` : '',
    '',
    'LLM Costs (last 7d):',
    `Total: $${Number(w.total_cost).toFixed(2)} | Calls: ${w.call_count}`,
    `Avg/day: $${avgPerDay}`,
  ].filter(Boolean).join('\n');
}

module.exports = { getCostSummary };
