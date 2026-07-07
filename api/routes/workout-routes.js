// api/routes/workout-routes.js -- Workout API routes (extracted from server.js)
const express = require("express");
const router = express.Router();
const db = require("../../services/db");

router.get('/session', async (req, res) => {
  try {
    const userId = req.userPhone;
    const session = await db.queryOne(
      `SELECT id, program_id, program_day_id, started_at, notes
       FROM workout_sessions
       WHERE telegram_id::text = $1 AND finished_at IS NULL
       ORDER BY started_at DESC LIMIT 1`,
      [userId]
    );
    if (!session) return res.json(null);

    const sets = await db.query(
      `SELECT es.id, es.exercise_id, es.set_number, es.weight, es.reps, es.rpe, es.is_pr, es.logged_at,
              COALESCE(el.name, ue.name) as exercise_name,
              COALESCE(el.muscle_group, ue.muscle_groups[1]) as muscle_group
       FROM exercise_sets es
       LEFT JOIN exercise_library el ON el.id = es.exercise_id
       LEFT JOIN user_exercises ue ON ue.id::text = es.exercise_id::text
       WHERE es.session_id = $1
       ORDER BY es.logged_at ASC, es.set_number ASC`,
      [session.id]
    );

    const exerciseMap = new Map();
    for (const s of sets.rows) {
      if (!exerciseMap.has(s.exercise_id)) {
        exerciseMap.set(s.exercise_id, {
          exercise_id: s.exercise_id,
          exercise_name: s.exercise_name,
          muscle_group: s.muscle_group,
          sets: [],
        });
      }
      exerciseMap.get(s.exercise_id).sets.push({
        id: s.id,
        set_number: s.set_number,
        weight: parseFloat(s.weight) || 0,
        reps: s.reps || 0,
        rpe: s.rpe ? parseFloat(s.rpe) : null,
        is_pr: s.is_pr || false,
      });
    }

    res.json({
      ...session,
      exercises: Array.from(exerciseMap.values()),
    });
  } catch (err) {
    console.error('[API] GET workout session error:', err.message);
    res.status(500).json({ error: 'Failed to load workout session' });
  }
});

// POST /api/workouts/session — start a new workout session
router.post('/session', async (req, res) => {
  try {
    const userId = req.userPhone;
    const { program_day_id } = req.body;

    const existing = await db.queryOne(
      `SELECT id FROM workout_sessions WHERE telegram_id::text = $1 AND finished_at IS NULL`,
      [userId]
    );
    if (existing) {
      return res.status(409).json({ error: 'Active session already exists', session_id: existing.id });
    }

    let programId = null;
    if (program_day_id) {
      const day = await db.queryOne(`SELECT program_id FROM program_days WHERE id = $1`, [program_day_id]);
      if (day) programId = day.program_id;
    }

    const result = await db.queryOne(
      `INSERT INTO workout_sessions (id, telegram_id, program_id, program_day_id, started_at, created_at)
       VALUES (gen_random_uuid(), $1::bigint, $2, $3, NOW(), NOW())
       RETURNING id, started_at`,
      [userId, programId, program_day_id || null]
    );

    if (program_day_id) {
      const exercises = await db.query(
        `SELECT exercise_id, target_sets, target_reps FROM program_exercises
         WHERE program_day_id = $1 ORDER BY exercise_order`,
        [program_day_id]
      );
      res.json({ id: result.id, started_at: result.started_at, template_exercises: exercises.rows });
    } else {
      res.json({ id: result.id, started_at: result.started_at });
    }
  } catch (err) {
    console.error('[API] POST workout session error:', err.message);
    res.status(500).json({ error: 'Failed to start workout session' });
  }
});

