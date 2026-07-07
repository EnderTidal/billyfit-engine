// LAST MODIFIED: 2026-05-10 — Settings manifest: single source of truth for all user-configurable fields
// services/settings-manifest.js — Defines every user-configurable field in BillyFit
// Used by: settings handler, orchestrator system prompt, managed agent, webapp settings UI

const db = require('./db');

const SETTINGS_MANIFEST = [
  // Nutrition
  { key: 'calorie_target', label: 'Daily calorie target', type: 'number', min: 800, max: 6000, unit: 'kcal', category: 'nutrition', dbColumn: 'calorie_target' },
  { key: 'protein_target', label: 'Daily protein target', type: 'number', min: 30, max: 500, unit: 'g', category: 'nutrition', dbColumn: 'protein_target' },
  { key: 'cal_schedule', label: 'Calorie cycling schedule', type: 'json', category: 'nutrition', dbColumn: 'cal_schedule' },
  { key: 'protein_schedule', label: 'Protein cycling schedule', type: 'json', category: 'nutrition', dbColumn: 'protein_schedule' },

  // Goals
  { key: 'goal_weight', label: 'Goal weight', type: 'number', min: 80, max: 500, unit: 'lbs', category: 'goals', dbColumn: 'goal_weight' },
  { key: 'step_goal', label: 'Daily step goal', type: 'number', min: 1000, max: 50000, unit: 'steps', category: 'goals', dbColumn: 'steps_target' },
  { key: 'goal_type', label: 'Goal type', type: 'enum', values: ['lose_weight', 'gain_muscle', 'maintain', 'improve_health'], category: 'goals', dbColumn: 'goal_type' },

  // Schedule
  { key: 'wake_time', label: 'Wake time', type: 'time', category: 'schedule', dbColumn: 'wake_time' },
  { key: 'bed_time', label: 'Bed time', type: 'time', category: 'schedule', dbColumn: 'bed_time' },
  { key: 'week_start_day', label: 'Week start day', type: 'enum', values: ['saturday', 'sunday', 'monday'], category: 'schedule', dbColumn: 'week_start_day' },
  { key: "curriculum_start_date", label: "Curriculum start date", type: "date", category: "schedule", dbColumn: "curriculum_start_date" },

  // Nudges
  { key: 'nudge_enabled', label: 'Daily nudges enabled', type: 'boolean', category: 'nudges', dbColumn: 'nudge_enabled' },
  { key: 'breakfast_nudge_time', label: 'Breakfast nudge time', type: 'time', default: '09:00', category: 'nudges', dbColumn: 'breakfast_nudge_time' },
  { key: 'lunch_nudge_time', label: 'Lunch nudge time', type: 'time', default: '13:00', category: 'nudges', dbColumn: 'lunch_nudge_time' },
  { key: 'dinner_nudge_time', label: 'Dinner nudge time', type: 'time', default: '18:00', category: 'nudges', dbColumn: 'dinner_nudge_time' },
{ key: "evening_wrap_time", label: "Evening wrap-up time", type: "time", default: null, category: "nudges", dbColumn: "evening_wrap_time" },

  // Profile
  { key: 'first_name', label: 'Display name', type: 'string', maxLength: 50, category: 'profile', dbColumn: 'first_name' },
  { key: 'email', label: 'Email address', type: 'string', maxLength: 254, category: 'profile', dbColumn: 'email' },

  // Workout
  { key: 'exercise_coaching_mode', label: 'Exercise mode', type: 'enum', values: ['coach', 'log'], category: 'workout', dbColumn: 'exercise_coaching_mode' },
];

/**
 * Returns the full manifest array
 */
function getManifest() {
  return SETTINGS_MANIFEST;
}

/**
 * Returns info for a single setting by key
 */
function getSettingInfo(key) {
  return SETTINGS_MANIFEST.find(function(s) { return s.key === key; }) || null;
}

/**
 * Queries coach_users and returns all current values for the given user
 * @param {string} userId - telegram_id as string
 * @returns {Promise<Object>} key-value pairs of current settings
 */
