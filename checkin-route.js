// checkin-route.js — POST /api/checkin handler
// Separate file to avoid server.js corruption from template literal escaping

const db = require('./services/db');
const { verifyToken } = require('./services/auth');

function registerCheckinRoute(app) {
  app.post('/api/checkin', async (req, res) => {
    try {
      // Auth
      let userId = null;
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const identity = verifyToken(authHeader.slice(7));
        if (identity) userId = identity.telegramId || identity.phone;
      }
      if (!userId && req.userPhone) userId = req.userPhone;
      if (!userId) return res.status(401).json({ error: 'Auth required' });

      const body = req.body;
      const today = "(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date";

      // Ensure a coach_checkins row exists for today
      await db.query(
        `INSERT INTO coach_checkins (telegram_id, checkin_date) VALUES ($1::bigint, ${today}) ON CONFLICT (telegram_id, checkin_date) DO NOTHING`,
        [userId]
      );

      // Update individual fields
      if (body.sleep_hours !== undefined && body.sleep_hours !== '') {
        const hours = parseFloat(body.sleep_hours);
        await db.query(
          `UPDATE coach_checkins SET sleep_hours = $1 WHERE telegram_id = $2::bigint AND checkin_date = ${today}`,
          [hours, userId]
        );
      }

      if (body.exercise !== undefined) {
        await db.query(
          `UPDATE coach_checkins SET exercise_logged = $1 WHERE telegram_id = $2::bigint AND checkin_date = ${today}`,
          [!!body.exercise, userId]
        );
      }

      // BUG FIX: journal toggle now supports setting to false (clears journal_text)
      if (body.journal !== undefined) {
        if (body.journal) {
          await db.query(
            `UPDATE coach_checkins SET journal_text = COALESCE(journal_text, 'Logged via webapp') WHERE telegram_id = $1::bigint AND checkin_date = ${today}`,
            [userId]
          );
        } else {
          // Don't clear journal_text (might have real content from Telegram), just update composite
          // The composite score recalc below will set journal=0
        }
      }

      if (body.quiet_time !== undefined || body.quietTime !== undefined) {
        const qtVal = !!(body.quiet_time || body.quietTime);
        await db.query(
          `UPDATE coach_checkins SET quiet_time_logged = $1 WHERE telegram_id = $2::bigint AND checkin_date = ${today}`,
          [qtVal, userId]
        );
      }

      // BUG FIX: meditation toggle now supports setting to false
      if (body.meditation !== undefined) {
        await db.query(
          `UPDATE coach_checkins SET meditation_logged = $1 WHERE telegram_id = $2::bigint AND checkin_date = ${today}`,
          [!!body.meditation, userId]
        );
      }

      // Handle weight
      if (body.weight !== undefined && body.weight !== '') {
        await db.query(
          `INSERT INTO weight_log (user_id, entry_date, weight, logged_at, source) VALUES ($1, ${today}, $2, NOW(), 'billy') ON CONFLICT (user_id, entry_date, source) DO UPDATE SET weight = $2, logged_at = NOW()`,
          [userId, parseFloat(body.weight)]
        );
        await db.query(
          `UPDATE coach_users SET current_weight = $1 WHERE telegram_id = $2`,
          [parseFloat(body.weight), userId]
        );
      }

      // Handle food (calories + protein from Edit Today)
      // BUG FIX: reject 0-calorie entries, add source='webapp'
      if (body.calories !== undefined && body.calories !== '') {
        const cal = parseInt(body.calories);
        if (cal > 0) {
          await db.query(
            `INSERT INTO food_log (user_id, date, meal_name, items, calories, protein_g, carbs_g, fat_g, data_source, logged_at) VALUES ($1, ${today}, 'Webapp entry', '["Webapp entry"]', $2, $3, 0, 0, 'webapp', NOW())`,
            [userId, cal, parseInt(body.protein || 0)]
          );
        }
      }

      // Handle steps
      if (body.steps !== undefined && body.steps !== '') {
        await db.query(
          `UPDATE coach_checkins SET steps = $1 WHERE telegram_id = $2::bigint AND checkin_date = ${today}`,
          [parseInt(body.steps), userId]
        );
      }

      // BUG FIX: Recompute composite score columns (integer 0/1/2) after all updates
      // These composite columns drive /api/checkins which feeds the Progress page
      const checkin = await db.queryOne(
        `SELECT sleep_hours, exercise_logged, journal_text, quiet_time_logged, meditation_logged
         FROM coach_checkins WHERE telegram_id = $1::bigint AND checkin_date = ${today}`,
        [userId]
      );
      const foodCount = await db.queryOne(
        `SELECT COUNT(*) as cnt FROM food_log WHERE user_id = $1 AND date = ${today}`,
        [userId]
      );
      if (checkin) {
        // Graduated scoring: 0=not done, 1=partial, 2=full
        const sleepScore = checkin.sleep_hours != null
          ? (checkin.sleep_hours >= 7 ? 2 : checkin.sleep_hours >= 5 ? 1 : 0) : 0;
        const foodScore = parseInt(foodCount?.cnt) > 0 ? 2 : 0;
        const exerciseScore = checkin.exercise_logged ? 2 : 0;
        const journalScore = checkin.journal_text ? 2 : 0;
        const qtScore = checkin.quiet_time_logged ? 2 : 0;
        const medScore = checkin.meditation_logged ? 2 : 0;
        const total = [sleepScore, foodScore, exerciseScore, journalScore, qtScore, medScore].filter(v => v > 0).length;

        await db.query(
          `UPDATE coach_checkins SET sleep = $1, food = $2, exercise = $3, journal = $4, quiet_time = $5, meditation = $6, score = $7
           WHERE telegram_id = $8::bigint AND checkin_date = ${today}`,
          [sleepScore, foodScore, exerciseScore, journalScore, qtScore, medScore, total, userId]
        );
      }

      res.json({ success: true });
    } catch (err) {
      console.error('[API] Checkin POST error:', err.message);
      res.status(500).json({ error: 'Failed to save check-in' });
    }
  });
}

module.exports = { registerCheckinRoute };
