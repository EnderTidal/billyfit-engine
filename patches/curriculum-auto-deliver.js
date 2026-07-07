// LAST MODIFIED: 2026-05-09 — Curriculum lesson formatting, pillar unlock messages, quiz button generation
// patches/curriculum-auto-deliver.js
// Delivers the next curriculum lesson after a successful check-in.
// Standalone module — require() from checkin.js after check-in completion.
//
// WIRING INSTRUCTIONS:
// In handlers/checkin.js, add at the top:
//   const { deliverDailyLesson, formatDailyLesson, advanceAfterDelivery } = require('../patches/curriculum-auto-deliver');
//
// Then after the check-in is saved successfully (after Step 8 / firstTimeBonus),
// before building the final response, add ONE of these two approaches:
//
// APPROACH A — Append lesson to check-in response (simpler, no sendMessage dependency):
//
//   try {
//     const lessonMsg = await formatDailyLesson(userId);
//     if (lessonMsg) {
//       response += '\n\n' + lessonMsg.text;
//       // If you want interactive buttons, set: keyboard = lessonMsg.reply_markup
//       await advanceAfterDelivery(userId);
//     }
//   } catch (err) {
//     console.error('[Curriculum] Auto-deliver failed:', err.message);
//   }
//
// APPROACH B — Send as separate message (requires sendMessage function from bot layer):
//
//   try {
//     await deliverDailyLesson(userId, async (text, opts) => {
//       await bot.sendMessage(chatId, text, opts);
//     });
//   } catch (err) {
//     console.error('[Curriculum] Auto-deliver failed:', err.message);
//   }

const { executeTool } = require('../services/coaching-tools');
const db = require('../services/db');

const PILLAR_UNLOCK_MAP = {
  2: { emoji: '\u{1F37D}\uFE0F', name: 'Food', desc: 'Log what you eat - Billy will handle the math.' },
  3: { emoji: '\u{1F3CB}\uFE0F', name: 'Exercise', desc: 'Track your workouts and steps.' },
  4: { emoji: '\u270D\uFE0F', name: 'Journal', desc: 'Reflect on your day - even one sentence counts.' },
  5: { emoji: '\u{1F64F}', name: 'Religious Meditation', desc: 'Your spiritual practice — prayer, scripture, devotional.' },
  6: { emoji: '\u{1F9D8}', name: 'Mindfulness', desc: 'Anchor everything with presence and breath.' },
};

/**
 * Format a curriculum lesson into a Telegram-friendly message.
 * Does NOT advance the pointer — call advanceAfterDelivery() separately.
 * @param {string} userId - telegram_id or phone_number
 * @returns {Promise<{text: string, reply_markup: Object|null}|null>} null if no lesson available
 */
async function formatDailyLesson(userId) {
  const lesson = await executeTool('get_next_lesson', { user_id: userId });

  if (lesson.error) {
    console.error('[Curriculum] Error fetching lesson:', lesson.error);
    return null;
  }

  if (lesson.complete) {
    return {
      text: '\u{1F393} You\'ve completed the entire BillyFit curriculum! All 6 weeks, every lesson. You\'re not a beginner anymore \u2014 you\'re the real deal. \u{1F410}',
      reply_markup: null,
    };
  }

  // Build the message
  const header = `\u{1F4DA} Daily Lesson \u2014 Module ${lesson.module_index}/${lesson.total_modules}, Day ${lesson.day}/${lesson.days_in_module}`;
  const title = `*${lesson.title}*`;

  let body = lesson.content;
  // Trim if too long for Telegram (max ~4096 chars, leave room for formatting)
  if (body.length > 2500) {
    body = body.substring(0, 2500) + '...';
  }

  const parts = [header, '', title];

  if (lesson.identity) {
    parts.push('');
    parts.push(`\u{1F4A1} ${lesson.identity}`);
  }

  parts.push('');
  parts.push(body);

  if (lesson.action) {
    parts.push('');
    parts.push(`\u{1F3AF} Action: ${lesson.action}`);
  }

  if (lesson.challenge) {
    parts.push('');
    parts.push(`\u26A1 Challenge: ${lesson.challenge}`);
  }

  // Add read-more deep link
  if (lesson.day) {
    parts.push('');
    parts.push('📚 Full science + references: billyfitcoach.com/learn/day-' + lesson.day);
  }

  const text = parts.join('\n');

  // Build reply_markup from interactive_buttons if present
  let reply_markup = null;
  if (lesson.interactive_buttons && lesson.interactive_buttons.length > 0) {
    reply_markup = {
      inline_keyboard: [lesson.interactive_buttons],
    };
  }

  // Attach quiz — try cascade curriculum format first, then legacy
  try {
    if (lesson.quiz && lesson.quiz.question && lesson.quiz.options) {
      // New cascade curriculum format — quiz embedded in lesson
      const q = lesson.quiz;
      const week = lesson.module_index || Math.ceil(lesson.day / 7);
      const dayNum = lesson.day || 1;
      const quizText = '\n\n🧠 Quick check \u2014 ' + q.question;
      const keyboard = q.options.map(opt => {
        const letter = opt.charAt(0);
        return [{ text: opt, callback_data: 'dailyquiz_' + week + '_' + dayNum + '_' + letter }];
      });
      return { text: text + quizText, reply_markup: { inline_keyboard: keyboard }, _hasQuiz: true };
    }
    // Legacy format — buildDailyQuiz from quiz handler
    const { buildDailyQuiz } = require('../handlers/quiz');
    const quiz = buildDailyQuiz(lesson.module_index, lesson.day);
    if (quiz) {
      return { text: text + quiz.text, reply_markup: { inline_keyboard: quiz.keyboard }, _hasQuiz: true };
    }
  } catch (e) {
    console.error('[Curriculum] Daily quiz attach failed:', e.message);
  }

  return { text, reply_markup };
}

