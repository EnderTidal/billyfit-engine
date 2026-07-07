// LAST MODIFIED: 2026-05-10 — Habit tracking, negative habit slips
// DESIGN VERSION: v2 (May 10, 2026)
// Implements: negative habit tracking, streak counting, slip logging
// Missing: none — standalone feature, not affected by other principles
// Last reviewed: 2026-05-10
// handlers/habits.js — Negative habit streak tracking
// Tracks habits user wants to STOP. Key metric: days since last slip (clean streak).

const db = require('../services/db');

/**
 * Normalize a habit name from user input
 * "Nail Biting" -> "nail_biting"
 */
function normalizeHabitName(input) {
  return input.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim().replace(/\s+/g, '_');
}

/**
 * Title-case a display name
 * "nail biting" -> "Nail Biting"
 */
function toDisplayName(input) {
  return input.replace(/[^a-zA-Z0-9\s]/g, '').trim()
    .replace(/\b\w/g, c => c.toUpperCase());
}

/**
 * Calculate current streak for a habit (days since last slip)
 */
async function getStreak(habitId) {
  const lastSlip = await db.queryOne(
    'SELECT slipped_at FROM negative_habit_logs WHERE habit_id = $1 ORDER BY slipped_at DESC LIMIT 1',
    [habitId]
  );
  if (!lastSlip) {
    // Never slipped — streak = days since habit creation
    const habit = await db.queryOne('SELECT created_at FROM negative_habits WHERE id = $1', [habitId]);
    if (!habit) return 0;
    return Math.floor((Date.now() - new Date(habit.created_at).getTime()) / 86400000);
  }
  return Math.floor((Date.now() - new Date(lastSlip.slipped_at).getTime()) / 86400000);
}

/**
 * Get best streak for a habit
 */
async function getBestStreak(habitId) {
  // Best streak = max streak_broken value from logs, OR current streak if it is longer
  const bestLog = await db.queryOne(
    'SELECT MAX(streak_broken) as best FROM negative_habit_logs WHERE habit_id = $1',
    [habitId]
  );
  const current = await getStreak(habitId);
  const bestFromLogs = parseInt(bestLog?.best) || 0;
  return Math.max(bestFromLogs, current);
}

/**
 * Get all habits + streaks for a user
 */
async function getUserHabitStreaks(telegramId) {
  const habits = await db.query(
    'SELECT id, habit_name, display_name, created_at FROM negative_habits WHERE telegram_id = $1 ORDER BY created_at',
    [telegramId]
  );
  const rows = habits.rows || habits;
  const result = [];
  for (const h of rows) {
    const current = await getStreak(h.id);
    const best = await getBestStreak(h.id);
    result.push({
      id: h.id,
      habitName: h.habit_name,
      displayName: h.display_name,
      currentStreak: current,
      bestStreak: best,
      nearRecord: best > 0 && current >= best - 2 && current < best,
    });
  }
  return result;
}

/**
 * Handle habit-related messages
 */
