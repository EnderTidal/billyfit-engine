// LAST MODIFIED: 2026-05-13 — Initial creation: natural language workout template setup
// DESIGN VERSION: v1 (May 13, 2026)
// Implements: parse NL workout descriptions via LLM, CRUD flow_templates, weight updates
// handlers/workout-setup.js — "Set my workout" via natural language

const db = require('../services/db');
const { callSonnet } = require('../services/claude');

const PARSE_SYSTEM = `You are a workout parser. Given a natural language workout description, extract structured exercise data.

Return ONLY valid JSON (no markdown fences):
{
  "exercises": [
    {"name": "Exercise Name", "sets": 3, "reps": 5, "weight": 225, "rest_seconds": 180}
  ],
  "template_name": "auto-generated short name or null if user specified one"
}

Rules:
- Standardize exercise names: "squat" -> "Squat", "bench" -> "Bench Press", "DL"/"deadlift" -> "Deadlift", "OHP"/"press" -> "Overhead Press", "row"/"barbell row" -> "Barbell Row", "pull-up" -> "Pull-Up", "curl" -> "Barbell Curl"
- "3x5" means 3 sets of 5 reps. "1x5" = 1 set of 5.
- "at 235" or just "235" after exercise name = weight in lbs
- If weight not specified for an exercise, set weight to 0
- If sets/reps not specified, default to 3x5
- rest_seconds defaults to 180 for compound lifts, 90 for isolation
- template_name: if user says "call it X" or "name: X", use that. If they mention a known program (Starting Strength, 5x5, PPL), use that. Otherwise null (we will auto-generate).
- For "Starting Strength" references, infer A/B split if mentioned

Examples:
"squat 235 3x5, bench 165 3x5, DL 315 1x5" ->
{"exercises":[{"name":"Squat","sets":3,"reps":5,"weight":235,"rest_seconds":180},{"name":"Bench Press","sets":3,"reps":5,"weight":165,"rest_seconds":180},{"name":"Deadlift","sets":1,"reps":5,"weight":315,"rest_seconds":180}],"template_name":null}

"I do Starting Strength: squats at 235, bench at 165, deadlifts at 315" ->
{"exercises":[{"name":"Squat","sets":3,"reps":5,"weight":235,"rest_seconds":180},{"name":"Bench Press","sets":3,"reps":5,"weight":165,"rest_seconds":180},{"name":"Deadlift","sets":1,"reps":5,"weight":315,"rest_seconds":180}],"template_name":"Starting Strength"}`;

const UPDATE_PARSE_SYSTEM = `You are a workout update parser. The user wants to modify an existing workout template.
Given the user message and current template exercises, return ONLY valid JSON (no markdown fences):
{
  "updates": [
    {"exercise_name": "Squat", "field": "weight", "value": 240}
  ]
}

Fields that can be updated: weight, sets, reps, rest_seconds
Standardize names the same way: "squat" -> "Squat", "bench" -> "Bench Press", "DL" -> "Deadlift", etc.

Examples:
"update squat to 240" -> {"updates":[{"exercise_name":"Squat","field":"weight","value":240}]}
"change bench to 4x5 at 170" -> {"updates":[{"exercise_name":"Bench Press","field":"sets","value":4},{"exercise_name":"Bench Press","field":"reps","value":5},{"exercise_name":"Bench Press","field":"weight","value":170}]}`;

/**
 * Main handler entry point
 */
async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id?.toString();
  const message = input.message || '';
  const extracted = input.extracted || '';
  const pending = user.pending_handler;
  const pendingData = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : {};

  // --- Pending: user choosing update vs new ---
  if (pending === 'workout_setup_conflict') {
    const lower = message.toLowerCase().trim();
    if (lower.includes('update') || lower === '1' || lower.startsWith('upd')) {
      // Update existing template
      const parsed = pendingData.parsed;
      const existingId = pendingData.existing_id;
      await db.query(
        'UPDATE flow_templates SET exercises = $1 WHERE id = $2',
        [JSON.stringify(parsed.exercises), existingId]
      );
      await clearPending(userId);
      const summary = formatExerciseSummary(parsed.exercises);
      return { response: `Updated! ${summary}\n\nOpen Flow Mode to start: billyfitcoach.com/workout/flow` };
    } else if (lower.includes('new') || lower === '2' || lower.startsWith('sav')) {
      // Save as new with different name
      await db.query(
        "UPDATE coach_users SET pending_handler = 'workout_setup_name', pending_handler_data = $1 WHERE telegram_id::text = $2 OR phone_number = $2",
        [JSON.stringify(pendingData), userId]
      );
      return { response: 'What should I name this template?' };
    } else {
      await clearPending(userId);
      return { response: "No worries, cancelled. Your existing template is unchanged." };
    }
  }

  // --- Pending: naming a new template ---
  if (pending === 'workout_setup_name') {
    const name = message.trim().substring(0, 100);
    const parsed = pendingData.parsed;
    await db.query(
      'INSERT INTO flow_templates (user_id, name, exercises) VALUES ($1, $2, $3)',
      [userId, name, JSON.stringify(parsed.exercises)]
    );
    await clearPending(userId);
    const summary = formatExerciseSummary(parsed.exercises);
    return { response: `Saved "${name}"! ${summary}\n\nOpen Flow Mode to start: billyfitcoach.com/workout/flow` };
  }

  // --- "show my workouts" / "list templates" ---
  if (/^(show|list|view|my)\s*(my\s*)?(workout|template|flow)/i.test(message) || extracted === 'workout_setup_list') {
    return await listTemplates(userId);
  }

  // --- "delete workout X" ---
  const deleteMatch = message.match(/^(?:delete|remove)\s+(?:workout|template)\s+(.+)/i);
  if (deleteMatch) {
    return await deleteTemplate(userId, deleteMatch[1].trim());
  }

  // --- "update squat to 240" / "change bench to 170" ---
  if (/^(?:update|change|bump|raise|lower|increase|decrease)\s+\w/i.test(message)) {
    return await handleUpdate(userId, message);
  }

  // --- Main: parse a new workout description ---
  return await parseAndSave(userId, message);
}

