// CREATED: 2026-05-18 — Self-Awareness Index: dynamic context block for Billy system prompt
// services/self-awareness-index.js
//
// Exports buildSAI(user) — returns a string injected into the coaching system prompt
// so Billy knows its own shape: tools, user state, schedule, and recent changes.

const db = require('./db');
const { getCurriculumDay, getWeekNumber, isFeatureUnlocked, FEATURE_UNLOCK_DAYS } = require('./cascade-schedule');

// All features in unlock order
const ALL_FEATURES = [
  { key: 'sleep', label: 'Sleep tracking', day: 1 },
  { key: 'steps', label: 'Steps tracking', day: 4 },
  { key: 'food_scoring', label: 'Food scoring', day: 8 },
  { key: 'weight_trending', label: 'Weight trending', day: 11 },
  { key: 'exercise', label: 'Exercise logging', day: 15 },
  { key: 'life_score', label: 'Life Score', day: 18 },
  { key: 'journal', label: 'Journal', day: 22 },
  { key: 'quiet_time', label: 'Religious Meditation', day: 25 },
  { key: 'meditation', label: 'Mindfulness', day: 29 },
  { key: 'insights', label: 'Advanced Insights', day: 32 },
  { key: 'mastery', label: 'Full Scorecard / Mastery', day: 36 },
  { key: 'goal_setting', label: 'Goal Setting', day: 39 },
  { key: 'graduation', label: 'Graduation', day: 42 },
];

const WEEK_THEMES = {
  0: 'Warm-up (pre-curriculum)',
  1: 'Week 1: Sleep Foundation',
  2: 'Week 2: Food Awareness',
  3: 'Week 3: Movement',
  4: 'Week 4: Inner Game (Journal + Religious Meditation)',
  5: 'Week 5: Mindfulness Anchor',
  6: 'Week 6: Mastery & Graduation',
};

// Handler registry — what Billy can do
const HANDLER_REGISTRY = [
  { name: 'Food photo processing', desc: 'Vision + nutrition lookup from photos', alwaysActive: true },
  { name: 'Quick log', desc: 'Shorthand cal/protein like "500/30"', alwaysActive: true },
  { name: 'Weight logging', desc: 'Scale entries with trending', alwaysActive: true },
  { name: 'Sleep logging', desc: 'Hours + quality', alwaysActive: true },
  { name: 'Steps logging', desc: 'Daily step count', featureGate: 'steps' },
  { name: 'Exercise/workout logging', desc: 'Type, duration, intensity', featureGate: 'exercise' },
  { name: 'Journal entry', desc: 'Free-text reflection', featureGate: 'journal' },
  { name: 'PJ Score collection', desc: 'Daily subjective wellbeing 1-5', alwaysActive: true },
  { name: 'Curriculum lesson delivery', desc: 'Progressive 6-week education', alwaysActive: true },
  { name: 'Settings management', desc: 'Targets, times, preferences', alwaysActive: true },
  { name: 'Progress photos', desc: 'Before/after tracking', alwaysActive: true },
  { name: 'Favorites (standard meals)', desc: 'Quick-log saved meals', alwaysActive: true },
  { name: 'Coaching sessions', desc: 'Structured 3-exchange deep dives', alwaysActive: true },
  { name: 'Science corpus search', desc: 'Evidence-based answers from Norton, Nippard, RP', alwaysActive: true },
  { name: 'Cascade diagnostic', desc: 'Find the broken link in Sleep>Food>Exercise>Journal>RM>M', alwaysActive: true },
  { name: 'Database mutations', desc: 'Update targets, correct entries, log data', alwaysActive: true },
  { name: 'Calorie/protein cycling', desc: 'Per-day target schedules', alwaysActive: true },
  { name: 'Weekly scorecard', desc: 'Periodic compliance + trend review', featureGate: 'food_scoring' },
];

// Schedule event types
const SCHEDULE_EVENTS = [
  { key: 'nudge_morning', label: 'Morning prompt', timeField: 'wake_time', fallback: '07:00' },
  { key: 'nudge_workout_plan', label: 'Workout prompt', timeField: 'wake_time', offsetMin: 5, fallback: '07:05' },
  { key: 'nudge_lesson', label: 'Daily lesson', timeField: 'wake_time', offsetMin: 10, fallback: '07:10' },
  { key: 'nudge_breakfast', label: 'Breakfast nudge', timeField: 'breakfast_nudge_time', fallback: '09:00' },
  { key: 'nudge_lunch', label: 'Lunch nudge (BB1 midday)', timeField: 'lunch_nudge_time', fallback: '13:00' },
  { key: 'nudge_dinner', label: 'Dinner nudge', timeField: 'dinner_nudge_time', fallback: '18:00' },
  { key: 'nudge_workout_reminder', label: 'Workout reminder', timeField: 'planned_workout_time', fallback: 'n/a' },
  { key: 'nudge_workout_followup', label: 'Workout followup', timeField: 'planned_workout_time', offsetMin: 30, fallback: 'n/a' },
  { key: 'nudge_evening_wrap', label: 'Evening wrap', timeField: 'evening_wrap_time', fallback: null },
  { key: 'nudge_pj_score', label: 'PJ Score prompt', timeField: null, fallback: 'after wrap' },
];

