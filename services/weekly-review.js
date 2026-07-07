// services/weekly-review.js — Personalized weekly review generator for Cascade Academy
// Called by cascade-trigger.js on review days (7, 14, 21, 28, 35, 42)

const db = require('./db');
const {
  getWeekNumber,
  getActivePillarCount,
  UNLOCK_SCHEDULE,
} = require('./cascade-schedule');

const PILLAR_NAMES = ['sleep', 'food', 'exercise', 'journal', 'quiet_time', 'meditation'];
const PILLAR_LABELS = {
  sleep: '😴 Sleep',
  food: '🍽️ Food',
  exercise: '🏋️ Exercise',
  journal: '✍️ Journal',
  quiet_time: '🙏 Religious Meditation',
  meditation: '🧘 Mindfulness',
};

const PILLAR_EMOJIS_SCORE = {
  high: '🟢',   // >= 70%
  mid: '🟡',    // >= 40%
  low: '🔴',    // < 40%
};

function scoreEmoji(pct) {
  if (pct >= 70) return PILLAR_EMOJIS_SCORE.high;
  if (pct >= 40) return PILLAR_EMOJIS_SCORE.mid;
  return PILLAR_EMOJIS_SCORE.low;
}

// ──────────────────────────────────────────────
// DATA QUERIES
// ──────────────────────────────────────────────

async function getWeekCheckins(userId, weekStartDate, weekEndDate) {
  const { rows } = await db.query(`
    SELECT checkin_date, sleep, food, exercise, journal, quiet_time, meditation,
           score, life_score, sleep_hours, steps
    FROM coach_checkins
    WHERE telegram_id = $1
      AND checkin_date >= $2::date
      AND checkin_date <= $3::date
    ORDER BY checkin_date
  `, [userId, weekStartDate, weekEndDate]);
  return rows;
}

async function getWeekNutrition(userId, weekStartDate, weekEndDate) {
  const { rows } = await db.query(`
    SELECT date, SUM(calories) as cal, SUM(protein_g) as protein
    FROM food_log
    WHERE user_id = $1
      AND date >= $2::date
      AND date <= $3::date
    GROUP BY date
    ORDER BY date
  `, [String(userId), weekStartDate, weekEndDate]);
  return rows;
}

async function getWeekWeights(userId, weekStartDate, weekEndDate) {
  const { rows } = await db.query(`
    SELECT entry_date, weight
    FROM weight_log
    WHERE user_id = $1
      AND source = 'billy'
      AND entry_date >= $2::date
      AND entry_date <= $3::date
    ORDER BY entry_date
  `, [String(userId), weekStartDate, weekEndDate]);
  return rows;
}

async function getFullJourneyWeights(userId) {
  const { rows } = await db.query(`
    SELECT entry_date, weight
    FROM weight_log
    WHERE user_id = $1
      AND source = 'billy'
    ORDER BY entry_date
  `, [String(userId)]);
  return rows;
}

async function getFullJourneyCheckins(userId) {
  const { rows } = await db.query(`
    SELECT checkin_date, sleep, food, exercise, journal, quiet_time, meditation,
           score, life_score
    FROM coach_checkins
    WHERE telegram_id = $1
    ORDER BY checkin_date
  `, [userId]);
  return rows;
}

// ──────────────────────────────────────────────
// DATE HELPERS
// ──────────────────────────────────────────────

function getWeekDates(user, weekNum) {
  // curriculum_start_date is Day 1
  const startStr = typeof user.curriculum_start_date === 'string'
    ? user.curriculum_start_date
    : user.curriculum_start_date.toISOString().split('T')[0];

  const start = new Date(startStr + 'T12:00:00');

  // Week N starts on day ((N-1)*7 + 1), ends on day (N*7)
  const weekStartDay = (weekNum - 1) * 7; // 0-indexed offset from start
  const weekEndDay = weekNum * 7 - 1;

  const weekStart = new Date(start);
  weekStart.setDate(weekStart.getDate() + weekStartDay);

  const weekEnd = new Date(start);
  weekEnd.setDate(weekEnd.getDate() + weekEndDay);

  return {
    startDate: weekStart.toISOString().split('T')[0],
    endDate: weekEnd.toISOString().split('T')[0],
  };
}

// ──────────────────────────────────────────────
// REVIEW GENERATORS
// ──────────────────────────────────────────────

