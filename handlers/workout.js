// LAST MODIFIED: 2026-05-10 — Photo/screenshot intake, custom exercises, multi-exercise parsing, PR detection
// DESIGN VERSION: v3 (May 10, 2026)
// Implements: exercise engine, screenshot intake, custom exercises, PR tracking, progressive overload
// Missing: none — current
// Last reviewed: 2026-05-10
// handlers/workout.js — Workout logging + program management handler
// Two-tier parsing: regex for standard formats, LLM fallback for freeform
// Supports: freeform logging, program queries, session flow, coaching feedback
// Photo intake: screenshot → vision → parse → confirm → store
// Custom exercises: user_exercises table for unknown exercises
// Progressive overload: compare to last session, detect PRs
// PREMIUM feature ($49.99) — flagged but not gated yet

const db = require('../services/db');
const { callHaiku, callSonnet, callClaudeVision } = require('../services/claude');
const config = require('../config');

// ============================================================
// EXERCISE MATCHING (checks exercise_library + user_exercises)
// ============================================================

let exerciseCache = null;
let cacheLoadedAt = 0;

async function loadExerciseLibrary() {
  // Refresh cache every 10 minutes
  if (exerciseCache && Date.now() - cacheLoadedAt < 600000) return exerciseCache;
  const result = await db.query('SELECT id, name, aliases, category, equipment FROM exercise_library ORDER BY name');
  exerciseCache = result.rows;
  cacheLoadedAt = Date.now();
  return exerciseCache;
}

/**
 * Match user input to an exercise in the library or user_exercises.
 * Checks exact name, aliases (case-insensitive), then partial match.
 * Returns { id, name, source } or null.
 */
async function matchExercise(input, userId) {
  const exercises = await loadExerciseLibrary();
  const lower = input.toLowerCase().trim();

  // 1. Exact name match in exercise_library
  for (const ex of exercises) {
    if (ex.name.toLowerCase() === lower) return { id: ex.id, name: ex.name, source: 'library' };
  }

  // 2. Alias match
  for (const ex of exercises) {
    if (ex.aliases && ex.aliases.some(a => a.toLowerCase() === lower)) {
      return { id: ex.id, name: ex.name, source: 'library' };
    }
  }

  // 3. Partial match (name starts with input, or input starts with name)
  for (const ex of exercises) {
    const exLower = ex.name.toLowerCase();
    if (exLower.startsWith(lower) || lower.startsWith(exLower)) {
      return { id: ex.id, name: ex.name, source: 'library' };
    }
    // Check aliases for partial
    if (ex.aliases) {
      for (const alias of ex.aliases) {
        if (alias.toLowerCase().startsWith(lower) || lower.startsWith(alias.toLowerCase())) {
          return { id: ex.id, name: ex.name, source: 'library' };
        }
      }
    }
  }

  // 4. Fuzzy: check if any word in the input matches an alias
  const words = lower.split(/\s+/);
  for (const ex of exercises) {
    if (ex.aliases) {
      for (const alias of ex.aliases) {
        if (words.includes(alias.toLowerCase())) {
          return { id: ex.id, name: ex.name, source: 'library' };
        }
      }
    }
  }

  // 5. Check user_exercises table
  if (userId) {
    const userEx = await db.queryOne(
      'SELECT id, name, muscle_groups, equipment, exercise_type FROM user_exercises WHERE user_id = $1 AND LOWER(name) = $2',
      [String(userId), lower]
    );
    if (userEx) {
      return { id: userEx.id, name: userEx.name, source: 'user', userExercise: userEx };
    }
  }

  return null;
}

/**
 * Create a custom exercise if not found in library
 */
async function createCustomExercise(name, userId, category) {
  const result = await db.query(
    `INSERT INTO exercise_library (name, aliases, category, is_custom, created_by)
     VALUES ($1, $2, $3, true, $4) RETURNING id, name`,
    [name, [name.toLowerCase()], category || 'push', userId]
  );
  // Invalidate cache
  exerciseCache = null;
  return result.rows[0];
}

/**
 * Save to user_exercises table (Phase 2)
 */
async function saveUserExercise(userId, name, muscleGroups, equipment, exerciseType) {
  const result = await db.query(
    `INSERT INTO user_exercises (user_id, name, muscle_groups, equipment, exercise_type)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, name) DO UPDATE SET muscle_groups = $3, equipment = $4, exercise_type = $5
     RETURNING id, name`,
    [String(userId), name, muscleGroups || [], equipment || null, exerciseType || 'strength']
  );
  return result.rows[0];
}

// ============================================================
// REGEX PARSER (Tier 1 — deterministic, fast, no LLM cost)
// ============================================================

/**
 * Parse freeform workout text into structured sets.
 * Handles formats like:
 *   "bench 185x8, 185x8, 185x6"
 *   "squat 225 3x5"
 *   "deadlift 315x3"
 *   "bench 185x8x4" (weight x reps x sets)
 *   "rucked 4 miles 45lbs" (exercise distance weight)
 *   "ran 3 miles in 25 min" (exercise distance time)
 *   "plank 60 seconds"
 *   "bench press 185 lbs 3x8"
 *   Multi-exercise: "bench 185x8x4, ohp 115x6x3, flies 30x12x3"
 *
 * Returns array of { exerciseName, sets: [{ weight, reps, duration_sec, distance_m }] } or null if can't parse
 */
function regexParse(text) {
  const results = [];

  // Split on commas that separate different exercises (not sets of same exercise)
  // Strategy: split on commas, then try to detect if it's "exercise weight" or just "weight"
  const lines = splitExerciseInput(text);

  for (const line of lines) {
    // Try cardio patterns first
    const cardioResult = parseCardio(line);
    if (cardioResult) {
      results.push(cardioResult);
      continue;
    }

    // Try timed exercise (plank, etc.)
    const timedResult = parseTimed(line);
    if (timedResult) {
      results.push(timedResult);
      continue;
    }

    // Try weight x reps patterns
    const weightResult = parseWeightReps(line);
    if (weightResult) {
      results.push(weightResult);
      continue;
    }
  }

  return results.length > 0 ? results : null;
}

/**
 * Split input into individual exercise entries.
 * Handles: "bench 185x8x4, ohp 115x6x3, flies 30x12x3"
 * Also handles: "bench 185x8, 185x8, 185x6" (same exercise, multiple sets)
 * And newlines/semicolons.
 */
function splitExerciseInput(text) {
  // First split on newlines and semicolons
  const rawLines = text.split(/[;\n]+/).map(l => l.trim()).filter(Boolean);
  const results = [];

  for (const rawLine of rawLines) {
    // Split on commas
    const parts = rawLine.split(',').map(p => p.trim()).filter(Boolean);

    if (parts.length <= 1) {
      results.push(rawLine);
      continue;
    }

    // Determine if comma-separated parts are separate exercises or sets of same exercise.
    // If a part starts with a letter (new exercise name), it's a separate exercise.
    // If it starts with a number (just weight/reps), it belongs to the previous exercise.
    let currentLine = parts[0];
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i].trim();
      // Does this part start with a letter? (new exercise)
      if (/^[a-zA-Z]/.test(part)) {
        results.push(currentLine);
        currentLine = part;
      } else {
        // Append to current (same exercise, different set)
        currentLine += ', ' + part;
      }
    }
    results.push(currentLine);
  }

  return results;
}

/**
 * Parse cardio: "ran 3 miles in 25 min", "walked 2 miles", "rucked 4 miles 45lbs"
 */
