// One-time backfill: set curriculum_start_date for users who completed onboarding
// but don't have a start date (pre-cascade-academy users)
const db = require('../services/db');

async function backfill() {
  const result = await db.query(
    `UPDATE coach_users
     SET curriculum_start_date = onboarding_completed_at::date
     WHERE onboarding_completed_at IS NOT NULL
       AND curriculum_start_date IS NULL
     RETURNING telegram_id, first_name, onboarding_completed_at, curriculum_start_date`
  );
  console.log('Backfilled', result.rowCount, 'users:');
  for (const r of result.rows) {
    console.log(' ', r.first_name, '- start set to', r.curriculum_start_date);
  }
  process.exit(0);
}

backfill().catch(e => { console.error(e); process.exit(1); });