async function generateWeeklyReview(user, day, week) {
  const firstName = user.first_name || 'friend';
  const userId = user.telegram_id;

  if (day === 42) {
    return generateGraduationReview(user);
  }

  const { startDate, endDate } = getWeekDates(user, week);
  const checkins = await getWeekCheckins(userId, startDate, endDate);
  const nutrition = await getWeekNutrition(userId, startDate, endDate);
  const weights = await getWeekWeights(userId, startDate, endDate);

  const daysLogged = checkins.length;
  const activePillars = getActivePillarCount(day);

  // Build pillar consistency section
  const pillarStats = {};
  const activePillarNames = PILLAR_NAMES.slice(0, activePillars);

  for (const pillar of activePillarNames) {
    const scored = checkins.filter(c => c[pillar] !== null && c[pillar] !== undefined && c[pillar] > 0);
    pillarStats[pillar] = {
      daysHit: scored.length,
      total: 7,
      pct: Math.round((scored.length / 7) * 100),
    };
  }

  let pillarLines = activePillarNames.map(p => {
    const s = pillarStats[p];
    return `${scoreEmoji(s.pct)} ${PILLAR_LABELS[p]}: ${s.daysHit}/7 days (${s.pct}%)`;
  }).join('\n');

  // Nutrition summary
  let nutritionLine = '';
  if (nutrition.length > 0) {
    const avgCal = Math.round(nutrition.reduce((s, d) => s + (Number(d.cal) || 0), 0) / nutrition.length);
    const avgProt = Math.round(nutrition.reduce((s, d) => s + (Number(d.protein) || 0), 0) / nutrition.length);
    const calTarget = user.calorie_target || '--';
    const protTarget = user.protein_target || '--';
    nutritionLine = `\n\n<b>🍽️ Nutrition Avg:</b>\nCalories: ${avgCal} / ${calTarget} target\nProtein: ${avgProt}g / ${protTarget}g target`;
  }

  // Weight change
  let weightLine = '';
  if (weights.length >= 2) {
    const first = Number(weights[0].weight);
    const last = Number(weights[weights.length - 1].weight);
    const diff = (last - first).toFixed(1);
    const arrow = diff < 0 ? '📉' : diff > 0 ? '📈' : '➡️';
    weightLine = `\n\n<b>⚖️ Weight:</b> ${arrow} ${diff > 0 ? '+' : ''}${diff} lbs this week (${last} lbs)`;
  } else if (weights.length === 1) {
    weightLine = `\n\n<b>⚖️ Weight:</b> ${weights[0].weight} lbs (only 1 weigh-in this week — try for 3+)`;
  }

  // Best / worst day
  let bestWorstLine = '';
  if (checkins.length > 0) {
    const scored = checkins.filter(c => c.score !== null && c.score !== undefined);
    if (scored.length > 0) {
      const best = scored.reduce((a, b) => (b.score > a.score ? b : a));
      const worst = scored.reduce((a, b) => (b.score < a.score ? b : a));
      const bestDay = new Date(best.checkin_date).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'America/Los_Angeles' });
      const worstDay = new Date(worst.checkin_date).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'America/Los_Angeles' });
      if (best.checkin_date !== worst.checkin_date) {
        bestWorstLine = `\n\n🏆 Best: ${bestDay} (${best.score} pts) | 📉 Hardest: ${worstDay} (${worst.score} pts)`;
      }
    }
  }

  // Next week preview
  const nextWeek = week + 1;
  const nextUnlocks = UNLOCK_SCHEDULE.filter(u => {
    const uWeek = Math.ceil(u.day / 7);
    return uWeek === nextWeek && u.type === 'big';
  });
  let previewLine = '';
  if (nextUnlocks.length > 0) {
    previewLine = `\n\n<b>👀 Coming next week:</b> ${nextUnlocks.map(u => u.message).join(' ')}`;
  }

  const header = `🐐 <b>Week ${week} Review — ${firstName}</b>\n${'━'.repeat(20)}`;

  return `${header}\n\n<b>📊 Consistency (${daysLogged}/7 days logged):</b>\n${pillarLines}${nutritionLine}${weightLine}${bestWorstLine}${previewLine}\n\nKeep building. Week ${nextWeek} is yours. 🐐`;
}

// ──────────────────────────────────────────────
// GRADUATION (Day 42)
// ──────────────────────────────────────────────

