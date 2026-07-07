// services/cascade-schedule.js — Cascade Academy unlock schedule & utility functions
// Determines what features are unlocked based on curriculum day number
// The cascade overlays on top of existing curriculum delivery

const UNLOCK_SCHEDULE = [
  // Day 1 (Week 1 start): Sleep
  { day: 1, type: 'big', unlock: 'sleep', pillar_count: 1, message: "Welcome to Week 1. One job: fix your sleep." },
  // Day 4: Steps
  { day: 4, type: 'small', unlock: 'steps', message: "I've been counting your steps. Here's your target." },
  // Day 7: Week 1 Review
  { day: 7, type: 'review', message: "Here's your first week. Next week: Billy starts grading your food." },

  // Day 8 (Week 2 start): Food Scoring
  { day: 8, type: 'big', unlock: 'food_scoring', pillar_count: 2, message: "I've been watching your food for a week. Let me show you how you're actually doing." },
  // Day 11: Weight Trending
  { day: 11, type: 'small', unlock: 'weight_trending', message: "At this pace, you'll hit your goal by..." },
  // Day 14: Week 2 Review
  { day: 14, type: 'review', message: "Next week: time to move. We're adding exercise." },

  // Day 15 (Week 3 start): Exercise
  { day: 15, type: 'big', unlock: 'exercise', pillar_count: 3, message: "Two weeks of sleep and food in the bank. Now let's move." },
  // Day 18: Life Score
  { day: 18, type: 'small', unlock: 'life_score', message: "You now have enough data for me to score your whole day." },
  // Day 21: Week 3 Review
  { day: 21, type: 'review', message: "Next week: the inner game." },

  // Day 22 (Week 4 start): Journal
  { day: 22, type: 'big', unlock: 'journal', pillar_count: 4, message: "Everything so far has been external. Now we go inside." },
  // Day 25: Religious Meditation
  { day: 25, type: 'small', unlock: 'quiet_time', pillar_count: 5, message: "Journal is output. Religious Meditation is input. 5 minutes of nothing." },
  // Day 28: Week 4 Review
  { day: 28, type: 'review', message: "One more pillar to go. The anchor." },

  // Day 29 (Week 5 start): Meditation
  { day: 29, type: 'big', unlock: 'meditation', pillar_count: 6, message: "This is the anchor. Everything else you've built lands here." },
  // Day 32: Advanced Insights
  { day: 32, type: 'small', unlock: 'insights', message: "Here's what 4 weeks of data tells me about you." },
  // Day 35: Week 5 Review
  { day: 35, type: 'review', message: "One more week. You're about to graduate." },

  // Day 36 (Week 6 start): Full Scorecard
  { day: 36, type: 'big', unlock: 'mastery', message: "You built the machine. Now run it." },
  // Day 39: Goal Setting
  { day: 39, type: 'small', unlock: 'goal_setting', message: "Want me to update your plan based on what actually happened?" },
  // Day 42: Graduation
  { day: 42, type: 'review', unlock: 'graduation', message: "You completed the BillyFit Cascade Academy. You're not a beginner anymore." },
];

// Map day-of-week names to JS getDay() values (0=Sun, 6=Sat)
const DAY_MAP = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3,
  thursday: 4, friday: 5, saturday: 6,
};

/**
 * Calculate which curriculum day the user is on.
 * Returns 0 if in warm-up period (before first week start day).
 * Returns 1+ once curriculum has started.
 */
function getCurriculumDay(user) {
  // Use curriculum_start_date, fall back to onboarding_completed_at for legacy users
  const rawStart = user.curriculum_start_date || user.onboarding_completed_at;
  if (!rawStart) return 0;

  // Parse the start date — handle both Date objects and strings
  const startStr = typeof rawStart === 'string'
    ? rawStart.split('T')[0]
    : rawStart.toISOString().split('T')[0];

  // Get today in Pacific
  const now = new Date();
  const pacificStr = now.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

  const start = new Date(startStr + 'T00:00:00');
  const today = new Date(pacificStr + 'T00:00:00');

  const diffMs = today.getTime() - start.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  // Day 1 is the curriculum_start_date itself
  return Math.max(0, diffDays + 1);
}

