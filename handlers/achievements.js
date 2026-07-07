// LAST MODIFIED: 2026-05-13 — Granular milestones, pillar awareness, expanded triggers
// DESIGN VERSION: v3 (May 13, 2026)
// Implements: deterministic badges, progressive triggers, pillar-aware gating
// handlers/achievements.js — Badge system for BillyFit
// Deterministic — no LLM calls. Pure DB logic.

const db = require('../services/db');

// ─── Pillar Awareness Helper ─────────────────────────────────────────
// Pillar unlock order: 1=sleep, 2=food, 3=exercise, 4=journal, 5=QT, 6=meditation
// active_pillars is an integer in coach_users
const PILLAR_MAP = {
  sleep: 1,
  food: 2,
  exercise: 3,
  journal: 4,
  quiet_time: 5,
  meditation: 6,
  weight: 2, // weight tracking requires food pillar (both are nutrition-related)
};

// ─── Badge Card Image Mapping ────────────────────────────────────────
const path = require('path');
const BADGE_CARD_DIR = path.join(__dirname, '..', 'assets', 'badges');
const BADGE_CARD_FILES = {
  first_step: 'badge-card-first-step.png',
  '3_day_streak': 'badge-card-hat-trick.png',
  '7_day_streak': 'badge-card-full-week.png',
  on_fire: 'badge-card-on-fire.png',
  '14_day_streak': 'badge-card-fortnight.png',
  '30_day_streak': 'badge-card-monthly-master.png',
  iron_will: 'badge-card-iron-will.png',
  weight_pr: 'badge-card-weight-pr.png',
  mountain_goat: 'badge-card-mountain-goat.png',
  first_5_lbs: 'badge-card-first-five.png',
  first_10_lbs: 'badge-card-double-digits.png',
  cal_target_3x: 'badge-card-triple-threat.png',
  protein_target_3x: 'badge-card-protein-pro.png',
  first_quiz: 'badge-card-student.png',
  week_1_complete: 'badge-card-foundation.png',
};

/**
 * Get the local file path for a badge card image
 * @param {string} badgeId - Badge identifier
 * @returns {string|null} - Full path to image file, or null if not found
 */
function getBadgeCardPath(badgeId) {
  const filename = BADGE_CARD_FILES[badgeId];
  if (!filename) return null;
  const fullPath = path.join(BADGE_CARD_DIR, filename);
  try {
    const fs2 = require('fs');
    if (fs2.existsSync(fullPath)) return fullPath;
  } catch (e) {}
  return null;
}

/**
 * Check if a pillar is active for a user
 * @param {string} userId
 * @param {string} pillar - one of: sleep, food, exercise, journal, quiet_time, meditation, weight
 * @returns {Promise<boolean>}
 */
async function isPillarActive(userId, pillar) {
  if (!pillar) return true; // no pillar requirement = always active
  const requiredLevel = PILLAR_MAP[pillar];
  if (!requiredLevel) return true; // unknown pillar = don't gate
  const user = await db.queryOne(
    'SELECT active_pillars FROM coach_users WHERE telegram_id = $1',
    [userId]
  );
  const activePillars = user ? parseInt(user.active_pillars) || 1 : 1;
  return activePillars >= requiredLevel;
}

