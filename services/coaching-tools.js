// LAST MODIFIED: 2026-05-13 — 12 coaching tools: split read_insights into read_today (LIVE) + read_trends (CACHED)
// services/coaching-tools.js — MCP-style tools for Agent SDK coaching loop
// These tools let Claude autonomously pull user data during coaching conversations.
// Each returns a clean JSON object. Errors are caught and returned as {error: ...}.

const db = require('./db');
const { getGuaranteeStatus } = require('./compliance');
const { searchCollection } = require('./qdrant');
const fs = require('fs');
const path = require('path');

// --- Tool Definitions (Anthropic Messages API format) ---

const TOOL_DEFINITIONS = [
  {
    name: 'read_user_profile',
    description: "Read a BillyFit user's profile including name, weight, goals, calorie/protein targets, streak, exercise plan, and personal memories. Call this first to understand who you're coaching.",
    input_schema: {
      type: 'object',
      properties: {
        user_id: {
          type: 'string',
          description: "The user's phone number or telegram_id",
        },
      },
      required: ['user_id'],
    },
  },
  {
    name: 'query_food_log',
    description: "Query a user's food log for the last N days. Returns daily totals: calories, protein, carbs, fat, and meal count per day. Useful for spotting eating patterns or checking today's intake.",
    input_schema: {
      type: 'object',
      properties: {
        user_id: {
          type: 'string',
          description: "The user's phone number or telegram_id",
        },
        days: {
          type: 'number',
          description: 'Number of days to look back (default 7)',
        },
      },
      required: ['user_id'],
    },
  },
  {
    name: 'search_conversation_memory',
    description: 'Semantic search across the coaching SCIENCE CORPUS (Norton, Nippard, RP research). Use this for nutrition science, exercise science, sleep science, supplement info, and evidence-based coaching knowledge. Does NOT search user conversations — use search_user_history for that.',
    input_schema: {
      type: 'object',
      properties: {
        user_id: {
          type: 'string',
          description: "The user's phone number or telegram_id (used for context)",
        },
        query: {
          type: 'string',
          description: 'Natural language search query (e.g. "user mentioned knee injury" or "protein timing research")',
        },
        limit: {
          type: 'number',
          description: 'Max results to return (default 5)',
        },
      },
      required: ['user_id', 'query'],
    },
  },
  {
    name: 'search_user_history',
    description: "Search a specific user's recent conversation history in the database. Returns their actual past messages and Billy's responses. Use this when a user references something they said before, or when you need to recall a specific past exchange. More targeted than search_conversation_memory which searches the science corpus.",
    input_schema: {
      type: 'object',
      properties: {
        user_id: {
          type: 'string',
          description: "The user's phone number or telegram_id",
        },
        query: {
          type: 'string',
          description: 'Optional keyword to filter messages (SQL ILIKE). Leave empty to get most recent messages.',
        },
        limit: {
          type: 'number',
          description: 'Max messages to return (default 20)',
        },
      },
      required: ['user_id'],
    },
  },
  {
    name: 'check_base6_status',
    description: "Check a user's Base 6 scores (Sleep, Food, Exercise, Journal, Religious Meditation, Mindfulness) for today and this week. Returns today's individual scores plus weekly averages and streaks. Essential for understanding their current state.",
    input_schema: {
      type: 'object',
      properties: {
        user_id: {
          type: 'string',
          description: "The user's phone number or telegram_id",
        },
      },
      required: ['user_id'],
    },
  },
  {
    name: 'get_next_lesson',
    description: "Get the next curriculum lesson for a user based on their progress. Returns the lesson title, content, action item, and challenge. Use this to reference what the user has learned or will learn next.",
    input_schema: {
      type: 'object',
      properties: {
        user_id: {
          type: 'string',
          description: "The user's phone number or telegram_id",
        },
      },
      required: ['user_id'],
    },
  },
  {
    name: 'advance_curriculum',
    description: "Advance the user to the next curriculum lesson after they have completed the current one. Bumps the day counter (and week if needed). Only call this AFTER the lesson has been delivered.",
    input_schema: {
      type: 'object',
      properties: {
        user_id: {
          type: 'string',
          description: "The user's phone number or telegram_id",
        },
      },
      required: ['user_id'],
    },
  },
  {
    name: 'cascade_diagnostic',
    description: "Run a cascade diagnostic on the user's Base 6 pillars. The cascade order is Sleep > Food > Exercise > Journal > Religious Meditation > Mindfulness. Identifies the FIRST broken link in the chain and its downstream impact. Only evaluates unlocked pillars (based on active_pillars). This is your #1 coaching tool - call it before giving advice.",
    input_schema: {
      type: 'object',
      properties: {
        user_id: {
          type: 'string',
          description: "The user's phone number or telegram_id",
        },
        active_pillars: {
          type: 'number',
          description: "Number of unlocked pillars (1-6). If not provided, will be looked up from user profile.",
        },
      },
      required: ['user_id'],
    },
  },
{    name: 'get_guarantee_status',    description: "Get the user's 10-in-6 guarantee compliance status. Shows week-by-week compliance rates (a compliant day = 4+ of 6 Base 6 pillars logged), overall compliance percentage, weight progress, and whether they are on track to lose 10 lbs in 6 weeks. The guarantee requires 80% compliance. Use this to motivate accountability or celebrate consistency.",    input_schema: {      type: 'object',      properties: {        user_id: {          type: 'string',          description: "The user's phone number or telegram_id",        },      },      required: ['user_id'],    },  },
  {
    name: 'mutate_db',
    description: "Generic database mutation tool. Can update, insert, or delete rows in whitelisted BillyFit tables. ALWAYS call with confirmed=false first to preview, then confirmed=true after user confirms. Allowed tables: coach_users (update only), food_log (insert/update/delete), weight_log (insert/update/delete), coach_checkins (insert/update).",
    input_schema: {
      type: 'object',
      properties: {
        user_id: {
          type: 'string',
          description: "The user's phone number or telegram_id",
        },
        table: {
          type: 'string',
          description: 'Table to mutate: coach_users, food_log, weight_log, or coach_checkins',
          enum: ['coach_users', 'food_log', 'weight_log', 'coach_checkins'],
        },
        operation: {
          type: 'string',
          description: 'Operation type',
          enum: ['update', 'insert', 'delete'],
        },
        data: {
          type: 'object',
          description: 'For update: {set: {field: value}, where: {field: value}}. For insert: {values: {field: value}}. For delete: {where: {field: value}}',
        },
        confirmed: {
          type: 'boolean',
          description: 'false = preview only (default), true = execute the mutation',
        },
      },
      required: ['user_id', 'table', 'operation', 'data'],
    },
  },
  {
    name: 'read_today',
    description: "LIVE data tool. Returns today's calories, protein (with remaining vs target), today's weight, today's sleep hours, and user targets. ALWAYS call this FIRST before any coaching response. This is the ground truth for the user's current day. Never stale.",
    input_schema: {
      type: 'object',
      properties: {
        user_id: {
          type: 'string',
          description: "The user's phone number or telegram_id",
        },
      },
      required: ['user_id'],
    },
  },
  {
    name: 'read_trends',
    description: "CACHED trend data computed nightly at 3 AM (may be up to 24h stale). Returns 7-day calorie average, 14-day weight trend, sleep averages, cascade scores, and observations. Use ONLY for weekly/monthly pattern analysis. If trend data contradicts read_today, TRUST read_today.",
    input_schema: {
      type: 'object',
      properties: {
        user_id: {
          type: 'string',
          description: "The user's phone number or telegram_id",
        },
      },
      required: ['user_id'],
    },
  }

];