async function getCurrentSettings(userId) {
  var columns = SETTINGS_MANIFEST.map(function(s) { return s.dbColumn; }).filter(function(v, i, a) { return a.indexOf(v) === i; });
  var row = await db.queryOne(
    'SELECT ' + columns.join(', ') + ' FROM coach_users WHERE telegram_id::text = $1',
    [userId]
  );
  if (!row) return null;

  var result = {};
  for (var i = 0; i < SETTINGS_MANIFEST.length; i++) {
    var setting = SETTINGS_MANIFEST[i];
    var val = row[setting.dbColumn];
    // Format time columns as HH:MM strings
    if (setting.type === 'time' && val) {
      val = String(val).substring(0, 5);
    }
    result[setting.key] = val !== undefined ? val : (setting.default || null);
  }
  return result;
}

/**
 * Validates a value against the manifest and updates the DB
 * @param {string} userId - telegram_id as string
 * @param {string} key - setting key from manifest
 * @param {*} value - the new value
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function updateSetting(userId, key, value) {
  var info = getSettingInfo(key);
  if (!info) return { ok: false, error: 'Unknown setting: ' + key };

  // Type validation
  switch (info.type) {
    case 'number': {
      var num = Number(value);
      if (isNaN(num)) return { ok: false, error: info.label + ' must be a number' };
      if (info.min !== undefined && num < info.min) return { ok: false, error: info.label + ' minimum is ' + info.min };
      if (info.max !== undefined && num > info.max) return { ok: false, error: info.label + ' maximum is ' + info.max };
      value = num;
      break;
    }
    case 'boolean': {
      if (typeof value === 'string') {
        value = value.toLowerCase() === 'true' || value === '1' || value.toLowerCase() === 'yes' || value.toLowerCase() === 'on';
      }
      value = Boolean(value);
      break;
    }
    case 'enum': {
      var lower = String(value).toLowerCase();
      if (info.values.indexOf(lower) === -1) {
        return { ok: false, error: info.label + ' must be one of: ' + info.values.join(', ') };
      }
      value = lower;
      break;
    }
    case 'time': {
      var timeMatch = String(value).match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
      if (!timeMatch) return { ok: false, error: info.label + ' must be in HH:MM format' };
      var h = parseInt(timeMatch[1]);
      var m = parseInt(timeMatch[2]);
      if (h < 0 || h > 23 || m < 0 || m > 59) return { ok: false, error: 'Invalid time value' };
      value = String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
      break;
    }
    case 'string': {
      value = String(value);
      if (info.maxLength && value.length > info.maxLength) {
        return { ok: false, error: info.label + ' max length is ' + info.maxLength + ' characters' };
      }
      break;
    }
    case 'json': {
      if (typeof value === 'string') {
        try { value = JSON.parse(value); } catch (e) {
          return { ok: false, error: info.label + ' must be valid JSON' };
        }
      }
      break;
    }
  }

  await db.query(
    'UPDATE coach_users SET ' + info.dbColumn + ' = $1, updated_at = NOW() WHERE telegram_id::text = $2',
    [value, userId]
  );

  return { ok: true };
}

/**
 * Returns a human-readable description of all settings and their current values
 * Designed to be injected into the agent system prompt
 * @param {string} userId - telegram_id as string
 * @returns {Promise<string>}
 */
async function getSettingsDescription(userId) {
  var current = await getCurrentSettings(userId);
  if (!current) return 'No user found - settings unavailable.';

  var categories = {};
  for (var i = 0; i < SETTINGS_MANIFEST.length; i++) {
    var s = SETTINGS_MANIFEST[i];
    if (!categories[s.category]) categories[s.category] = [];
    var val = current[s.key];
    var display = val !== null && val !== undefined ? String(val) : '(not set)';
    var unit = s.unit ? ' ' + s.unit : '';
    categories[s.category].push('  - ' + s.label + ' (' + s.key + '): ' + display + unit);
  }

  var out = '=== USER-CONFIGURABLE SETTINGS ===\n';
  out += 'The user can change any of these by asking. Use updateSetting(key, value) via mutate_db.\n\n';
  var catKeys = Object.keys(categories);
  for (var j = 0; j < catKeys.length; j++) {
    var cat = catKeys[j];
    out += cat.charAt(0).toUpperCase() + cat.slice(1) + ':\n' + categories[cat].join('\n') + '\n\n';
  }
  return out.trim();
}

module.exports = { getManifest, getSettingInfo, getCurrentSettings, updateSetting, getSettingsDescription, SETTINGS_MANIFEST };
