// LAST MODIFIED: 2026-05-11 — Multi-field parsing, calorie/protein cycling (per-day, weekend/weekday), LLM extraction pre-parser
// DESIGN VERSION: v3 (May 10, 2026)
// Implements: deterministic settings parsing, calorie cycling schedules, time/numeric/text fields
// Missing: none — current
// Last reviewed: 2026-05-10
// handlers/settings.js — Deterministic settings change handler
// Zero LLM cost for explicit directives like "set my calories to 2200"
// Ambiguous requests fall through to coaching brain via return null

const db = require('../services/db');
const { getTodayTargets } = require('../utils/daily-targets');

// === DECISION INDEX ===
// This handler fires when: orchestrator classifies intent as "settings_change"
// What it handles:
//   - Explicit numeric changes: "set calories to 2200", "change protein to 180"
//   - Explicit time changes: "set bed time to 10:30pm", "wake time 6am"
//   - Explicit text changes: "change exercise type to running"
// What it does NOT handle (falls through to coaching):
//   - Vague requests: "I think my protein is too low"
//   - Questions: "what should my calorie target be?"
//   - Multi-step reasoning: "recalculate my macros based on my new weight"

// Field definitions: regex patterns + DB column + display name + validation
const FIELD_DEFS = [
  {
    name: 'calorie_target',
    display: 'daily calorie target',
    unit: 'kcal',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?(?:daily\s+)?(?:calories?|cal|kcal)\s*(?:target|goal|limit)?\s*(?:to|=|:)?\s*(\d{3,5})/i,
      /(?:calories?|cal|kcal)\s*(?:target|goal|limit)?\s*(?:to|=|:)\s*(\d{3,5})/i,
      /(\d{3,5})\s*(?:cal|kcal|calories)\s*(?:target|goal|daily|per day)/i,
      /(?:make|put|do)\s+(?:it|that|mine|my\s+\w+)?\s*(\d{3,5})\s*(?:cal|kcal|calories)/i,
      /(\d{3,5})\s*(?:cal|kcal|calories)$/i,
    ],
    parse: (match) => parseInt(match),
    validate: (v) => v >= 800 && v <= 6000 ? null : 'Calorie target must be between 800-6000',
  },
  {
    name: 'protein_target',
    display: 'daily protein target',
    unit: 'g',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?(?:daily\s+)?protein\s*(?:target|goal|limit)?\s*(?:to|=|:)?\s*(\d{2,4})\s*g?/i,
      /protein\s*(?:target|goal|limit)?\s*(?:to|=|:)\s*(\d{2,4})\s*g?/i,
      /(\d{2,4})\s*g?\s*(?:of\s+)?protein\s*(?:target|goal|daily|per day)/i,
      /(?:make|put|do)\s+(?:it|that|mine|my\s+\w+)?\s*(\d{2,4})\s*g?\s*(?:of\s+)?protein/i,
      /(\d{2,4})\s*g?\s*protein$/i,
    ],
    parse: (match) => parseInt(match),
    validate: (v) => v >= 30 && v <= 500 ? null : 'Protein target must be between 30-500g',
  },
  {
    name: 'steps_target',
    display: 'daily step goal',
    unit: 'steps',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?(?:daily\s+)?(?:step|steps)\s*(?:target|goal|limit)?\s*(?:to|=|:)?\s*(\d{3,6})/i,
      /(?:step|steps)\s*(?:target|goal|limit)?\s*(?:to|=|:)\s*(\d{3,6})/i,
      /(\d{3,6})\s*steps?\s*(?:target|goal|daily|per day)/i,
    ],
    parse: (match) => parseInt(match),
    validate: (v) => v >= 500 && v <= 100000 ? null : 'Step goal must be between 500-100,000',
  },
  {
    name: 'goal_weight',
    display: 'goal weight',
    unit: 'lbs',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?goal\s*weight\s*(?:to|=|:)?\s*(\d{2,4}(?:\.\d)?)/i,
      /goal\s*weight\s*(?:to|=|:)\s*(\d{2,4}(?:\.\d)?)/i,
    ],
    parse: (match) => parseFloat(match),
    validate: (v) => v >= 80 && v <= 500 ? null : 'Goal weight must be between 80-500 lbs',
  },
  {
    name: 'bed_time',
    display: 'bed time',
    unit: '',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?bed\s*time\s*(?:to|=|:)?\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i,
      /bed\s*time\s*(?:to|=|:)?\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i,
    ],
    parse: (match) => parseTime(match),
    validate: (v) => v ? null : 'Could not parse time. Use format like "10:30pm" or "22:30"',
  },
  {
    name: 'wake_time',
    display: 'wake time',
    unit: '',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?wake\s*(?:up\s+)?time\s*(?:to|=|:)?\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i,
      /wake\s*(?:up\s+)?time\s*(?:to|=|:)?\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i,
    ],
    parse: (match) => parseTime(match),
    validate: (v) => v ? null : 'Could not parse time. Use format like "6:00am" or "06:00"',
  },
  {
    name: 'exercise_days',
    display: 'exercise days per week',
    unit: 'days/week',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?exercise\s*days?\s*(?:to|=|:)?\s*(\d)\s*(?:days?)?(?:\s*(?:per|\/|a)\s*week)?/i,
      /exercise\s*(\d)\s*(?:days?|times?)\s*(?:per|\/|a)\s*week/i,
      /(\d)\s*(?:days?|times?)\s*(?:per|\/|a)\s*week\s*(?:of\s+)?exercise/i,
    ],
    parse: (match) => parseInt(match),
    validate: (v) => v >= 0 && v <= 7 ? null : 'Exercise days must be between 0-7',
  },
  {
    name: 'exercise_type',
    display: 'exercise type',
    unit: '',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?exercise\s*type\s*(?:to|=|:)?\s*(.+)/i,
    ],
    parse: (match) => match.trim().substring(0, 100),
    validate: (v) => v.length > 0 ? null : 'Exercise type cannot be empty',
  },
  {
    name: 'weekly_scorecard_day',
    display: 'weekly review day',
    unit: '',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?(?:weekly\s+)?(?:review|scorecard|recap)\s*(?:day)?\s*(?:to|=|:)?\s*(monday|tuesday|wednesday|thursday|friday|saturday|sunday)/i,
      /(?:weekly\s+)?(?:review|scorecard|recap)\s*(?:day)?\s*(?:to|=|:)\s*(monday|tuesday|wednesday|thursday|friday|saturday|sunday)/i,
    ],
    parse: (match) => match.toLowerCase().trim(),
    validate: (v) => ['monday','tuesday','wednesday','thursday','friday','saturday','sunday'].includes(v) ? null : 'Must be a day of the week (e.g. sunday)',
  },
  {
    name: 'weekly_scorecard_time',
    display: 'weekly review time',
    unit: '',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?(?:weekly\s+)?(?:review|scorecard|recap)\s*time\s*(?:to|=|:)?\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i,
      /(?:weekly\s+)?(?:review|scorecard|recap)\s*time\s*(?:to|=|:)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i,
    ],
    parse: (match) => parseTime(match),
    validate: (v) => v ? null : 'Could not parse time. Use format like "6pm" or "18:00"',
  },

  {
    name: 'breakfast_nudge_time',
    display: 'breakfast nudge time',
    unit: '',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?breakfast\s*(?:nudge)?\s*(?:time)?\s*(?:to|=|:)?\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i,
      /breakfast\s*(?:nudge)?\s*(?:time)?\s*(?:to|=|:)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i,
    ],
    parse: (match) => parseTime(match),
    validate: (v) => v ? null : 'Could not parse time. Use format like "9am" or "09:00"',
  },
  {
    name: 'lunch_nudge_time',
    display: 'lunch nudge time',
    unit: '',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?lunch\s*(?:nudge)?\s*(?:time)?\s*(?:to|=|:)?\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i,
      /lunch\s*(?:nudge)?\s*(?:time)?\s*(?:to|=|:)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i,
    ],
    parse: (match) => parseTime(match),
    validate: (v) => v ? null : 'Could not parse time. Use format like "1pm" or "13:00"',
  },
  {
    name: 'dinner_nudge_time',
    display: 'dinner nudge time',
    unit: '',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?dinner\s*(?:nudge)?\s*(?:time)?\s*(?:to|=|:)?\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i,
      /dinner\s*(?:nudge)?\s*(?:time)?\s*(?:to|=|:)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i,
    ],
    parse: (match) => parseTime(match),
    validate: (v) => v ? null : 'Could not parse time. Use format like "6pm" or "18:00"',
  },
  {
    name: 'exercise_coaching_mode',
    display: 'exercise coaching mode',
    unit: '',
    patterns: [
      /(?:set|change|update|switch|make|adjust)\s+(?:my\s+)?exercise\s*(?:coaching)?\s*mode\s*(?:to|=|:)?\s*(coach|log)/i,
      /exercise\s*(?:coaching)?\s*mode\s*(?:to|=|:)\s*(coach|log)/i,
    ],
    parse: (match) => match.trim().toLowerCase(),
    validate: (v) => ['coach', 'log'].includes(v) ? null : 'Exercise mode must be "coach" or "log"',
  },
  {
    name: 'email',
    display: 'email address',
    unit: '',
    patterns: [
      /(?:set|change|update|make)\s+(?:my\s+)?email\s*(?:address)?\s*(?:to|=|:)?\s*([\w.+\-]+@[\w\-]+\.[\w.]+)/i,
      /email\s*(?:address)?\s*(?:to|=|:)\s*([\w.+\-]+@[\w\-]+\.[\w.]+)/i,
      /(?:my email is|email me at|use)\s+([\w.+\-]+@[\w\-]+\.[\w.]+)/i,
    ],
    parse: (match) => match.trim().toLowerCase(),
    validate: (v) => /^[\w.+\-]+@[\w\-]+\.[\w.]+$/.test(v) ? null : 'Invalid email address',
  },
  {
    name: 'week_start_day',
    display: 'week start day',
    unit: '',
    patterns: [
      /(?:set|change|update|make|adjust)\s+(?:my\s+)?week\s*(?:start)?\s*(?:day)?\s*(?:to|=|:)?\s*(saturday|sunday|monday)/i,
      /week\s*(?:starts?)?\s*(?:on)?\s*(saturday|sunday|monday)/i,
    ],
    parse: (match) => match.trim().toLowerCase(),
    validate: (v) => ['saturday', 'sunday', 'monday'].includes(v) ? null : 'Week start must be saturday, sunday, or monday',
  },
  {
    name: 'nudge_enabled',
    display: 'daily nudges',
    unit: '',
    patterns: [
      /(?:turn|set|switch)\s+(?:my\s+)?(?:daily\s+)?nudge(?:s|)\s+(on|off|enabled|disabled)/i,
      /(?:enable|disable)\s+(?:my\s+)?(?:daily\s+)?nudge(?:s|)/i,
    ],
    parse: (match) => {
      const lower = match.trim().toLowerCase();
      return ['on', 'enabled', 'enable', 'true', 'yes'].includes(lower);
    },
    validate: (v) => null,
  },
];