// --- Tool Implementations ---

async function readUserProfile(userId) {
  try {
    const user = await db.queryOne(
      `SELECT first_name, current_weight, goal_weight, goal_type,
              calorie_target, protein_target, cal_schedule, protein_schedule, exercise_type, exercise_days,
              wig_text, personal_why, user_tier, user_memories, streak_days,
              wake_time, bed_time, onboarding_completed_at, age, height_cm,
              current_apps, steps_target, active_pillars
       FROM coach_users
       WHERE phone_number = $1 OR telegram_id::text = $1`,
      [userId]
    );
    if (!user) return { error: 'User not found' };
    return {
      name: user.first_name || 'Unknown',
      current_weight: user.current_weight,
      goal_weight: user.goal_weight,
      goal_type: user.goal_type,
      calorie_target: user.calorie_target,
      protein_target: user.protein_target,
      cal_schedule: user.cal_schedule || null,
      protein_schedule: user.protein_schedule || null,
      exercise_type: user.exercise_type,
      exercise_days: user.exercise_days,
      wig_text: user.wig_text,
      personal_why: user.personal_why,
      tier: user.user_tier,
      streak_days: user.streak_days,
      wake_time: user.wake_time,
      bed_time: user.bed_time,
      age: user.age,
      height_cm: user.height_cm,
      steps_target: user.steps_target,
      current_apps: user.current_apps,
      active_pillars: user.active_pillars || 1,
      onboarded: !!user.onboarding_completed_at,
      memories: user.user_memories ? user.user_memories.substring(0, 1000) : null,
    };
  } catch (err) {
    return { error: `Failed to read profile: ${err.message}` };
  }
}

async function queryFoodLog(userId, days = 7) {
  try {
    const result = await db.query(
      `SELECT date,
              ROUND(COALESCE(SUM(calories), 0)) AS calories,
              ROUND(COALESCE(SUM(protein_g), 0)) AS protein,
              ROUND(COALESCE(SUM(carbs_g), 0)) AS carbs,
              ROUND(COALESCE(SUM(fat_g), 0)) AS fat,
              COUNT(*) AS meal_count
       FROM food_log
       WHERE user_id = $1
         AND date >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - $2::int
       GROUP BY date
       ORDER BY date DESC`,
      [userId, days]
    );
    return {
      days_requested: days,
      entries: result.rows.map((r) => ({
        date: r.date,
        calories: Number(r.calories),
        protein: Number(r.protein),
        carbs: Number(r.carbs),
        fat: Number(r.fat),
        meal_count: Number(r.meal_count),
      })),
    };
  } catch (err) {
    return { error: `Failed to query food log: ${err.message}` };
  }
}

async function searchConversationMemory(userId, query, limit = 5) {
  try {
    // Search coaching_context for science/frameworks
    const results = await searchCollection('coaching_context', query, limit);
    return {
      matches: results.map((r) => ({
        score: r.score,
        text: (r.payload?.text || r.payload?.content || '').substring(0, 400),
        source: r.payload?.source || r.payload?.title || 'unknown',
      })),
    };
  } catch (err) {
    return { error: `Search failed: ${err.message}` };
  }
}