// System changelog — update manually with each deploy
const SYSTEM_CHANGELOG = [
  '2026-05-18: Self-Awareness Index added — Billy now knows its own shape',
  '2026-05-18: Evening wrap stripped to factual + short coaching brief (deterministic decision, Haiku delivery)',
  '2026-05-18: Bi-weekly weight review killed — weight coaching now only in weekly scorecard',
  '2026-05-18: Two-mode architecture: reactive (daily) vs cognitive (weekly review)',
  '2026-05-18: PJ Score gate changed from Day 21 to Day 5',
  '2026-05-18: Managed agent bypassed — using local agentLoop for all coaching',
  '2026-05-18: Onboarding lesson added Day 6: Why We Do Not React to the Scale',
  '2026-05-18: Unified scheduler (consolidated scheduler.js + nudge-scheduler.js)',
  '2026-05-19: PJ Score gate changed to Day 5, curriculum intro added',
  '2026-05-19: Evening wrap now includes deterministic+Haiku coaching brief',
  '2026-05-19: PJ prompt renamed to Rate your Perceived Joy',
  '2026-05-19: evening_wrap_time default changed to null (uses bed_time - 30m)',
];

/**
 * Offset a time string (HH:MM) by N minutes. Returns HH:MM string.
 */
function offsetTimeStr(timeStr, minutes) {
  if (!timeStr || timeStr === 'n/a') return '??:??';
  var parts = timeStr.split(':');
  var h = parseInt(parts[0]) || 0;
  var m = parseInt(parts[1]) || 0;
  var totalMin = h * 60 + m + minutes;
  var newH = Math.floor(((totalMin % 1440) + 1440) % 1440 / 60);
  var newM = ((totalMin % 60) + 60) % 60;
  return String(newH).padStart(2, '0') + ':' + String(newM).padStart(2, '0');
}

/**
 * Build the Self-Awareness Index for a user.
 * Returns a string to inject into the coaching system prompt.
 * @param {Object} user - coach_users row (already loaded)
 * @returns {Promise<string>}
 */