// ─── Badge Definitions ───────────────────────────────────────────────
const BADGES = [
  // === FIRST STEPS ===
  {
    id: 'first_step',
    name: 'First Step',
    emoji: '🌟',
    description: 'Complete your first day',
    triggerOn: ['food_log', 'weight', 'exercise', 'sleep', 'check_in'],
    pillar: null,
    shareText: 'I just took my First Step with @BillyFitCoach! Day 1 done. The mountain goat climbs. 🐐🌟',
    check: async (userId) => {
      const r = await db.queryOne('SELECT COUNT(*) as cnt FROM food_log WHERE user_id = $1', [userId]);
      return r && parseInt(r.cnt) > 0 ? { unlocked: true } : null;
    }
  },

  // === STREAK BADGES (always fire — no pillar gate) ===
  {
    id: '3_day_streak',
    name: 'Hat Trick',
    emoji: '🎩',
    description: '3 consecutive days logged',
    triggerOn: ['checkin', 'food_log', 'weight', 'exercise', 'sleep', 'check_in'],
    pillar: null,
    shareText: '3 days straight with @BillyFitCoach! Hat Trick unlocked. 🐐🎩',
    check: async (userId) => {
      const r = await db.queryOne('SELECT current_streak FROM coach_users WHERE telegram_id = $1', [userId]);
      return r && parseInt(r.current_streak) >= 3 ? { unlocked: true, detail: parseInt(r.current_streak) + '-day streak' } : null;
    }
  },
  {
    id: '7_day_streak',
    name: 'Full Week',
    emoji: '📅',
    description: '7 consecutive days logged',
    triggerOn: ['checkin', 'food_log', 'weight', 'exercise', 'sleep', 'check_in'],
    pillar: null,
    shareText: '7 days straight with @BillyFitCoach! Full Week complete. 🐐📅',
    check: async (userId) => {
      const r = await db.queryOne('SELECT current_streak FROM coach_users WHERE telegram_id = $1', [userId]);
      return r && parseInt(r.current_streak) >= 7 ? { unlocked: true, detail: parseInt(r.current_streak) + '-day streak' } : null;
    }
  },
  {
    id: 'on_fire',
    name: 'On Fire',
    emoji: '🔥',
    description: '7-day streak',
    triggerOn: ['food_log', 'weight', 'exercise', 'sleep', 'check_in'],
    pillar: null,
    shareText: '7 days straight with @BillyFitCoach! On Fire and not stopping. 🐐🔥',
    check: async (userId) => {
      const r = await db.queryOne('SELECT current_streak FROM coach_users WHERE telegram_id = $1', [userId]);
      return r && parseInt(r.current_streak) >= 7 ? { unlocked: true, detail: parseInt(r.current_streak) + '-day streak' } : null;
    }
  },
  {
    id: '14_day_streak',
    name: 'Fortnight',
    emoji: '💪',
    description: '14 consecutive days logged',
    triggerOn: ['checkin', 'food_log', 'weight', 'exercise', 'sleep', 'check_in'],
    pillar: null,
    shareText: '14 days! Fortnight badge unlocked with @BillyFitCoach. 🐐💪',
    check: async (userId) => {
      const r = await db.queryOne('SELECT current_streak FROM coach_users WHERE telegram_id = $1', [userId]);
      return r && parseInt(r.current_streak) >= 14 ? { unlocked: true, detail: parseInt(r.current_streak) + '-day streak' } : null;
    }
  },
  {
    id: '30_day_streak',
    name: 'Monthly Master',
    emoji: '🏆',
    description: '30 consecutive days logged',
    triggerOn: ['checkin', 'food_log', 'weight', 'exercise', 'sleep', 'check_in'],
    pillar: null,
    shareText: '30 DAYS. Monthly Master with @BillyFitCoach. Unstoppable. 🐐🏆',
    check: async (userId) => {
      const r = await db.queryOne('SELECT current_streak FROM coach_users WHERE telegram_id = $1', [userId]);
      return r && parseInt(r.current_streak) >= 30 ? { unlocked: true, detail: parseInt(r.current_streak) + '-day streak' } : null;
    }
  },
  {
    id: 'iron_will',
    name: 'Iron Will',
    emoji: '⚔️',
    description: '30-day streak',
    triggerOn: ['food_log', 'weight', 'exercise', 'sleep', 'check_in'],
    pillar: null,
    shareText: '30 DAYS. Iron Will unlocked with @BillyFitCoach. This is what discipline looks like. 🐐⚔️',
    check: async (userId) => {
      const r = await db.queryOne('SELECT current_streak FROM coach_users WHERE telegram_id = $1', [userId]);
      return r && parseInt(r.current_streak) >= 30 ? { unlocked: true, detail: parseInt(r.current_streak) + '-day streak' } : null;
    }
  },

  // === WEIGHT BADGES (gated on food pillar — pillar 2) ===
  {
    id: 'weight_pr',
    name: 'Personal Best',
    emoji: '🏅',
    description: 'New lowest weight',
    triggerOn: ['weight'],
    pillar: 'weight',
    shareText: 'New weight PR with @BillyFitCoach! The scale keeps dropping. 🐐🏅',
    check: async (userId) => {
      const allWeights = await db.query("SELECT weight FROM weight_log WHERE user_id = $1 AND (source = 'billy' OR source IS NULL) ORDER BY logged_at ASC", [userId]);
      const rows = allWeights.rows || allWeights;
      if (rows.length < 2) return null;
      const today = await db.queryOne("SELECT weight FROM weight_log WHERE user_id = $1 AND entry_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date", [userId]);
      if (!today) return null;
      const todayWeight = parseFloat(today.weight);
      const previousLow = Math.min(...rows.slice(0, -1).map(r => parseFloat(r.weight)));
      if (todayWeight < previousLow) {
        return { unlocked: true, detail: todayWeight + ' lbs (previous low: ' + previousLow + ' lbs, down ' + (previousLow - todayWeight).toFixed(1) + ')' };
      }
      return null;
    }
  },
  {
    id: 'first_5_lbs',
    name: 'First Five',
    emoji: '⚡',
    description: 'Lost 5 lbs from start weight',
    triggerOn: ['weight'],
    pillar: 'weight',
    shareText: '5 pounds DOWN with @BillyFitCoach! First Five unlocked. ⚡🐐',
    check: async (userId) => {
      const user = await db.queryOne('SELECT start_weight FROM coach_users WHERE telegram_id = $1', [userId]);
      if (!user || !user.start_weight) return null;
      const startWeight = parseFloat(user.start_weight);
      const latest = await db.queryOne("SELECT weight FROM weight_log WHERE user_id = $1 AND (source = 'billy' OR source IS NULL) ORDER BY logged_at DESC LIMIT 1", [userId]);
      if (!latest) return null;
      const currentWeight = parseFloat(latest.weight);
      const lost = startWeight - currentWeight;
      return lost >= 5 ? { unlocked: true, detail: lost.toFixed(1) + ' lbs lost (from ' + startWeight + ' to ' + currentWeight + ')' } : null;
    }
  },
  {
    id: 'first_10_lbs',
    name: 'Double Digits',
    emoji: '🔟',
    description: 'Lost 10 lbs from start weight',
    triggerOn: ['weight'],
    pillar: 'weight',
    shareText: '10 POUNDS gone with @BillyFitCoach! Double Digits unlocked. 🔟🐐',
    check: async (userId) => {
      const user = await db.queryOne('SELECT start_weight FROM coach_users WHERE telegram_id = $1', [userId]);
      if (!user || !user.start_weight) return null;
      const startWeight = parseFloat(user.start_weight);
      const latest = await db.queryOne("SELECT weight FROM weight_log WHERE user_id = $1 AND (source = 'billy' OR source IS NULL) ORDER BY logged_at DESC LIMIT 1", [userId]);
      if (!latest) return null;
      const currentWeight = parseFloat(latest.weight);
      const lost = startWeight - currentWeight;
      return lost >= 10 ? { unlocked: true, detail: lost.toFixed(1) + ' lbs lost (from ' + startWeight + ' to ' + currentWeight + ')' } : null;
    }
  },

  // === FOOD BADGES (gated on food pillar — pillar 2) ===
  {
    id: 'cal_target_3x',
    name: 'Triple Threat',
    emoji: '🎯',
    description: 'Hit calorie target 3 days in a row',
    triggerOn: ['food_log'],
    pillar: 'food',
    shareText: 'Calories on point 3 days straight! Triple Threat with @BillyFitCoach. 🎯🐐',
    check: async (userId) => {
      const user = await db.queryOne('SELECT calorie_target FROM coach_users WHERE telegram_id = $1', [userId]);
      if (!user || !user.calorie_target) return null;
      const target = parseInt(user.calorie_target);
      // Get last 3 distinct days with food logs, ordered most recent first
      const rows = await db.query(
        "SELECT date, SUM(calories) as total_cal FROM food_log WHERE user_id = $1 GROUP BY date ORDER BY date DESC LIMIT 3",
        [userId]
      );
      const days = rows.rows || rows;
      if (days.length < 3) return null;
      // Check they are consecutive calendar days
      const sorted = days.map(d => new Date(d.date)).sort((a, b) => a - b);
      for (let i = 1; i < sorted.length; i++) {
        const diff = (sorted[i] - sorted[i-1]) / (1000 * 60 * 60 * 24);
        if (diff !== 1) return null;
      }
      // Check all 3 are within range: target - 200 to target + 100
      const allHit = days.every(d => {
        const cal = parseInt(d.total_cal);
        return cal >= (target - 200) && cal <= (target + 100);
      });
      return allHit ? { unlocked: true, detail: '3 consecutive days within calorie target (' + target + ' cal)' } : null;
    }
  },
  {
    id: 'protein_target_3x',
    name: 'Protein Pro',
    emoji: '🥩',
    description: 'Hit protein target 3 days in a row',
    triggerOn: ['food_log'],
    pillar: 'food',
    shareText: 'Protein game STRONG. 3 days on target with @BillyFitCoach. 🥩🐐',
    check: async (userId) => {
      const user = await db.queryOne('SELECT protein_target FROM coach_users WHERE telegram_id = $1', [userId]);
      if (!user || !user.protein_target) return null;
      const target = parseInt(user.protein_target);
      const rows = await db.query(
        "SELECT date, SUM(protein_g) as total_protein FROM food_log WHERE user_id = $1 GROUP BY date ORDER BY date DESC LIMIT 3",
        [userId]
      );
      const days = rows.rows || rows;
      if (days.length < 3) return null;
      // Check consecutive
      const sorted = days.map(d => new Date(d.date)).sort((a, b) => a - b);
      for (let i = 1; i < sorted.length; i++) {
        const diff = (sorted[i] - sorted[i-1]) / (1000 * 60 * 60 * 24);
        if (diff !== 1) return null;
      }
      // Within 20g of target
      const allHit = days.every(d => {
        const p = parseFloat(d.total_protein);
        return Math.abs(p - target) <= 20;
      });
      return allHit ? { unlocked: true, detail: '3 consecutive days within 20g of protein target (' + target + 'g)' } : null;
    }
  },

  // === CURRICULUM BADGES (no pillar gate — curriculum is always available) ===
  {
    id: 'first_quiz',
    name: 'Student',
    emoji: '📝',
    description: 'Completed your first quiz',
    triggerOn: ['quiz'],
    pillar: null,
    shareText: 'First quiz done with @BillyFitCoach! Student badge earned. 📝🐐',
    check: async (userId) => {
      const r = await db.queryOne('SELECT COUNT(*) as cnt FROM curriculum_progress WHERE user_id = $1 AND quiz_score IS NOT NULL', [userId]);
      return r && parseInt(r.cnt) > 0 ? { unlocked: true } : null;
    }
  },
  {
    id: 'week_1_complete',
    name: 'Foundation',
    emoji: '🧱',
    description: 'Completed curriculum week 1',
    triggerOn: ['quiz', 'curriculum'],
    pillar: null,
    shareText: 'Week 1 of the Cascade Academy DONE. Foundation built with @BillyFitCoach. 🧱🐐',
    check: async (userId) => {
      const r = await db.queryOne(
        'SELECT COUNT(*) as cnt FROM curriculum_progress WHERE user_id = $1 AND week = 1 AND completed = true',
        [userId]
      );
      return r && parseInt(r.cnt) >= 7 ? { unlocked: true, detail: 'All 7 days of Week 1 completed' } : null;
    }
  },

  // === ENDURANCE BADGE ===
  {
    id: 'mountain_goat',
    name: 'The Mountain Goat',
    emoji: '🐐',
    description: '100 total check-ins',
    triggerOn: ['food_log', 'weight', 'exercise', 'sleep', 'check_in'],
    pillar: null,
    shareText: '100 check-ins with @BillyFitCoach! I AM the mountain goat. 🐐👑',
    check: async (userId) => {
      const r = await db.queryOne('SELECT COUNT(DISTINCT date) as cnt FROM food_log WHERE user_id = $1', [userId]);
      return r && parseInt(r.cnt) >= 100 ? { unlocked: true, detail: parseInt(r.cnt) + ' days logged' } : null;
    }
  }
];