async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id;
  const telegramId = user.telegram_id;
  const message = (input.extracted || input.message || '').trim();
  const name = user.first_name || 'friend';

  // === Callback: habit_add (from button) ===
  if (message === 'habit_add') {
    await db.setPendingHandler(userId, 'habit_add');
    return {
      response: 'What negative habit do you want to track? Just name it — like "nail biting" or "late night snacking".',
      dbAction: null,
    };
  }

  // === Callback: habit_slip_<id> ===
  const slipMatch = message.match(/^habit_slip_(\d+)$/);
  if (slipMatch) {
    const habitId = parseInt(slipMatch[1]);
    const habit = await db.queryOne('SELECT * FROM negative_habits WHERE id = $1 AND telegram_id = $2', [habitId, telegramId]);
    if (!habit) return { response: 'Habit not found.', dbAction: null };

    const currentStreak = await getStreak(habitId);

    // Log the slip
    await db.query(
      'INSERT INTO negative_habit_logs (habit_id, telegram_id, slipped_at, streak_broken) VALUES ($1, $2, NOW(), $3)',
      [habitId, telegramId, currentStreak]
    );

    const best = await getBestStreak(habitId);
    let resp = 'Logged. You had a ' + currentStreak + '-day clean streak on ' + habit.display_name + '.';
    if (best > currentStreak) {
      resp += ' Your best is ' + best + ' days.';
    } else if (currentStreak > 0) {
      resp += ' That was a new personal best.';
    }
    resp += ' Reset to 0. We go again. \uD83D\uDC10';

    return { response: resp, dbAction: 'habit_slip' };
  }

  // === Callback: habit_status ===
  if (message === 'habit_status' || message === 'habit_streaks') {
    const streaks = await getUserHabitStreaks(telegramId);
    if (streaks.length === 0) {
      return {
        response: 'No negative habits tracked yet. Want to add one?',
        dbAction: null,
        keyboard: [[{ text: '\u2795 Track a Habit', callback_data: 'habit_add' }]],
      };
    }

    let resp = '\uD83D\uDEAB Negative Habit Streaks:\n\n';
    for (const s of streaks) {
      const nearIcon = s.nearRecord ? ' \uD83D\uDD25' : '';
      resp += s.displayName + ': ' + s.currentStreak + ' days clean (best: ' + s.bestStreak + ')' + nearIcon + '\n';
      if (s.nearRecord) {
        const remaining = s.bestStreak - s.currentStreak;
        resp += '  \u2192 ' + remaining + ' more day' + (remaining !== 1 ? 's' : '') + ' to beat your record\n';
      }
    }

    // Build slip buttons
    const keyboard = streaks.map(s => [{
      text: '\u274C Slipped: ' + s.displayName,
      callback_data: 'habit_slip_' + s.id,
    }]);
    keyboard.push([{ text: '\u2795 Track New Habit', callback_data: 'habit_add' }]);

    return { response: resp.trim(), dbAction: null, keyboard };
  }

  // === Pending handler: habit_add (user is naming the habit) ===
  if (user.pending_handler === 'habit_add') {
    const rawName = (input.message || message).trim();
    if (!rawName || rawName.length < 2) {
      return { response: 'Give me a name for the habit \u2014 like "nail biting" or "doom scrolling".', dbAction: null };
    }

    const habitName = normalizeHabitName(rawName);
    const displayName = toDisplayName(rawName);

    if (habitName.length < 2 || habitName.length > 50) {
      return { response: 'Keep the habit name between 2 and 50 characters.', dbAction: null };
    }

    // Check if already exists
    const existing = await db.queryOne(
      'SELECT id FROM negative_habits WHERE telegram_id = $1 AND habit_name = $2',
      [telegramId, habitName]
    );
    if (existing) {
      await db.clearPendingHandler(userId);
      return { response: 'You are already tracking ' + displayName + '. Your clean streak starts from when you last slipped (or when you added it). \uD83D\uDC10', dbAction: null };
    }

    // Insert
    await db.query(
      'INSERT INTO negative_habits (telegram_id, habit_name, display_name) VALUES ($1, $2, $3)',
      [telegramId, habitName, displayName]
    );
    await db.clearPendingHandler(userId);

    return {
      response: 'Added "' + displayName + '" to negative streak tracking. Your clean streak starts now. I will check in periodically. \uD83D\uDC10',
      dbAction: 'habit_added',
    };
  }

  // === LLM-classified habit intent: parse what they want ===
  const lowerMsg = message.toLowerCase();

  // "track [habit]" pattern
  const trackMatch = lowerMsg.match(/^(?:track|add|start tracking|monitor)\s+(.+)/i);
  if (trackMatch) {
    const rawName = trackMatch[1].trim();
    const habitName = normalizeHabitName(rawName);
    const displayName = toDisplayName(rawName);

    if (habitName.length < 2) {
      return { response: 'What habit? Give me a name like "nail biting" or "doom scrolling".', dbAction: null };
    }

    const existing = await db.queryOne(
      'SELECT id FROM negative_habits WHERE telegram_id = $1 AND habit_name = $2',
      [telegramId, habitName]
    );
    if (existing) {
      return { response: 'Already tracking ' + displayName + '. \uD83D\uDC10', dbAction: null };
    }

    await db.query(
      'INSERT INTO negative_habits (telegram_id, habit_name, display_name) VALUES ($1, $2, $3)',
      [telegramId, habitName, displayName]
    );

    return {
      response: 'Added "' + displayName + '" to negative streak tracking. Your clean streak starts now. I will check in periodically. \uD83D\uDC10',
      dbAction: 'habit_added',
    };
  }

  // "slipped on [habit]" / "I chewed my nails" / "broke my streak on [habit]"
  const slipPatterns = [
    /(?:slipped|relapsed|broke|caved|gave in|fell off).*?(?:on|with|for)\s+(.+)/i,
    /(?:i|just)\s+(?:chewed|bit|ate|did|had|smoked|drank|scrolled|watched|binged)\s+(?:my\s+)?(.+)/i,
  ];

  for (const pattern of slipPatterns) {
    const match = lowerMsg.match(pattern);
    if (match) {
      const rawHabit = match[1].trim();
      // Try to find a matching habit
      const habits = await db.query(
        'SELECT id, habit_name, display_name FROM negative_habits WHERE telegram_id = $1',
        [telegramId]
      );
      const rows = habits.rows || habits;

      // Fuzzy match: check if any habit name is contained in the slip message or vice versa
      let found = null;
      for (const h of rows) {
        const hn = h.habit_name.replace(/_/g, ' ');
        const dn = h.display_name.toLowerCase();
        if (rawHabit.includes(hn) || hn.includes(rawHabit) ||
            rawHabit.includes(dn) || dn.includes(rawHabit) ||
            lowerMsg.includes(hn) || lowerMsg.includes(dn)) {
          found = h;
          break;
        }
      }

      if (found) {
        const currentStreak = await getStreak(found.id);
        await db.query(
          'INSERT INTO negative_habit_logs (habit_id, telegram_id, slipped_at, streak_broken) VALUES ($1, $2, NOW(), $3)',
          [found.id, telegramId, currentStreak]
        );
        const best = await getBestStreak(found.id);
        let resp = 'Logged. You had a ' + currentStreak + '-day clean streak on ' + found.display_name + '.';
        if (best > currentStreak) resp += ' Your best is ' + best + ' days.';
        else if (currentStreak > 0) resp += ' That was a new personal best.';
        resp += ' Reset to 0. We go again. \uD83D\uDC10';
        return { response: resp, dbAction: 'habit_slip' };
      }

      // No matching habit found — offer to add it
      if (rows.length === 0) {
        return {
          response: 'You are not tracking any negative habits yet. Want to add one?',
          dbAction: null,
          keyboard: [[{ text: '\u2795 Track a Habit', callback_data: 'habit_add' }]],
        };
      }

      // Show list to pick from
      const keyboard = rows.map(h => [{
        text: '\u274C Slipped: ' + h.display_name,
        callback_data: 'habit_slip_' + h.id,
      }]);
      return {
        response: 'Which one did you slip on?',
        dbAction: null,
        keyboard,
      };
    }
  }

  // "how are my streaks" / "streak status" / general check
  if (/streak|habit|how.*(doing|going).*on|clean\s*days/i.test(lowerMsg)) {
    return handle({ message: 'habit_status', extracted: 'habit_status' }, user);
  }

  // Fallback: show status with options
  return handle({ message: 'habit_status', extracted: 'habit_status' }, user);
}

module.exports = { handle, getUserHabitStreaks, getStreak, getBestStreak };
