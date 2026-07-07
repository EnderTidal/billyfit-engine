// LAST MODIFIED: 2026-05-10 — Daily quiz delivery and scoring, inline button callbacks
// DESIGN VERSION: v2 (May 10, 2026)
// Implements: sequential quiz with inline buttons, daily quizzes
// Missing: button rendering broken (callbacks not firing)
// Last reviewed: 2026-05-10
// handlers/quiz.js — Sequential quiz handler with inline buttons
// State tracked in pending_handler_data: { week, questionIndex, answers: [...], score }
// Flow: quiz_start_{week} -> Q1 with buttons -> answer callback -> feedback -> Q2 -> ... -> final score

const db = require('../services/db');
const fs = require('fs');
const path = require('path');

let QUIZZES = {};
try {
  QUIZZES = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'curriculum', 'quizzes.json'), 'utf-8'));
  console.log(`[Quiz] Loaded quizzes for weeks: ${Object.keys(QUIZZES).join(', ')}`);
} catch (e) {
  console.error('[Quiz] Failed to load quizzes:', e.message);
}

let DAILY_QUIZZES = {};
try {
  DAILY_QUIZZES = {}; // daily-quizzes.json REMOVED (cascade curriculum is primary source)
  console.log('[Quiz] Loaded daily quizzes for weeks: ' + Object.keys(DAILY_QUIZZES).join(', '));
} catch (e) {
  console.error('[Quiz] Failed to load daily quizzes:', e.message);
}

// Load cascade curriculum quizzes as primary source (daily-quizzes.json is fallback)
let CASCADE_QUIZZES = {};

/**
 * Truncate option text for inline button display.
 * Telegram buttons get cut off on mobile around 45 chars.
 * Returns { buttonText, fullText } — use fullText in question body, buttonText in keyboard.
 */
const BUTTON_MAX_LEN = 45;
function truncateOption(letter, text) {
  const full = letter + ') ' + text;
  if (full.length <= BUTTON_MAX_LEN) return { buttonText: full, fullText: null };
  return {
    buttonText: full.substring(0, BUTTON_MAX_LEN - 3) + '...',
    fullText: full,
  };
}
try {
  const cascade = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'curriculum', 'cascade-curriculum.json'), 'utf-8'));
  for (const week of (cascade.weeks || [])) {
    CASCADE_QUIZZES[String(week.week)] = {};
    for (const day of (week.days || [])) {
      if (day.quiz && day.quiz.question) {
        const q = day.quiz;
        const opts = {};
        if (Array.isArray(q.options)) {
          for (const opt of q.options) {
            const letter = opt.charAt(0);
            opts[letter] = opt.substring(3);
          }
        } else {
          Object.assign(opts, q.options);
        }
        CASCADE_QUIZZES[String(week.week)][String(day.day)] = {
          question: q.question,
          options: opts,
          answer: q.correct,
          correct_explanation: q.explanation,
          wrong_explanation: q.explanation,
        };
      }
    }
  }
  console.log('[Quiz] Loaded cascade quizzes for weeks: ' + Object.keys(CASCADE_QUIZZES).join(', '));
} catch (e) {
  console.error('[Quiz] Failed to load cascade quizzes:', e.message);
}

/**
 * Build inline keyboard for a quiz question — one button per row for readability
 */
function buildQuestionKeyboard(weekNum, questionIndex) {
  const quiz = QUIZZES[String(weekNum)];
  if (!quiz || !quiz.questions || !quiz.questions[questionIndex]) return null;
  const q = quiz.questions[questionIndex];
  const letters = ['A', 'B', 'C', 'D'];
  const keyboard = letters.map(letter => {
    const t = truncateOption(letter, q.options[letter]);
    return [{ text: t.buttonText, callback_data: `quiz_${weekNum}_${questionIndex}_${letter}` }];
  });
  return keyboard;
}

/**
 * Format a quiz question for display
 */
function formatQuestion(weekNum, questionIndex) {
  const quiz = QUIZZES[String(weekNum)];
  if (!quiz || !quiz.questions || !quiz.questions[questionIndex]) return null;
  const q = quiz.questions[questionIndex];
  const total = quiz.questions.length;
  let text = `\u{1F9E0} Q${questionIndex + 1}/${total}: ${q.question}`;
  // If any option would be truncated on buttons, show full options in the message text
  const letters = ['A', 'B', 'C', 'D'];
  const anyTruncated = letters.some(l => truncateOption(l, q.options[l]).fullText !== null);
  if (anyTruncated) {
    text += '\n\n' + letters.map(l => l + ') ' + q.options[l]).join('\n');
  }
  return text;
}

/**
 * Handle quiz interactions
 * Entry points:
 *   - quiz_start_{week} — start a new quiz
 *   - quiz_{week}_{questionIndex}_{letter} — answer callback
 *   - free text while pending_handler = 'quiz' (single letter A-D)
 */