/**
 * Parse natural language workout and save as template
 */
async function parseAndSave(userId, message) {
  let parsed;
  try {
    const raw = await callSonnet(PARSE_SYSTEM, message, 600, 'workout-setup');
    const cleaned = raw.trim().replace(/```(?:json)?\n?/g, '').replace(/```/g, '').trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    parsed = JSON.parse(jsonMatch ? jsonMatch[0] : cleaned);
  } catch (err) {
    console.error('[WorkoutSetup] Parse failed:', err.message);
    return { response: "I couldn't parse that workout. Try something like:\n\"squat 235 3x5, bench 165 3x5, DL 315 1x5\"" };
  }

  if (!parsed.exercises || parsed.exercises.length === 0) {
    return { response: "I didn't find any exercises in that. Try listing them like:\nsquat 235 3x5, bench 165 3x5, deadlift 315 1x5" };
  }

  // Add type field if missing
  parsed.exercises = parsed.exercises.map(ex => ({
    ...ex,
    type: ex.type || (isCompound(ex.name) ? 'compound' : 'isolation'),
    rest_seconds: ex.rest_seconds || (isCompound(ex.name) ? 180 : 90),
  }));

  // Auto-generate name if not provided
  const templateName = parsed.template_name || generateName(parsed.exercises);

  // Check for existing template with same name
  const existing = await db.query(
    'SELECT id, name, exercises FROM flow_templates WHERE user_id = $1 AND LOWER(name) = LOWER($2)',
    [userId, templateName]
  );

  if (existing.rows.length > 0) {
    // Conflict -- ask user
    await db.query(
      "UPDATE coach_users SET pending_handler = 'workout_setup_conflict', pending_handler_data = $1 WHERE telegram_id::text = $2 OR phone_number = $2",
      [JSON.stringify({ parsed: { exercises: parsed.exercises }, existing_id: existing.rows[0].id, template_name: templateName }), userId]
    );
    const summary = formatExerciseSummary(parsed.exercises);
    return { response: `You already have "${templateName}". ${summary}\n\n1. Update existing\n2. Save as new\n\nOr say "cancel" to keep what you have.` };
  }

  // Save new template
  await db.query(
    'INSERT INTO flow_templates (user_id, name, exercises) VALUES ($1, $2, $3)',
    [userId, templateName, JSON.stringify(parsed.exercises)]
  );

  const summary = formatExerciseSummary(parsed.exercises);
  return { response: `Got it! Workout saved as "${templateName}":\n${summary}\n\nOpen Flow Mode to start: billyfitcoach.com/workout/flow` };
}

/**
 * Handle weight/rep/set updates to existing templates
 */