async function searchUserHistory(userId, query, limit) {
  limit = limit || 20;
  try {
    let result;
    if (query && query.trim()) {
      result = await db.query(
        `SELECT role, message, timestamp FROM conversation_history
         WHERE user_id = $1 AND message ILIKE $2
         ORDER BY timestamp DESC LIMIT $3`,
        [userId, '%' + query.trim() + '%', limit]
      );
    } else {
      result = await db.query(
        `SELECT role, message, timestamp FROM conversation_history
         WHERE user_id = $1
         ORDER BY timestamp DESC LIMIT $2`,
        [userId, limit]
      );
    }
    if (!result.rows.length) {
      return { messages: [], note: query ? 'No messages matching "' + query + '"' : 'No conversation history found' };
    }
    return {
      messages: result.rows.reverse().map(function(r) {
        return {
          role: r.role === 'user' ? 'user' : 'billy',
          message: r.message.substring(0, 500),
          timestamp: r.timestamp,
        };
      }),
      total: result.rows.length,
    };
  } catch (err) {
    return { error: 'Failed to search user history: ' + err.message };
  }
}

async function checkBase6Status(userId) {
  try {
    // Today's check-in
    const today = await db.queryOne(
      `SELECT sleep, food, exercise, journal, quiet_time, meditation, score,
              checkin_date
       FROM coach_checkins
       WHERE telegram_id::text = $1
         AND checkin_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date
       ORDER BY checkin_date DESC LIMIT 1`,
      [userId]
    );

    // This week's check-ins (last 7 days)
    const week = await db.query(
      `SELECT checkin_date, sleep, food, exercise, journal, quiet_time, meditation, score
       FROM coach_checkins
       WHERE telegram_id::text = $1
         AND checkin_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - 7
       ORDER BY checkin_date DESC`,
      [userId]
    );

    const weekRows = week.rows;
    const avgScore =
      weekRows.length > 0
        ? Math.round((weekRows.reduce((s, r) => s + (r.score || 0), 0) / weekRows.length) * 10) / 10
        : null;

    // Count consecutive days with check-ins (streak)
    let streak = 0;
    if (weekRows.length > 0) {
      const dates = weekRows.map((r) => String(r.checkin_date));
      const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
      let checkDate = new Date(todayStr);
      for (let i = 0; i < 7; i++) {
        const dateStr = checkDate.toISOString().split('T')[0];
        if (dates.some((d) => d.startsWith(dateStr))) {
          streak++;
          checkDate.setDate(checkDate.getDate() - 1);
        } else {
          break;
        }
      }
    }

    return {
      today: today
        ? {
            sleep: today.sleep,
            food: today.food,
            exercise: today.exercise,
            journal: today.journal,
            quiet_time: today.quiet_time,
            meditation: today.meditation,
            score: today.score,
          }
        : null,
      week: {
        logged_days: weekRows.length,
        avg_score: avgScore,
        streak: streak,
        scores: weekRows.map((r) => ({
          date: r.checkin_date,
          score: r.score,
        })),
      },
    };
  } catch (err) {
    return { error: `Failed to check Base 6: ${err.message}` };
  }
}


// --- Curriculum Tools ---

const CURRICULUM_DIR = path.join(__dirname, '..', 'curriculum');

/**
 * Load the curriculum manifest (ordered list of module files).
 * Each entry: { file, week, pillar, days }
 * curriculum_week in DB maps to 1-indexed position in this array.
 */