function parseCardio(text) {
  const lower = text.toLowerCase();

  // Pattern: "rucked/ruck X miles Ylbs" or "rucked X miles Y lbs"
  const ruckDist = lower.match(/^(ruck(?:ed)?)\s+([\d.]+)\s*(miles?|mi|km|k|meters?|m)\s+([\d.]+)\s*(?:lbs?|pounds?|kgs?)?\s*$/i);
  if (ruckDist) {
    let distanceM = parseFloat(ruckDist[2]);
    const unit = ruckDist[3].toLowerCase();
    if (unit.startsWith('mi') || unit === 'mi') distanceM *= 1609.34;
    else if (unit === 'km' || unit === 'k') distanceM *= 1000;
    const weight = parseFloat(ruckDist[4]);
    return {
      exerciseName: 'ruck',
      sets: [{ weight, reps: null, duration_sec: null, distance_m: Math.round(distanceM) }]
    };
  }

  // Pattern: "ran/run/walked/cycled X miles [in Y min]"
  const distTime = lower.match(/^(ran|run|walked|walk|cycled|cycle|biked|bike|rowed|row|swam|swim|hiked|hike|rucked|ruck)\s+([\d.]+)\s*(miles?|mi|km|k|meters?|m)\s*(?:in\s+([\d.]+)\s*(min(?:utes?)?|hrs?|hours?))?\s*$/i);
  if (distTime) {
    const exerciseName = normalizeCardioName(distTime[1]);
    let distanceM = parseFloat(distTime[2]);
    const unit = distTime[3].toLowerCase();
    if (unit.startsWith('mi') || unit === 'mi') distanceM *= 1609.34;
    else if (unit === 'km' || unit === 'k') distanceM *= 1000;

    let durationSec = null;
    if (distTime[4]) {
      durationSec = parseFloat(distTime[4]);
      const timeUnit = (distTime[5] || 'min').toLowerCase();
      if (timeUnit.startsWith('hr') || timeUnit.startsWith('hour')) durationSec *= 3600;
      else durationSec *= 60;
    }

    return {
      exerciseName,
      sets: [{ weight: null, reps: null, duration_sec: durationSec ? Math.round(durationSec) : null, distance_m: Math.round(distanceM) }]
    };
  }

  // Pattern: "ran/cycled/etc X min" (time only, no distance)
  const timeOnly = lower.match(/^(ran|run|walked|walk|cycled|cycle|biked|bike|rowed|row|swam|swim|hiked|hike|rucked|ruck)\s+([\d.]+)\s*(min(?:utes?)?|hrs?|hours?)\s*$/i);
  if (timeOnly) {
    const exerciseName = normalizeCardioName(timeOnly[1]);
    let durationSec = parseFloat(timeOnly[2]);
    const timeUnit = (timeOnly[3] || 'min').toLowerCase();
    if (timeUnit.startsWith('hr') || timeUnit.startsWith('hour')) durationSec *= 3600;
    else durationSec *= 60;

    return {
      exerciseName,
      sets: [{ weight: null, reps: null, duration_sec: Math.round(durationSec), distance_m: null }]
    };
  }

  return null;
}

function normalizeCardioName(verb) {
  return verb.replace(/ed$/, '').replace(/^ran$/, 'run').replace(/^swam$/, 'swim');
}

/**
 * Parse timed exercises: "plank 60 seconds", "plank 45s"
 */
function parseTimed(text) {
  const match = text.match(/^(.+?)\s+([\d.]+)\s*(s(?:ec(?:onds?)?)?|min(?:utes?)?)\s*$/i);
  if (match) {
    const exerciseName = match[1].trim();
    let seconds = parseFloat(match[2]);
    const unit = match[3].toLowerCase();
    if (unit.startsWith('min')) seconds *= 60;

    return {
      exerciseName,
      sets: [{ weight: null, reps: null, duration_sec: Math.round(seconds), distance_m: null }]
    };
  }
  return null;
}

/**
 * Parse weight x reps patterns.
 * Formats:
 *   "bench 185x8"                       -> 1 set
 *   "bench 185x8, 185x8, 185x6"         -> multiple sets with different weights/reps
 *   "squat 225 3x5"                      -> 3 sets of 5 at 225
 *   "bench press 185 lbs 3x8"           -> with unit
 *   "bench 185x8x3"                     -> 3 sets of 8 at 185 (PHASE 3: WxRxS)
 *   "bench 185x8x4"                     -> 4 sets of 8 at 185
 *   "ohp 135 4x6"                       -> 4 sets of 6 at 135
 */
function parseWeightReps(text) {
  const lower = text.toLowerCase().replace(/lbs?\.?|pounds?|kgs?\.?/gi, '').trim();

  // Try to split into exercise name and numbers part
  const numStart = lower.search(/\d/);
  if (numStart === -1) return null;

  const exerciseName = lower.substring(0, numStart).trim().replace(/[\s-]+$/, '');
  const numbersPart = lower.substring(numStart).trim();

  if (!exerciseName) return null;

  const sets = [];

  // Pattern 1: WxR pairs or WxRxS triple
  const wxrPairs = numbersPart.match(/(\d+\.?\d*)\s*x\s*(\d+)/gi);
  if (wxrPairs && wxrPairs.length > 0) {
    // Check for "185x8x3" pattern: weight x reps x sets
    const tripleMatch = numbersPart.match(/^(\d+\.?\d*)\s*x\s*(\d+)\s*x\s*(\d+)$/i);
    if (tripleMatch) {
      const weight = parseFloat(tripleMatch[1]);
      const reps = parseInt(tripleMatch[2]);
      const numSets = parseInt(tripleMatch[3]);
      for (let i = 0; i < numSets; i++) {
        sets.push({ weight, reps, duration_sec: null, distance_m: null });
      }
      return { exerciseName, sets };
    }

    // Check for "225 3x5" pattern (weight then SETSxREPS)
    const weightSetsReps = numbersPart.match(/^(\d+\.?\d*)\s+(\d+)\s*x\s*(\d+)$/i);
    if (weightSetsReps) {
      const weight = parseFloat(weightSetsReps[1]);
      const numSets = parseInt(weightSetsReps[2]);
      const reps = parseInt(weightSetsReps[3]);
      for (let i = 0; i < numSets; i++) {
        sets.push({ weight, reps, duration_sec: null, distance_m: null });
      }
      return { exerciseName, sets };
    }

    // Standard WxR pairs (comma separated: "185x8, 185x8, 185x6")
    for (const pair of wxrPairs) {
      const m = pair.match(/(\d+\.?\d*)\s*x\s*(\d+)/i);
      if (m) {
        sets.push({ weight: parseFloat(m[1]), reps: parseInt(m[2]), duration_sec: null, distance_m: null });
      }
    }
    return sets.length > 0 ? { exerciseName, sets } : null;
  }

  return null;
}

// ============================================================
// LLM PARSER (Tier 2 — fallback for freeform text)
// ============================================================

const PARSE_SYSTEM = `You are a workout log parser. Extract exercises and sets from the user's message.
Return ONLY valid JSON array. Each element: { "exercise": "exercise name", "sets": [{ "weight": number|null, "reps": number|null, "duration_sec": number|null, "distance_m": number|null }] }
Rules:
- Convert miles to meters (1 mile = 1609.34m)
- Convert minutes to seconds for duration
- weight in lbs unless user says kg
- If user says "3x5" that means 3 sets of 5 reps
- If user says "185x8" that means 1 set of 8 reps at 185 lbs
- If user says "185x8x3" that means 3 sets of 8 reps at 185 lbs
- "rucked 4 miles 45lbs" = rucking, distance 6437m, weight 45
- Return empty array [] if you cannot parse any exercises`;

async function llmParse(text) {
  try {
    const raw = await callHaiku(PARSE_SYSTEM, text, 500, 'workout-parse');
    const cleaned = raw.trim().replace(/```json\n?/g, '').replace(/```/g, '').trim();
    return JSON.parse(cleaned);
  } catch (e) {
    console.error('[Workout] LLM parse failed:', e.message);
    return null;
  }
}

// ============================================================
// PHOTO INTAKE (Phase 1 — screenshot → vision → parse → confirm)
// ============================================================

/**
 * Handle a workout photo: extract exercises via Vision API, present for confirmation.
 * Called from server.js when photo has exercise context.
 */
async function handleWorkoutPhoto(incoming, userId, user, channel, replyTo) {
  try {
    // Download photo from Telegram
    const telegramChannel = require('../channels/telegram');
    const tgBot = telegramChannel.bot();
    if (!tgBot || !incoming.mediaFileId) {
      return { response: "Couldn't access that photo. Try again?", dbAction: null };
    }

    const fileInfo = await tgBot.getFile(incoming.mediaFileId);
    const fileUrl = 'https://api.telegram.org/file/bot' + config.telegram.botToken + '/' + fileInfo.file_path;
    const https = require('https');
    const photoBuffer = await new Promise((resolve, reject) => {
      https.get(fileUrl, (res) => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      });
    });

    // Vision API: extract exercises
    const visionPrompt = 'Extract all exercises from this workout plan image. For each exercise return: name, sets, reps, weight (if visible), rest period (if visible). Return as a JSON array. Format: [{"name":"Bench Press","sets":4,"reps":8,"weight":185,"rest_seconds":90}]. If weight or rest is not visible, use null. Return ONLY the JSON array, nothing else.';

    const raw = await callClaudeVision(visionPrompt, photoBuffer, 'image/jpeg', 1000, 'workout-photo-vision');
    console.log('[Workout/Photo] Vision result:', raw.substring(0, 200));

    // Parse the response
    const cleaned = raw.trim().replace(/```json\n?/g, '').replace(/```/g, '').trim();
    let exercises;
    try {
      exercises = JSON.parse(cleaned);
    } catch (parseErr) {
      const arrayMatch = cleaned.match(/\[\s*\{[\s\S]*\}\s*\]/);
      if (arrayMatch) {
        exercises = JSON.parse(arrayMatch[0]);
      } else {
        throw new Error('No JSON array found in vision response');
      }
    }

    if (!Array.isArray(exercises) || exercises.length === 0) {
      return { response: "Couldn't extract any exercises from that image. Try a clearer photo or type them out.", dbAction: null };
    }

    // Format for user confirmation
    let display = `I see ${exercises.length} exercise${exercises.length > 1 ? 's' : ''}:\n\n`;
    exercises.forEach((ex, i) => {
      let line = `${i + 1}. ${ex.name}: ${ex.sets || '?'}x${ex.reps || '?'}`;
      if (ex.weight) line += ` @ ${ex.weight} lbs`;
      if (ex.rest_seconds) line += ` (${ex.rest_seconds}s rest)`;
      display += line + '\n';
    });
    display += '\nLook right?';

    // Store parsed exercises in pending handler for confirmation
    const telegramId = user.telegram_id;
    await db.setPendingHandler(userId, 'workout_photo_confirm', JSON.stringify({ exercises }));

    return {
      response: display,
      dbAction: null,
      keyboard: [
        [
          { text: 'Confirm & Log', callback_data: 'workout_photo_confirm' },
          { text: 'Confirm & Save Program', callback_data: 'workout_photo_save_program' },
        ],
        [{ text: 'Cancel', callback_data: 'workout_photo_cancel' }],
      ],
    };
  } catch (err) {
    console.error('[Workout/Photo] Vision processing failed:', err.message);
    return { response: "Couldn't read that workout image. Try typing the exercises instead.", dbAction: null };
  }
}