/**
 * Parse a time string like "10:30pm", "6am", "22:30" into "HH:MM" format
 */
function parseTime(str) {
  str = str.trim().toLowerCase();
  let hours, minutes = 0;

  const match24 = str.match(/^(\d{1,2}):(\d{2})$/);
  const match12 = str.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/);

  if (match24) {
    hours = parseInt(match24[1]);
    minutes = parseInt(match24[2]);
  } else if (match12) {
    hours = parseInt(match12[1]);
    minutes = match12[2] ? parseInt(match12[2]) : 0;
    if (match12[3] === 'pm' && hours !== 12) hours += 12;
    if (match12[3] === 'am' && hours === 12) hours = 0;
  } else {
    return null;
  }

  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/**
 * Try to parse a dual cal/protein change like "2200/180" or "set goals to 2200/180"
 * Returns { multi: true, changes: [{field, value, display, unit}, ...] } or null
 */
function parseDualChange(message) {
  // Try slash/comma: "2200/180", "2200,180"
  let dualMatch = message.match(/(\d{3,5})\s*[\/,]\s*(\d{2,4})/);
  // Try "X and Yg protein": "2200 and 180g protein"
  if (!dualMatch) dualMatch = message.match(/(\d{3,5})\s*(?:cal|kcal|calories?)?\s+and\s+(\d{2,4})\s*g?\s*(?:protein|prot)?/i);
  // Try "calories to X and Yg protein"
  if (!dualMatch) dualMatch = message.match(/(?:calories?|cal)\s*(?:to)?\s*(\d{3,5})\s*(?:and|,|\/)\s*(\d{2,4})\s*g?\s*(?:protein|prot)/i);
  if (!dualMatch) return null;

  const cal = parseInt(dualMatch[1]);
  const prot = parseInt(dualMatch[2]);

  // Validate ranges: first number looks like calories, second like protein
  if (cal >= 800 && cal <= 6000 && prot >= 30 && prot <= 500) {
    return {
      multi: true,
      changes: [
        { field: 'calorie_target', value: cal, display: 'daily calorie target', unit: 'kcal' },
        { field: 'protein_target', value: prot, display: 'daily protein target', unit: 'g' },
      ],
    };
  }
  return null;
}

/**
 * Try to parse a settings change from the message.
 * Extracts ALL matching fields, not just the first.
 * Returns { field, value, display, unit } for single, { multi, changes } for multiple, or null.
 */