async function handleUpdate(userId, message) {
  // Get all user templates
  const templates = await db.query(
    'SELECT id, name, exercises FROM flow_templates WHERE user_id = $1 ORDER BY created_at DESC',
    [userId]
  );

  if (templates.rows.length === 0) {
    return { response: "You don't have any workout templates yet. Set one up first!\nTry: \"set my workout to squat 235 3x5, bench 165 3x5\"" };
  }

  // Use LLM to parse the update intent
  let updates;
  try {
    const context = templates.rows.map(t =>
      `Template "${t.name}": ${t.exercises.map(e => `${e.name} ${e.weight}lbs ${e.sets}x${e.reps}`).join(', ')}`
    ).join('\n');

    const raw = await callSonnet(
      UPDATE_PARSE_SYSTEM,
      `Current templates:\n${context}\n\nUser says: "${message}"`,
      300, 'workout-setup-update'
    );
    const cleaned = raw.trim().replace(/```(?:json)?\n?/g, '').replace(/```/g, '').trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    updates = JSON.parse(jsonMatch ? jsonMatch[0] : cleaned);
  } catch (err) {
    console.error('[WorkoutSetup] Update parse failed:', err.message);
    return { response: "Couldn't parse that update. Try: \"update squat to 240\" or \"change bench to 4x5 at 170\"" };
  }

  if (!updates.updates || updates.updates.length === 0) {
    return { response: "I didn't understand what to update. Try: \"update squat to 240\"" };
  }

  // Apply updates to the most recent template that contains the exercise
  const changes = [];
  for (const upd of updates.updates) {
    let applied = false;
    for (const tmpl of templates.rows) {
      const exerciseIdx = tmpl.exercises.findIndex(e =>
        e.name.toLowerCase() === upd.exercise_name.toLowerCase()
      );
      if (exerciseIdx >= 0) {
        tmpl.exercises[exerciseIdx][upd.field] = upd.value;
        await db.query(
          'UPDATE flow_templates SET exercises = $1 WHERE id = $2',
          [JSON.stringify(tmpl.exercises), tmpl.id]
        );
        changes.push(`${upd.exercise_name} ${upd.field} -> ${upd.value}${upd.field === 'weight' ? 'lbs' : ''} (in "${tmpl.name}")`);
        applied = true;
        break;
      }
    }
    if (!applied) {
      changes.push(`${upd.exercise_name}: not found in any template`);
    }
  }

  return { response: `Updated:\n${changes.map(c => '\u2022 ' + c).join('\n')}\n\nOpen Flow Mode: billyfitcoach.com/workout/flow` };
}

/**
 * List all templates for a user
 */
async function listTemplates(userId) {
  const result = await db.query(
    'SELECT name, exercises, created_at FROM flow_templates WHERE user_id = $1 ORDER BY created_at DESC',
    [userId]
  );

  if (result.rows.length === 0) {
    return { response: "No workout templates yet. Set one up!\nTry: \"set my workout to squat 235 3x5, bench 165 3x5, DL 315 1x5\"" };
  }

  const lines = result.rows.map((t, i) => {
    const exercises = t.exercises.map(e => `${e.name} ${e.weight || 0}lbs ${e.sets}x${e.reps}`).join(', ');
    return `${i + 1}. ${t.name}\n   ${exercises}`;
  });

  return { response: `Your workout templates:\n\n${lines.join('\n\n')}` };
}

/**
 * Delete a template by name or number
 */
async function deleteTemplate(userId, identifier) {
  // Try by number first
  const num = parseInt(identifier);
  let targetId, targetName;

  if (!isNaN(num)) {
    const all = await db.query(
      'SELECT id, name FROM flow_templates WHERE user_id = $1 ORDER BY created_at DESC',
      [userId]
    );
    if (num < 1 || num > all.rows.length) {
      return { response: `Template #${num} doesn't exist. You have ${all.rows.length} template(s).` };
    }
    targetId = all.rows[num - 1].id;
    targetName = all.rows[num - 1].name;
  } else {
    // Try by name
    const match = await db.query(
      'SELECT id, name FROM flow_templates WHERE user_id = $1 AND LOWER(name) LIKE $2',
      [userId, `%${identifier.toLowerCase()}%`]
    );
    if (match.rows.length === 0) {
      return { response: `No template matching "${identifier}". Say "show my workouts" to see what you have.` };
    }
    targetId = match.rows[0].id;
    targetName = match.rows[0].name;
  }

  await db.query('DELETE FROM flow_templates WHERE id = $1', [targetId]);
  return { response: `Deleted "${targetName}".` };
}

// --- Helpers ---

function formatExerciseSummary(exercises) {
  return exercises.map(e =>
    `${e.name} ${e.weight || 0}lbs ${e.sets}x${e.reps}`
  ).join(' / ');
}

function isCompound(name) {
  const compounds = ['squat', 'bench', 'deadlift', 'overhead press', 'barbell row', 'pull-up', 'clean', 'snatch', 'front squat'];
  return compounds.some(c => name.toLowerCase().includes(c));
}

function generateName(exercises) {
  if (exercises.length <= 3) {
    const names = exercises.map(e => e.name.split(' ')[0]);
    return names.join('/');
  }
  // Group by body part heuristic
  const upper = exercises.filter(e => /bench|press|curl|row|pull|fly/i.test(e.name));
  const lower = exercises.filter(e => /squat|deadlift|lunge|leg|calf/i.test(e.name));
  if (upper.length > 0 && lower.length > 0) return 'Full Body';
  if (upper.length > lower.length) return 'Upper Body';
  if (lower.length > upper.length) return 'Lower Body';
  return 'Custom Workout';
}

async function clearPending(userId) {
  await db.query(
    "UPDATE coach_users SET pending_handler = NULL, pending_handler_data = NULL WHERE telegram_id::text = $1 OR phone_number = $1",
    [userId]
  );
}

module.exports = { handle };