// ============================================================
// SESSION MANAGEMENT
// ============================================================

/**
 * Get or create today's workout session for a user
 */
async function getOrCreateSession(userId, programId, programDayId) {
  // Check for existing session today
  const existing = await db.queryOne(
    `SELECT id, started_at, finished_at FROM workout_sessions
     WHERE telegram_id = $1
       AND started_at >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date
       AND finished_at IS NULL
     ORDER BY started_at DESC LIMIT 1`,
    [userId]
  );
  if (existing) return existing;

  // Create new session
  const result = await db.query(
    `INSERT INTO workout_sessions (telegram_id, program_id, program_day_id)
     VALUES ($1, $2, $3) RETURNING id, started_at`,
    [userId, programId || null, programDayId || null]
  );
  return result.rows[0];
}

/**
 * Finish a workout session and generate summary
 */
async function finishSession(sessionId) {
  const session = await db.queryOne('SELECT * FROM workout_sessions WHERE id = $1', [sessionId]);
  if (!session) return null;

  const setsResult = await db.query(
    `SELECT es.*, el.name as exercise_name
     FROM exercise_sets es
     JOIN exercise_library el ON el.id = es.exercise_id
     WHERE es.session_id = $1
     ORDER BY es.logged_at, es.set_number`,
    [sessionId]
  );

  const startedAt = new Date(session.started_at);
  const now = new Date();
  const durationMin = Math.round((now - startedAt) / 60000);

  await db.query(
    `UPDATE workout_sessions SET finished_at = NOW(), duration_min = $2 WHERE id = $1`,
    [sessionId, durationMin]
  );

  return { session, sets: setsResult.rows, durationMin };
}

// ============================================================
// PROGRESSIVE OVERLOAD / PR DETECTION (Phase 4)
// ============================================================

/**
 * Get last session data for a specific exercise
 */
async function getLastExerciseData(userId, exerciseId, limit) {
  const result = await db.query(
    `SELECT es.weight, es.reps, es.set_number, es.rpe, es.duration_sec, es.distance_m,
            ws.started_at
     FROM exercise_sets es
     JOIN workout_sessions ws ON ws.id = es.session_id
     WHERE ws.telegram_id = $1 AND es.exercise_id = $2
     ORDER BY ws.started_at DESC, es.set_number
     LIMIT $3`,
    [userId, exerciseId, limit || 20]
  );
  return result.rows;
}

/**
 * Check if a set is a PR and log it (Phase 4 enhanced)
 */