/**
 * Returns all unlocks up to and including this day.
 */
function getUnlocksForDay(day) {
  return UNLOCK_SCHEDULE.filter(u => u.day <= day);
}

/**
 * Returns only the unlock event for THIS specific day (for notification).
 * Returns null if no event on this day.
 */
function getNewUnlockForDay(day) {
  return UNLOCK_SCHEDULE.find(u => u.day === day) || null;
}

/**
 * Feature-name to unlock-day mapping for quick lookups.
 */
const FEATURE_UNLOCK_DAYS = {
  sleep: 1,
  steps: 4,
  food_scoring: 8,
  weight_trending: 11,
  exercise: 15,
  life_score: 18,
  journal: 22,
  quiet_time: 25,
  meditation: 29,
  insights: 32,
  mastery: 36,
  goal_setting: 39,
  graduation: 42,
};

/**
 * Checks if a specific feature is unlocked for the user.
 */
function isFeatureUnlocked(user, feature) {
  const day = getCurriculumDay(user);
  const unlockDay = FEATURE_UNLOCK_DAYS[feature];
  if (unlockDay === undefined) return false;
  return day >= unlockDay;
}

/**
 * Returns how many pillars should be active based on curriculum day.
 * Warm-up (day 0) = 1 (sleep always active)
 * Day 1-7 = 1
 * Day 8-14 = 2
 * Day 15-21 = 3
 * Day 22-24 = 4
 * Day 25-28 = 5
 * Day 29+ = 6
 */
function getActivePillarCount(day) {
  if (day <= 0) return 1;
  // Find the highest pillar_count from unlocks up to this day
  let maxPillars = 1;
  for (const unlock of UNLOCK_SCHEDULE) {
    if (unlock.day <= day && unlock.pillar_count) {
      maxPillars = Math.max(maxPillars, unlock.pillar_count);
    }
  }
  return maxPillars;
}

/**
 * Returns week number (1-6) based on curriculum day.
 * Day 0 = warm-up (returns 0)
 * Days 1-7 = Week 1, Days 8-14 = Week 2, etc.
 */
function getWeekNumber(day) {
  if (day <= 0) return 0;
  return Math.min(Math.ceil(day / 7), 6);
}

/**
 * Returns true if Life Score should be shown (day >= 18).
 */
function shouldShowLifeScore(user) {
  return isFeatureUnlocked(user, 'life_score');
}

/**
 * Calculate the next occurrence of a given weekday from a reference date.
 * If today IS that weekday, returns today.
 * @param {string} weekDay - 'sunday', 'monday', or 'saturday'
 * @param {Date|null} fromDate - reference date (defaults to now in Pacific)
 * @returns {string} date string in YYYY-MM-DD format
 */
function getNextWeekday(weekDay, fromDate) {
  const targetDay = DAY_MAP[weekDay.toLowerCase()];
  if (targetDay === undefined) throw new Error('Invalid weekday: ' + weekDay);

  // Get today in Pacific
  let refStr;
  if (fromDate) {
    refStr = fromDate instanceof Date
      ? fromDate.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
      : fromDate;
  } else {
    refStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  }

  const ref = new Date(refStr + 'T12:00:00');
  const currentDay = ref.getDay();

  let daysUntil = targetDay - currentDay;
  if (daysUntil < 0) daysUntil += 7;
  // If daysUntil === 0, today IS the target day — use today

  ref.setDate(ref.getDate() + daysUntil);
  return ref.toLocaleDateString('en-CA'); // YYYY-MM-DD
}

module.exports = {
  UNLOCK_SCHEDULE,
  getCurriculumDay,
  getUnlocksForDay,
  getNewUnlockForDay,
  isFeatureUnlocked,
  getActivePillarCount,
  getWeekNumber,
  shouldShowLifeScore,
  getNextWeekday,
  FEATURE_UNLOCK_DAYS,
};
