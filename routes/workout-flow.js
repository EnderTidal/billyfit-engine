// routes/workout-flow.js — BillyFit Flow Mode API
// Workout companion: start sessions, track sets, manage templates
const express = require('express');
const router = express.Router();
const db = require('../services/db');

// === Warmup Generation ===
function generateWarmups(workingWeight) {
  if (workingWeight <= 95) return [];
  const warmups = [{ weight: 45, reps: 5 }];
  const pcts = [0.4, 0.6, 0.8];
  for (const p of pcts) {
    const w = Math.round(p * workingWeight / 5) * 5;
    if (w > 45 && w < workingWeight) {
      warmups.push({ weight: w, reps: p < 0.7 ? 5 : p < 0.85 ? 3 : 2 });
    }
  }
  return warmups;
}

// === Build full plan from exercises ===
function buildPlan(exercises) {
  return exercises.map(ex => {
    const warmups = generateWarmups(ex.weight);
    const workingSets = [];
    for (let i = 0; i < (ex.sets || 3); i++) {
      workingSets.push({ weight: ex.weight, reps: ex.reps || 5, type: 'working' });
    }
    return {
      name: ex.name,
      type: ex.type || 'compound',
      rest_seconds: ex.rest_seconds || (ex.type === 'accessory' ? 60 : 180),
      sets: [
        ...warmups.map(w => ({ ...w, type: 'warmup' })),
        ...workingSets
      ]
    };
  });
}

// POST /start — begin a new flow session
router.post('/start', async (req, res) => {
  try {
    const userId = req.userPhone;
    const { exercises, template_name, save_template } = req.body;

    if (!exercises || !Array.isArray(exercises) || exercises.length === 0) {
      return res.status(400).json({ error: 'exercises array required' });
    }

    for (const ex of exercises) {
      if (!ex.name || ex.weight == null) {
        return res.status(400).json({ error: 'Each exercise needs name and weight' });
      }
    }

    // Abandon any active sessions for this user
    await db.query(
      `UPDATE flow_sessions SET status = 'abandoned', completed_at = NOW()
       WHERE user_id = $1 AND status = 'active'`,
      [userId]
    );

    // Optionally save as template
    let templateId = null;
    if (save_template) {
      const tmpl = await db.query(
        `INSERT INTO flow_templates (user_id, name, exercises)
         VALUES ($1, $2, $3) RETURNING id`,
        [userId, template_name || 'Workout', JSON.stringify(exercises)]
      );
      templateId = tmpl.rows[0].id;
    }

    const plan = buildPlan(exercises);

    const result = await db.query(
      `INSERT INTO flow_sessions (user_id, template_id, plan)
       VALUES ($1, $2, $3) RETURNING id, started_at`,
      [userId, templateId, JSON.stringify(plan)]
    );

    const session = result.rows[0];
    res.json({
      session_id: session.id,
      started_at: session.started_at,
      plan,
      total_sets: plan.reduce((sum, ex) => sum + ex.sets.length, 0)
    });
  } catch (err) {
    console.error('[Flow] Start error:', err.message);
    res.status(500).json({ error: 'Failed to start session' });
  }
});

// GET /active — get current session state
router.get('/active', async (req, res) => {
  try {
    const userId = req.userPhone;
    const session = await db.queryOne(
      `SELECT id, plan, current_exercise_idx, current_set_idx, started_at
       FROM flow_sessions WHERE user_id = $1 AND status = 'active'
       ORDER BY started_at DESC LIMIT 1`,
      [userId]
    );

    if (!session) {
      return res.json({ active: false });
    }

    const plan = session.plan;
    const exIdx = session.current_exercise_idx;
    const setIdx = session.current_set_idx;
    const currentExercise = plan[exIdx];
    const currentSet = currentExercise ? currentExercise.sets[setIdx] : null;

    const completed = await db.query(
      `SELECT COUNT(*) as count FROM flow_sets WHERE session_id = $1`,
      [session.id]
    );

    res.json({
      active: true,
      session_id: session.id,
      started_at: session.started_at,
      current_exercise_idx: exIdx,
      current_set_idx: setIdx,
      current_exercise: currentExercise ? {
        name: currentExercise.name,
        type: currentExercise.type,
        rest_seconds: currentExercise.rest_seconds
      } : null,
      current_set: currentSet,
      completed_sets: parseInt(completed.rows[0].count),
      total_sets: plan.reduce((sum, ex) => sum + ex.sets.length, 0),
      plan
    });
  } catch (err) {
    console.error('[Flow] Active error:', err.message);
    res.status(500).json({ error: 'Failed to get active session' });
  }
});