async function generateGraduationReview(user) {
  const firstName = user.first_name || 'friend';
  const userId = user.telegram_id;

  // Pull full journey data
  const allCheckins = await getFullJourneyCheckins(userId);
  const allWeights = await getFullJourneyWeights(userId);

  const totalDays = allCheckins.length;

  // Overall pillar consistency
  const pillarTotals = {};
  for (const p of PILLAR_NAMES) {
    pillarTotals[p] = allCheckins.filter(c => c[p] !== null && c[p] !== undefined && c[p] > 0).length;
  }

  const pillarLines = PILLAR_NAMES.map(p => {
    const pct = totalDays > 0 ? Math.round((pillarTotals[p] / 42) * 100) : 0;
    return `${scoreEmoji(pct)} ${PILLAR_LABELS[p]}: ${pillarTotals[p]}/42 days (${pct}%)`;
  }).join('\n');

  // Weight journey
  let weightLine = '';
  if (allWeights.length >= 2) {
    const first = Number(allWeights[0].weight);
    const last = Number(allWeights[allWeights.length - 1].weight);
    const diff = (last - first).toFixed(1);
    weightLine = `\n\n<b>⚖️ 6-Week Weight Change:</b> ${first} → ${last} lbs (${diff > 0 ? '+' : ''}${diff} lbs)`;
  }

  // Average Life Score
  const lifeScores = allCheckins.filter(c => c.life_score !== null && c.life_score !== undefined).map(c => c.life_score);
  let lifeScoreLine = '';
  if (lifeScores.length > 0) {
    const avg = Math.round(lifeScores.reduce((a, b) => a + b, 0) / lifeScores.length);
    const best = Math.round(Math.max(...lifeScores));
    lifeScoreLine = `\n\n<b>📈 Life Score:</b> Avg ${avg} | Best ${best}`;
  }

  // Best streak
  let streakLine = '';
  if (totalDays > 0) {
    let maxStreak = 0;
    let currentStreak = 0;
    // Sort by date
    const sorted = [...allCheckins].sort((a, b) => new Date(a.checkin_date) - new Date(b.checkin_date));
    for (let i = 0; i < sorted.length; i++) {
      if (i === 0) { currentStreak = 1; continue; }
      const prev = new Date(sorted[i - 1].checkin_date);
      const curr = new Date(sorted[i].checkin_date);
      const diffDays = Math.round((curr - prev) / (1000 * 60 * 60 * 24));
      currentStreak = diffDays === 1 ? currentStreak + 1 : 1;
      maxStreak = Math.max(maxStreak, currentStreak);
    }
    maxStreak = Math.max(maxStreak, currentStreak);
    streakLine = `\n🔥 Longest streak: ${maxStreak} days`;
  }

  // Week-over-week progression
  let weekProgression = '';
  for (let w = 1; w <= 6; w++) {
    const weekCheckins = allCheckins.filter(c => {
      const d = new Date(c.checkin_date);
      const startStr = typeof user.curriculum_start_date === 'string'
        ? user.curriculum_start_date
        : user.curriculum_start_date.toISOString().split('T')[0];
      const start = new Date(startStr + 'T12:00:00');
      const dayNum = Math.floor((d - start) / (1000 * 60 * 60 * 24)) + 1;
      return dayNum >= (w - 1) * 7 + 1 && dayNum <= w * 7;
    });
    const logged = weekCheckins.length;
    weekProgression += `\nW${w}: ${'█'.repeat(logged)}${'░'.repeat(7 - logged)} ${logged}/7`;
  }

  return `🐐 <b>GRADUATION — ${firstName}</b>\n${'━'.repeat(25)}\n\n🎓 <b>You completed the BillyFit Cascade Academy.</b>\n\n42 days. 6 pillars. One system — built by you, one piece at a time.\n\n<b>📊 Your 6-Week Report Card:</b>\n${pillarLines}${weightLine}${lifeScoreLine}${streakLine}\n\n<b>📅 Weekly Consistency:</b>${weekProgression}\n\n<b>Days checked in:</b> ${totalDays}/42\n\nYou're not a beginner anymore, ${firstName}. The system is yours. Keep running it.\n\nThe Cascade is complete. The climb continues. 🏔️🐐`;
}

module.exports = { generateWeeklyReview };