function parseSettingsChange(message) {
  // Try dual cal/protein shorthand first (2200/180)
  const dual = parseDualChange(message);
  if (dual) return dual;


  // Try ALL single-field patterns — collect every match
  const matches = [];
  const matchedFields = new Set();

  for (const def of FIELD_DEFS) {
    if (matchedFields.has(def.name)) continue; // one match per field
    for (const pattern of def.patterns) {
      const match = message.match(pattern);
      if (match && match[1]) {
        const value = def.parse(match[1]);
        const error = def.validate(value);
        if (error) {
          return { error, field: def.name };
        }
        matches.push({
          field: def.name,
          value,
          display: def.display,
          unit: def.unit,
        });
        matchedFields.add(def.name);
        break; // move to next field
      }
    }
  }

  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];

  // Multiple fields matched — return as multi
  return {
    multi: true,
    changes: matches,
  };
}

/**
 * Handle a settings change request
 * @param {{ message: string, extracted: string }} input
 * @param {Object} user - coach_users row
 * @returns {Promise<{ response: string, dbAction: string|null, keyboard?: Array }|null>}
 */

// === CALORIE CYCLING PATTERNS ===
const CYCLING_PATTERNS = {
  // "set weekday calories to 1800 and weekend to 2200"
  weekday_weekend: /(?:set|change|make)\s+(?:my\s+)?weekday\s+(?:calories?|cal)\s*(?:to)?\s*(\d{3,5})\s*(?:and|,)\s*weekend\s*(?:calories?|cal)?\s*(?:to)?\s*(\d{3,5})/i,
  // "set training day calories to 2200 and rest day to 1800"
  training_rest: /(?:set|change|make)\s+(?:my\s+)?training\s*(?:day)?\s*(?:calories?|cal)\s*(?:to)?\s*(\d{3,5})\s*(?:and|,)\s*rest\s*(?:day)?\s*(?:calories?|cal)?\s*(?:to)?\s*(\d{3,5})/i,
  // "set weekend calories to 2000" (weekend only — uses current weekday target or calorie_target)
  weekend_only: /(?:set|change|make)\s+(?:my\s+)?weekend\s+(?:calories?|cal|calorie\s*(?:goal|target))\s*(?:to)?\s*(\d{3,5})/i,
  // "set weekday calories to 1800" (weekday only — uses current weekend target or calorie_target)
  weekday_only: /(?:set|change|make)\s+(?:my\s+)?weekday\s+(?:calories?|cal|calorie\s*(?:goal|target))\s*(?:to)?\s*(\d{3,5})/i,
  // "set monday calories to 2000" or "set calories on saturday to 2000"
  single_day: /(?:set|change|make)\s+(?:my\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)\s*(?:calories?|cal)\s*(?:to)?\s*(\d{3,5})/i,
  // PROTEIN CYCLING
  weekday_weekend_protein: /(?:set|change|make)\s+(?:my\s+)?weekday\s+(?:protein|prot)\s*(?:to)?\s*(\d{2,4})\s*g?\s*(?:and|,)\s*weekend\s*(?:protein|prot)?\s*(?:to)?\s*(\d{2,4})\s*g?/i,
  weekend_only_protein: /(?:set|change|make)\s+(?:my\s+)?weekend\s+(?:protein|prot)\s*(?:goal|target)?s?\s*(?:to)?\s*(\d{2,4})\s*g?/i,
  weekday_only_protein: /(?:set|change|make)\s+(?:my\s+)?weekday?\s+(?:day\s+)?(?:protein|prot)\s*(?:goal|target)?s?\s*(?:to)?\s*(\d{2,4})\s*g?/i,
  single_day_protein: /(?:set|change|make)\s+(?:my\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)\s*(?:protein|prot)\s*(?:to)?\s*(\d{2,4})\s*g?/i,
    single_day_alt: /(?:set|change|make)\s+(?:my\s+)?(?:calories?|cal)\s+(?:on|for)\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)\s*(?:to)?\s*(\d{3,5})/i,
  // "clear calorie schedule" or "set flat calories to 2000"
  clear_schedule: /(?:clear|remove|reset)\s+(?:my\s+)?(?:calorie|cal)\s*(?:schedule|cycling|cycle)/i,
  flat_calories: /(?:set|change|make)\s+(?:my\s+)?flat\s+(?:calories?|cal)\s*(?:to)?\s*(\d{3,5})/i,
  // "show my calorie schedule"
  show_schedule: /(?:show|what(?:'s| is)|view)\s+(?:my\s+)?(?:calorie|cal)\s*(?:schedule|cycling|cycle)/i,
};

const DAY_ABBREV = {
  monday: 'mon', tuesday: 'tue', wednesday: 'wed', thursday: 'thu',
  friday: 'fri', saturday: 'sat', sunday: 'sun',
  mon: 'mon', tue: 'tue', wed: 'wed', thu: 'thu', fri: 'fri', sat: 'sat', sun: 'sun',
};

const DAY_DISPLAY = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };

function parseCalorieCycling(message, user) {
  // Show schedule
  let m = message.match(CYCLING_PATTERNS.show_schedule);
  if (m) {
    if (!user.cal_schedule) return { show: true, response: 'No calorie schedule set. Using flat target: ' + (user.calorie_target || 2300) + ' cal/day.\n\nYou can set one with:\n"set weekday calories to 1800 and weekend to 2200"' };
    const lines = Object.entries(user.cal_schedule).map(function(e) { return DAY_DISPLAY[e[0]] + ': ' + e[1] + ' cal'; });
    const vals = Object.values(user.cal_schedule);
    const avg = Math.round(vals.reduce(function(s,v){return s+v;}, 0) / vals.length);
    return { show: true, response: '\u{1F4C5} Calorie Schedule:\n' + lines.join('\n') + '\n\nWeekly avg: ' + avg + ' cal' };
  }

  // Clear schedule
  m = message.match(CYCLING_PATTERNS.clear_schedule);
  if (m) {
    return { action: 'clear', cal_schedule: null };
  }

  // Flat calories
  m = message.match(CYCLING_PATTERNS.flat_calories);
  if (m) {
    const cal = parseInt(m[1]);
    if (cal < 800 || cal > 6000) return { error: 'Calorie target must be 800-6000' };
    return { action: 'flat', calorie_target: cal, cal_schedule: null };
  }

  // Weekday/weekend
  m = message.match(CYCLING_PATTERNS.weekday_weekend);
  if (m) {
    const weekdayCal = parseInt(m[1]);
    const weekendCal = parseInt(m[2]);
    if (weekdayCal < 800 || weekdayCal > 6000 || weekendCal < 800 || weekendCal > 6000) return { error: 'Calorie targets must be 800-6000' };
    return {
      action: 'schedule',
      cal_schedule: { mon: weekdayCal, tue: weekdayCal, wed: weekdayCal, thu: weekdayCal, fri: weekdayCal, sat: weekendCal, sun: weekendCal },
    };
  }

  // Training/rest day
  m = message.match(CYCLING_PATTERNS.training_rest);
  if (m) {
    const trainingCal = parseInt(m[1]);
    const restCal = parseInt(m[2]);
    if (trainingCal < 800 || trainingCal > 6000 || restCal < 800 || restCal > 6000) return { error: 'Calorie targets must be 800-6000' };
    // Need exercise_days to determine which days are training
    // Default: assume M/W/F/Sa are training if exercise_days >= 4, otherwise M/W/F
    const exDays = user.exercise_days || 3;
    const schedule = { mon: restCal, tue: restCal, wed: restCal, thu: restCal, fri: restCal, sat: restCal, sun: restCal };
    if (exDays >= 6) { Object.keys(schedule).forEach(function(k) { schedule[k] = trainingCal; }); schedule.sun = restCal; }
    else if (exDays >= 5) { schedule.mon = trainingCal; schedule.tue = trainingCal; schedule.wed = trainingCal; schedule.thu = trainingCal; schedule.fri = trainingCal; }
    else if (exDays >= 4) { schedule.mon = trainingCal; schedule.wed = trainingCal; schedule.fri = trainingCal; schedule.sat = trainingCal; }
    else if (exDays >= 3) { schedule.mon = trainingCal; schedule.wed = trainingCal; schedule.fri = trainingCal; }
    else if (exDays >= 2) { schedule.mon = trainingCal; schedule.thu = trainingCal; }
    else { schedule.mon = trainingCal; }
    return { action: 'schedule', cal_schedule: schedule };
  }

  // COMBINED: weekend/weekday calories AND protein in one message
  // "set weekend calories to 2300 and protein to 150"
  var calPart = message.match(/(?:weekend|weekday)\s+(?:calories?|cal)\s*(?:to)?\s*(\d{3,5})/i);
  var protPart = message.match(/(?:protein|prot)\s*(?:to)?\s*(\d{2,4})\s*g?/i);
  // Also try slash format: "2400/200" after weekend/weekday keyword
  if (!protPart && calPart) {
    var slashMatch = message.match(/(?:weekend|weekday)\s+(?:calories?|cal)\s*(?:to)?\s*\d{3,5}\s*[\/]\s*(\d{2,4})/i);
    if (slashMatch) protPart = slashMatch;
  }
  var isWeekend = /weekend/i.test(message);
  var isWeekday = /weekday/i.test(message);

  if (calPart && protPart && (isWeekend || isWeekday)) {
    var newCal = parseInt(calPart[1].replace(/,/g, ""));
    var newProt = parseInt(protPart[1].replace(/,/g, ""));
    if (newCal < 800 || newCal > 6000) return { error: 'Calorie target must be 800-6000' };
    if (newProt < 30 || newProt > 500) return { error: 'Protein target must be 30-500g' };

    var curCal = user.cal_schedule ? (isWeekend ? (user.cal_schedule.mon || user.calorie_target || 2300) : (user.cal_schedule.sat || user.calorie_target || 2300)) : (user.calorie_target || 2300);
    var curProt = user.protein_schedule ? (isWeekend ? (user.protein_schedule.mon || user.protein_target || 150) : (user.protein_schedule.sat || user.protein_target || 150)) : (user.protein_target || 150);

    var calSched, protSched;
    if (isWeekend) {
      calSched = { mon: curCal, tue: curCal, wed: curCal, thu: curCal, fri: curCal, sat: newCal, sun: newCal };
      protSched = { mon: curProt, tue: curProt, wed: curProt, thu: curProt, fri: curProt, sat: newProt, sun: newProt };
    } else {
      var curWeCal = user.cal_schedule ? (user.cal_schedule.sat || user.calorie_target || 2300) : (user.calorie_target || 2300);
      var curWeProt = user.protein_schedule ? (user.protein_schedule.sat || user.protein_target || 150) : (user.protein_target || 150);
      calSched = { mon: newCal, tue: newCal, wed: newCal, thu: newCal, fri: newCal, sat: curWeCal, sun: curWeCal };
      protSched = { mon: newProt, tue: newProt, wed: newProt, thu: newProt, fri: newProt, sat: curWeProt, sun: curWeProt };
    }

    return { action: 'combined_schedule', cal_schedule: calSched, protein_schedule: protSched };
  }

  // PROTEIN CYCLING MATCHING
  m = message.match(CYCLING_PATTERNS.weekday_weekend_protein);
  if (m) {
    var wdProt = parseInt(m[1]); var weProt = parseInt(m[2]);
    if (wdProt < 30 || wdProt > 500 || weProt < 30 || weProt > 500) return { error: 'Protein target must be 30-500g' };
    return { action: 'protein_schedule', protein_schedule: { mon: wdProt, tue: wdProt, wed: wdProt, thu: wdProt, fri: wdProt, sat: weProt, sun: weProt } };
  }
  m = message.match(CYCLING_PATTERNS.weekend_only_protein);
  if (m) {
    var weProt2 = parseInt(m[1]);
    if (weProt2 < 30 || weProt2 > 500) return { error: 'Protein target must be 30-500g' };
    var curWdProt = user.protein_schedule ? (user.protein_schedule.mon || user.protein_target || 150) : (user.protein_target || 150);
    return { action: 'protein_schedule', protein_schedule: { mon: curWdProt, tue: curWdProt, wed: curWdProt, thu: curWdProt, fri: curWdProt, sat: weProt2, sun: weProt2 } };
  }
  m = message.match(CYCLING_PATTERNS.weekday_only_protein);
  if (m) {
    var wdProt2 = parseInt(m[1]);
    if (wdProt2 < 30 || wdProt2 > 500) return { error: 'Protein target must be 30-500g' };
    var curWeProt = user.protein_schedule ? (user.protein_schedule.sat || user.protein_target || 150) : (user.protein_target || 150);
    return { action: 'protein_schedule', protein_schedule: { mon: wdProt2, tue: wdProt2, wed: wdProt2, thu: wdProt2, fri: wdProt2, sat: curWeProt, sun: curWeProt } };
  }
  m = message.match(CYCLING_PATTERNS.single_day_protein);
  if (m) {
    var dayKeyP = DAY_ABBREV[m[1].toLowerCase()];
    var protVal = parseInt(m[2]);
    if (protVal < 30 || protVal > 500) return { error: 'Protein target must be 30-500g' };
    var existingProt = user.protein_schedule || {};
    if (Object.keys(existingProt).length === 0) {
      var baseProt = user.protein_target || 150;
      existingProt = { mon: baseProt, tue: baseProt, wed: baseProt, thu: baseProt, fri: baseProt, sat: baseProt, sun: baseProt };
    }
    var updProt = Object.assign({}, existingProt);
    updProt[dayKeyP] = protVal;
    return { action: 'protein_schedule', protein_schedule: updProt };
  }

  // Weekend only
  m = message.match(CYCLING_PATTERNS.weekend_only);
  if (m) {
    var weekendCal = parseInt(m[1]);
    if (weekendCal < 800 || weekendCal > 6000) return { error: 'Calorie target must be 800-6000' };
    var currentWeekday = user.cal_schedule ? (user.cal_schedule.mon || user.calorie_target || 2300) : (user.calorie_target || 2300);
    var sched = { mon: currentWeekday, tue: currentWeekday, wed: currentWeekday, thu: currentWeekday, fri: currentWeekday, sat: weekendCal, sun: weekendCal };
    return { action: 'schedule', cal_schedule: sched };
  }

  // Weekday only
  m = message.match(CYCLING_PATTERNS.weekday_only);
  if (m) {
    var weekdayCal = parseInt(m[1]);
    if (weekdayCal < 800 || weekdayCal > 6000) return { error: 'Calorie target must be 800-6000' };
    var currentWeekend = user.cal_schedule ? (user.cal_schedule.sat || user.calorie_target || 2300) : (user.calorie_target || 2300);
    var sched2 = { mon: weekdayCal, tue: weekdayCal, wed: weekdayCal, thu: weekdayCal, fri: weekdayCal, sat: currentWeekend, sun: currentWeekend };
    return { action: 'schedule', cal_schedule: sched2 };
  }

  // Single day
  m = message.match(CYCLING_PATTERNS.single_day) || message.match(CYCLING_PATTERNS.single_day_alt);
  if (m) {
    const dayKey = DAY_ABBREV[m[1].toLowerCase()];
    const cal = parseInt(m[2]);
    if (cal < 800 || cal > 6000) return { error: 'Calorie target must be 800-6000' };
    // Merge with existing schedule or create new one
    const existing = user.cal_schedule || {};
    if (Object.keys(existing).length === 0) {
      // Initialize all days with current calorie_target, then override this one
      const base = user.calorie_target || 2300;
      const schedule = { mon: base, tue: base, wed: base, thu: base, fri: base, sat: base, sun: base };
      schedule[dayKey] = cal;
      return { action: 'schedule', cal_schedule: schedule };
    }
    const updated = Object.assign({}, existing);
    updated[dayKey] = cal;
    return { action: 'schedule', cal_schedule: updated };
  }

  return null;
}