async function handle(input, user) {
  const message = (input.extracted || input.message || '').trim();
  const name = user.first_name || 'friend';
  const userId = user.phone_number || String(user.telegram_id);

  // -- Start quiz trigger --
  const startMatch = message.match(/^quiz_start_(\d+)$/);
  if (startMatch) {
    const week = parseInt(startMatch[1]);
    return await startQuiz(userId, user, name, week);
  }

  // -- Daily quiz answer callback: dailyquiz_{week}_{day}_{letter} --
  const dailyMatch = message.match(/^dailyquiz_(\d+)_(\d+)_([A-D])$/);
  if (dailyMatch) {
    const dqWeek = parseInt(dailyMatch[1]);
    const dqDay = parseInt(dailyMatch[2]);
    const dqAnswer = dailyMatch[3];
    return await handleDailyQuizAnswer(userId, dqWeek, dqDay, dqAnswer);
  }

  // -- Inline button answer callback: quiz_{week}_{questionIndex}_{letter} --
  const callbackMatch = message.match(/^quiz_(\d+)_(\d+)_([A-D])$/);
  if (callbackMatch) {
    const cbWeek = parseInt(callbackMatch[1]);
    const cbQuestionIdx = parseInt(callbackMatch[2]);
    const cbAnswer = callbackMatch[3];
    return await processAnswer(userId, user, name, cbWeek, cbQuestionIdx, cbAnswer);
  }

  // -- Free text answer while in quiz (single letter A-D) --
  const letterMatch = message.match(/^([A-Da-d])\.?$/);
  if (letterMatch) {
    // Load state to figure out which question they are answering
    let quizState;
    try {
      quizState = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
    } catch (e) {
      quizState = null;
    }
    if (quizState && quizState.week !== undefined && quizState.questionIndex !== undefined) {
      const letter = letterMatch[1].toUpperCase();
      return await processAnswer(userId, user, name, quizState.week, quizState.questionIndex, letter);
    }
  }

  // -- Default: start quiz for current week --
  const week = user.curriculum_week || 1;
  return await startQuiz(userId, user, name, week);
}

/**
 * Start a new quiz — send first question with inline buttons
 */
async function startQuiz(userId, user, name, week) {
  const quiz = QUIZZES[String(week)];
  if (!quiz || !quiz.questions || quiz.questions.length === 0) {
    return {
      response: "No quiz available for your current week yet. Keep going \u2014 it'll unlock soon. \uD83D\uDC10",
      dbAction: null,
    };
  }

  // Initialize quiz state
  const quizState = {
    week,
    questionIndex: 0,
    answers: [],
    score: 0,
  };
  await db.setPendingHandler(userId, 'quiz', JSON.stringify(quizState));

  const questionText = formatQuestion(week, 0);
  const keyboard = buildQuestionKeyboard(week, 0);

  return {
    response: `\uD83C\uDFC6 ${quiz.title}\n\nLet's see what stuck this week, ${name}.\n\n${questionText}`,
    keyboard,
    dbAction: null,
  };
}

/**
 * Process an answer — show feedback, then next question or final score
 */