// POST /set-done — mark current set complete, advance
router.post('/set-done', async (req, res) => {
  try {
    const userId = req.userPhone;
    const { session_id, exercise_idx, set_idx, actual_reps, actual_weight } = req.body;

    if (session_id == null) {
      return res.status(400).json({ error: 'session_id required' });
    }

    const session = await db.queryOne(
      `SELECT id, plan, current_exercise_idx, current_set_idx
       FROM flow_sessions WHERE id = $1 AND user_id = $2 AND status = 'active'`,
      [session_id, userId]
    );

    if (!session) {
      return res.status(404).json({ error: 'Active session not found' });
    }

    const plan = session.plan;
    const exIdx = exercise_idx != null ? exercise_idx : session.current_exercise_idx;
    const sIdx = set_idx != null ? set_idx : session.current_set_idx;
    const exercise = plan[exIdx];
    const set = exercise ? exercise.sets[sIdx] : null;

    if (!exercise || !set) {
      return res.status(400).json({ error: 'Invalid exercise/set index' });
    }

    await db.query(
      `INSERT INTO flow_sets (session_id, exercise_name, weight, reps, set_type)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        session_id,
        exercise.name,
        actual_weight != null ? actual_weight : set.weight,
        actual_reps != null ? actual_reps : set.reps,
        set.type
      ]
    );

    let nextExIdx = exIdx;
    let nextSetIdx = sIdx + 1;
    let sessionComplete = false;
    let restSeconds = exercise.rest_seconds || 180;

    if (nextSetIdx >= exercise.sets.length) {
      nextExIdx = exIdx + 1;
      nextSetIdx = 0;
      if (nextExIdx >= plan.length) {
        sessionComplete = true;
      }
    }

    // Warmup sets get shorter rest
    if (set.type === 'warmup') {
      restSeconds = 30;
    }

    if (sessionComplete) {
      const volumeResult = await db.query(
        `SELECT SUM(weight * reps) as total_volume, COUNT(*) as total_sets
         FROM flow_sets WHERE session_id = $1 AND set_type = 'working'`,
        [session_id]
      );
      const stats = volumeResult.rows[0];

      await db.query(
        `UPDATE flow_sessions SET status = 'completed', completed_at = NOW(),
         current_exercise_idx = $2, current_set_idx = $3
         WHERE id = $1`,
        [session_id, nextExIdx, nextSetIdx]
      );

      return res.json({
        done: true,
        session_complete: true,
        total_volume: parseFloat(stats.total_volume) || 0,
        total_working_sets: parseInt(stats.total_sets) || 0,
        duration_minutes: null
      });
    }

    await db.query(
      `UPDATE flow_sessions SET current_exercise_idx = $2, current_set_idx = $3
       WHERE id = $1`,
      [session_id, nextExIdx, nextSetIdx]
    );

    const nextExercise = plan[nextExIdx];
    const nextSet = nextExercise.sets[nextSetIdx];

    res.json({
      done: true,
      session_complete: false,
      rest_seconds: restSeconds,
      next: {
        exercise_idx: nextExIdx,
        set_idx: nextSetIdx,
        exercise_name: nextExercise.name,
        set_type: nextSet.type,
        weight: nextSet.weight,
        reps: nextSet.reps,
        exercise_changed: nextExIdx !== exIdx
      }
    });
  } catch (err) {
    console.error('[Flow] Set-done error:', err.message);
    res.status(500).json({ error: 'Failed to log set' });
  }
});

// GET /history — recent flow sessions
router.get('/history', async (req, res) => {
  try {
    const userId = req.userPhone;
    const limit = Math.min(parseInt(req.query.limit) || 10, 50);

    const sessions = await db.query(
      `SELECT s.id, s.plan, s.status, s.started_at, s.completed_at,
              EXTRACT(EPOCH FROM (COALESCE(s.completed_at, NOW()) - s.started_at)) / 60 as duration_minutes
       FROM flow_sessions s
       WHERE s.user_id = $1 AND s.status IN ('completed', 'active')
       ORDER BY s.started_at DESC LIMIT $2`,
      [userId, limit]
    );

    const result = [];
    for (const sess of sessions.rows) {
      const vol = await db.query(
        `SELECT SUM(weight * reps) as total_volume, COUNT(*) as working_sets
         FROM flow_sets WHERE session_id = $1 AND set_type = 'working'`,
        [sess.id]
      );
      const exerciseNames = sess.plan.map(e => e.name);
      result.push({
        id: sess.id,
        exercises: exerciseNames,
        status: sess.status,
        started_at: sess.started_at,
        completed_at: sess.completed_at,
        duration_minutes: Math.round(parseFloat(sess.duration_minutes) || 0),
        total_volume: parseFloat(vol.rows[0].total_volume) || 0,
        working_sets: parseInt(vol.rows[0].working_sets) || 0
      });
    }

    res.json({ sessions: result });
  } catch (err) {
    console.error('[Flow] History error:', err.message);
    res.status(500).json({ error: 'Failed to get history' });
  }
});

// GET /templates — saved workout templates
router.get('/templates', async (req, res) => {
  try {
    const userId = req.userPhone;
    const templates = await db.query(
      `SELECT id, name, exercises, created_at FROM flow_templates
       WHERE user_id = $1 ORDER BY created_at DESC`,
      [userId]
    );
    res.json({ templates: templates.rows });
  } catch (err) {
    console.error('[Flow] Templates error:', err.message);
    res.status(500).json({ error: 'Failed to get templates' });
  }
});

// POST /abandon — abandon active session
router.post('/abandon', async (req, res) => {
  try {
    const userId = req.userPhone;
    const { session_id } = req.body;
    await db.query(
      `UPDATE flow_sessions SET status = 'abandoned', completed_at = NOW()
       WHERE id = $1 AND user_id = $2 AND status = 'active'`,
      [session_id, userId]
    );
    res.json({ abandoned: true });
  } catch (err) {
    console.error('[Flow] Abandon error:', err.message);
    res.status(500).json({ error: 'Failed to abandon session' });
  }
});

module.exports = router;