// POST /api/workouts/session/:id/sets — log a set
router.post('/session/:id/sets', async (req, res) => {
  try {
    const userId = req.userPhone;
    const sessionId = req.params.id;
    const { exercise_id, weight, reps, set_number, rpe } = req.body;

    const session = await db.queryOne(
      `SELECT id FROM workout_sessions WHERE id = $1 AND telegram_id::text = $2 AND finished_at IS NULL`,
      [sessionId, userId]
    );
    if (!session) return res.status(404).json({ error: 'Session not found or completed' });

    const prevBest = await db.queryOne(
      `SELECT MAX(weight) as max_weight FROM exercise_sets es
       JOIN workout_sessions ws ON ws.id = es.session_id
       WHERE es.exercise_id = $1 AND ws.telegram_id::text = $2 AND es.reps >= $3`,
      [exercise_id, userId, reps]
    );
    const isPR = prevBest ? (parseFloat(weight) > parseFloat(prevBest.max_weight || 0)) : true;

    const result = await db.queryOne(
      `INSERT INTO exercise_sets (id, session_id, exercise_id, set_number, weight, reps, rpe, is_pr, logged_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, NOW())
       RETURNING id, is_pr`,
      [sessionId, exercise_id, set_number, weight, reps, rpe || null, isPR]
    );

    if (isPR) {
      const est1rm = parseFloat(weight) * (1 + parseFloat(reps) / 30);
      const exerciseInfo = await db.queryOne(
        `SELECT name FROM exercise_library WHERE id = $1`, [exercise_id]
      );
      await db.query(
        `INSERT INTO pr_log (telegram_id, exercise_id, exercise_name, weight, reps, estimated_1rm, previous_best_1rm, session_id, achieved_at)
         VALUES ($1::bigint, $2, $3, $4, $5, $6, $7, $8, NOW())`,
        [userId, exercise_id, exerciseInfo?.name || 'Unknown', weight, reps, est1rm, prevBest?.max_weight || 0, sessionId]
      );
    }

    res.json({ id: result.id, is_pr: isPR });
  } catch (err) {
    console.error('[API] POST log set error:', err.message);
    res.status(500).json({ error: 'Failed to log set' });
  }
});