async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id;
  const message = input.message || input.extracted;

  // Handle confirm/reject callbacks from preview
  if (/^settings_confirm_/.test(message)) {
    return handleConfirm(message, user);
  }
  if (/^settings_reject_/.test(message)) {
    await db.clearPendingHandler(userId);
    return { response: "No changes made.", dbAction: null };
  }


  // Try to use LLM-extracted structured data directly (bypasses regex)
  let cyclingResult = null;
  if (input.extracted && typeof input.extracted === 'string') {
    try {
      const ext = JSON.parse(input.extracted);
      if (ext && ext.action === 'set') {
        // Build schedule from extracted data
        const curCal = user.calorie_target || 2300;
        const curProt = user.protein_target || 150;
        const curCalSched = user.cal_schedule || null;
        const curProtSched = user.protein_schedule || null;

        if (ext.day_specific) {
          // Weekend/weekday/single day with extracted calories and/or protein
          const newCal = ext.calories || ext.value || null;
          const newProt = ext.protein || null;
          const isWeekend = /^(weekend|saturday|sunday|sat|sun)$/i.test(ext.day_specific);
          const isWeekday = /^weekday$/i.test(ext.day_specific);

          if (newCal && (isWeekend || isWeekday)) {
            const wdCal = isWeekend ? (curCalSched ? (curCalSched.mon || curCal) : curCal) : newCal;
            const weCal = isWeekend ? newCal : (curCalSched ? (curCalSched.sat || curCal) : curCal);
            const calSched = { mon: wdCal, tue: wdCal, wed: wdCal, thu: wdCal, fri: wdCal, sat: weCal, sun: weCal };

            if (newProt) {
              const wdProt = isWeekend ? (curProtSched ? (curProtSched.mon || curProt) : curProt) : newProt;
              const weProt = isWeekend ? newProt : (curProtSched ? (curProtSched.sat || curProt) : curProt);
              const protSched = { mon: wdProt, tue: wdProt, wed: wdProt, thu: wdProt, fri: wdProt, sat: weProt, sun: weProt };
              cyclingResult = { action: 'combined_schedule', cal_schedule: calSched, protein_schedule: protSched };
            } else {
              cyclingResult = { action: 'schedule', cal_schedule: calSched };
            }
          }
        } else if (ext.weekday_calories && ext.weekend_calories) {
          const calSched = { mon: ext.weekday_calories, tue: ext.weekday_calories, wed: ext.weekday_calories, thu: ext.weekday_calories, fri: ext.weekday_calories, sat: ext.weekend_calories, sun: ext.weekend_calories };
          if (ext.weekday_protein && ext.weekend_protein) {
            const protSched = { mon: ext.weekday_protein, tue: ext.weekday_protein, wed: ext.weekday_protein, thu: ext.weekday_protein, fri: ext.weekday_protein, sat: ext.weekend_protein, sun: ext.weekend_protein };
            cyclingResult = { action: 'combined_schedule', cal_schedule: calSched, protein_schedule: protSched };
          } else {
            cyclingResult = { action: 'schedule', cal_schedule: calSched };
          }
        }
      } else if (ext && ext.action === 'show') {
        cyclingResult = parseCalorieCycling(message, user); // fallback for show/clear
      } else if (ext && ext.action === 'clear') {
        cyclingResult = parseCalorieCycling(message, user);
      }
    } catch (e) {
      // extracted is not valid JSON, fall through to regex
    }
  }

  // Fall back to regex parsing if LLM extraction didn't produce a result
  if (!cyclingResult) cyclingResult = parseCalorieCycling(message, user);
  if (cyclingResult) {
    if (cyclingResult.error) return { response: cyclingResult.error, dbAction: null };
    if (cyclingResult.show) return { response: cyclingResult.response, dbAction: null };

    // Build preview
    const userId2 = user.phone_number || user.telegram_id;
    if (cyclingResult.action === 'clear') {
      const pendingData = JSON.stringify({ cycling: true, cal_schedule: null });
      await db.setPendingHandler(userId, 'settings_confirm', pendingData);
      return {
        response: 'Clear calorie schedule and go back to flat target (' + (user.calorie_target || 2300) + ' cal/day)?',
        dbAction: null,
        keyboard: [[{ text: '\u2705 Yes', callback_data: 'settings_confirm_' + Date.now().toString(36) }, { text: '\u274c No', callback_data: 'settings_reject_' + Date.now().toString(36) }]],
      };
    }
    if (cyclingResult.action === 'flat') {
      const pendingData = JSON.stringify({ cycling: true, cal_schedule: null, calorie_target: cyclingResult.calorie_target });
      await db.setPendingHandler(userId, 'settings_confirm', pendingData);
      return {
        response: 'Set flat calories to ' + cyclingResult.calorie_target + ' cal/day (clears any schedule)?',
        dbAction: null,
        keyboard: [[{ text: '\u2705 Yes', callback_data: 'settings_confirm_' + Date.now().toString(36) }, { text: '\u274c No', callback_data: 'settings_reject_' + Date.now().toString(36) }]],
      };
    }
    if (cyclingResult.action === 'combined_schedule') {
      var cs = cyclingResult.cal_schedule;
      var ps = cyclingResult.protein_schedule;
      var calVals = Object.values(cs);
      var protVals = Object.values(ps);
      var calAvg = Math.round(calVals.reduce(function(s,v){return s+v;}, 0) / calVals.length);
      var protAvg = Math.round(protVals.reduce(function(s,v){return s+v;}, 0) / protVals.length);
      var lines = Object.keys(cs).map(function(k) { return (DAY_DISPLAY[k] || k) + ': ' + cs[k] + ' cal / ' + ps[k] + 'g protein'; });
      var combPending = JSON.stringify({ cycling: true, cal_schedule: cs, protein_schedule: ps });
      await db.setPendingHandler(userId, 'settings_confirm', combPending);
      return {
        response: '\ud83d\udcc5 New schedule:\n' + lines.join('\n') + '\n\nWeekly avg: ' + calAvg + ' cal / ' + protAvg + 'g protein\n\nConfirm?',
        dbAction: null,
        keyboard: [[{ text: '\u2705 Yes', callback_data: 'settings_confirm_' + Date.now().toString(36) }, { text: '\u274c No', callback_data: 'settings_reject_' + Date.now().toString(36) }]],
      };
    }
    if (cyclingResult.action === 'protein_schedule') {
      var protSched = cyclingResult.protein_schedule;
      var protVals = Object.values(protSched);
      var protAvg = Math.round(protVals.reduce(function(s,v){return s+v;}, 0) / protVals.length);
      var protLines = Object.entries(protSched).map(function(e) { return (DAY_DISPLAY[e[0]] || e[0]) + ': ' + e[1] + 'g'; });
      var protPending = JSON.stringify({ cycling: true, protein_schedule: protSched });
      await db.setPendingHandler(userId, 'settings_confirm', protPending);
      return {
        response: '\ud83d\udcc5 New protein schedule:\n' + protLines.join('\n') + '\n\nWeekly avg: ' + protAvg + 'g\n\nConfirm?',
        dbAction: null,
        keyboard: [[{ text: '\u2705 Yes', callback_data: 'settings_confirm_' + Date.now().toString(36) }, { text: '\u274c No', callback_data: 'settings_reject_' + Date.now().toString(36) }]],
      };
    }
    if (cyclingResult.action === 'schedule') {
      const sched = cyclingResult.cal_schedule;
      const vals = Object.values(sched);
      const avg = Math.round(vals.reduce(function(s,v){return s+v;}, 0) / vals.length);
      const lines = Object.entries(sched).map(function(e) { return (DAY_DISPLAY[e[0]] || e[0]) + ': ' + e[1] + ' cal'; });
      const pendingData = JSON.stringify({ cycling: true, cal_schedule: sched });
      await db.setPendingHandler(userId, 'settings_confirm', pendingData);
      return {
        response: '\u{1F4C5} New calorie schedule:\n' + lines.join('\n') + '\n\nWeekly avg: ' + avg + ' cal\n\nConfirm?',
        dbAction: null,
        keyboard: [[{ text: '\u2705 Yes', callback_data: 'settings_confirm_' + Date.now().toString(36) }, { text: '\u274c No', callback_data: 'settings_reject_' + Date.now().toString(36) }]],
      };
    }
  }

  // Handle "unlock all pillars" command
  if (/unlocks+alls+pillars/i.test(message)) {
    try {
      await db.query(
        'UPDATE coach_users SET active_pillars = 6, updated_at = NOW() WHERE phone_number = $1 OR telegram_id::text = $1',
        [userId]
      );
      return {
        response: 'Done. All 6 pillars unlocked. Your scorecard now tracks the full Base 6.',
        dbAction: 'settings_updated',
      };
    } catch (err) {
      console.error('[Settings] Unlock all pillars failed:', err.message);
      return { response: 'Failed to unlock pillars. Try again.', dbAction: null };
    }
  }

  // Try calorie cycling patterns FIRST (before single-field parsing)
  if (/(weekday|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday|training\s*day|rest\s*day|show.*schedule|clear.*schedule|flat\s*cal)/i.test(message)) {
    const cyclingResult = parseCalorieCycling(message, user);
    if (cyclingResult) {
      if (cyclingResult.show) return { response: cyclingResult.response, dbAction: null };
      if (cyclingResult.error) return { response: "Can't do that: " + cyclingResult.error, dbAction: null };
      if (cyclingResult.action === 'clear') {
        await db.query('UPDATE coach_users SET cal_schedule = NULL, updated_at = NOW() WHERE phone_number = $1 OR telegram_id::text = $1', [userId]);
        return { response: 'Calorie schedule cleared. Using flat target.', dbAction: 'settings_updated' };
      }
      if (cyclingResult.action === 'flat') {
        await db.query('UPDATE coach_users SET calorie_target = $1, cal_schedule = NULL, updated_at = NOW() WHERE phone_number = $2 OR telegram_id::text = $2', [cyclingResult.calorie_target, userId]);
        return { response: 'Done. Flat calorie target set to ' + cyclingResult.calorie_target + ' kcal.', dbAction: 'settings_updated' };
      }
      if (cyclingResult.action === 'schedule' || cyclingResult.cycling) {
        const schedule = cyclingResult.cal_schedule;
        const vals = Object.values(schedule);
        const avg = Math.round(vals.reduce((s,v) => s + v, 0) / vals.length);
        const preview = Object.entries(schedule).map(([k,v]) => k.charAt(0).toUpperCase() + k.slice(1) + ': ' + v).join(', ') + '\nWeekly avg: ' + avg + ' kcal';
        const pendingData = JSON.stringify({ cycling: true, cal_schedule: schedule });
        await db.setPendingHandler(userId, 'settings_confirm', pendingData);
        const callbackId = Date.now().toString(36);
        return {
          response: 'Calorie schedule:\n' + preview + '\n\nConfirm?',
          dbAction: null,
          keyboard: [[
            { text: '\u2705 Yes', callback_data: 'settings_confirm_' + callbackId },
            { text: '\u274c No', callback_data: 'settings_reject_' + callbackId },
          ]],
        };
      }
    }
  }

  // Try to parse the settings change
  const parsed = parseSettingsChange(message);

  if (!parsed) {
    // Cannot parse deterministically — return null to fall through to coaching
    return null;
  }

  if (parsed.error) {
    return { response: "Can't do that: " + parsed.error, dbAction: null };
  }

  // Handle multi-field changes (e.g., "2200/180" = calories + protein)
  if (parsed.multi) {
    const fields = parsed.changes.map(c => c.field).join(', ');
    const current = await db.queryOne(
      'SELECT ' + fields + ' FROM coach_users WHERE phone_number = $1 OR telegram_id::text = $1',
      [userId]
    );

    const previewLines = parsed.changes.map(c => {
      const oldVal = current ? current[c.field] : 'not set';
      const unit = c.unit ? ' ' + c.unit : '';
      return c.display + ': ' + oldVal + unit + ' \u2192 ' + c.value + unit;
    });

    const pendingData = JSON.stringify({
      multi: true,
      changes: parsed.changes.map(c => ({
        field: c.field,
        value: c.value,
        old_value: current ? current[c.field] : null,
      })),
    });
    await db.setPendingHandler(userId, 'settings_confirm', pendingData);

    const callbackId = Date.now().toString(36);
    return {
      response: previewLines.join('\n') + '\n\nConfirm these changes?',
      dbAction: null,
      keyboard: [
        [
          { text: '\u2705 Yes', callback_data: 'settings_confirm_' + callbackId },
          { text: '\u274c No', callback_data: 'settings_reject_' + callbackId },
        ],
      ],
    };
  }

  // Single-field change
  // Read current value
  const current = await db.queryOne(
    'SELECT ' + parsed.field + ' FROM coach_users WHERE phone_number = $1 OR telegram_id::text = $1',
    [userId]
  );

  const currentValue = current ? current[parsed.field] : 'not set';
  const newValue = parsed.value;
  const displayUnit = parsed.unit ? ' ' + parsed.unit : '';

  // Store pending change for confirm callback
  const pendingData = JSON.stringify({
    field: parsed.field,
    value: newValue,
    old_value: currentValue,
  });
  await db.setPendingHandler(userId, 'settings_confirm', pendingData);

  // Show preview with confirm/reject buttons
  const preview = parsed.display + ': ' + currentValue + displayUnit + ' \u2192 ' + newValue + displayUnit + '\n\nConfirm this change?';
  const callbackId = Date.now().toString(36);

  return {
    response: preview,
    dbAction: null,
    keyboard: [
      [
        { text: '\u2705 Yes', callback_data: 'settings_confirm_' + callbackId },
        { text: '\u274c No', callback_data: 'settings_reject_' + callbackId },
      ],
    ],
  };
}