/**
 * Check and award any new badges for a user
 * Now pillar-aware: skips badges for locked pillars
 * Returns array of newly unlocked badges
 */
async function checkBadges(userId, intent) {
  const newBadges = [];

  for (const badge of BADGES) {
    // Only check badges relevant to this intent
    if (intent && !badge.triggerOn.includes(intent)) continue;

    // Pillar gate: skip if the required pillar is not active
    if (badge.pillar) {
      const active = await isPillarActive(userId, badge.pillar);
      if (!active) continue;
    }

    // Skip if already unlocked
    const existing = await db.queryOne(
      "SELECT id FROM achievements WHERE user_id = $1 AND badge_id = $2",
      [userId, badge.id]
    );
    if (existing) continue;

    // Check if earned
    try {
      const result = await badge.check(userId);
      if (result && result.unlocked) {
        await db.query(
          "INSERT INTO achievements (user_id, badge_id, badge_name, badge_emoji, unlocked_at) VALUES ($1, $2, $3, $4, NOW()) ON CONFLICT DO NOTHING",
          [userId, badge.id, badge.name, badge.emoji]
        );
        newBadges.push({ ...badge, detail: result.detail || null });
      }
    } catch (checkErr) {
      console.error('[Achievements] Badge check failed for ' + badge.id + ':', checkErr.message);
    }
  }

  return newBadges;
}