async function buildSAI(user) {
  try {
    var userId = user.phone_number || (user.telegram_id ? user.telegram_id.toString() : null);
    var now = new Date();
    var pacificTime = now.toLocaleString('en-US', {
      timeZone: 'America/Los_Angeles',
      weekday: 'long',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });

    var currDay = getCurriculumDay(user);
    var currWeek = getWeekNumber(currDay);

    // --- Section 1: Handler Registry ---
    var handlerLines = HANDLER_REGISTRY.map(function(h) {
      var status;
      if (h.alwaysActive) {
        status = 'ACTIVE';
      } else if (h.featureGate && isFeatureUnlocked(user, h.featureGate)) {
        status = 'ACTIVE';
      } else {
        status = 'LOCKED (unlocks day ' + FEATURE_UNLOCK_DAYS[h.featureGate] + ')';
      }
      return '  - ' + h.name + ' [' + status + '] -- ' + h.desc;
    }).join('\n');

    // --- Section 2: Cascade State ---
    var unlocked = ALL_FEATURES.filter(function(f) { return isFeatureUnlocked(user, f.key); });
    var locked = ALL_FEATURES.filter(function(f) { return !isFeatureUnlocked(user, f.key); });
    var nextUnlock = locked.length > 0 ? locked[0] : null;

    var onboardDate = user.onboarding_completed_at
      ? new Date(user.onboarding_completed_at).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles' })
      : 'not completed';
    var daysSinceOnboard = user.onboarding_completed_at
      ? Math.floor((Date.now() - new Date(user.onboarding_completed_at).getTime()) / 86400000)
      : 0;

    var cascadeLines = [
      '  Cascade day: ' + currDay,
      '  Cascade week: ' + currWeek + ' (' + (WEEK_THEMES[currWeek] || 'Post-graduation') + ')',
      '  Unlocked: ' + (unlocked.length > 0 ? unlocked.map(function(f) { return f.label; }).join(', ') : 'none'),
      '  Locked: ' + (locked.length > 0 ? locked.map(function(f) { return f.label; }).join(', ') : 'all unlocked'),
      '  Next unlock: ' + (nextUnlock ? nextUnlock.label + ' on day ' + nextUnlock.day + ' (in ' + Math.max(0, nextUnlock.day - currDay) + ' days)' : 'all unlocked'),
      '  Onboarding completed: ' + onboardDate,
      '  Days since onboarding: ' + daysSinceOnboard,
    ].join('\n');

    // --- Section 3: Curriculum Position ---
    var lastLessonTitle = 'unknown';
    try {
      var lessonRow = await db.queryOne(
        'SELECT curriculum_day, curriculum_week FROM curriculum_progress WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 1',
        [userId]
      );
      if (lessonRow) {
        lastLessonTitle = 'Week ' + lessonRow.curriculum_week + ', Day ' + lessonRow.curriculum_day;
      }
    } catch (e) { /* non-critical */ }

    var reviewsDone = [];
    try {
      var reviewRows = await db.query(
        "SELECT DISTINCT message_type FROM scheduled_messages WHERE user_id = $1 AND message_type LIKE 'weekly_review%' ORDER BY message_type",
        [userId]
      );
      reviewsDone = (reviewRows.rows || reviewRows).map(function(r) { return r.message_type; });
    } catch (e) { /* non-critical */ }

    var curriculumLines = [
      '  Current lesson day: ' + currDay,
      '  Current week theme: ' + (WEEK_THEMES[currWeek] || 'Post-graduation'),
      '  Last lesson delivered: ' + lastLessonTitle,
      '  Weekly reviews completed: ' + (reviewsDone.length > 0 ? reviewsDone.join(', ') : 'none yet'),
    ].join('\n');

    // --- Section 4: User Settings Snapshot ---
    var wakeTime = user.wake_time ? String(user.wake_time).substring(0, 5) : '07:00';
    var bedTime = user.bed_time ? String(user.bed_time).substring(0, 5) : '22:00';
    var eveningWrap = user.evening_wrap_time
      ? String(user.evening_wrap_time).substring(0, 5)
      : offsetTimeStr(bedTime, -30);

    var settingsLines = [
      '  Calorie target: ' + (user.calorie_target || 2300),
      '  Protein target: ' + (user.protein_target || 200) + 'g',
      '  Wake time: ' + wakeTime,
      '  Bed time: ' + bedTime,
      '  Evening wrap time: ' + eveningWrap,
      '  Planned workout time: ' + (user.planned_workout_time || 'not set'),
      '  Nudges enabled: ' + (user.nudge_enabled !== false ? 'yes' : 'no'),
      '  Exercise mode: ' + (user.exercise_coaching_mode || 'coach'),
      '  Week start day: ' + (user.week_start_day || 'saturday'),
      '  Streak: ' + (user.current_streak || 0) + ' days',
    ].join('\n');

    // --- Section 5: Today's Schedule ---
    var sentToday = [];
    try {
      var sentRows = await db.query(
        "SELECT message_type FROM scheduled_messages WHERE user_id = $1 AND sent_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date",
        [userId]
      );
      sentToday = (sentRows.rows || sentRows).map(function(r) { return r.message_type; });
    } catch (e) { /* non-critical */ }

    var scheduleLines = SCHEDULE_EVENTS.map(function(evt) {
      var sent = sentToday.indexOf(evt.key) !== -1;
      var timeStr = '';

      if (evt.timeField && user[evt.timeField]) {
        timeStr = String(user[evt.timeField]).substring(0, 5);
        if (evt.offsetMin) {
          timeStr = offsetTimeStr(timeStr, evt.offsetMin);
        }
      } else if (evt.timeField === 'wake_time') {
        timeStr = wakeTime;
        if (evt.offsetMin) timeStr = offsetTimeStr(timeStr, evt.offsetMin);
      } else if (evt.timeField === 'evening_wrap_time') {
        timeStr = eveningWrap;
      } else if (evt.fallback) {
        timeStr = evt.fallback;
      } else {
        timeStr = 'n/a';
      }

      return '  - ' + evt.label + ': ' + (sent ? 'SENT' : 'pending') + ' at ' + timeStr;
    }).join('\n');

    // --- Section 6: System Changelog ---
    var changelogLines = SYSTEM_CHANGELOG.map(function(c) { return '  - ' + c; }).join('\n');

    // --- Assemble SAI ---
    var sai = [
      '',
      '=== BILLY SELF-AWARENESS INDEX ===',
      'Generated: ' + pacificTime,
      '',
      '1. HANDLER REGISTRY -- What I Can Do',
      handlerLines,
      '',
      '2. CASCADE STATE -- Where This User Is',
      cascadeLines,
      '',
      '3. CURRICULUM POSITION',
      curriculumLines,
      '',
      '4. USER SETTINGS SNAPSHOT',
      settingsLines,
      '',
      '5. TODAYS SCHEDULE -- What Has Fired / What Is Coming',
      scheduleLines,
      '',
      '6. SYSTEM CHANGELOG -- Recent Changes',
      changelogLines,
      '',
      '=== END SAI ===',
      '',
    ].join('\n');

    return sai;
  } catch (err) {
    console.error('[SAI] buildSAI failed:', err.message);
    return '\n=== SAI UNAVAILABLE ===\nGeneration failed: ' + err.message + '\n';
  }
}

module.exports = { buildSAI };