function loadManifest() {
  const manifestPath = path.join(CURRICULUM_DIR, 'manifest.json');
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

/**
 * Get the next lesson for a user based on their curriculum_week and curriculum_day.
 * curriculum_week = 1-indexed module position in manifest.json
 * curriculum_day = 1-indexed day within that module
 */
async function getNextLesson(userId) {
  try {
    const user = await db.queryOne(
      `SELECT curriculum_week, curriculum_day, curriculum_start_date, week_start_day
       FROM coach_users
       WHERE phone_number = $1 OR telegram_id::text = $1`,
      [userId]
    );
    if (!user) return { error: 'User not found' };

    // Load cascade curriculum
    const cascadePath = path.join(__dirname, '..', 'curriculum', 'cascade-curriculum.json');
    if (!fs.existsSync(cascadePath)) {
      // Fall back to old manifest system
      return getNextLessonLegacy(userId, user);
    }
    const curriculum = JSON.parse(fs.readFileSync(cascadePath, 'utf8'));

    const day = user.curriculum_day || 1;
    const week = user.curriculum_week || 1;

    // Find the lesson for this day
    const weekData = curriculum.weeks.find(w => w.week === week);
    if (!weekData) {
      if (week > 6) return { complete: true, message: 'Curriculum complete! All 6 weeks done.' };
      return { error: 'Week ' + week + ' not found in curriculum' };
    }

    // Day within the week (1-7)
    const dayInWeek = ((day - 1) % 7) + 1;
    const lesson = weekData.days.find(d => d.day === day) || weekData.days[dayInWeek - 1];
    if (!lesson) {
      return { error: 'Day ' + day + ' not found in week ' + week };
    }

    return {
      module_index: week,
      module_title: weekData.title,
      pillar: weekData.title,
      day: lesson.day,
      days_in_module: 7,
      total_modules: 6,
      title: lesson.title || 'Untitled',
      identity: lesson.identity || null,
      content: lesson.content || '',
      action: lesson.action || null,
      challenge: lesson.challenge || null,
      quiz: lesson.quiz || null,
    };
  } catch (err) {
    return { error: 'Failed to get lesson: ' + err.message };
  }
}

// Legacy loader for old curriculum format
async function getNextLessonLegacy(userId, user) {
  const manifest = loadManifest();
  const moduleIndex = (user.curriculum_week || 1) - 1;
  const dayIndex = (user.curriculum_day || 1) - 1;
  if (moduleIndex >= manifest.length) return { complete: true };
  const mod = manifest[moduleIndex];
  const filePath = require('path').join(CURRICULUM_DIR, mod.file);
  if (!fs.existsSync(filePath)) return { error: 'File not found: ' + mod.file };
  const content = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const days = content.days || [];
  if (dayIndex >= days.length) return { complete: true };
  const lesson = days[dayIndex];
  return {
    module_index: moduleIndex + 1, module_title: content.title || mod.pillar,
    pillar: mod.pillar, day: dayIndex + 1, days_in_module: days.length,
    total_modules: manifest.length, title: lesson.title || 'Untitled',
    identity: lesson.identity || null, content: lesson.lesson || lesson.content || '',
    action: lesson.action || null, challenge: lesson.challenge || null,
  };
}

/**
 * Advance the user's curriculum pointer to the next lesson.
 * Bumps curriculum_day. If past the current module's day count, bumps curriculum_week and resets day to 1.
 */
async function advanceCurriculum(userId) {
  try {
    const user = await db.queryOne(
      `SELECT curriculum_week, curriculum_day
       FROM coach_users
       WHERE phone_number = $1 OR telegram_id::text = $1`,
      [userId]
    );
    if (!user) return { error: 'User not found' };

    const manifest = loadManifest();
    let moduleIndex = (user.curriculum_week || 1) - 1;
    let dayIndex = (user.curriculum_day || 1); // already 1-indexed, we're bumping

    // Current module's day count
    if (moduleIndex >= manifest.length) {
      return { complete: true, message: 'Already completed curriculum' };
    }

    const mod = manifest[moduleIndex];
    const filePath = path.join(CURRICULUM_DIR, mod.file);
    const content = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const maxDays = (content.days || []).length;

    let newWeek = user.curriculum_week || 1;
    let newDay = dayIndex + 1;

    if (newDay > maxDays) {
      // Move to next module
      newWeek = newWeek + 1;
      newDay = 1;

      // Progressive Scorecard: unlock next pillar when module completes
      // Module N complete -> active_pillars = N + 1 (up to 6)
      var newActivePillars = Math.min(newWeek, 6);
      try {
        await db.query(
          'UPDATE coach_users SET active_pillars = GREATEST(COALESCE(active_pillars, 1), $2) WHERE phone_number = $1 OR telegram_id::text = $1',
          [userId, newActivePillars]
        );
        console.log('[Curriculum] Pillar unlock: active_pillars set to', newActivePillars, 'for user', userId);
      } catch (unlockErr) {
        console.error('[Curriculum] Failed to unlock pillar:', unlockErr.message);
      }
    }

    // Check if fully complete
    if (newWeek - 1 >= manifest.length) {
      await db.query(
        `UPDATE coach_users SET curriculum_week = $2, curriculum_day = $3
         WHERE phone_number = $1 OR telegram_id::text = $1`,
        [userId, newWeek, newDay]
      );
      return { complete: true, new_week: newWeek, new_day: newDay, message: 'Curriculum complete!' };
    }

    await db.query(
      `UPDATE coach_users SET curriculum_week = $2, curriculum_day = $3
       WHERE phone_number = $1 OR telegram_id::text = $1`,
      [userId, newWeek, newDay]
    );

    return { new_week: newWeek, new_day: newDay };
  } catch (err) {
    return { error: 'Failed to advance curriculum: ' + err.message };
  }
}

// --- Cascade Diagnostic ---

const CASCADE_ORDER = ['sleep', 'food', 'exercise', 'journal', 'quiet_time', 'meditation'];
const CASCADE_LABELS = {
  sleep: 'Sleep',
  food: 'Food',
  exercise: 'Exercise',
  journal: 'Journal',
  quiet_time: 'Religious Meditation',
  meditation: 'Meditation',
};

/**
 * Cascade Diagnostic — finds the first broken link in the Base 6 chain.
 * Sleep -> Food -> Exercise -> Journal -> Religious Meditation -> Mindfulness.
 * When one breaks, everything downstream suffers.
 */
async function cascadeDiagnostic(userId, activePillarsOverride) {
  try {
    // Pull last 7 days of Base 6 checkins
    const weekResult = await db.query(
      `SELECT checkin_date, sleep, food, exercise, journal, quiet_time, meditation,
              sleep_hours
       FROM coach_checkins
       WHERE telegram_id::text = $1
         AND checkin_date >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - 7
       ORDER BY checkin_date DESC`,
      [userId]
    );

    const weekRows = weekResult.rows;
    if (weekRows.length === 0) {
      return { broken_link: null, message: 'No check-in data in the last 7 days. Cannot run cascade diagnostic.' };
    }

    // Determine active pillars
    let activePillarsCount = activePillarsOverride || 6;
    if (!activePillarsOverride) {
      try {
        const userRow = await db.queryOne(
          'SELECT active_pillars FROM coach_users WHERE phone_number = $1 OR telegram_id::text = $1',
          [userId]
        );
        if (userRow && userRow.active_pillars) activePillarsCount = userRow.active_pillars;
      } catch (e) { /* default to 6 */ }
    }
    const ACTIVE_CASCADE = CASCADE_ORDER.slice(0, activePillarsCount);

    // Last 3 days for recent trend
    const last3 = weekRows.slice(0, 3);

    // Pull food_log totals for last 3 days
    const foodResult = await db.query(
      `SELECT date,
              ROUND(COALESCE(SUM(calories), 0)) AS calories,
              ROUND(COALESCE(SUM(protein_g), 0)) AS protein,
              COUNT(*) AS meal_count
       FROM food_log
       WHERE user_id = $1
         AND date >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date - 3
       GROUP BY date
       ORDER BY date DESC`,
      [userId]
    );
    const MIN_CAL_FOR_AVG = 1200;
    const foodDays = foodResult.rows.filter(r => Number(r.calories) >= MIN_CAL_FOR_AVG);

    // Score each pillar: avg over last 7 days (0-2 scale from checkins)
    const cascadeStatus = {};
    for (const pillar of ACTIVE_CASCADE) {
      const scores = weekRows.map(r => r[pillar]).filter(s => s !== null && s !== undefined);
      const avg = scores.length > 0 ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10 : 0;

      // Trend: compare recent half vs older half
      let trend = 'stable';
      if (scores.length >= 4) {
        const mid = Math.floor(scores.length / 2);
        // weekRows are DESC, so first entries = recent
        const recentAvg = scores.slice(0, mid).reduce((a, b) => a + b, 0) / mid;
        const olderAvg = scores.slice(mid).reduce((a, b) => a + b, 0) / (scores.length - mid);
        if (recentAvg < olderAvg - 0.3) trend = 'declining';
        else if (recentAvg > olderAvg + 0.3) trend = 'improving';
      }

      // Build human-readable data summary
      let data = avg + '/2 avg (' + scores.length + ' of last 7 days logged)';
      if (pillar === 'sleep') {
        const sleepHrs = last3.map(r => r.sleep_hours).filter(h => h !== null && h !== undefined);
        if (sleepHrs.length > 0) {
          const sleepAvg = Math.round((sleepHrs.reduce((a, b) => a + b, 0) / sleepHrs.length) * 10) / 10;
          data = sleepAvg + 'hr avg last ' + sleepHrs.length + ' nights';
        }
      } else if (pillar === 'food') {
        if (foodDays.length > 0) {
          const calAvg = Math.round(foodDays.reduce((a, r) => a + Number(r.calories), 0) / foodDays.length);
          data = calAvg + ' cal avg last ' + foodDays.length + ' days';
        }
      } else if (pillar === 'exercise') {
        const exDays = weekRows.filter(r => r.exercise >= 1).length;
        data = exDays + ' of last ' + weekRows.length + ' days';
      } else if (pillar === 'journal') {
        const jDays = weekRows.filter(r => r.journal >= 1).length;
        data = jDays + ' of last ' + weekRows.length + ' days';
      } else if (pillar === 'quiet_time') {
        const qtDays = weekRows.filter(r => r.quiet_time >= 1).length;
        data = qtDays + ' of last ' + weekRows.length + ' days';
      } else if (pillar === 'meditation') {
        const mDays = weekRows.filter(r => r.meditation >= 1).length;
        data = mDays + ' of last ' + weekRows.length + ' days';
      }

      cascadeStatus[pillar] = { score: avg, trend, data };
    }

    // Find the first broken link: avg < 1 over last 3 days (or all logged days if < 3)
    let brokenLink = null;
    let brokenPosition = null;
    for (let i = 0; i < ACTIVE_CASCADE.length; i++) {
      const pillar = ACTIVE_CASCADE[i];
      const recentScores = last3.map(r => r[pillar]).filter(s => s !== null && s !== undefined);
      const recentAvg = recentScores.length > 0
        ? recentScores.reduce((a, b) => a + b, 0) / recentScores.length
        : 0;
      if (recentAvg < 1) {
        brokenLink = pillar;
        brokenPosition = i + 1;
        break;
      }
    }

    // If all pillars are healthy
    if (!brokenLink) {
      return {
        broken_link: null,
        message: 'Cascade is strong. All ' + activePillarsCount + ' unlocked pillars tracking well.',
        cascade_status: cascadeStatus,
      };
    }

    // Build evidence string
    let evidence = cascadeStatus[brokenLink].data;
    if (brokenLink === 'sleep') {
      const sleepHrs = last3.map(r => r.sleep_hours).filter(h => h !== null && h !== undefined);
      if (sleepHrs.length > 0) {
        const avg = Math.round((sleepHrs.reduce((a, b) => a + b, 0) / sleepHrs.length) * 10) / 10;
        evidence = avg + 'hr avg last ' + sleepHrs.length + ' nights (target: 7+)';
      }
    }

    // Calculate downstream impact
    let downstreamImpact = '';
    if (brokenPosition < ACTIVE_CASCADE.length) {
      const nextPillar = ACTIVE_CASCADE[brokenPosition]; // brokenPosition is 1-indexed, so this is the next pillar
      const lowDays = weekRows.filter(r => (r[brokenLink] || 0) < 1);
      const okDays = weekRows.filter(r => (r[brokenLink] || 0) >= 1);

      if (lowDays.length > 0 && okDays.length > 0) {
        const lowNextAvg = lowDays.reduce((a, r) => a + (r[nextPillar] || 0), 0) / lowDays.length;
        const okNextAvg = okDays.reduce((a, r) => a + (r[nextPillar] || 0), 0) / okDays.length;
        if (okNextAvg > 0) {
          const dropPct = Math.round((1 - lowNextAvg / okNextAvg) * 100);
          if (dropPct > 0) {
            downstreamImpact = CASCADE_LABELS[nextPillar] + ' drops ' + dropPct + '% on days when ' + CASCADE_LABELS[brokenLink] + ' is low';
          }
        }
      }

      // Special case for sleep -> food using food_log
      if (brokenLink === 'sleep' && foodDays.length > 0) {
        const sleepLowDates = lowDays.map(r => {
          const d = r.checkin_date;
          return typeof d === 'string' ? d.split('T')[0] : d.toISOString().split('T')[0];
        });
        const foodLoggedOnBadSleep = foodDays.filter(r => {
          const fd = typeof r.date === 'string' ? r.date.split('T')[0] : r.date.toISOString().split('T')[0];
          return sleepLowDates.includes(fd);
        }).length;
        const totalRecentDays = last3.length;
        if (totalRecentDays > 0) {
          downstreamImpact = 'Food logged only ' + foodLoggedOnBadSleep + ' of last ' + totalRecentDays + ' days when sleep was low';
        }
      }

      if (!downstreamImpact) {
        downstreamImpact = 'When ' + CASCADE_LABELS[brokenLink] + ' is weak, downstream pillars (' +
          ACTIVE_CASCADE.slice(brokenPosition).map(p => CASCADE_LABELS[p]).join(', ') + ') tend to suffer';
      }
    } else {
      downstreamImpact = 'Last pillar in cascade - no downstream impact, but meditation anchors everything above it';
    }

    // Build recommendation
    const recommendations = {
      sleep: 'Fix sleep first. When sleep improves, food and exercise follow. Set a phone alarm for wind-down tonight.',
      food: 'Lock in food logging. Track every meal for the next 3 days - even imperfect ones. Data first, optimization later.',
      exercise: 'Get one workout in today - even 15 minutes. Movement momentum rebuilds fast.',
      journal: 'Write one sentence tonight. The barrier is starting, not the length.',
      quiet_time: 'Take 5 minutes of stillness today. Before bed or first thing tomorrow. No phone.',
      meditation: 'Start with 3 minutes of breathing. Apps like Headspace or just a timer. Consistency over duration.',
    };

    return {
      broken_link: brokenLink,
      position: brokenPosition,
      evidence,
      downstream_impact: downstreamImpact,
      cascade_status: cascadeStatus,
      recommendation: recommendations[brokenLink],
    };
  } catch (err) {
    return { error: 'Cascade diagnostic failed: ' + err.message };
  }
}


// --- Generic DB Mutation (confirm-first pattern) ---

const ALLOWED_MUTATIONS = {
  'coach_users': {
    operations: ['update'],
    fields: ['calorie_target', 'protein_target', 'steps_target', 'goal_weight', 'wake_time', 'bed_time', 'exercise_days', 'exercise_type', 'interactivity_level', 'delivery_pref', 'cal_schedule', 'protein_schedule'],
  },
  'food_log': {
    operations: ['insert', 'update', 'delete'],
    fields: ['calories', 'protein_g', 'carbs_g', 'fat_g', 'food_name', 'meal_type'],
  },
  'weight_log': {
    operations: ['insert', 'update', 'delete'],
    fields: ['weight', 'entry_date'],
  },
  'coach_checkins': {
    operations: ['insert', 'update'],
    fields: ['sleep_hours', 'exercise_logged', 'journal_text', 'quiet_time_logged', 'meditation_logged', 'steps'],
  },
};

async function mutateDb(userId, table, operation, data, confirmed) {
  confirmed = confirmed || false;
  try {
    // 1. Validate table
    var tableConfig = ALLOWED_MUTATIONS[table];
    if (!tableConfig) {
      return { error: 'Table not allowed: ' + table + '. Allowed: ' + Object.keys(ALLOWED_MUTATIONS).join(', ') };
    }

    // 2. Validate operation
    if (!tableConfig.operations.includes(operation)) {
      return { error: 'Operation "' + operation + '" not allowed on ' + table + '. Allowed: ' + tableConfig.operations.join(', ') };
    }

    // 3. Validate fields
    if (operation === 'update' || operation === 'insert') {
      var fieldsToCheck = operation === 'update' ? Object.keys(data.set || {}) : Object.keys(data.values || {});
      for (var i = 0; i < fieldsToCheck.length; i++) {
        if (!tableConfig.fields.includes(fieldsToCheck[i])) {
          return { error: 'Field "' + fieldsToCheck[i] + '" not allowed on ' + table + '. Allowed: ' + tableConfig.fields.join(', ') };
        }
      }
    }

    // Helper: build WHERE clause that always includes userId for row-level security
    function buildUserWhere(tbl, extraWhere, params) {
      var clauses = [];
      if (tbl === 'coach_users') {
        clauses.push('(phone_number = $1 OR telegram_id::text = $1)');
      } else if (tbl === 'coach_checkins') {
        clauses.push('telegram_id::text = $1');
      } else {
        clauses.push('user_id = $1');
      }
      params.push(userId);
      var paramIdx = params.length + 1;
      if (extraWhere) {
        var keys = Object.keys(extraWhere);
        for (var k = 0; k < keys.length; k++) {
          // Never let caller override the user ID constraint
          if (['user_id', 'phone_number', 'telegram_id'].includes(keys[k])) continue;
          clauses.push(keys[k] + ' = $' + paramIdx);
          params.push(extraWhere[keys[k]]);
          paramIdx++;
        }
      }
      return clauses.join(' AND ');
    }

    // ==================== UPDATE ====================
    if (operation === 'update') {
      var setFields = data.set || {};
      var whereFields = data.where || {};
      if (Object.keys(setFields).length === 0) {
        return { error: 'No fields to update. Provide data.set with field: value pairs.' };
      }

      // Get current values for preview
      var selectCols = Object.keys(setFields).join(', ');
      var selectParams = [];
      var selectWhere = buildUserWhere(table, whereFields, selectParams);
      var selectSql = 'SELECT ' + selectCols + ' FROM ' + table + ' WHERE ' + selectWhere + ' LIMIT 1';
      var current = await db.queryOne(selectSql, selectParams);

      if (!current) {
        return { error: 'No matching row found in ' + table + ' for user ' + userId };
      }

      // Log to mutation_log
      await db.query(
        'INSERT INTO mutation_log (user_id, table_name, operation, field_changes, old_values, new_values, confirmed) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [userId, table, 'update', JSON.stringify(Object.keys(setFields)), JSON.stringify(current), JSON.stringify(setFields), confirmed]
      );

      if (!confirmed) {
        var preview = Object.keys(setFields).map(function(f) {
          return { field: f, current: current[f], proposed: setFields[f] };
        });
        return {
          preview: true,
          operation: 'update',
          table: table,
          changes: preview,
          message: preview.map(function(c) { return c.field + ': ' + c.current + ' -> ' + c.proposed; }).join(', '),
        };
      }

      // Execute update with parameterized query
      var setClauses = [];
      var updateParams = [userId];
      var updateParamIdx = 2;
      var setKeys = Object.keys(setFields);
      for (var si = 0; si < setKeys.length; si++) {
        setClauses.push(setKeys[si] + ' = $' + updateParamIdx);
        updateParams.push(setFields[setKeys[si]]);
        updateParamIdx++;
      }
      if (table === 'coach_users') {
        setClauses.push('updated_at = NOW()');
      }
      var updateWhereClauses = [];
      if (table === 'coach_users') {
        updateWhereClauses.push('(phone_number = $1 OR telegram_id::text = $1)');
      } else if (table === 'coach_checkins') {
        updateWhereClauses.push('telegram_id::text = $1');
      } else {
        updateWhereClauses.push('user_id = $1');
      }
      if (whereFields) {
        var wKeys = Object.keys(whereFields);
        for (var wi = 0; wi < wKeys.length; wi++) {
          if (['user_id', 'phone_number', 'telegram_id'].includes(wKeys[wi])) continue;
          updateWhereClauses.push(wKeys[wi] + ' = $' + updateParamIdx);
          updateParams.push(whereFields[wKeys[wi]]);
          updateParamIdx++;
        }
      }
      var updateSql = 'UPDATE ' + table + ' SET ' + setClauses.join(', ') + ' WHERE ' + updateWhereClauses.join(' AND ');
      await db.query(updateSql, updateParams);

      return {
        success: true,
        operation: 'update',
        table: table,
        updated: setKeys,
        message: 'Updated ' + setKeys.map(function(f) { return f + ': ' + current[f] + ' -> ' + setFields[f]; }).join(', '),
      };
    }

    // ==================== INSERT ====================
    if (operation === 'insert') {
      var insertValues = Object.assign({}, data.values || {});
      if (Object.keys(insertValues).length === 0) {
        return { error: 'No values to insert. Provide data.values with field: value pairs.' };
      }

      // Cannot insert into coach_users via this tool
      if (table === 'coach_users') {
        return { error: 'Cannot insert new users via mutate_db. Use onboarding flow.' };
      }

      // Inject userId for row-level security
      if (table === 'coach_checkins') {
        insertValues.telegram_id = userId;
      } else {
        insertValues.user_id = userId;
      }

      // Enforce weight_log source partition
      if (table === 'weight_log') {
        insertValues.source = 'billy';
      }

      // Log to mutation_log
      await db.query(
        'INSERT INTO mutation_log (user_id, table_name, operation, field_changes, old_values, new_values, confirmed) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [userId, table, 'insert', JSON.stringify(Object.keys(insertValues)), null, JSON.stringify(insertValues), confirmed]
      );

      if (!confirmed) {
        return {
          preview: true,
          operation: 'insert',
          table: table,
          values: insertValues,
          message: 'Insert into ' + table + ': ' + Object.entries(insertValues).map(function(e) { return e[0] + '=' + e[1]; }).join(', '),
        };
      }

      // Execute insert with parameterized query
      var cols = Object.keys(insertValues);
      var vals = cols.map(function(_, idx) { return '$' + (idx + 1); });
      var insertSql = 'INSERT INTO ' + table + ' (' + cols.join(', ') + ') VALUES (' + vals.join(', ') + ')';
      await db.query(insertSql, cols.map(function(c) { return insertValues[c]; }));

      return {
        success: true,
        operation: 'insert',
        table: table,
        message: 'Inserted into ' + table + ': ' + cols.filter(function(c) { return !['user_id', 'telegram_id', 'source'].includes(c); }).map(function(c) { return c + '=' + insertValues[c]; }).join(', '),
      };
    }

    // ==================== DELETE ====================
    if (operation === 'delete') {
      var deleteWhere = data.where || {};
      if (Object.keys(deleteWhere).length === 0) {
        return { error: 'No WHERE clause for delete. Provide data.where to identify the row.' };
      }

      // Query existing row first
      var delParams = [];
      var delWhere = buildUserWhere(table, deleteWhere, delParams);
      var delSelectSql = 'SELECT * FROM ' + table + ' WHERE ' + delWhere + ' LIMIT 1';
      var existingRow = await db.queryOne(delSelectSql, delParams);

      if (!existingRow) {
        return { error: 'No matching row found in ' + table + ' to delete.' };
      }

      // Log to mutation_log
      await db.query(
        'INSERT INTO mutation_log (user_id, table_name, operation, field_changes, old_values, new_values, confirmed) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [userId, table, 'delete', JSON.stringify(Object.keys(deleteWhere)), JSON.stringify(existingRow), null, confirmed]
      );

      if (!confirmed) {
        return {
          preview: true,
          operation: 'delete',
          table: table,
          row: existingRow,
          message: 'Delete from ' + table + ' where ' + Object.entries(deleteWhere).map(function(e) { return e[0] + '=' + e[1]; }).join(', '),
        };
      }

      // Execute delete with parameterized query
      var execDelParams = [];
      var execDelWhere = buildUserWhere(table, deleteWhere, execDelParams);
      var deleteSql = 'DELETE FROM ' + table + ' WHERE ' + execDelWhere;
      await db.query(deleteSql, execDelParams);

      return {
        success: true,
        operation: 'delete',
        table: table,
        message: 'Deleted row from ' + table,
      };
    }

    return { error: 'Unknown operation: ' + operation };
  } catch (err) {
    return { error: 'mutate_db failed: ' + err.message };
  }
}



async function readToday(userId) {
  try {
    const dateExpr = "(CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date";

    // Today's food totals
    const food = await db.queryOne(
      'SELECT COALESCE(SUM(calories),0)::int as calories, COALESCE(SUM(protein_g),0)::int as protein, ' +
      'COALESCE(SUM(carbs_g),0)::int as carbs, COALESCE(SUM(fat_g),0)::int as fat, ' +
      'COUNT(*)::int as meal_count ' +
      'FROM food_log WHERE user_id = $1 AND date = ' + dateExpr,
      [userId]
    );

    // Today's weight
    const weight = await db.queryOne(
      "SELECT weight FROM weight_log WHERE user_id = $1 AND source = 'billy' " +
      "AND date = " + dateExpr + " ORDER BY created_at DESC LIMIT 1",
      [userId]
    );

    // Today's sleep (from coach_checkins)
    const sleep = await db.queryOne(
      "SELECT sleep_hours FROM coach_checkins WHERE telegram_id::text = $1 " +
      "AND checkin_date = " + dateExpr + " LIMIT 1",
      [userId]
    );

    // User targets
    const targets = await db.queryOne(
      "SELECT calorie_target, protein_target, goal_weight, cal_schedule, protein_schedule " +
      "FROM coach_users WHERE phone_number = $1 OR telegram_id::text = $1",
      [userId]
    );

    const calTarget = targets ? (targets.calorie_target || 0) : 0;
    const proteinTarget = targets ? (targets.protein_target || 0) : 0;
    const todayCal = food ? food.calories : 0;
    const todayProtein = food ? food.protein : 0;

    return {
      source: 'LIVE (queried just now)',
      today: {
        calories: todayCal,
        calories_remaining: Math.max(0, calTarget - todayCal),
        protein: todayProtein,
        protein_remaining: Math.max(0, proteinTarget - todayProtein),
        carbs: food ? food.carbs : 0,
        fat: food ? food.fat : 0,
        meal_count: food ? food.meal_count : 0,
        weight: weight ? weight.weight : null,
        sleep_hours: sleep ? sleep.sleep_hours : null,
      },
      targets: targets ? {
        calorie_target: calTarget,
        protein_target: proteinTarget,
        goal_weight: targets.goal_weight,
        cal_schedule: targets.cal_schedule,
        protein_schedule: targets.protein_schedule,
      } : null,
    };
  } catch (err) {
    return { error: 'Failed to read today data: ' + err.message };
  }
}

async function readTrends(userId) {
  try {
    const result = await db.queryOne(
      'SELECT insights, computed_at FROM user_insights WHERE user_id = $1 ORDER BY insight_date DESC LIMIT 1',
      [userId]
    );
    if (!result) return { error: 'No trend data computed yet. Nightly analysis has not run.' };
    return {
      source: 'CACHED (computed at ' + result.computed_at + ' — may be up to 24h old)',
      note: 'If trend data contradicts today live data from read_today, trust read_today.',
      trends: result.insights,
      computed_at: result.computed_at,
      notices: result.insights.notices || [],
    };
  } catch (err) {
    return { error: 'Failed to read trends: ' + err.message };
  }
}

// --- Tool Dispatcher ---

/**
 * Execute a tool by name with the given input parameters
 * @param {string} toolName - One of the tool names
 * @param {Object} input - Parameters from Claude's tool_use block
 * @returns {Promise<Object>} - JSON result
 */
async function executeTool(toolName, input) {
  switch (toolName) {
    case 'read_user_profile':
      return readUserProfile(input.user_id);
    case 'query_food_log':
      return queryFoodLog(input.user_id, input.days || 7);
    case 'search_conversation_memory':
      return searchConversationMemory(input.user_id, input.query, input.limit || 5);
    case 'check_base6_status':
      return checkBase6Status(input.user_id);
    case 'get_next_lesson':
      return getNextLesson(input.user_id);
    case 'advance_curriculum':
      return advanceCurriculum(input.user_id);
    case 'get_guarantee_status':
      return getGuaranteeStatus(input.user_id);
    case 'cascade_diagnostic':
      return cascadeDiagnostic(input.user_id, input.active_pillars);
    case 'read_today':
      return readToday(input.user_id);
    case 'read_trends':
      return readTrends(input.user_id);
    case 'mutate_db':
      return mutateDb(input.user_id, input.table, input.operation, input.data, input.confirmed || false);
    case 'search_user_history':
      return searchUserHistory(input.user_id, input.query, input.limit || 20);
    default:
      return { error: `Unknown tool: ${toolName}` };
  }
}

module.exports = {
  TOOL_DEFINITIONS,
  executeTool,
  // Export individual functions for direct use/testing
  readUserProfile,
  queryFoodLog,
  searchConversationMemory,
  searchUserHistory,
  checkBase6Status,
  getNextLesson,
  advanceCurriculum,
  cascadeDiagnostic,
  getGuaranteeStatus,
  mutateDb,
  readToday,
  readTrends,
};