/**
 * Get all badges for a user (unlocked + locked)
 */
async function getBadges(userId) {
  const unlocked = await db.query(
    "SELECT badge_id, badge_name, badge_emoji, unlocked_at FROM achievements WHERE user_id = $1 ORDER BY unlocked_at",
    [userId]
  );
  const unlockedIds = (unlocked.rows || unlocked).map(r => r.badge_id);

  // Filter badge list by active pillars so locked-pillar badges show as locked
  const visibleBadges = [];
  for (const badge of BADGES) {
    const showBadge = badge.pillar ? await isPillarActive(userId, badge.pillar) : true;
    visibleBadges.push({
      ...badge,
      unlocked: unlockedIds.includes(badge.id),
      unlocked_at: (unlocked.rows || unlocked).find(r => r.badge_id === badge.id)?.unlocked_at || null,
      visible: showBadge,
    });
  }

  return visibleBadges;
}

/**
 * Format badge unlock message — LOUD celebration
 */
function formatUnlock(badge) {
  let msg = '\ud83c\udf89 BADGE UNLOCKED: ' + badge.emoji + ' ' + badge.name + '!\n' + badge.description;
  if (badge.detail) {
    msg += '\n\n\ud83d\udcca ' + badge.detail;
  }
  msg += '\n\nKeep going. 🐐';

  return msg;
}
/**
 * Format all badges display
 */