// DELETE /api/workouts/sets/:id — delete a set
router.delete('/sets/:id', async (req, res) => {
  try {
    const userId = req.userPhone;
    const setId = req.params.id;
    await db.query(
      `DELETE FROM exercise_sets WHERE id = $1
       AND session_id IN (SELECT id FROM workout_sessions WHERE telegram_id::text = $2)`,
      [setId, userId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('[API] DELETE set error:', err.message);
    res.status(500).json({ error: 'Failed to delete set' });
  }
});

// POST /api/workouts/session/:id/complete — finish workout
router.post('/session/:id/complete', async (req, res) => {
  try {
    const userId = req.userPhone;
    const sessionId = req.params.id;

    const session = await db.queryOne(
      `SELECT id, started_at FROM workout_sessions WHERE id = $1 AND telegram_id::text = $2 AND finished_at IS NULL`,
      [sessionId, userId]
    );
    if (!session) return res.status(404).json({ error: 'Session not found or already completed' });

    const durationMin = Math.round((Date.now() - new Date(session.started_at).getTime()) / 60000);

    await db.query(
      `UPDATE workout_sessions SET finished_at = NOW(), duration_min = $1 WHERE id = $2`,
      [durationMin, sessionId]
    );

    const summary = await db.queryOne(
      `SELECT COUNT(DISTINCT exercise_id) as exercise_count,
              COUNT(*) as total_sets,
              SUM(weight * reps) as total_volume,
              COUNT(*) FILTER (WHERE is_pr = true) as pr_count
       FROM exercise_sets WHERE session_id = $1`,
      [sessionId]
    );

    res.json({
      duration_min: durationMin,
      exercise_count: parseInt(summary.exercise_count) || 0,
      total_sets: parseInt(summary.total_sets) || 0,
      total_volume: Math.round(parseFloat(summary.total_volume) || 0),
      pr_count: parseInt(summary.pr_count) || 0,
    });
  } catch (err) {
    console.error('[API] POST complete workout error:', err.message);
    res.status(500).json({ error: 'Failed to complete workout' });
  }
});

// GET /api/workouts/history — completed sessions
router.get('/history', async (req, res) => {
  try {
    const userId = req.userPhone;
    const days = parseInt(req.query.days) || 90;

    const result = await db.query(
      `SELECT ws.id, ws.started_at, ws.finished_at, ws.duration_min,
              ws.program_id, ws.program_day_id,
              wp.name as program_name,
              pd.day_name,
              COUNT(DISTINCT es.exercise_id) as exercise_count,
              COUNT(es.id) as total_sets,
              COALESCE(SUM(es.weight * es.reps), 0) as total_volume,
              COUNT(es.id) FILTER (WHERE es.is_pr = true) as pr_count
       FROM workout_sessions ws
       LEFT JOIN workout_programs wp ON wp.id = ws.program_id
       LEFT JOIN program_days pd ON pd.id = ws.program_day_id
       LEFT JOIN exercise_sets es ON es.session_id = ws.id
       WHERE ws.telegram_id::text = $1 AND ws.finished_at IS NOT NULL
         AND ws.started_at > NOW() - INTERVAL '1 day' * $2
       GROUP BY ws.id, wp.name, pd.day_name
       ORDER BY ws.started_at DESC`,
      [userId, days]
    );

    res.json(result.rows.map(r => ({
      ...r,
      exercise_count: parseInt(r.exercise_count),
      total_sets: parseInt(r.total_sets),
      total_volume: Math.round(parseFloat(r.total_volume)),
      pr_count: parseInt(r.pr_count),
    })));
  } catch (err) {
    console.error('[API] GET workout history error:', err.message);
    res.status(500).json({ error: 'Failed to load workout history' });
  }
});

// GET /api/workouts/history/:id — single session detail
router.get('/history/:id', async (req, res) => {
  try {
    const userId = req.userPhone;
    const sessionId = req.params.id;

    const session = await db.queryOne(
      `SELECT ws.id, ws.started_at, ws.finished_at, ws.duration_min, ws.notes,
              wp.name as program_name, pd.day_name
       FROM workout_sessions ws
       LEFT JOIN workout_programs wp ON wp.id = ws.program_id
       LEFT JOIN program_days pd ON pd.id = ws.program_day_id
       WHERE ws.id = $1 AND ws.telegram_id::text = $2`,
      [sessionId, userId]
    );
    if (!session) return res.status(404).json({ error: 'Session not found' });

    const sets = await db.query(
      `SELECT es.exercise_id, es.set_number, es.weight, es.reps, es.rpe, es.is_pr,
              COALESCE(el.name, ue.name) as exercise_name,
              COALESCE(el.muscle_group, ue.muscle_groups[1]) as muscle_group
       FROM exercise_sets es
       LEFT JOIN exercise_library el ON el.id = es.exercise_id
       LEFT JOIN user_exercises ue ON ue.id::text = es.exercise_id::text
       WHERE es.session_id = $1
       ORDER BY es.logged_at ASC, es.set_number ASC`,
      [sessionId]
    );

    const exerciseMap = new Map();
    for (const s of sets.rows) {
      if (!exerciseMap.has(s.exercise_id)) {
        exerciseMap.set(s.exercise_id, {
          exercise_id: s.exercise_id,
          exercise_name: s.exercise_name,
          muscle_group: s.muscle_group,
          sets: [],
        });
      }
      exerciseMap.get(s.exercise_id).sets.push({
        set_number: s.set_number,
        weight: parseFloat(s.weight) || 0,
        reps: s.reps || 0,
        rpe: s.rpe ? parseFloat(s.rpe) : null,
        is_pr: s.is_pr || false,
      });
    }

    res.json({ ...session, exercises: Array.from(exerciseMap.values()) });
  } catch (err) {
    console.error('[API] GET session detail error:', err.message);
    res.status(500).json({ error: 'Failed to load session detail' });
  }
});

// GET /api/workouts/volume-trend — weekly volume for last N weeks
router.get('/volume-trend', async (req, res) => {
  try {
    const userId = req.userPhone;
    const weeks = parseInt(req.query.weeks) || 8;

    const result = await db.query(
      `SELECT date_trunc('week', ws.started_at) as week_start,
              COALESCE(SUM(es.weight * es.reps), 0) as total_volume
       FROM workout_sessions ws
       JOIN exercise_sets es ON es.session_id = ws.id
       WHERE ws.telegram_id::text = $1 AND ws.finished_at IS NOT NULL
         AND ws.started_at > NOW() - INTERVAL '1 week' * $2
       GROUP BY week_start
       ORDER BY week_start`,
      [userId, weeks]
    );

    res.json(result.rows.map(r => ({
      week: r.week_start,
      volume: Math.round(parseFloat(r.total_volume)),
    })));
  } catch (err) {
    console.error('[API] GET volume trend error:', err.message);
    res.status(500).json({ error: 'Failed to load volume trend' });
  }
});

// GET /api/workouts/programs — user programs with days and exercises
router.get('/programs', async (req, res) => {
  try {
    const userId = req.userPhone;
    const programs = await db.query(
      `SELECT id, name, description, days_per_week, source, is_active, created_at
       FROM workout_programs WHERE telegram_id::text = $1
       ORDER BY is_active DESC, created_at DESC`,
      [userId]
    );

    const result = [];
    for (const prog of programs.rows) {
      const days = await db.query(
        `SELECT id, day_name, day_order, muscle_focus FROM program_days
         WHERE program_id = $1 ORDER BY day_order`,
        [prog.id]
      );

      const daysWithExercises = [];
      for (const day of days.rows) {
        const exercises = await db.query(
          `SELECT pe.id, pe.exercise_id, pe.exercise_order, pe.target_sets, pe.target_reps,
                  pe.target_weight, pe.rest_seconds, pe.notes,
                  COALESCE(el.name, ue.name) as exercise_name,
                  COALESCE(el.muscle_group, ue.muscle_groups[1]) as muscle_group
           FROM program_exercises pe
           LEFT JOIN exercise_library el ON el.id = pe.exercise_id
           LEFT JOIN user_exercises ue ON ue.id::uuid = pe.exercise_id
           WHERE pe.program_day_id = $1
           ORDER BY pe.exercise_order`,
          [day.id]
        );
        daysWithExercises.push({ ...day, exercises: exercises.rows });
      }

      result.push({ ...prog, days: daysWithExercises });
    }

    res.json(result);
  } catch (err) {
    console.error('[API] GET programs error:', err.message);
    res.status(500).json({ error: 'Failed to load programs' });
  }
});

// POST /api/workouts/programs — create program
router.post('/programs', async (req, res) => {
  try {
    const userId = req.userPhone;
    const { name, days } = req.body;

    if (!name || !days || !Array.isArray(days) || days.length === 0) {
      return res.status(400).json({ error: 'Name and days are required' });
    }

    const program = await db.queryOne(
      `INSERT INTO workout_programs (id, telegram_id, name, days_per_week, source, is_active, created_at, updated_at)
       VALUES (gen_random_uuid(), $1::bigint, $2, $3, 'custom', true, NOW(), NOW())
       RETURNING id`,
      [userId, name, days.length]
    );

    for (let i = 0; i < days.length; i++) {
      const day = days[i];
      const dayResult = await db.queryOne(
        `INSERT INTO program_days (id, program_id, day_name, day_order, created_at)
         VALUES (gen_random_uuid(), $1, $2, $3, NOW())
         RETURNING id`,
        [program.id, day.name || ('Day ' + (i + 1)), i + 1]
      );

      if (day.exercises && Array.isArray(day.exercises)) {
        for (let j = 0; j < day.exercises.length; j++) {
          const ex = day.exercises[j];
          await db.query(
            `INSERT INTO program_exercises (id, program_day_id, exercise_id, exercise_order, target_sets, target_reps, created_at)
             VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, NOW())`,
            [dayResult.id, ex.exercise_id, j + 1, ex.target_sets || 3, ex.target_reps || '8-12']
          );
        }
      }
    }

    res.json({ id: program.id, success: true });
  } catch (err) {
    console.error('[API] POST create program error:', err.message);
    res.status(500).json({ error: 'Failed to create program' });
  }
});

// PUT /api/workouts/programs/:id — update program
router.put('/programs/:id', async (req, res) => {
  try {
    const userId = req.userPhone;
    const programId = req.params.id;
    const { name, days } = req.body;

    const prog = await db.queryOne(
      `SELECT id FROM workout_programs WHERE id = $1 AND telegram_id::text = $2`,
      [programId, userId]
    );
    if (!prog) return res.status(404).json({ error: 'Program not found' });

    if (name) {
      await db.query(`UPDATE workout_programs SET name = $1, updated_at = NOW() WHERE id = $2`, [name, programId]);
    }

    if (days && Array.isArray(days)) {
      await db.query(
        `DELETE FROM program_exercises WHERE program_day_id IN (SELECT id FROM program_days WHERE program_id = $1)`,
        [programId]
      );
      await db.query(`DELETE FROM program_days WHERE program_id = $1`, [programId]);

      for (let i = 0; i < days.length; i++) {
        const day = days[i];
        const dayResult = await db.queryOne(
          `INSERT INTO program_days (id, program_id, day_name, day_order, created_at)
           VALUES (gen_random_uuid(), $1, $2, $3, NOW()) RETURNING id`,
          [programId, day.name || ('Day ' + (i + 1)), i + 1]
        );
        if (day.exercises && Array.isArray(day.exercises)) {
          for (let j = 0; j < day.exercises.length; j++) {
            const ex = day.exercises[j];
            await db.query(
              `INSERT INTO program_exercises (id, program_day_id, exercise_id, exercise_order, target_sets, target_reps, created_at)
               VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, NOW())`,
              [dayResult.id, ex.exercise_id, j + 1, ex.target_sets || 3, ex.target_reps || '8-12']
            );
          }
        }
      }

      await db.query(`UPDATE workout_programs SET days_per_week = $1, updated_at = NOW() WHERE id = $2`, [days.length, programId]);
    }

    res.json({ success: true });
  } catch (err) {
    console.error('[API] PUT update program error:', err.message);
    res.status(500).json({ error: 'Failed to update program' });
  }
});

// DELETE /api/workouts/programs/:id — delete program
router.delete('/programs/:id', async (req, res) => {
  try {
    const userId = req.userPhone;
    const programId = req.params.id;

    const prog = await db.queryOne(
      `SELECT id FROM workout_programs WHERE id = $1 AND telegram_id::text = $2`,
      [programId, userId]
    );
    if (!prog) return res.status(404).json({ error: 'Program not found' });

    await db.query(
      `DELETE FROM program_exercises WHERE program_day_id IN (SELECT id FROM program_days WHERE program_id = $1)`,
      [programId]
    );
    await db.query(`DELETE FROM program_days WHERE program_id = $1`, [programId]);
    await db.query(`DELETE FROM workout_programs WHERE id = $1`, [programId]);

    res.json({ success: true });
  } catch (err) {
    console.error('[API] DELETE program error:', err.message);
    res.status(500).json({ error: 'Failed to delete program' });
  }
});

// GET /api/workouts/exercises — exercise library + user exercises
router.get('/exercises', async (req, res) => {
  try {
    const userId = req.userPhone;
    const search = req.query.q || '';
    const muscleGroup = req.query.muscle_group || '';

    let libQuery = `SELECT id, name, category, muscle_group, equipment, is_compound, 'library' as source
                    FROM exercise_library WHERE 1=1`;
    const libParams = [];
    let paramIdx = 1;

    if (search) {
      libQuery += ` AND (LOWER(name) LIKE $${paramIdx} OR $${paramIdx + 1} = ANY(SELECT LOWER(unnest(aliases))))`;
      libParams.push('%' + search.toLowerCase() + '%', search.toLowerCase());
      paramIdx += 2;
    }
    if (muscleGroup) {
      libQuery += ` AND LOWER(muscle_group) = $${paramIdx}`;
      libParams.push(muscleGroup.toLowerCase());
      paramIdx++;
    }
    libQuery += ` ORDER BY name LIMIT 100`;

    const libResult = await db.query(libQuery, libParams);

    let userQuery = `SELECT id::text, name, 'custom' as category, muscle_groups[1] as muscle_group, equipment, false as is_compound, 'custom' as source
                     FROM user_exercises WHERE user_id = $1`;
    const userParams = [userId];
    let uParamIdx = 2;

    if (search) {
      userQuery += ` AND LOWER(name) LIKE $${uParamIdx}`;
      userParams.push('%' + search.toLowerCase() + '%');
      uParamIdx++;
    }
    if (muscleGroup) {
      userQuery += ` AND $${uParamIdx} = ANY(SELECT LOWER(unnest(muscle_groups)))`;
      userParams.push(muscleGroup.toLowerCase());
      uParamIdx++;
    }
    userQuery += ` ORDER BY name LIMIT 50`;

    const userResult = await db.query(userQuery, userParams);

    res.json([...userResult.rows, ...libResult.rows]);
  } catch (err) {
    console.error('[API] GET exercises error:', err.message);
    res.status(500).json({ error: 'Failed to load exercises' });
  }
});

// POST /api/workouts/exercises — add custom exercise
router.post('/exercises', async (req, res) => {
  try {
    const userId = req.userPhone;
    const { name, muscle_group, equipment } = req.body;

    if (!name) return res.status(400).json({ error: 'Name is required' });

    const result = await db.queryOne(
      `INSERT INTO user_exercises (user_id, name, muscle_groups, equipment, created_at)
       VALUES ($1, $2, $3, $4, NOW())
       RETURNING id, name`,
      [userId, name, muscle_group ? [muscle_group] : ['other'], equipment || null]
    );

    res.json({ id: result.id, name: result.name, source: 'custom' });
  } catch (err) {
    console.error('[API] POST custom exercise error:', err.message);
    res.status(500).json({ error: 'Failed to add exercise' });
  }
});

// GET /api/workouts/prs — PR history
router.get('/prs', async (req, res) => {
  try {
    const userId = req.userPhone;
    const exerciseId = req.query.exercise_id;

    let q = `SELECT id, exercise_id, exercise_name, weight, reps, estimated_1rm, achieved_at
             FROM pr_log WHERE telegram_id::text = $1`;
    const params = [userId];

    if (exerciseId) {
      q += ` AND exercise_id = $2`;
      params.push(exerciseId);
    }
    q += ` ORDER BY achieved_at DESC LIMIT 50`;

    const result = await db.query(q, params);
    res.json(result.rows.map(r => ({
      ...r,
      weight: parseFloat(r.weight),
      reps: r.reps,
      estimated_1rm: parseFloat(r.estimated_1rm),
    })));
  } catch (err) {
    console.error('[API] GET PRs error:', err.message);
    res.status(500).json({ error: 'Failed to load PRs' });
  }
});

// === Weight Gurus Auto-Pull (for TLB morning routine) ===


module.exports = router;