/**
 * Advance the curriculum pointer after a lesson has been delivered.
 * @param {string} userId
 * @returns {Promise<Object>} { new_week, new_day } or { complete: true }
 */
async function advanceAfterDelivery(userId) {
  // Check current active_pillars before advancing
  let beforePillars = 1;
  try {
    const userRow = await db.queryOne(
      'SELECT active_pillars FROM coach_users WHERE phone_number = $1 OR telegram_id::text = $1',
      [userId]
    );
    if (userRow) beforePillars = userRow.active_pillars || 1;
  } catch (e) { /* ignore */ }

  const result = await executeTool('advance_curriculum', { user_id: userId });

  // Check if active_pillars changed (module completion triggered unlock)
  try {
    const afterRow = await db.queryOne(
      'SELECT active_pillars FROM coach_users WHERE phone_number = $1 OR telegram_id::text = $1',
      [userId]
    );
    if (afterRow && afterRow.active_pillars > beforePillars) {
      result._pillarUnlocked = afterRow.active_pillars;
    }
  } catch (e) { /* ignore */ }

  return result;
}

/**
 * Full auto-deliver: format lesson, send via callback, then advance pointer.
 * @param {string} userId - telegram_id or phone_number
 * @param {Function} sendMessageFn - async (text, opts) => void
 *   opts: { reply_markup?: Object }
 */
async function deliverDailyLesson(userId, sendMessageFn) {
  const lesson = await formatDailyLesson(userId);

  if (!lesson) {
    return; // No lesson or error — silent fail
  }

  // Send the lesson
  const opts = {};
  if (lesson.reply_markup) {
    opts.reply_markup = lesson.reply_markup;
  }
  await sendMessageFn(lesson.text, opts);

  // Advance the pointer (only after successful send)
  if (!lesson.text.includes('completed the entire')) {
    const result = await advanceAfterDelivery(userId);
    if (result.error) {
      console.error('[Curriculum] Failed to advance:', result.error);
    }
    // Send celebration message if a new pillar was unlocked
    if (result._pillarUnlocked && PILLAR_UNLOCK_MAP[result._pillarUnlocked]) {
      const p = PILLAR_UNLOCK_MAP[result._pillarUnlocked];
      const maxScore = result._pillarUnlocked * 2;
      const celebrationMsg = '\u{1F31F} NEW PILLAR UNLOCKED: ' + p.name + ' ' + p.emoji + '\n\n' +
        'You\'ve been nailing it. Time to add the next layer.\n\n' +
        'Starting today, your scorecard tracks ' + p.name + '. ' + p.desc + '\n\n' +
        'Your new score is out of ' + maxScore + '. Let\'s keep that 100%.';
      await sendMessageFn(celebrationMsg, {});
    }
  }
}

module.exports = { deliverDailyLesson, formatDailyLesson, advanceAfterDelivery };
