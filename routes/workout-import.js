// routes/workout-import.js — CSV import endpoint for workout history
// POST /api/workout/import — accepts multipart/form-data with CSV file
// Supports: Strong app export, generic format

const express = require('express');
const router = express.Router();
const multer = require('multer');
const { parse } = require('csv-parse/sync');
const db = require('../services/db');

// Multer: memory storage, 10MB limit, single file field "file"
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'text/csv' || file.originalname.endsWith('.csv')) {
      cb(null, true);
    } else {
      cb(new Error('Only CSV files are accepted'));
    }
  }
});

// ---- Helpers ----

function detectFormat(headers) {
  const h = headers.map(c => c.toLowerCase().trim());
  if (h.includes('workout name') && h.includes('set order')) return 'strong';
  if (h.includes('date') && (h.includes('exercise') || h.includes('exercise name'))) return 'generic';
  return null;
}

function normalise(str) {
  return (str || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
}

function fuzzyMatch(name, library) {
  const norm = normalise(name);
  // 1. Exact name match
  for (const ex of library) {
    if (normalise(ex.name) === norm) return ex;
  }
  // 2. Alias match
  for (const ex of library) {
    for (const alias of (ex.aliases || [])) {
      if (normalise(alias) === norm) return ex;
    }
  }
  // 3. Substring match (library name in input or vice versa)
  for (const ex of library) {
    const exNorm = normalise(ex.name);
    if (exNorm.includes(norm) || norm.includes(exNorm)) return ex;
    for (const alias of (ex.aliases || [])) {
      const aNorm = normalise(alias);
      if (aNorm.includes(norm) || norm.includes(aNorm)) return ex;
    }
  }
  return null;
}

function parseNumber(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return isNaN(n) ? null : n;
}

// ---- Strong format parser ----
function parseStrongRows(rows) {
  const sessions = new Map();

  for (const row of rows) {
    const date = row['Date'];
    const workoutName = row['Workout Name'] || 'Workout';
    const exerciseName = row['Exercise Name'];
    if (!date || !exerciseName) continue;

    const key = date + '|' + workoutName;
    if (!sessions.has(key)) {
      sessions.set(key, {
        date,
        name: workoutName,
        notes: row['Workout Notes'] || null,
        exercises: new Map()
      });
    }
    const session = sessions.get(key);

    if (!session.exercises.has(exerciseName)) {
      session.exercises.set(exerciseName, []);
    }
    session.exercises.get(exerciseName).push({
      set_number: parseInt(row['Set Order'], 10) || 1,
      weight: parseNumber(row['Weight']),
      reps: parseNumber(row['Reps']),
      rpe: parseNumber(row['RPE']),
      duration_sec: parseNumber(row['Seconds']),
      distance_m: parseNumber(row['Distance']),
      notes: row['Notes'] || null
    });
  }
  return sessions;
}

// ---- Generic format parser ----
function parseGenericRows(rows) {
  const sessions = new Map();

  for (const row of rows) {
    const date = row['date'];
    const exerciseName = row['exercise'] || row['exercise name'];
    if (!date || !exerciseName) continue;

    const key = date + '|Workout';
    if (!sessions.has(key)) {
      sessions.set(key, {
        date,
        name: 'Workout',
        notes: row['notes'] || null,
        exercises: new Map()
      });
    }
    const session = sessions.get(key);

    if (!session.exercises.has(exerciseName)) {
      session.exercises.set(exerciseName, []);
    }

    const numSets = parseInt(row['sets'], 10) || 1;
    const weight = parseNumber(row['weight']);
    const reps = parseNumber(row['reps']);
    const duration = parseNumber(row['duration']);
    const distance = parseNumber(row['distance']);
    const notes = row['notes'] || null;

    for (let i = 1; i <= numSets; i++) {
      session.exercises.get(exerciseName).push({
        set_number: i,
        weight,
        reps,
        rpe: null,
        duration_sec: duration,
        distance_m: distance,
        notes: i === 1 ? notes : null
      });
    }
  }
  return sessions;
}

// ---- Main import route ----
router.post('/', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No CSV file uploaded. Send as multipart/form-data with field name "file".' });
    }

    const userId = req.userPhone || req.telegramId;
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    // Parse CSV
    const csvText = req.file.buffer.toString('utf-8');
    let records;
    try {
      records = parse(csvText, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
        bom: true,
        relax_column_count: true
      });
    } catch (parseErr) {
      return res.status(400).json({ error: 'CSV parse error: ' + parseErr.message });
    }

    if (!records.length) {
      return res.status(400).json({ error: 'CSV file is empty or has no data rows.' });
    }

    // Detect format
    const headers = Object.keys(records[0]);
    const format = detectFormat(headers);
    if (!format) {
      return res.status(400).json({
        error: 'Unrecognised CSV format. Expected Strong app export (Date, Workout Name, Exercise Name, Set Order, Weight, Reps, ...) or generic (date, exercise, sets, reps, weight, ...).',
        received_columns: headers
      });
    }

    // Parse rows into session structure
    const sessions = format === 'strong' ? parseStrongRows(records) : parseGenericRows(records);

    // Load exercise library for matching
    const libResult = await db.query('SELECT id, name, aliases, category FROM exercise_library');
    const library = libResult.rows || libResult;

    // Track stats
    const stats = {
      format,
      sessions_imported: 0,
      exercises_matched: 0,
      exercises_created: 0,
      sets_logged: 0,
      errors: []
    };

    // Cache for exercise name -> id (avoids repeated lookups/inserts)
    const exerciseCache = new Map();

    for (const [key, session] of sessions) {
      // Parse date
      let sessionDate;
      try {
        sessionDate = new Date(session.date);
        if (isNaN(sessionDate.getTime())) throw new Error('Invalid date');
      } catch (e) {
        stats.errors.push('Invalid date "' + session.date + '" - skipping session');
        continue;
      }

      // Insert workout_session
      const sessionResult = await db.query(
        'INSERT INTO workout_sessions (telegram_id, started_at, finished_at, notes, created_at) VALUES ($1, $2, $2, $3, NOW()) RETURNING id',
        [userId, sessionDate.toISOString(), session.notes]
      );
      const sessionId = (sessionResult.rows ? sessionResult.rows[0] : sessionResult[0]).id;
      stats.sessions_imported++;

      // Process each exercise in this session
      for (const [exerciseName, sets] of session.exercises) {
        let exerciseId = exerciseCache.get(normalise(exerciseName));

        if (!exerciseId) {
          const match = fuzzyMatch(exerciseName, library);
          if (match) {
            exerciseId = match.id;
            stats.exercises_matched++;
          } else {
            // Auto-create custom exercise
            const insertResult = await db.query(
              'INSERT INTO exercise_library (name, aliases, category, is_custom, created_by) VALUES ($1, $2, $3, true, $4) RETURNING id',
              [exerciseName, [normalise(exerciseName)], 'custom', userId]
            );
            exerciseId = (insertResult.rows ? insertResult.rows[0] : insertResult[0]).id;
            library.push({ id: exerciseId, name: exerciseName, aliases: [normalise(exerciseName)], category: 'custom' });
            stats.exercises_created++;
          }
          exerciseCache.set(normalise(exerciseName), exerciseId);
        }

        // Insert sets
        for (const set of sets) {
          await db.query(
            'INSERT INTO exercise_sets (session_id, exercise_id, set_number, weight, reps, rpe, duration_sec, distance_m, notes, logged_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
            [sessionId, exerciseId, set.set_number, set.weight, set.reps, set.rpe, set.duration_sec, set.distance_m, set.notes, sessionDate.toISOString()]
          );
          stats.sets_logged++;
        }
      }
    }

    res.json({
      success: true,
      summary: {
        format: stats.format,
        sessions_imported: stats.sessions_imported,
        exercises_matched: stats.exercises_matched,
        exercises_created: stats.exercises_created,
        sets_logged: stats.sets_logged,
        errors: stats.errors.length > 0 ? stats.errors : undefined
      }
    });

  } catch (err) {
    console.error('[WorkoutImport] Error:', err);
    res.status(500).json({ error: 'Import failed: ' + err.message });
  }
});

module.exports = router;