/**
 * Handle the confirm callback — execute the mutation
 */
async function handleConfirm(callbackData, user) {
  const userId = user.phone_number || user.telegram_id;

  // Read pending data
  let pendingData;
  try {
    pendingData = JSON.parse(user.pending_handler_data || '{}');
  } catch (e) {
    return { response: "Something went wrong. Try again?", dbAction: null };
  }

  // Handle multi-field confirm
  if (pendingData.multi && pendingData.changes) {
    const allowedFields = FIELD_DEFS.map(f => f.name);
    try {
      const setClauses = [];
      const values = [];
      const oldVals = {};
      const newVals = {};
      let paramIdx = 1;

      for (const change of pendingData.changes) {
        if (!allowedFields.includes(change.field)) continue;
        setClauses.push(change.field + ' = $' + paramIdx);
        values.push(change.value);
        oldVals[change.field] = change.old_value;
        newVals[change.field] = change.value;
        paramIdx++;
      }
      setClauses.push('updated_at = NOW()');
      values.push(userId);

      await db.query(
        'UPDATE coach_users SET ' + setClauses.join(', ') + ' WHERE phone_number = $' + paramIdx + ' OR telegram_id::text = $' + paramIdx,
        values
      );

      await db.query(
        'INSERT INTO mutation_log (user_id, table_name, operation, field_changes, old_values, new_values, confirmed) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [userId, 'coach_users', 'update',
         JSON.stringify(Object.keys(newVals)),
         JSON.stringify(oldVals),
         JSON.stringify(newVals),
         true]
      );

      await db.clearPendingHandler(userId);
      const summary = pendingData.changes.map(c => {
        const def = FIELD_DEFS.find(f => f.name === c.field);
        const unit = def && def.unit ? ' ' + def.unit : '';
        return (def ? def.display : c.field) + ': ' + c.value + unit;
      }).join(', ');
      return { response: 'Done. Updated ' + summary + '.', dbAction: 'settings_updated' };
    } catch (err) {
      console.error('[Settings] Multi-update failed:', err.message);
      await db.clearPendingHandler(userId);
      return { response: "Failed to update. Try again.", dbAction: null };
    }
  }

  // Handle protein cycling confirm
  if (pendingData.cycling && pendingData.protein_schedule) {
    try {
      await db.query('UPDATE coach_users SET protein_schedule = $1, updated_at = NOW() WHERE phone_number = $2 OR telegram_id::text = $2',
        [JSON.stringify(pendingData.protein_schedule), userId]);
      await db.clearPendingHandler(userId);
      return { response: 'Done. Protein schedule updated.', dbAction: 'settings_updated' };
    } catch (err) {
      console.error('[Settings] Protein cycling update failed:', err.message);
      await db.clearPendingHandler(userId);
      return { response: 'Failed to update protein schedule. Try again.', dbAction: null };
    }
  }

  // Handle calorie cycling confirm
  if (pendingData.cycling) {
    try {
      if (pendingData.cal_schedule) {
        await db.query(
          'UPDATE coach_users SET cal_schedule = $1, updated_at = NOW() WHERE phone_number = $2 OR telegram_id::text = $2',
          [JSON.stringify(pendingData.cal_schedule), userId]
        );
      } else if (pendingData.calorie_target) {
        await db.query(
          'UPDATE coach_users SET cal_schedule = NULL, calorie_target = $1, updated_at = NOW() WHERE phone_number = $2 OR telegram_id::text = $2',
          [pendingData.calorie_target, userId]
        );
      } else {
        await db.query(
          'UPDATE coach_users SET cal_schedule = NULL, updated_at = NOW() WHERE phone_number = $1 OR telegram_id::text = $1',
          [userId]
        );
      }
      await db.clearPendingHandler(userId);
      const msg = pendingData.cal_schedule
        ? 'Done. Calorie schedule updated.'
        : (pendingData.calorie_target ? 'Done. Flat calories set to ' + pendingData.calorie_target + ' cal/day.' : 'Done. Calorie schedule cleared.');
      return { response: msg, dbAction: 'settings_updated' };
    } catch (err) {
      console.error('[Settings] Cycling update failed:', err.message);
      await db.clearPendingHandler(userId);
      return { response: 'Failed to update calorie schedule. Try again.', dbAction: null };
    }
  }

    // Handle cycling confirm
  if (pendingData.cycling && pendingData.cal_schedule && pendingData.protein_schedule) {    try {      await db.query("UPDATE coach_users SET cal_schedule = $1, protein_schedule = $2, updated_at = NOW() WHERE phone_number = $3 OR telegram_id::text = $3",        [JSON.stringify(pendingData.cal_schedule), JSON.stringify(pendingData.protein_schedule), userId]);      await db.clearPendingHandler(userId);      return { response: "Done. Calorie and protein schedules both updated.", dbAction: "settings_updated" };    } catch (err) {      console.error("[Settings] Combined cycling update failed:", err.message);      await db.clearPendingHandler(userId);      return { response: "Failed to update schedules. Try again.", dbAction: null };    }  }  if (pendingData.cycling && pendingData.cal_schedule) {
    try {
      await db.query('UPDATE coach_users SET cal_schedule = $1, updated_at = NOW() WHERE phone_number = $2 OR telegram_id::text = $2',
        [JSON.stringify(pendingData.cal_schedule), userId]);
      await db.clearPendingHandler(userId);
      return { response: 'Done. Calorie schedule updated.', dbAction: 'settings_updated' };
    } catch (err) {
      console.error('[Settings] Cycling update failed:', err.message);
      await db.clearPendingHandler(userId);
      return { response: 'Failed to update schedule. Try again.', dbAction: null };
    }
  }

  if (!pendingData.field || pendingData.value === undefined) {
    return { response: "No pending change found. Try your request again.", dbAction: null };
  }

  // Validate field is in our whitelist (defense in depth)
  const allowedFields = FIELD_DEFS.map(f => f.name);
  if (!allowedFields.includes(pendingData.field)) {
    await db.clearPendingHandler(userId);
    return { response: "Invalid field. Try again.", dbAction: null };
  }

  // Execute the update
  try {
    await db.query(
      'UPDATE coach_users SET ' + pendingData.field + ' = $1, updated_at = NOW() WHERE phone_number = $2 OR telegram_id::text = $2',
      [pendingData.value, userId]
    );

    // Log to mutation_log for audit trail
    await db.query(
      'INSERT INTO mutation_log (user_id, table_name, operation, field_changes, old_values, new_values, confirmed) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [userId, 'coach_users', 'update',
       JSON.stringify([pendingData.field]),
       JSON.stringify({ [pendingData.field]: pendingData.old_value }),
       JSON.stringify({ [pendingData.field]: pendingData.value }),
       true]
    );

    await db.clearPendingHandler(userId);

    const fieldDef = FIELD_DEFS.find(f => f.name === pendingData.field);
    const display = fieldDef ? fieldDef.display : pendingData.field;
    const unit = fieldDef && fieldDef.unit ? ' ' + fieldDef.unit : '';

    return {
      response: 'Done. ' + display + ' updated to ' + pendingData.value + unit + '.',
      dbAction: 'settings_updated',
    };
  } catch (err) {
    console.error('[Settings] Update failed:', err.message);
    await db.clearPendingHandler(userId);
    return { response: "Failed to update. Try again or tell me what you need.", dbAction: null };
  }
}