async function checkPR(userId, exerciseId, weight, reps, sessionId, exerciseName) {
  if (!weight || !reps) return { isPR: false };
  const estimated1rm = weight * (1 + reps / 30); // Epley formula

  const result = await db.queryOne(
    `SELECT MAX(es.weight * (1 + es.reps::numeric / 30)) as best_e1rm
     FROM exercise_sets es
     JOIN workout_sessions ws ON ws.id = es.session_id
     WHERE ws.telegram_id = $1 AND es.exercise_id = $2
       AND es.weight IS NOT NULL AND es.reps IS NOT NULL`,
    [userId, exerciseId]
  );

  if (!result || !result.best_e1rm) return { isPR: true, firstTime: true }; // First time = PR

  const prevBest = parseFloat(result.best_e1rm);
  if (estimated1rm > prevBest) {
    // Log the PR
    try {
      await db.query(
        `INSERT INTO pr_log (telegram_id, exercise_id, exercise_name, weight, reps, estimated_1rm, previous_best_1rm, session_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [userId, exerciseId, exerciseName || 'Unknown', weight, reps, estimated1rm, prevBest, sessionId || null]
      );
    } catch (e) {
      console.error('[Workout] PR log insert failed:', e.message);
    }
    return { isPR: true, firstTime: false, estimated1rm, previousBest: prevBest };
  }
  return { isPR: false };
}

/**
 * Generate progressive overload comparison (Phase 4)
 * Compares current sets to last session for same exercise.
 */
async function getProgressionNote(userId, exerciseId, currentSets, exerciseName) {
  // Get the previous session's data (excluding today)
  const history = await db.query(
    `SELECT es.weight, es.reps, es.set_number, ws.started_at
     FROM exercise_sets es
     JOIN workout_sessions ws ON ws.id = es.session_id
     WHERE ws.telegram_id = $1 AND es.exercise_id = $2
       AND ws.started_at < (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date
     ORDER BY ws.started_at DESC, es.set_number
     LIMIT 20`,
    [userId, exerciseId]
  );

  if (history.rows.length === 0) return null;

  // Group by session — take only the most recent session
  const lastSessionDate = history.rows[0].started_at;
  const lastSets = history.rows.filter(r =>
    new Date(r.started_at).toDateString() === new Date(lastSessionDate).toDateString()
  );

  if (lastSets.length === 0) return null;

  // Compare: total volume (weight * reps) for the exercise
  const currVolume = currentSets.reduce((sum, s) => sum + (s.weight || 0) * (s.reps || 0), 0);
  const prevVolume = lastSets.reduce((sum, s) => sum + (parseFloat(s.weight) || 0) * (parseInt(s.reps) || 0), 0);

  if (currVolume === 0 && prevVolume === 0) return null;

  // Compare best set (heaviest weight * most reps)
  const currBest = currentSets.reduce((best, s) => {
    const v = (s.weight || 0) * (s.reps || 0);
    return v > best.v ? { w: s.weight, r: s.reps, v } : best;
  }, { w: 0, r: 0, v: 0 });

  const prevBest = lastSets.reduce((best, s) => {
    const v = (parseFloat(s.weight) || 0) * (parseInt(s.reps) || 0);
    return v > best.v ? { w: parseFloat(s.weight), r: parseInt(s.reps), v } : best;
  }, { w: 0, r: 0, v: 0 });

  if (currBest.w && prevBest.w) {
    if (currBest.w > prevBest.w) {
      return `${exerciseName}: ${prevBest.w}x${prevBest.r} -> ${currBest.w}x${currBest.r}. Weight up. Progressive overload.`;
    } else if (currBest.w === prevBest.w && currBest.r > prevBest.r) {
      return `${exerciseName}: ${prevBest.w}x${prevBest.r} -> ${currBest.w}x${currBest.r}. One more rep. Progressive overload.`;
    } else if (currVolume < prevVolume && prevVolume > 0) {
      const dropPct = Math.round((1 - currVolume / prevVolume) * 100);
      if (dropPct > 10) {
        return `${exerciseName}: volume down ${dropPct}%. Could be fatigue or a deload — not a problem.`;
      }
    }
  }

  return null;
}

/**
 * Calculate total volume for a session
 */
function calculateVolume(sets) {
  return sets.reduce((total, s) => {
    if (s.weight && s.reps) return total + (parseFloat(s.weight) * parseInt(s.reps));
    return total;
  }, 0);
}

/**
 * Format sets for display: "185x8, 185x8, 185x6"
 */
function formatSets(sets) {
  return sets.map(s => {
    if (s.weight && s.reps) return `${s.weight}x${s.reps}`;
    if (s.duration_sec) {
      const mins = Math.floor(s.duration_sec / 60);
      const secs = s.duration_sec % 60;
      if (mins > 0 && secs > 0) return `${mins}m${secs}s`;
      if (mins > 0) return `${mins} min`;
      return `${s.duration_sec}s`;
    }
    if (s.distance_m) {
      const miles = (s.distance_m / 1609.34).toFixed(1);
      return `${miles} mi`;
    }
    if (s.reps) return `${s.reps} reps`;
    return '1 set';
  }).join(', ');
}

// ============================================================
// COACHING FEEDBACK GENERATOR
// ============================================================

const COACHING_SYSTEM = `You are Billy, a fitness coaching goat (literally a goat emoji personality). Give brief, actionable post-workout feedback.
Be encouraging but honest. Use data provided. Keep it under 100 words. End with a goat emoji.
Never use: "journey", "transformation", "You got this!", "crushing it", "king", "queen", "brother", "bro", "LET'S GO!"
Focus on: progressive overload, volume trends, form cues, recovery.
If they hit a PR, celebrate it.
If volume dropped, note it gently and suggest causes (sleep, nutrition, deload needed).
Never auto-modify their program. Suggest deloads conversationally if warranted.`;

async function generateCoachingNote(userId, sessionData) {
  try {
    const { sets, durationMin } = sessionData;
    if (!sets || sets.length === 0) return null;

    // Group sets by exercise
    const exerciseGroups = {};
    for (const s of sets) {
      if (!exerciseGroups[s.exercise_name]) exerciseGroups[s.exercise_name] = [];
      exerciseGroups[s.exercise_name].push(s);
    }

    let context = `Workout duration: ${durationMin} min\n`;
    const totalVolume = calculateVolume(sets);
    context += `Total volume: ${totalVolume.toLocaleString()} lbs\n\n`;

    for (const [name, exSets] of Object.entries(exerciseGroups)) {
      context += `${name}: ${formatSets(exSets)}`;
      const history = await getLastExerciseData(userId, exSets[0].exercise_id, 10);
      const prevSession = history.filter(h =>
        new Date(h.started_at).toDateString() !== new Date(sessionData.session.started_at).toDateString()
      );
      if (prevSession.length > 0) {
        context += ` (last: ${formatSets(prevSession)})`;
      }
      context += '\n';
    }

    const prNames = [...new Set(sets.filter(s => s.is_pr).map(s => s.exercise_name))];
    if (prNames.length > 0) {
      context += '\nPRs hit: ' + prNames.join(', ');
    }

    const note = await callHaiku(COACHING_SYSTEM, context, 200, 'workout-coaching');
    return note;
  } catch (e) {
    console.error('[Workout] Coaching note failed:', e.message);
    return null;
  }
}

// ============================================================
// DELOAD DETECTION
// ============================================================

async function checkDeloadSignals(userId) {
  const sessions = await db.query(
    `SELECT ws.id, ws.program_day_id, ws.started_at,
            COALESCE(SUM(es.weight * es.reps), 0) as total_volume
     FROM workout_sessions ws
     LEFT JOIN exercise_sets es ON es.session_id = ws.id
     WHERE ws.telegram_id = $1 AND ws.finished_at IS NOT NULL
     GROUP BY ws.id, ws.program_day_id, ws.started_at
     ORDER BY ws.started_at DESC LIMIT 10`,
    [userId]
  );
  const rows = sessions.rows;
  if (rows.length < 3) return null;

  for (let i = 0; i < rows.length - 2; i++) {
    const curr = parseFloat(rows[i].total_volume);
    const prev = parseFloat(rows[i + 1].total_volume);
    const prevPrev = parseFloat(rows[i + 2].total_volume);
    if (prev > 0 && prevPrev > 0) {
      const drop1 = (prevPrev - prev) / prevPrev;
      const drop2 = (prev - curr) / prev;
      if (drop1 > 0.15 && drop2 > 0.15) {
        return { type: 'volume_drop', message: 'Volume has dropped 2 sessions in a row. Might be time for a deload week.' };
      }
    }
  }

  if (rows.length >= 4) {
    const oldest = new Date(rows[rows.length - 1].started_at);
    const newest = new Date(rows[0].started_at);
    const weeksBetween = (newest - oldest) / (7 * 24 * 60 * 60 * 1000);
    let hadBreak = false;
    for (let i = 0; i < rows.length - 1; i++) {
      const gap = (new Date(rows[i].started_at) - new Date(rows[i + 1].started_at)) / (24 * 60 * 60 * 1000);
      if (gap > 5) { hadBreak = true; break; }
    }
    if (weeksBetween >= 4 && !hadBreak) {
      return { type: 'staleness', message: "You've been grinding for " + Math.round(weeksBetween) + " weeks straight. Want me to program a deload week?" };
    }
  }

  return null;
}

// ============================================================
// MAIN HANDLER
// ============================================================

async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id;
  const telegramId = user.telegram_id;
  const message = (input.extracted || input.message || '').trim();

  // === PHOTO CONFIRM CALLBACK ===
  if (message === 'workout_photo_confirm') {
    let photoData;
    try { photoData = JSON.parse(user.pending_handler_data); } catch (e) {
      await db.clearPendingHandler(userId);
      return { response: "Session expired. Send the photo again.", dbAction: null };
    }

    // Create session and log all exercises
    const session = await getOrCreateSession(telegramId, null, null);
    const parsed = photoData.exercises.map(ex => ({
      exerciseName: ex.name,
      sets: Array(ex.sets || 1).fill(null).map(() => ({
        weight: ex.weight || null,
        reps: ex.reps || null,
        duration_sec: null,
        distance_m: null,
      })),
    }));

    await db.clearPendingHandler(userId);
    return await logParsedSets(userId, telegramId, session.id, parsed, null);
  }

  // === PHOTO SAVE AS PROGRAM ===
  if (message === 'workout_photo_save_program') {
    let photoData;
    try { photoData = JSON.parse(user.pending_handler_data); } catch (e) {
      await db.clearPendingHandler(userId);
      return { response: "Session expired. Send the photo again.", dbAction: null };
    }

    // Build a program description from the parsed exercises and use the existing program parser
    const exercises = photoData.exercises;
    let desc = 'Workout Day:\n';
    for (const ex of exercises) {
      desc += `${ex.name} ${ex.sets || '?'}x${ex.reps || '?'}${ex.weight ? ' @ ' + ex.weight : ''}\n`;
    }

    await db.clearPendingHandler(userId);
    return await parseAndCreateProgram(userId, telegramId, desc);
  }

  // === PHOTO CANCEL ===
  if (message === 'workout_photo_cancel') {
    await db.clearPendingHandler(userId);
    return { response: "Cancelled. Send another photo or log manually.", dbAction: null };
  }

  // === CUSTOM EXERCISE MUSCLE GROUP CALLBACK (Phase 2) ===
  if (message.startsWith('workout_muscle_')) {
    const muscleGroup = message.replace('workout_muscle_', '');
    let pendingData;
    try { pendingData = JSON.parse(user.pending_handler_data); } catch (e) {
      await db.clearPendingHandler(userId);
      return { response: "Session expired. Try logging again.", dbAction: null };
    }

    // Map button value to muscle groups and exercise type
    const muscleMap = {
      chest: { groups: ['chest'], type: 'strength' },
      back: { groups: ['back', 'lats'], type: 'strength' },
      legs: { groups: ['quads', 'glutes', 'hamstrings'], type: 'strength' },
      shoulders: { groups: ['shoulders', 'deltoids'], type: 'strength' },
      arms: { groups: ['biceps', 'triceps'], type: 'strength' },
      core: { groups: ['core', 'abs'], type: 'strength' },
      full_body: { groups: ['full body'], type: 'hybrid' },
      cardio: { groups: ['cardiovascular'], type: 'cardio' },
    };

    const mapping = muscleMap[muscleGroup] || { groups: [muscleGroup], type: 'strength' };
    const exName = pendingData.exerciseName;
    const titleName = exName.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

    // Save to user_exercises
    await saveUserExercise(telegramId, titleName, mapping.groups, null, mapping.type);

    // Also create in exercise_library so it works with exercise_sets FK
    const exercise = await createCustomExercise(titleName, telegramId, muscleGroup);

    // Now log the original sets that were pending
    if (pendingData.sessionId && pendingData.sets) {
      await db.clearPendingHandler(userId);
      const parsed = [{ exerciseName: titleName, sets: pendingData.sets }];
      return await logParsedSets(userId, telegramId, pendingData.sessionId, parsed, pendingData.guidedState || null);
    }

    await db.clearPendingHandler(userId);
    return {
      response: `${titleName} = ${mapping.groups.join(', ')}, ${mapping.type}. Saved to your library.`,
      dbAction: null,
    };
  }

  // === CALLBACK HANDLERS ===

  // Exercise button tap — show workout options
  if (message === 'exercise_prompt') {
    if (!user.exercise_plan_set) {
      const exerciseHandler = require('./exercise');
      return exerciseHandler.handle(input, user);
    }

    const program = await db.queryOne(
      'SELECT * FROM workout_programs WHERE telegram_id = $1 AND is_active = true',
      [telegramId]
    );

    if (program) {
      const days = await db.query(
        'SELECT id, day_name, day_order FROM program_days WHERE program_id = $1 ORDER BY day_order',
        [program.id]
      );

      const lastSession = await db.queryOne(
        `SELECT pd.day_order, pd.day_name FROM workout_sessions ws
         JOIN program_days pd ON pd.id = ws.program_day_id
         WHERE ws.telegram_id = $1 AND ws.finished_at IS NOT NULL
         ORDER BY ws.started_at DESC LIMIT 1`,
        [telegramId]
      );

      let nextDay = days.rows[0];
      if (lastSession) {
        const nextOrder = (lastSession.day_order % days.rows.length) + 1;
        nextDay = days.rows.find(d => d.day_order === nextOrder) || days.rows[0];
      }

      const activeSession = await db.queryOne(
        `SELECT id FROM workout_sessions
         WHERE telegram_id = $1 AND finished_at IS NULL
           AND started_at >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date
         LIMIT 1`,
        [telegramId]
      );

      if (activeSession) {
        return {
          response: "You have a workout in progress. Log exercises or tap Finish when done.",
          dbAction: null,
          keyboard: [
            [{ text: 'Finish Workout', callback_data: 'workout_finish' }],
            [{ text: 'Cancel Workout', callback_data: 'workout_cancel' }],
          ],
        };
      }

      const dayButtons = days.rows.map(d => ({
        text: (d.id === nextDay.id ? '> ' : '') + d.day_name,
        callback_data: 'workout_start_' + d.id,
      }));

      const keyboard = [];
      for (let i = 0; i < dayButtons.length; i += 2) {
        keyboard.push(dayButtons.slice(i, i + 2));
      }
      keyboard.push([
        { text: 'Quick Log', callback_data: 'workout_freeform' },
        { text: 'Skip Today', callback_data: 'exercise_no' },
      ]);

      return {
        response: `${program.name}\nNext up: ${nextDay.day_name}\n\nPick a workout or quick-log sets:`,
        dbAction: null,
        keyboard,
      };
    }

    return {
      response: "No workout program set up yet. Want to describe yours or get a recommendation?",
      dbAction: null,
      keyboard: [
        [
          { text: 'Describe My Program', callback_data: 'workout_describe' },
          { text: 'Recommend One', callback_data: 'workout_recommend' },
        ],
        [
          { text: 'Just Log a Workout', callback_data: 'workout_freeform' },
          { text: 'Skip', callback_data: 'exercise_no' },
        ],
      ],
    };
  }

  // === START WORKOUT (guided mode) ===
  if (message.startsWith('workout_start_')) {
    const dayId = message.replace('workout_start_', '');

    const day = await db.queryOne(
      'SELECT pd.*, wp.id as program_id, wp.name as program_name FROM program_days pd JOIN workout_programs wp ON wp.id = pd.program_id WHERE pd.id = $1',
      [dayId]
    );
    if (!day) return { response: "Couldn't find that workout day. Try again.", dbAction: null };

    const exercises = await db.query(
      `SELECT pe.*, el.name as exercise_name
       FROM program_exercises pe
       JOIN exercise_library el ON el.id = pe.exercise_id
       WHERE pe.program_day_id = $1
       ORDER BY pe.exercise_order`,
      [dayId]
    );

    const session = await getOrCreateSession(telegramId, day.program_id, dayId);

    await db.setPendingHandler(userId, 'workout_session', JSON.stringify({
      sessionId: session.id,
      dayId: dayId,
      dayName: day.day_name,
      exercises: exercises.rows.map(e => ({
        id: e.exercise_id,
        name: e.exercise_name,
        targetSets: e.target_sets,
        targetReps: e.target_reps,
        targetWeight: e.target_weight,
      })),
      currentExerciseIdx: 0,
      currentSet: 1,
    }));

    let exerciseList = exercises.rows.map((e, i) =>
      `${i + 1}. ${e.exercise_name} — ${e.target_sets}x${e.target_reps}${e.target_weight ? ' @ ' + e.target_weight : ''}`
    ).join('\n');

    const firstEx = exercises.rows[0];
    let prompt = '';
    if (firstEx) {
      prompt = `\n\nFirst up: ${firstEx.exercise_name} — ${firstEx.target_sets}x${firstEx.target_reps}\nLog your set (weight x reps):`;
    }

    return {
      response: `${day.day_name} — Let's go.\n\n${exerciseList}${prompt}`,
      dbAction: null,
      keyboard: [
        [{ text: 'Finish Workout', callback_data: 'workout_finish' }],
      ],
    };
  }

  // === FREEFORM MODE ===
  if (message === 'workout_freeform') {
    const session = await getOrCreateSession(telegramId, null, null);
    await db.setPendingHandler(userId, 'workout_freeform', JSON.stringify({ sessionId: session.id }));

    return {
      response: "Freeform mode. Log exercises as you go:\n\"bench 185x8x4\"\n\"ohp 115x6x3, flies 30x12x3\"\n\"rucked 4 miles 45lbs\"\n\"ran 3 miles in 25 min\"\n\nTap Finish when done.",
      dbAction: null,
      keyboard: [
        [{ text: 'Finish Workout', callback_data: 'workout_finish' }],
      ],
    };
  }

  // === FINISH WORKOUT ===
  if (message === 'workout_finish') {
    const activeSession = await db.queryOne(
      `SELECT id FROM workout_sessions
       WHERE telegram_id = $1 AND finished_at IS NULL
       ORDER BY started_at DESC LIMIT 1`,
      [telegramId]
    );

    if (!activeSession) {
      await db.clearPendingHandler(userId);
      return { response: "No active workout to finish.", dbAction: null };
    }

    const result = await finishSession(activeSession.id);
    await db.clearPendingHandler(userId);

    if (!result || result.sets.length === 0) {
      return { response: "Workout ended. No sets logged.", dbAction: 'exercise_logged' };
    }

    // Mark exercise as logged for today (Base 6)
    try {
      await db.query(
        `INSERT INTO coach_checkins (telegram_id, checkin_date, exercise_logged)
         VALUES ($1::bigint, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, true)
         ON CONFLICT (telegram_id, checkin_date) DO UPDATE SET exercise_logged = true`,
        [userId]
      );
    } catch (e) {
      console.error('[Workout] Checkin update failed:', e.message);
    }

    // Group sets by exercise for display
    const groups = {};
    for (const s of result.sets) {
      if (!groups[s.exercise_name]) groups[s.exercise_name] = [];
      groups[s.exercise_name].push(s);
    }

    const totalVolume = calculateVolume(result.sets);
    let summary = `Workout done. ${result.durationMin} min.\n\n`;

    // Progressive overload notes (Phase 4)
    const progressionNotes = [];
    for (const [name, exSets] of Object.entries(groups)) {
      summary += `${name}: ${formatSets(exSets)}\n`;
      // Get progression note
      if (exSets[0] && exSets[0].exercise_id) {
        const note = await getProgressionNote(telegramId, exSets[0].exercise_id, exSets, name);
        if (note) progressionNotes.push(note);
      }
    }

    if (totalVolume > 0) {
      summary += `\nVolume: ${totalVolume.toLocaleString()} lbs`;
    }

    // PR check
    const prNames = [...new Set(result.sets.filter(s => s.is_pr).map(s => s.exercise_name))];
    if (prNames.length > 0) {
      summary += '\n\nNew PR! ' + prNames.join(', ') + ' \ud83c\udfc6';
    }

    // Progression notes
    if (progressionNotes.length > 0) {
      summary += '\n\n' + progressionNotes.join('\n');
    }

    // Check coaching mode before generating note
    const coachingMode = user.exercise_coaching_mode || 'coach';
    if (coachingMode === 'coach') {
      const coaching = await generateCoachingNote(telegramId, result);
      if (coaching) {
        summary += '\n\n' + coaching;
      }

      const deload = await checkDeloadSignals(telegramId);
      if (deload) {
        summary += '\n\n' + deload.message;
      }
    }

    return {
      response: summary,
      dbAction: 'exercise_logged',
    };
  }

  // === CANCEL WORKOUT ===
  if (message === 'workout_cancel') {
    const activeSession = await db.queryOne(
      `SELECT id FROM workout_sessions
       WHERE telegram_id = $1 AND finished_at IS NULL
       ORDER BY started_at DESC LIMIT 1`,
      [telegramId]
    );
    if (activeSession) {
      await db.query('DELETE FROM exercise_sets WHERE session_id = $1', [activeSession.id]);
      await db.query('DELETE FROM workout_sessions WHERE id = $1', [activeSession.id]);
    }
    await db.clearPendingHandler(userId);
    return { response: "Workout cancelled.", dbAction: null };
  }

  // === DESCRIBE PROGRAM ===
  if (message === 'workout_describe') {
    await db.setPendingHandler(userId, 'workout_describe');
    return {
      response: "Tell me about your program. Start with the name and how many days, then list the exercises for each day.\n\nExample:\n\"PPL 6 days\nPush: bench 4x8, OHP 3x10, flyes 3x12\nPull: rows 4x8, pulldowns 3x10, curls 3x12\nLegs: squat 4x8, RDL 3x10, leg press 3x12\"",
      dbAction: null,
    };
  }

  // === RECOMMEND PROGRAM ===
  if (message === 'workout_recommend') {
    await db.setPendingHandler(userId, 'workout_rec_goal');
    return {
      response: "What's your main training goal?",
      dbAction: null,
      keyboard: [
        [
          { text: 'Strength', callback_data: 'workout_goal_strength' },
          { text: 'Build Muscle', callback_data: 'workout_goal_hypertrophy' },
        ],
        [
          { text: 'Lose Fat', callback_data: 'workout_goal_fat_loss' },
          { text: 'General Fitness', callback_data: 'workout_goal_general_fitness' },
        ],
      ],
    };
  }

  // Program recommendation flow
  if (message.startsWith('workout_goal_')) {
    const goal = message.replace('workout_goal_', '');
    await db.setPendingHandler(userId, 'workout_rec_exp', goal);
    return {
      response: "Experience level?",
      dbAction: null,
      keyboard: [
        [
          { text: 'New to lifting', callback_data: 'workout_exp_beginner' },
          { text: 'Some experience', callback_data: 'workout_exp_intermediate' },
          { text: 'Advanced', callback_data: 'workout_exp_advanced' },
        ],
      ],
    };
  }

  if (message.startsWith('workout_exp_')) {
    const experience = message.replace('workout_exp_', '');
    const goal = user.pending_handler_data;
    await db.setPendingHandler(userId, 'workout_rec_equip', JSON.stringify({ goal, experience }));
    return {
      response: "What equipment do you have access to?",
      dbAction: null,
      keyboard: [
        [
          { text: 'Full gym', callback_data: 'workout_equip_full_gym' },
          { text: 'Home dumbbells', callback_data: 'workout_equip_home_dumbbells' },
          { text: 'Bodyweight only', callback_data: 'workout_equip_bodyweight' },
        ],
      ],
    };
  }

  if (message.startsWith('workout_equip_')) {
    const equipment = message.replace('workout_equip_', '');
    let recData;
    try { recData = JSON.parse(user.pending_handler_data); } catch (e) { recData = {}; }
    await db.setPendingHandler(userId, 'workout_rec_days', JSON.stringify({ ...recData, equipment }));
    return {
      response: "How many days can you train?",
      dbAction: null,
      keyboard: [
        [
          { text: '3', callback_data: 'workout_days_3' },
          { text: '4', callback_data: 'workout_days_4' },
          { text: '5', callback_data: 'workout_days_5' },
          { text: '6', callback_data: 'workout_days_6' },
        ],
      ],
    };
  }

  if (message.startsWith('workout_days_')) {
    const days = parseInt(message.replace('workout_days_', ''));
    let recData;
    try { recData = JSON.parse(user.pending_handler_data); } catch (e) { recData = {}; }

    const template = await db.queryOne(
      `SELECT * FROM program_templates
       WHERE days_per_week = $1
         AND (goal = $2 OR goal = 'general_fitness')
         AND (equipment = $3 OR equipment = 'full_gym')
         AND (experience_level = $4 OR experience_level = 'intermediate')
       ORDER BY
         CASE WHEN goal = $2 THEN 0 ELSE 1 END,
         CASE WHEN equipment = $3 THEN 0 ELSE 1 END,
         CASE WHEN experience_level = $4 THEN 0 ELSE 1 END,
         popularity DESC
       LIMIT 1`,
      [days, recData.goal, recData.equipment, recData.experience]
    );

    if (!template) {
      await db.clearPendingHandler(userId);
      return {
        response: "I don't have a perfect template match for that combination. Try describing your program instead.",
        dbAction: null,
        keyboard: [[{ text: 'Describe My Program', callback_data: 'workout_describe' }]],
      };
    }

    const data = template.template_data;
    let display = `${template.name}\n${template.description}\n\n`;
    for (const day of data.days) {
      display += `${day.day_name}:\n`;
      for (const ex of day.exercises) {
        display += `  ${ex.name} — ${ex.sets}x${ex.reps}\n`;
      }
      display += '\n';
    }

    await db.setPendingHandler(userId, 'workout_rec_confirm', JSON.stringify({ templateId: template.id }));

    return {
      response: display.trim(),
      dbAction: null,
      keyboard: [
        [
          { text: 'Accept Program', callback_data: 'workout_accept_template' },
          { text: 'Show Others', callback_data: 'workout_recommend' },
        ],
        [{ text: 'Describe My Own', callback_data: 'workout_describe' }],
      ],
    };
  }

  // === ACCEPT TEMPLATE ===
  if (message === 'workout_accept_template') {
    let recData;
    try { recData = JSON.parse(user.pending_handler_data); } catch (e) { recData = {}; }

    if (!recData.templateId) {
      await db.clearPendingHandler(userId);
      return { response: "Something went wrong. Try again.", dbAction: null };
    }

    const template = await db.queryOne('SELECT * FROM program_templates WHERE id = $1', [recData.templateId]);
    if (!template) {
      await db.clearPendingHandler(userId);
      return { response: "Template not found. Try again.", dbAction: null };
    }

    const program = await createProgramFromTemplate(telegramId, template);

    await db.query('UPDATE program_templates SET popularity = popularity + 1 WHERE id = $1', [template.id]);

    await db.query(
      'UPDATE coach_users SET exercise_plan_set = true WHERE phone_number = $1 OR telegram_id::text = $1',
      [userId]
    );

    await db.clearPendingHandler(userId);

    return {
      response: `${template.name} locked in. ${template.days_per_week} days/week. I'll track your workouts and watch for progression.`,
      dbAction: 'exercise_plan_set',
    };
  }

  // === GUIDED SESSION: user is logging sets during a workout ===
  if (user.pending_handler === 'workout_session') {
    let sessionState;
    try { sessionState = JSON.parse(user.pending_handler_data); } catch (e) {
      await db.clearPendingHandler(userId);
      return { response: "Session state lost. Start a new workout.", dbAction: null };
    }

    const parsed = regexParse(message);
    if (parsed && parsed.length > 0) {
      return await logParsedSets(userId, telegramId, sessionState.sessionId, parsed, sessionState);
    }

    const llmResult = await llmParse(message);
    if (llmResult && llmResult.length > 0) {
      const converted = [];
      for (const item of llmResult) {
        converted.push({ exerciseName: item.exercise, sets: item.sets });
      }
      return await logParsedSets(userId, telegramId, sessionState.sessionId, converted, sessionState);
    }

    if (/^(next|skip|done with this)/i.test(message)) {
      return advanceExercise(userId, sessionState);
    }

    return {
      response: "Couldn't parse that. Try: \"185x8\" or \"135 3x5\" or \"185x8x4\" or tap Finish.",
      dbAction: null,
      keyboard: [
        [{ text: 'Finish Workout', callback_data: 'workout_finish' }],
        [{ text: 'Skip Exercise', callback_data: 'workout_skip_exercise' }],
      ],
    };
  }

  // === FREEFORM SESSION: user is logging sets without a program ===
  if (user.pending_handler === 'workout_freeform') {
    let sessionData;
    try { sessionData = JSON.parse(user.pending_handler_data); } catch (e) {
      await db.clearPendingHandler(userId);
      return { response: "Session state lost. Start a new workout.", dbAction: null };
    }

    const parsed = regexParse(message);
    if (parsed && parsed.length > 0) {
      return await logParsedSets(userId, telegramId, sessionData.sessionId, parsed, null);
    }

    const llmResult = await llmParse(message);
    if (llmResult && llmResult.length > 0) {
      const converted = [];
      for (const item of llmResult) {
        converted.push({ exerciseName: item.exercise, sets: item.sets });
      }
      return await logParsedSets(userId, telegramId, sessionData.sessionId, converted, null);
    }

    return {
      response: "Couldn't parse that. Try: \"bench 185x8x4, ohp 115x6x3\" or \"rucked 4 miles 45lbs\"",
      dbAction: null,
      keyboard: [[{ text: 'Finish Workout', callback_data: 'workout_finish' }]],
    };
  }

  // === DESCRIBE PROGRAM: user is pasting their program ===
  if (user.pending_handler === 'workout_describe') {
    return await parseAndCreateProgram(userId, telegramId, message);
  }

  // === PROGRAM QUERIES ===
  if (message === 'workout_show_program' || /^(show|what'?s?) my (program|workout|routine)/i.test(message)) {
    return await showProgram(telegramId);
  }

  // === SKIP EXERCISE (guided mode) ===
  if (message === 'workout_skip_exercise') {
    if (user.pending_handler === 'workout_session') {
      let sessionState;
      try { sessionState = JSON.parse(user.pending_handler_data); } catch (e) {
        return { response: "Session state lost.", dbAction: null };
      }
      return advanceExercise(userId, sessionState);
    }
    return { response: "No active guided workout.", dbAction: null };
  }

  // === HISTORY QUERY ===
  if (/^what (did|was|were)\b.+\b(last|previous|yesterday)/i.test(message)) {
    return await handleHistoryQuery(telegramId, message);
  }

  // === FALLBACK: treat as freeform logging if there's an active session ===
  const activeSession = await db.queryOne(
    `SELECT id FROM workout_sessions
     WHERE telegram_id = $1 AND finished_at IS NULL
     ORDER BY started_at DESC LIMIT 1`,
    [telegramId]
  );

  if (activeSession) {
    const parsed = regexParse(message);
    if (parsed && parsed.length > 0) {
      return await logParsedSets(userId, telegramId, activeSession.id, parsed, null);
    }

    const llmResult = await llmParse(message);
    if (llmResult && llmResult.length > 0) {
      const converted = llmResult.map(item => ({ exerciseName: item.exercise, sets: item.sets }));
      return await logParsedSets(userId, telegramId, activeSession.id, converted, null);
    }
  }

  // === ULTIMATE FALLBACK ===
  const exerciseHandler = require('./exercise');
  return exerciseHandler.handle(input, user);
}

// ============================================================
// HELPER: Log parsed sets to database (Phase 2 + 4 enhanced)
// ============================================================

async function logParsedSets(userId, telegramId, sessionId, parsed, guidedState) {
  let responseLines = [];
  let anyPR = false;
  let prDetails = [];
  let progressionNotes = [];

  for (const item of parsed) {
    // Match exercise — check library + user_exercises (Phase 2)
    let exercise = await matchExercise(item.exerciseName, telegramId);

    if (!exercise) {
      // Unknown exercise — ask what it targets (Phase 2)
      const titleName = item.exerciseName.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
      await db.setPendingHandler(userId, 'workout_muscle_select', JSON.stringify({
        exerciseName: item.exerciseName,
        sets: item.sets,
        sessionId,
        guidedState,
      }));

      return {
        response: `${titleName} — that's new. What does it mainly target?`,
        dbAction: null,
        keyboard: [
          [
            { text: 'Chest', callback_data: 'workout_muscle_chest' },
            { text: 'Back', callback_data: 'workout_muscle_back' },
            { text: 'Legs', callback_data: 'workout_muscle_legs' },
          ],
          [
            { text: 'Shoulders', callback_data: 'workout_muscle_shoulders' },
            { text: 'Arms', callback_data: 'workout_muscle_arms' },
            { text: 'Core', callback_data: 'workout_muscle_core' },
          ],
          [
            { text: 'Full Body', callback_data: 'workout_muscle_full_body' },
            { text: 'Cardio', callback_data: 'workout_muscle_cardio' },
          ],
        ],
      };
    }

    // If it's a user_exercise, ensure it exists in exercise_library too (for FK)
    if (exercise.source === 'user') {
      const libMatch = await matchExercise(item.exerciseName, null); // check library only
      if (!libMatch) {
        const libEx = await createCustomExercise(
          exercise.name,
          telegramId,
          exercise.userExercise.exercise_type || 'push'
        );
        exercise = { id: libEx.id, name: libEx.name, source: 'library' };
      } else {
        exercise = libMatch;
      }
    }

    // Get current max set number
    const maxSet = await db.queryOne(
      'SELECT COALESCE(MAX(set_number), 0) as max_set FROM exercise_sets WHERE session_id = $1 AND exercise_id = $2',
      [sessionId, exercise.id]
    );
    let setNum = parseInt(maxSet.max_set) + 1;

    // Insert each set
    for (const s of item.sets) {
      // Check PR (Phase 4 enhanced)
      let isPR = false;
      if (s.weight && s.reps) {
        const prResult = await checkPR(telegramId, exercise.id, s.weight, s.reps, sessionId, exercise.name);
        isPR = prResult.isPR;
        if (isPR && !prResult.firstTime) {
          anyPR = true;
          prDetails.push(`${exercise.name} ${s.weight}x${s.reps} \ud83c\udfc6`);
        }
      }

      await db.query(
        `INSERT INTO exercise_sets (session_id, exercise_id, set_number, weight, reps, duration_sec, distance_m, set_type, is_pr)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'working', $8)`,
        [sessionId, exercise.id, setNum, s.weight, s.reps, s.duration_sec, s.distance_m, isPR]
      );
      setNum++;
    }

    // Format response line
    let line = `${exercise.name}: ${formatSets(item.sets)}`;

    // Get comparison data (Phase 4)
    const history = await getLastExerciseData(telegramId, exercise.id, 20);
    const prevSets = history.filter(h => {
      const hDate = new Date(h.started_at).toDateString();
      const today = new Date().toLocaleDateString('en-US', {timeZone: 'America/Los_Angeles', weekday: 'short', year: 'numeric', month: 'short', day: '2-digit'});
      return hDate !== today;
    });

    if (prevSets.length > 0) {
      line += ` (last: ${formatSets(prevSets.slice(0, item.sets.length))})`;
    }

    responseLines.push(line);

    // Get progression note (Phase 4)
    const progNote = await getProgressionNote(telegramId, exercise.id, item.sets, exercise.name);
    if (progNote) progressionNotes.push(progNote);
  }

  // Mark exercise logged for Base 6
  try {
    await db.query(
      `INSERT INTO coach_checkins (telegram_id, checkin_date, exercise_logged)
       VALUES ($1::bigint, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, true)
       ON CONFLICT (telegram_id, checkin_date) DO UPDATE SET exercise_logged = true`,
      [userId]
    );
  } catch (e) {
    console.error('[Workout] Checkin update failed:', e.message);
  }

  let response = 'Logged:\n' + responseLines.join('\n');

  // PR announcements (Phase 4)
  if (prDetails.length > 0) {
    response += '\n\nNew PR! ' + prDetails.join(', ');
  }

  // Progression notes (Phase 4)
  if (progressionNotes.length > 0) {
    response += '\n\n' + progressionNotes.join('\n');
  }

  // If guided mode, advance to next exercise prompt
  if (guidedState && guidedState.exercises) {
    const nextIdx = guidedState.currentExerciseIdx + 1;
    if (nextIdx < guidedState.exercises.length) {
      const nextEx = guidedState.exercises[nextIdx];
      response += `\n\nNext: ${nextEx.name} — ${nextEx.targetSets}x${nextEx.targetReps}${nextEx.targetWeight ? ' @ ' + nextEx.targetWeight : ''}`;
      guidedState.currentExerciseIdx = nextIdx;
      guidedState.currentSet = 1;
      await db.setPendingHandler(
        userId, 'workout_session', JSON.stringify(guidedState)
      );
    } else {
      response += '\n\nAll exercises done. Tap Finish to wrap up.';
    }
  }

  return {
    response,
    dbAction: 'exercise_logged',
    keyboard: [[{ text: 'Finish Workout', callback_data: 'workout_finish' }]],
  };
}

// ============================================================
// HELPER: Advance to next exercise in guided mode
// ============================================================

function advanceExercise(userId, sessionState) {
  const nextIdx = sessionState.currentExerciseIdx + 1;
  if (nextIdx >= sessionState.exercises.length) {
    return {
      response: "That's the last exercise. Tap Finish to wrap up.",
      dbAction: null,
      keyboard: [[{ text: 'Finish Workout', callback_data: 'workout_finish' }]],
    };
  }

  const nextEx = sessionState.exercises[nextIdx];
  sessionState.currentExerciseIdx = nextIdx;
  sessionState.currentSet = 1;
  db.setPendingHandler(userId, 'workout_session', JSON.stringify(sessionState));

  return {
    response: `${nextEx.name} — ${nextEx.targetSets}x${nextEx.targetReps}${nextEx.targetWeight ? ' @ ' + nextEx.targetWeight : ''}\nLog your sets:`,
    dbAction: null,
    keyboard: [
      [{ text: 'Skip Exercise', callback_data: 'workout_skip_exercise' }],
      [{ text: 'Finish Workout', callback_data: 'workout_finish' }],
    ],
  };
}

// ============================================================
// HELPER: Parse program description and create program
// ============================================================

async function parseAndCreateProgram(userId, telegramId, message) {
  const PROGRAM_PARSE_SYSTEM = `Parse a workout program description into structured JSON.
Return ONLY valid JSON: {
  "name": "program name",
  "days_per_week": number,
  "days": [
    {
      "day_name": "Push Day",
      "exercises": [
        { "name": "Bench Press", "sets": 4, "reps": "8-10" }
      ]
    }
  ]
}
If the user only describes one day, that's fine. Return what they gave you.
Infer the program name from context (e.g., "PPL" = "Push Pull Legs").
Normalize exercise names to their full version (e.g., "bench" = "Bench Press", "OHP" = "Overhead Press").`;

  try {
    const raw = await callSonnet(PROGRAM_PARSE_SYSTEM, message, 1500, 'workout-program-parse');
    const cleaned = raw.trim().replace(/```json\n?/g, '').replace(/```/g, '').trim();
    const programData = JSON.parse(cleaned);

    await db.query(
      'UPDATE workout_programs SET is_active = false WHERE telegram_id = $1',
      [telegramId]
    );

    const progResult = await db.query(
      `INSERT INTO workout_programs (telegram_id, name, days_per_week, source)
       VALUES ($1, $2, $3, 'user') RETURNING id`,
      [telegramId, programData.name || 'My Program', programData.days_per_week || programData.days.length]
    );
    const programId = progResult.rows[0].id;

    for (let i = 0; i < programData.days.length; i++) {
      const day = programData.days[i];
      const dayResult = await db.query(
        `INSERT INTO program_days (program_id, day_name, day_order)
         VALUES ($1, $2, $3) RETURNING id`,
        [programId, day.day_name || `Day ${i + 1}`, i + 1]
      );
      const dayId = dayResult.rows[0].id;

      for (let j = 0; j < (day.exercises || []).length; j++) {
        const ex = day.exercises[j];
        let exercise = await matchExercise(ex.name, telegramId);
        if (!exercise) {
          exercise = await createCustomExercise(ex.name, telegramId, 'push');
        }
        if (exercise.source === 'user') {
          const libMatch = await matchExercise(ex.name, null);
          if (!libMatch) exercise = await createCustomExercise(ex.name, telegramId, 'push');
          else exercise = libMatch;
        }
        await db.query(
          `INSERT INTO program_exercises (program_day_id, exercise_id, exercise_order, target_sets, target_reps, target_weight)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [dayId, exercise.id, j + 1, ex.sets || null, ex.reps || null, ex.weight || null]
        );
      }
    }

    await db.query(
      'UPDATE coach_users SET exercise_plan_set = true WHERE phone_number = $1 OR telegram_id::text = $1',
      [userId]
    );

    await db.clearPendingHandler(userId);

    let confirm = `Program saved: ${programData.name || 'My Program'}\n\n`;
    for (const day of programData.days) {
      confirm += `${day.day_name}:\n`;
      for (const ex of day.exercises || []) {
        confirm += `  ${ex.name} — ${ex.sets || '?'}x${ex.reps || '?'}\n`;
      }
      confirm += '\n';
    }
    confirm += `Tap Exercise when you're ready to train.`;

    return { response: confirm, dbAction: 'exercise_plan_set' };
  } catch (e) {
    console.error('[Workout] Program parse failed:', e.message);
    return {
      response: "Couldn't parse that program. Try a simpler format:\n\n\"Push: bench 4x8, OHP 3x10, flyes 3x12\nPull: rows 4x8, pulldowns 3x10\nLegs: squat 4x8, RDL 3x10\"",
      dbAction: null,
    };
  }
}

// ============================================================
// HELPER: Create program from template
// ============================================================

async function createProgramFromTemplate(telegramId, template) {
  await db.query('UPDATE workout_programs SET is_active = false WHERE telegram_id = $1', [telegramId]);

  const progResult = await db.query(
    `INSERT INTO workout_programs (telegram_id, name, days_per_week, source)
     VALUES ($1, $2, $3, 'template') RETURNING id`,
    [telegramId, template.name, template.days_per_week]
  );
  const programId = progResult.rows[0].id;

  const data = template.template_data;
  for (let i = 0; i < data.days.length; i++) {
    const day = data.days[i];
    const dayResult = await db.query(
      `INSERT INTO program_days (program_id, day_name, day_order)
       VALUES ($1, $2, $3) RETURNING id`,
      [programId, day.day_name, i + 1]
    );
    const dayId = dayResult.rows[0].id;

    for (let j = 0; j < (day.exercises || []).length; j++) {
      const ex = day.exercises[j];
      let exercise = await matchExercise(ex.name, telegramId);
      if (!exercise) {
        exercise = await createCustomExercise(ex.name, telegramId, 'push');
      }
      if (exercise.source === 'user') {
        const libMatch = await matchExercise(ex.name, null);
        if (!libMatch) exercise = await createCustomExercise(ex.name, telegramId, 'push');
        else exercise = libMatch;
      }
      await db.query(
        `INSERT INTO program_exercises (program_day_id, exercise_id, exercise_order, target_sets, target_reps)
         VALUES ($1, $2, $3, $4, $5)`,
        [dayId, exercise.id, j + 1, ex.sets || null, ex.reps || null]
      );
    }
  }

  return programId;
}

// ============================================================
// HELPER: Show user's active program
// ============================================================

async function showProgram(telegramId) {
  const program = await db.queryOne(
    'SELECT * FROM workout_programs WHERE telegram_id = $1 AND is_active = true',
    [telegramId]
  );

  if (!program) {
    return {
      response: "No active program. Set one up?",
      dbAction: null,
      keyboard: [
        [
          { text: 'Describe My Program', callback_data: 'workout_describe' },
          { text: 'Recommend One', callback_data: 'workout_recommend' },
        ],
      ],
    };
  }

  const days = await db.query(
    'SELECT * FROM program_days WHERE program_id = $1 ORDER BY day_order',
    [program.id]
  );

  let display = `${program.name} (${program.days_per_week} days/week)\n\n`;
  for (const day of days.rows) {
    const exercises = await db.query(
      `SELECT pe.*, el.name as exercise_name
       FROM program_exercises pe
       JOIN exercise_library el ON el.id = pe.exercise_id
       WHERE pe.program_day_id = $1
       ORDER BY pe.exercise_order`,
      [day.id]
    );
    display += `${day.day_name}:\n`;
    for (const ex of exercises.rows) {
      display += `  ${ex.exercise_name} — ${ex.target_sets || '?'}x${ex.target_reps || '?'}${ex.target_weight ? ' @ ' + ex.target_weight : ''}\n`;
    }
    display += '\n';
  }

  return { response: display.trim(), dbAction: null };
}

// ============================================================
// HELPER: Handle history queries
// ============================================================

async function handleHistoryQuery(telegramId, message) {
  const EXTRACT_SYSTEM = `Extract the exercise name from this question about workout history. Return ONLY the exercise name, nothing else. Examples:
"what did I bench last week?" -> "bench"
"what was my squat yesterday?" -> "squat"
"how much did I deadlift last time?" -> "deadlift"`;

  try {
    const exerciseName = await callHaiku(EXTRACT_SYSTEM, message, 50, 'workout-extract');
    const exercise = await matchExercise(exerciseName.trim(), telegramId);

    if (!exercise) {
      return { response: `I don't have "${exerciseName.trim()}" in your log. Try a different exercise name.`, dbAction: null };
    }

    const history = await db.query(
      `SELECT es.weight, es.reps, es.set_number, es.duration_sec, es.distance_m,
              ws.started_at
       FROM exercise_sets es
       JOIN workout_sessions ws ON ws.id = es.session_id
       WHERE ws.telegram_id = $1 AND es.exercise_id = $2
       ORDER BY ws.started_at DESC, es.set_number
       LIMIT 30`,
      [telegramId, exercise.id]
    );

    if (history.rows.length === 0) {
      return { response: `No logged sets for ${exercise.name} yet.`, dbAction: null };
    }

    const sessions = {};
    for (const row of history.rows) {
      const date = new Date(row.started_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Los_Angeles' });
      if (!sessions[date]) sessions[date] = [];
      sessions[date].push(row);
    }

    let response = `${exercise.name}:\n`;
    for (const [date, sets] of Object.entries(sessions)) {
      response += `${date}: ${formatSets(sets)}\n`;
    }

    const allWeights = history.rows.filter(r => r.weight).map(r => parseFloat(r.weight));
    if (allWeights.length >= 4) {
      const recent = allWeights.slice(0, allWeights.length / 2);
      const older = allWeights.slice(allWeights.length / 2);
      const recentAvg = recent.reduce((a, b) => a + b, 0) / recent.length;
      const olderAvg = older.reduce((a, b) => a + b, 0) / older.length;
      const diff = recentAvg - olderAvg;
      if (Math.abs(diff) > 1) {
        response += `\nTrend: ${diff > 0 ? 'Up' : 'Down'} ${Math.abs(diff).toFixed(1)} lbs avg`;
      }
    }

    return { response, dbAction: null };
  } catch (e) {
    console.error('[Workout] History query failed:', e.message);
    return { response: "Couldn't look that up. Try: \"what did I bench last week?\"", dbAction: null };
  }
}

module.exports = { handle, handleWorkoutPhoto };
