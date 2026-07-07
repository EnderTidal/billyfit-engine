// api/routes/export-routes.js -- Data export routes (extracted from server.js)
const express = require("express");
const router = express.Router();
const db = require("../../services/db");

async function buildExportData(userId) {
  const profile = await db.queryOne('SELECT * FROM coach_users WHERE telegram_id::text = $1', [userId]);
  if (!profile) return null;

  const checkins = await db.query(
    "SELECT * FROM coach_checkins WHERE telegram_id = $1::bigint ORDER BY checkin_date DESC",
    [userId]
  );
  const foodLog = await db.query(
    "SELECT * FROM food_log WHERE user_id = $1 ORDER BY date DESC, logged_at DESC",
    [userId]
  );
  const weightLog = await db.query(
    "SELECT * FROM weight_log WHERE user_id = $1 AND source = 'billy' ORDER BY entry_date DESC",
    [userId]
  );
  const favorites = await db.query(
    "SELECT * FROM favorite_foods WHERE user_id = $1 ORDER BY name",
    [userId]
  );
  const meals = await db.query(
    "SELECT * FROM user_meals WHERE user_id = $1 ORDER BY meal_name",
    [userId]
  );
  const workoutSessions = await db.query(
    "SELECT * FROM workout_sessions WHERE telegram_id = $1::bigint ORDER BY started_at DESC",
    [userId]
  );
  const sessionIds = workoutSessions.rows.map(function(s) { return s.id; });
  var exerciseSets = { rows: [] };
  if (sessionIds.length > 0) {
    exerciseSets = await db.query(
      "SELECT * FROM exercise_sets WHERE session_id = ANY($1) ORDER BY session_id, set_number",
      [sessionIds]
    );
  }

  // Merge sets into sessions
  var sessionsWithSets = workoutSessions.rows.map(function(session) {
    return Object.assign({}, session, {
      sets: exerciseSets.rows.filter(function(s) { return s.session_id === session.id; })
    });
  });

  return {
    profile: profile,
    checkins: checkins.rows,
    food_log: foodLog.rows,
    weight_log: weightLog.rows,
    favorites: favorites.rows,
    meals: meals.rows,
    workouts: sessionsWithSets,
    exported_at: new Date().toISOString()
  };
}

router.get('/', async (req, res) => {
  try {
    var userId = String(req.telegramId || req.userPhone);
    var data = await buildExportData(userId);
    if (!data) return res.status(404).json({ error: 'User not found' });
    res.json(data);
  } catch (e) {
    console.error('[Export] Error:', e.message);
    res.status(500).json({ error: 'Export failed: ' + e.message });
  }
});

router.post('/email', async (req, res) => {
  try {
    var userId = String(req.telegramId || req.userPhone);
    var data = await buildExportData(userId);
    if (!data) return res.status(404).json({ error: 'User not found' });

    var email = data.profile.email;
    if (!email) {
      return res.status(400).json({ error: 'No email address on file. Set your email first by telling Billy: "set my email to you@example.com"' });
    }

    var jsonStr = JSON.stringify(data, null, 2);
    var b64 = Buffer.from(jsonStr).toString('base64');
    var now = new Date().toISOString().split('T')[0];

    var emailBody = {
      from: 'admin@billyfitcoach.com',
      to: email,
      subject: 'Your BillyFit Data Export - ' + now,
      text: 'Hey ' + (data.profile.first_name || 'there') + '!\n\nYour BillyFit data export is attached as a JSON file. This includes your profile, check-ins, food log, weight log, favorites, meals, and workout history.\n\nKeep climbing,\nBilly',
      attachments: [{
        filename: 'billyfit-export-' + now + '.json',
        content: b64
      }]
    };

    var RESEND_API_KEY = process.env.RESEND_API_KEY;
    var emailRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + RESEND_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(emailBody)
    });

    if (!emailRes.ok) {
      var errText = await emailRes.text();
      console.error('[Export] Resend error:', errText);
      return res.status(500).json({ error: 'Email send failed: ' + errText });
    }

    var result = await emailRes.json();
    console.log('[Export] Email sent to', email, 'id:', result.id);
    res.json({ ok: true, message: 'Export emailed to ' + email, resend_id: result.id });
  } catch (e) {
    console.error('[Export] Email error:', e.message);
    res.status(500).json({ error: 'Export email failed: ' + e.message });
  }
});



module.exports = router;