async function processAnswer(userId, user, name, weekNum, questionIndex, answer) {
  const quiz = QUIZZES[String(weekNum)];
  if (!quiz || !quiz.questions) {
    await db.clearPendingHandler(userId);
    return { response: "Something went wrong with the quiz. Text me anything to continue. \uD83D\uDC10", dbAction: null };
  }

  const question = quiz.questions[questionIndex];
  if (!question) {
    await db.clearPendingHandler(userId);
    return { response: "Something went wrong with the quiz. Text me anything to continue. \uD83D\uDC10", dbAction: null };
  }

  const correct = answer === question.answer;

  // Load quiz state
  let quizState;
  try {
    quizState = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
  } catch (e) {
    quizState = null;
  }
  if (!quizState) {
    quizState = { week: weekNum, questionIndex: 0, answers: [], score: 0 };
  }

  // Record this answer
  quizState.answers.push({
    qNum: questionIndex + 1,
    letter: answer,
    correct,
    questionShort: question.question.length > 40 ? question.question.substring(0, 37) + '...' : question.question,
    correctLetter: question.answer,
    explanation: question.explanation,
  });
  if (correct) quizState.score++;

  // Build feedback
  const feedback = correct
    ? `\u2705 Correct! ${question.explanation}`
    : `\u274C Not quite. The answer is ${question.answer} \u2014 ${question.explanation}`;

  const nextIndex = questionIndex + 1;
  const totalQuestions = quiz.questions.length;

  // More questions?
  if (nextIndex < totalQuestions) {
    quizState.questionIndex = nextIndex;
    await db.setPendingHandler(userId, 'quiz', JSON.stringify(quizState));

    const nextText = formatQuestion(weekNum, nextIndex);
    const nextKeyboard = buildQuestionKeyboard(weekNum, nextIndex);

    return {
      response: [`${feedback}`, `${nextText}`],
      keyboard: nextKeyboard,
      dbAction: null,
    };
  }

  // -- Quiz complete --
  await db.clearPendingHandler(userId);

  const totalCorrect = quizState.score;

  // Per-question breakdown
  const breakdown = quizState.answers.map(a => {
    const icon = a.correct ? '\u2705' : '\u274C';
    const detail = a.correct ? 'Correct' : 'Answer: ' + a.correctLetter;
    return `${icon} Q${a.qNum}: ${a.questionShort} \u2014 ${detail}`;
  }).join('\n');

  // Score-based coaching
  let coaching;
  if (totalCorrect === totalQuestions) {
    coaching = "Perfect score. You're not just doing the work \u2014 you're understanding WHY. That's the difference between compliance and ownership. \uD83D\uDC10";
  } else if (totalCorrect >= totalQuestions - 1) {
    coaching = "Strong. One miss means one concept to revisit. Check the explanation above \u2014 it'll stick now. \uD83D\uDC10";
  } else if (totalCorrect >= Math.ceil(totalQuestions * 0.5)) {
    coaching = "Good foundation but some gaps. Re-read the lessons for the ones you missed \u2014 the knowledge compounds. \uD83D\uDC10";
  } else {
    coaching = "Rough one, " + name + ". No shame \u2014 but these concepts matter. Review this week's lessons before moving on. The quiz just showed you exactly where to focus. \uD83D\uDC10";
  }

  const resultText = `${feedback}\n\n\u2500\u2500\u2500\n\n\uD83C\uDFC6 Quiz Complete!\n\nYou scored ${totalCorrect}/${totalQuestions} on ${quiz.title}\n\n${breakdown}\n\n${coaching}`;

  // Log quiz result
  try {
    await db.query(
      `INSERT INTO feedback (user_id, category, message_text, created_at)
       VALUES ($1, 'quiz', $2, NOW())`,
      [userId, `Week ${weekNum} Quiz: ${totalCorrect}/${totalQuestions} -- Answers: ${quizState.answers.map(a => a.letter).join(',')}`]
    );
  } catch (err) {
    console.error('[Quiz] Failed to log result:', err.message);
  }

  return { response: resultText, dbAction: 'quiz_answered' };
}


/**
 * Build a single daily quiz question to append after a curriculum lesson.
 * Returns { text, keyboard } or null if no quiz for this week/day.
 * Callback format: dailyquiz_{week}_{day}_{letter}
 */
function buildDailyQuiz(weekNum, dayNum) {
  const week = DAILY_QUIZZES[String(weekNum)];
  if (!week) return null;
  const q = week[String(dayNum)];
  if (!q) return null;

  const letters = ['A', 'B', 'C', 'D'];
  const anyTruncated = letters.some(l => truncateOption(l, q.options[l]).fullText !== null);

  let text = '\n\ud83e\udde0 Quick check \u2014 ' + q.question;
  if (anyTruncated) {
    text += '\n\n' + letters.map(l => l + ') ' + q.options[l]).join('\n');
  }

  const keyboard = letters.map(letter => {
    const t = truncateOption(letter, q.options[letter]);
    return [{ text: t.buttonText, callback_data: 'dailyquiz_' + weekNum + '_' + dayNum + '_' + letter }];
  });
  return { text, keyboard };
}

/**
 * Process a daily quiz answer callback: dailyquiz_{week}_{day}_{letter}
 * Returns { response, dbAction } for the engine to send.
 */
async function handleDailyQuizAnswer(userId, weekNum, dayNum, letter) {
  // Cascade curriculum quizzes only (daily-quizzes.json fallback removed - caused desync bug)
  const cascadeWeek = CASCADE_QUIZZES[String(weekNum)];
  const q = cascadeWeek && cascadeWeek[String(dayNum)];
  if (!q) { console.error("[Quiz] No cascade quiz for week " + weekNum + " day " + dayNum); return { response: "Quiz not found for this lesson. Keep going!", dbAction: null }; }

  const correct = letter === q.answer;
  const feedback = correct
    ? '\u2705 Correct! ' + q.correct_explanation
    : '\u274c Not quite. ' + q.wrong_explanation;

  // Log result
  try {
    await db.query(
      'INSERT INTO feedback (user_id, category, message_text, created_at) VALUES ($1, $2, $3, NOW())',
      [userId, 'daily_quiz', 'W' + weekNum + 'D' + dayNum + ': ' + letter + (correct ? ' (correct)' : ' (wrong, answer: ' + q.answer + ')')]
    );
  } catch (err) {
    console.error('[Quiz] Failed to log daily quiz result:', err.message);
  }

  return { response: feedback, dbAction: 'daily_quiz_answered' };
}

module.exports = { handle, buildDailyQuiz, handleDailyQuizAnswer };