function formatBadgeList(badges) {
  let text = '\ud83c\udfc6 YOUR ACHIEVEMENTS\n\━\━\━\━\━\━\━\━\━\━\━\━\━\━\━\n\n';
  for (const badge of badges) {
    if (!badge.visible) continue; // hide badges for locked pillars
    if (badge.unlocked) {
      text += badge.emoji + ' ' + badge.name + ' \— ' + badge.description + ' \✅\n';
    } else {
      text += '\ud83d\udd12 ' + badge.name + ' \— ' + badge.description + '\n';
    }
  }
  return text;
}

/**
 * Update streak for a user (call daily when they log anything)
 */
async function updateStreak(userId) {
  const result = await db.queryOne(
    "WITH daily_logs AS (\n      SELECT DISTINCT date FROM food_log\n      WHERE user_id = $1\n      ORDER BY date DESC\n    ),\n    streak AS (\n      SELECT date,\n        date - ((CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date -\n          ROW_NUMBER() OVER (ORDER BY date DESC)::int) AS grp\n      FROM daily_logs\n    )\n    SELECT COUNT(*) as streak_days\n    FROM streak\n    WHERE grp = (SELECT grp FROM streak ORDER BY date DESC LIMIT 1)\n      AND date <= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
    [userId]
  );

  const newStreak = result ? parseInt(result.streak_days) || 0 : 0;

  const user = await db.queryOne(
    "SELECT longest_streak FROM coach_users WHERE telegram_id = $1",
    [userId]
  );
  const longestStreak = user ? parseInt(user.longest_streak) || 0 : 0;
  const newLongest = Math.max(longestStreak, newStreak);

  await db.query(
    "UPDATE coach_users SET current_streak = $1, longest_streak = $2, streak_paused_at = NULL WHERE telegram_id = $3",
    [newStreak, newLongest, userId]
  );

  console.log('[Achievements] Streak for ' + userId + ': ' + newStreak + ' days (longest: ' + newLongest + ')');
  return { streak: newStreak, longest: newLongest };
}

module.exports = { checkBadges, getBadges, formatUnlock, formatBadgeList, updateStreak, isPillarActive, getBadgeCardPath, BADGES };