module.exports = { handle, handleShowSettings, parseSettingsChange, parseTime };

/**
 * Handle show_settings intent — returns formatted display of all user settings
 */
async function handleShowSettings(input, user) {
  const { getSettingsDescription, getCurrentSettings } = require('../services/settings-manifest');
  const userId = user.phone_number || user.telegram_id?.toString();
  if (!userId) return { response: 'Could not identify user.', dbAction: null };

  try {
    const current = await getCurrentSettings(userId);
    if (!current) return { response: 'No settings found. Are you set up?', dbAction: null };

    // Format time for display (07:00 -> 7:00 AM)
    function fmtTime(t) {
      if (!t) return '(not set)';
      const parts = String(t).split(':');
      let h = parseInt(parts[0]);
      const m = parts[1] || '00';
      const ampm = h >= 12 ? 'PM' : 'AM';
      if (h === 0) h = 12;
      else if (h > 12) h -= 12;
      return h + ':' + m + ' ' + ampm;
    }

    // Format goal_type for display
    function fmtGoalType(g) {
      const map = { lose_weight: 'lose weight', gain_muscle: 'gain muscle', maintain: 'maintain', improve_health: 'improve health' };
      return map[g] || g || '(not set)';
    }

    function fmtVal(v, fallback) { return v !== null && v !== undefined ? v : fallback; }
    function fmtNum(v, unit) { return v !== null && v !== undefined ? Number(v).toLocaleString() + ' ' + unit : '(not set)'; }
    function fmtBool(v) { return v ? 'enabled' : 'disabled'; }

    const calCycling = current.cal_schedule ? 'on' : 'off';
    const protCycling = current.protein_schedule ? 'on' : 'off';

    const lines = [
      '\u2699\uFE0F Your Settings:',
      '',
      '\uD83C\uDF7D\uFE0F NUTRITION',
      '\u2022 Calorie target: ' + fmtNum(current.calorie_target, 'kcal'),
      '\u2022 Protein target: ' + fmtNum(current.protein_target, 'g'),
      '\u2022 Calorie cycling: ' + calCycling,
      '\u2022 Protein cycling: ' + protCycling,
      '',
      '\uD83C\uDFAF GOALS',
      '\u2022 Goal weight: ' + fmtNum(current.goal_weight, 'lbs'),
      '\u2022 Step goal: ' + fmtNum(current.step_goal, 'steps'),
      '\u2022 Goal type: ' + fmtGoalType(current.goal_type),
      '',
      '\u23F0 SCHEDULE',
      '\u2022 Wake time: ' + fmtTime(current.wake_time),
      '\u2022 Bed time: ' + fmtTime(current.bed_time),
      '\u2022 Week starts: ' + (current.week_start_day ? current.week_start_day.charAt(0).toUpperCase() + current.week_start_day.slice(1) : 'Saturday'),
      '',
      '\uD83D\uDD14 NUDGES',
      '\u2022 Nudges: ' + fmtBool(current.nudge_enabled),
      '\u2022 Breakfast: ' + fmtTime(current.breakfast_nudge_time),
      '\u2022 Lunch: ' + fmtTime(current.lunch_nudge_time),
      '\u2022 Dinner: ' + fmtTime(current.dinner_nudge_time),
      '',
      '\uD83D\uDC64 PROFILE',
      '\u2022 Name: ' + fmtVal(current.first_name, '(not set)'),
      '',
      '\uD83D\uDCAA WORKOUT',
      '\u2022 Exercise mode: ' + fmtVal(current.exercise_coaching_mode, 'log'),
      '',
      'To change anything, just say:',
      'set my protein to 200g',
      'move breakfast nudge to 10am',
      'turn off nudges',
    ];

    return { response: lines.join('\n'), dbAction: null };
  } catch (err) {
    console.error('[Settings] showSettings failed:', err.message);
    return { response: 'Failed to load settings. Try again in a moment.', dbAction: null };
  }
}
