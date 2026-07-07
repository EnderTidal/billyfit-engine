// LAST MODIFIED: 2026-05-10 — v2 onboarding: 16 steps, 5 phases (Hook, Basics, Personal, Commitment, Launch)
// DESIGN VERSION: v2 (May 10, 2026)
// Implements: 16-step deterministic flow, zero LLM, progressive scorecard, cascade unlock
// All 15 design principles from onboarding-v2-spec.md
// Last reviewed: 2026-05-10
// handlers/onboarding.js — Onboarding v2: Full 16-step state machine
// State tracked via coach_users.onboarding_step (0 = complete, 1-17 = in progress)
//
// PHASES:
// 1 (THE HOOK): Steps 1-2 — Billy intro + cascade + name
// 2 (THE BASICS): Steps 3-9 — Goal, age, gender, weight, height, TDEE, goal weight
// 3 (THE PERSONAL): Steps 10-13 — Wake, bed, WHY, WIG
// 4 (THE COMMITMENT): Steps 14-16 — Week start day + Summary card + commit
// 5 (THE LAUNCH): Step 17 — Finale messages + first lesson
//
// Design: ZERO LLM calls. 100% deterministic. ~3-4 minutes to complete.

const db = require('../services/db');
const { generateMagicToken } = require('../services/auth');
const config = require('../config');
const { getNextWeekday } = require('../services/cascade-schedule');

// ─── Debounce & Lock Maps ────────────────────────────────────────────────────
const debounceMap = new Map();
const retryCountMap = new Map();
const processingLocks = new Map();

const PERSISTENT_KEYBOARD = [
  ['\u{1F4DD} Log Entry', '\u{1F4CA} Today\'s Numbers'],
  ['\u{1F4F1} Dashboard', '\u{1F3AF} Coach Me'],
  ['\u{1F4DA} Lessons', '\u2753 FAQ'],
  ['\u{1F4AC} Feedback'],
];

const LOG_ENTRY_KEYBOARD = [
  ['\u{1F4F8} Log Food', '\u2696\uFE0F Log Weight', '\u{1F634} Log Sleep'],
  ['\u{1F3CB}\uFE0F Exercise', '\u{1F463} Steps', '\u270D\uFE0F Journal'],
  ['\u{1F64F} Religious Meditation', '\u{1F9D8} Mindfulness'],
  ['\u{1F4F7} Progress Photo'],
  ['\u2190 Back'],
];

// ─── State Machine ──────────────────────────────────────────────────────────

const STATES = {
  // ═══ PHASE 1: THE HOOK ═══

  // Step 1: Billy introduces himself + cascade + progressive scorecard
  1: {
    prompt: () =>
      'Hey. I\'m Billy. \u{1F410}\n\n' +
      'I\'m not an app. I\'m not a tracker. I\'m a coach who lives in your pocket and doesn\'t let you bullshit yourself.\n\n' +
      'Here\'s how this works:\n\n' +
      'We start with ONE thing. Sleep. That\'s it. You nail sleep for a week, then we add food. Nail food, we add exercise. One layer at a time until you\'re running all 6 pillars.\n\n' +
      'Your scorecard starts small \u2014 just one metric \u2014 and grows WITH you. No 47 empty checkboxes on day one. Just one thing done right.\n\n' +
      'Sound good? Let\'s set you up. Takes about 3 minutes.',
    keyboard: [
      [{ text: 'Let\'s go \u{1F410}', callback_data: 'onboard_hook_go' }],
    ],
    process: async (message, user) => {
      // Any response (button or text) advances
      return { nextStep: 2, updates: {} };
    },
  },

  // Step 2: Ask name
  2: {
    prompt: () => 'What should I call you?',
    process: async (message, user) => {
      return processName(message);
    },
  },

  // ═══ PHASE 2: THE BASICS ═══

  // Step 3: Goal selection
  3: {
    prompt: (user) => (user.first_name || 'friend') + ' \u2014 what are we working toward?',
    keyboard: [
      [
        { text: '\u{1F525} Lose Weight', callback_data: 'onboard_goal_lose' },
        { text: '\u{1F4AA} Build Muscle', callback_data: 'onboard_goal_muscle' },
      ],
      [
        { text: '\u26A1 General Health', callback_data: 'onboard_goal_health' },
        { text: '\u{1F3AF} All of It', callback_data: 'onboard_goal_all' },
      ],
    ],
    process: async (message, user) => {
      let goalType = null;
      if (message === 'onboard_goal_lose') goalType = 'lose_weight';
      else if (message === 'onboard_goal_muscle') goalType = 'build_muscle';
      else if (message === 'onboard_goal_health') goalType = 'feel_better';
      else if (message === 'onboard_goal_all') goalType = 'all';
      else if (/lose|weight|fat|slim|lean|thin|cut|shed|drop/i.test(message)) goalType = 'lose_weight';
      else if (/muscle|bulk|gain|strong|strength|jacked|buff|tone|build/i.test(message)) goalType = 'build_muscle';
      else if (/health|energy|better|general|maintain/i.test(message)) goalType = 'feel_better';
      else if (/everything|all.*above|all of it|all/i.test(message)) goalType = 'all';

      if (!goalType) {
        return { nextStep: 3, updates: {}, retry: 'Just tap one of the buttons \u2014 or tell me: lose weight, build muscle, general health, or all of it?' };
      }
      return { nextStep: 4, updates: { goal_type: goalType } };
    },
  },

  // Step 4: Age
  4: {
    prompt: () => 'How old are you? (I need this for the calorie math \u2014 your metabolism changes with age.)',
    process: async (message, user) => {
      const age = parseInt(message.trim(), 10);
      if (!age || age < 13 || age > 100) {
        return { nextStep: 4, updates: {}, retry: 'I need a number \u2014 like "32". How old are you?' };
      }
      return { nextStep: 5, updates: { age } };
    },
  },

  // Step 5: Gender
  5: {
    prompt: () => 'Biological sex? (Determines your base metabolic rate \u2014 men and women burn differently.)',
    keyboard: [
      [
        { text: '\u2642\uFE0F Male', callback_data: 'onboard_gender_male' },
        { text: '\u2640\uFE0F Female', callback_data: 'onboard_gender_female' },
      ],
    ],
    process: async (message, user) => {
      let gender = null;
      if (message === 'onboard_gender_male' || /^m(ale)?$/i.test(message.trim())) gender = 'male';
      else if (message === 'onboard_gender_female' || /^f(emale)?$/i.test(message.trim())) gender = 'female';
      if (!gender) {
        return { nextStep: 5, updates: {}, retry: 'Just tap Male or Female \u2014 it\'s for the calorie formula.' };
      }
      return { nextStep: 6, updates: { gender } };
    },
  },

  // Step 6: Weight
  6: {
    prompt: () => 'Current weight in lbs? (If you\'re in kg, just say "85 kg" and I\'ll convert.)',
    process: async (message, user) => {
      const cleaned = message.trim().toLowerCase().replace(/lbs\.?|pounds?/gi, '').trim();
      const match = cleaned.match(/([\d.]+)/);
      if (!match) {
        return { nextStep: 6, updates: {}, retry: 'I need your weight as a number \u2014 like "220". How much do you weigh?' };
      }
      let weightLbs = parseFloat(match[1]);
      if (/kg|kilo/i.test(message)) weightLbs = Math.round(weightLbs * 2.205);
      if (weightLbs < 80 || weightLbs > 500) {
        return { nextStep: 6, updates: {}, retry: 'That doesn\'t look right. I need your weight in pounds \u2014 between 80 and 500.' };
      }
      weightLbs = Math.round(weightLbs * 10) / 10;
      return { nextStep: 7, updates: { current_weight: weightLbs, start_weight: weightLbs } };
    },
  },

  // Step 7: Height
  7: {
    prompt: () => 'Height? (like 5\'10 or 175cm)',
    process: async (message, user) => {
      const heightCm = parseHeight(message);
      if (!heightCm) {
        return { nextStep: 7, updates: {}, retry: 'I need your height \u2014 like "5\'10" or "175cm". How tall are you?' };
      }
      return { nextStep: 8, updates: { height_cm: Math.round(heightCm) } };
    },
  },

  // Step 8: TDEE reveal + confirm/customize
  8: {
    prompt: (user) => {
      const { tdee, calorieTarget, proteinTarget, goalLine } = calculateTargets(user);

      return 'Got it. Here\'s what the math says:\n\n' +
        'Based on your numbers, your body burns roughly ' + tdee + ' calories a day at a lightly active level.\n\n' +
        goalLine + '\n\n' +
        'Your daily targets:\n' +
        '\u{1F525} ' + calorieTarget + ' calories\n' +
        '\u{1F4AA} ' + proteinTarget + 'g protein\n' +
        '\u{1F463} 7,000 steps\n\n' +
        'These aren\'t arbitrary \u2014 they\'re calculated from YOUR body. Want to use these, or set your own?';
    },
    keyboard: [
      [{ text: 'Lock it in \u{1F512}', callback_data: 'onboard_tdee_confirm' }],
      [{ text: '\u270F\uFE0F Set Custom Targets', callback_data: 'onboard_tdee_custom' }],
    ],
    process: async (message, user) => {
      const userId = user.phone_number || user.telegram_id;

      // Custom flow: user wants to set their own targets
      if (message === 'onboard_tdee_custom') {
        await db.setPendingHandler(userId, 'tdee_custom_cal');
        return { nextStep: 8, updates: {}, response: 'Type your calorie target:' };
      }

      // Custom cal received — ask for protein
      if (user.pending_handler === 'tdee_custom_cal') {
        const calMatch = message.match(/(\d+)/);
        if (!calMatch || parseInt(calMatch[1]) < 800 || parseInt(calMatch[1]) > 6000) {
          return { nextStep: 8, updates: {}, retry: 'Enter a calorie target between 800 and 6000:' };
        }
        const customCal = parseInt(calMatch[1]);
        await db.setPendingHandler(userId, 'tdee_custom_protein', JSON.stringify({ cal: customCal }));
        return { nextStep: 8, updates: {}, response: 'Got it \u2014 ' + customCal + ' cal. Now type your protein target (grams):' };
      }

      // Custom protein received — save both
      if (user.pending_handler === 'tdee_custom_protein') {
        const protMatch = message.match(/(\d+)/);
        if (!protMatch || parseInt(protMatch[1]) < 30 || parseInt(protMatch[1]) > 400) {
          return { nextStep: 8, updates: {}, retry: 'Enter a protein target between 30g and 400g:' };
        }
        const customProtein = parseInt(protMatch[1]);
        let customCal = 2000;
        try {
          const data = JSON.parse(user.pending_handler_data || '{}');
          customCal = data.cal || 2000;
        } catch (e) {}
        await db.clearPendingHandler(userId);

        // Conditional: skip goal weight for feel_better
        const nextStep = (user.goal_type === 'feel_better') ? 10 : 9;
        return {
          nextStep,
          updates: { calorie_target: customCal, protein_target: customProtein, steps_target: 7000 },
          response: '\u2705 Custom targets set: ' + customCal + ' cal / ' + customProtein + 'g protein. \u{1F410}',
        };
      }

      // Default: Accept calculated targets
      const { calorieTarget, proteinTarget } = calculateTargets(user);
      // Conditional: skip goal weight for feel_better
      const nextStep = (user.goal_type === 'feel_better') ? 10 : 9;
      return {
        nextStep,
        updates: { calorie_target: calorieTarget, protein_target: proteinTarget, steps_target: 7000 },
      };
    },
  },

  // Step 9: Goal weight (conditional — only if lose/muscle/all)
  9: {
    prompt: () => 'What\'s your goal weight? (in lbs \u2014 this gives me a finish line to track against.)',
    process: async (message, user) => {
      const cleaned = message.trim().toLowerCase().replace(/lbs\.?|pounds?/gi, '').trim();
      const match = cleaned.match(/([\d.]+)/);
      if (!match) {
        return { nextStep: 9, updates: {}, retry: 'I need a number \u2014 like "180". What weight are you aiming for?' };
      }
      let goalWeight = parseFloat(match[1]);
      if (/kg|kilo/i.test(message)) goalWeight = Math.round(goalWeight * 2.205);
      if (goalWeight < 80 || goalWeight > 400) {
        return { nextStep: 9, updates: {}, retry: 'That doesn\'t look right. Goal weight in pounds, between 80 and 400.' };
      }
      goalWeight = Math.round(goalWeight);
      return { nextStep: 10, updates: { goal_weight: goalWeight } };
    },
  },

  // ═══ PHASE 3: THE PERSONAL ═══

  // Step 10: Wake time
  10: {
    prompt: () => 'Almost done with setup. A few quick schedule questions.\n\nWhen do you usually wake up? (This is when Billy checks in.)',
    keyboard: [
      [
        { text: '5 AM', callback_data: 'onboard_wake_5' },
        { text: '6 AM', callback_data: 'onboard_wake_6' },
        { text: '7 AM', callback_data: 'onboard_wake_7' },
      ],
      [
        { text: '8 AM', callback_data: 'onboard_wake_8' },
        { text: '9 AM', callback_data: 'onboard_wake_9' },
        { text: 'Other', callback_data: 'onboard_wake_other' },
      ],
    ],
    process: async (message, user) => {
      if (message === 'onboard_wake_other') {
        return { nextStep: 10, updates: {}, retry: 'Just type your wake time \u2014 like "6:30 AM" or "0630".' };
      }
      const wakeBtn = message.match(/^onboard_wake_(\d+)$/);
      if (wakeBtn) {
        const hour = wakeBtn[1].padStart(2, '0');
        const wakeTime = hour + ':00';
        const learnTime = addMinutes(wakeTime, 30);
        return { nextStep: 11, updates: { wake_time: wakeTime, learn_time: learnTime } };
      }
      const time = parseTime(message);
      if (!time) {
        return { nextStep: 10, updates: {}, retry: 'I need a time \u2014 like "7am" or "6:30". When do you wake up?' };
      }
      const learnTime = addMinutes(time, 30);
      return { nextStep: 11, updates: { wake_time: time, learn_time: learnTime } };
    },
  },

  // Step 11: Bed time
  11: {
    prompt: () => 'And when do you go to bed? (I\'ll nudge you 30 minutes before to check in on your day.)',
    keyboard: [
      [
        { text: '9 PM', callback_data: 'onboard_bed_21' },
        { text: '10 PM', callback_data: 'onboard_bed_22' },
        { text: '11 PM', callback_data: 'onboard_bed_23' },
      ],
      [
        { text: 'Midnight', callback_data: 'onboard_bed_0' },
        { text: 'Other', callback_data: 'onboard_bed_other' },
      ],
    ],
    process: async (message, user) => {
      if (message === 'onboard_bed_other') {
        return { nextStep: 11, updates: {}, retry: 'Type your bedtime \u2014 like "10:30 PM" or "2230".' };
      }
      const bedBtn = message.match(/^onboard_bed_(\d+)$/);
      if (bedBtn) {
        const hour = bedBtn[1].padStart(2, '0');
        const bedTime = hour + ':00';
        return { nextStep: 12, updates: { bed_time: bedTime } };
      }
      const time = parseTime(message);
      if (!time) {
        return { nextStep: 11, updates: {}, retry: 'I need a time \u2014 like "10pm" or "22:30". When do you go to bed?' };
      }
      return { nextStep: 12, updates: { bed_time: time } };
    },
  },

  // Step 12: Personal WHY
  12: {
    prompt: (user) => {
      const name = user.first_name || 'friend';
      return name + ', why are you doing this?\n\n' +
        'Not the surface answer. Not "I want to lose weight." The REAL one. The thing that made you download a fitness bot today instead of tomorrow.\n\n' +
        'One sentence is enough.';
    },
    process: async (message, user) => {
      const text = (message || '').trim();
      if (text.length < 3) {
        return { nextStep: 12, updates: {}, retry: 'Give me at least a few words. What\'s actually driving this?' };
      }
      if (text.length > 500) {
        return { nextStep: 12, updates: {}, retry: 'Love the energy, but keep it to one sentence. What\'s the core reason?' };
      }
      return { nextStep: 13, updates: { personal_why: text } };
    },
  },

  // Step 13: WIG (Wildly Important Goal)
  13: {
    prompt: () => 'Last question. If you could change ONE thing about your body or health in the next 6 weeks \u2014 what would it be?\n\nNot five things. One.',
    process: async (message, user) => {
      const text = (message || '').trim();
      if (text.length < 3) {
        return { nextStep: 13, updates: {}, retry: 'One thing \u2014 what\'s the single biggest change you want?' };
      }
      if (text.length > 500) {
        return { nextStep: 13, updates: {}, retry: 'Keep it focused. One sentence, one goal.' };
      }
      return { nextStep: 14, updates: { wig_text: text } };
    },
  },

  // ═══ PHASE 4: THE COMMITMENT ═══

  // Step 14: Week start day (Cascade Academy alignment)
  14: {
    prompt: () =>
      'One more thing before we lock it in.\n\n' +
      'When does your week start? This determines when you unlock new pillars in the Cascade Academy.\n\n' +
      'Most people pick Saturday (fresh start for the weekend) or Monday (work-week rhythm).',
    keyboard: [
      [
        { text: 'Saturday', callback_data: 'onboard_weekstart_saturday' },
        { text: 'Sunday', callback_data: 'onboard_weekstart_sunday' },
        { text: 'Monday', callback_data: 'onboard_weekstart_monday' },
      ],
    ],
    process: async (message, user) => {
      let weekStart = null;
      if (message === 'onboard_weekstart_saturday') weekStart = 'saturday';
      else if (message === 'onboard_weekstart_sunday') weekStart = 'sunday';
      else if (message === 'onboard_weekstart_monday') weekStart = 'monday';
      else if (/^sat/i.test(message.trim())) weekStart = 'saturday';
      else if (/^sun/i.test(message.trim())) weekStart = 'sunday';
      else if (/^mon/i.test(message.trim())) weekStart = 'monday';

      if (!weekStart) {
        return { nextStep: 14, updates: {}, retry: 'Just tap one of the buttons \u2014 Saturday, Sunday, or Monday.' };
      }
      return { nextStep: 15, updates: { week_start_day: weekStart } };
    },
  },

  // Step 15: Summary card + scorecard preview
  15: {
    prompt: (user) => {
      const name = user.first_name || 'friend';
      const goalDisplay = {
        lose_weight: 'Lose weight' + (user.goal_weight ? ' \u2192 ' + user.goal_weight + ' lbs' : ''),
        build_muscle: 'Build muscle' + (user.goal_weight ? ' \u2192 ' + user.goal_weight + ' lbs' : ''),
        feel_better: 'General health & energy',
        all: 'Full body recomp' + (user.goal_weight ? ' \u2192 ' + user.goal_weight + ' lbs' : ''),
      }[user.goal_type] || 'General health & energy';

      const wakeDisplay = formatTimeDisplay(user.wake_time || '07:00');
      const bedTime = user.bed_time || '22:00';
      const nudgeTime = formatTimeDisplay(addMinutes(bedTime, -30));

      const whyTruncated = (user.personal_why || '').length > 80
        ? (user.personal_why || '').substring(0, 80) + '...'
        : (user.personal_why || '');

      let goalWeightLine = '';
      if (user.goal_weight) {
        goalWeightLine = '\u2696\uFE0F Goal weight: ' + user.goal_weight + ' lbs (currently ' + (user.current_weight || '?') + ')\n';
      }

      return 'Here\'s what we agreed on, ' + name + ':\n\n' +
        '\u{1F3AF} Goal: ' + goalDisplay + '\n' +
        '\u{1F525} Daily calories: ' + (user.calorie_target || '---') + '\n' +
        '\u{1F4AA} Daily protein: ' + (user.protein_target || '---') + 'g\n' +
        '\u{1F463} Daily steps: 7,000\n' +
        goalWeightLine +
        '\u23F0 Billy checks in at ' + wakeDisplay + '\n' +
        '\u{1F319} Evening nudge at ' + nudgeTime + '\n' +
        '\u{1F4C5} Week starts: ' + ((user.week_start_day || 'saturday').charAt(0).toUpperCase() + (user.week_start_day || 'saturday').slice(1)) + '\n' +
        '\u{1F4A1} Your WHY: "' + whyTruncated + '"\n\n' +
        '\u{1F4CA} YOUR PROGRESSIVE SCORECARD:\n' +
        'Week 1: \u{1F634} Sleep \u2014 that\'s it. Score out of 2.\n' +
        'Week 2: + \u{1F37D} Food \u2014 score out of 4.\n' +
        'Week 3: + \u{1F3CB} Exercise \u2014 score out of 6.\n' +
        '...until you\'re running all 6 pillars by week 6.\n\n' +
        'You don\'t see what you haven\'t learned yet. One layer at a time. Nail each one before the next appears.';
    },
    keyboard: [
      [{ text: 'Everything looks right \u2713', callback_data: 'onboard_summary_confirm' }],
    ],
    process: async (message, user) => {
      // Any response advances (confirmation gate)
      return { nextStep: 16, updates: {} };
    },
  },

  // Step 16: Commitment + disclaimer
  16: {
    prompt: () =>
      'One last thing.\n\n' +
      'BillyFit uses AI to coach you. I\'m not a doctor. I\'m not a replacement for medical advice. If something feels off physically, see a professional. Terms: billyfitcoach.com/terms\n\n' +
      'That said \u2014 people who track consistently lose TWICE as much weight as people who don\'t. That\'s peer-reviewed science, not marketing.\n\n' +
      'Ready to start?',
    keyboard: [
      [{ text: 'I\'m in. Let\'s go. \u{1F410}', callback_data: 'onboard_commit' }],
    ],
    process: async (message, user) => {
      return { nextStep: 0, updates: {}, isFinale: true };
    },
  },
};

// ─── Main Handler ───────────────────────────────────────────────────────────

async function handle(input, user) {
  const userId = user.phone_number || user.telegram_id;
  const message = input.message || input.extracted || '';

  // Per-user mutex
  while (processingLocks.get(userId)) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  processingLocks.set(userId, true);

  try {
    return await _handleInner(input, user, userId, message);
  } finally {
    processingLocks.delete(userId);
  }
}

async function _handleInner(input, user, userId, message) {
  const _freshRow = await db.queryOne('SELECT onboarding_step FROM coach_users WHERE telegram_id::text = $1 OR phone_number = $1', [userId]);
  const currentStep = _freshRow ? (_freshRow.onboarding_step || 0) : (user.onboarding_step || 0);

  // Debounce: 300ms between advances
  const debounceKey = userId + '_onboard';
  const lastAdvance = debounceMap.get(debounceKey);
  if (lastAdvance && Date.now() - lastAdvance < 300) {
    return { response: null, dbAction: null };
  }

  // ── Beta Cap: waitlist sub-flows ──
  if (user.pending_handler === 'waitlist_email') {
    const emailRegex = /[^@\s]+@[^@\s]+\.[^@\s]+/;
    if (!emailRegex.test(message)) {
      return { response: "That doesn't look like an email address. Try again?", dbAction: null };
    }
    await db.query('UPDATE beta_waitlist SET email = $2 WHERE telegram_id = $1', [String(userId), message.trim().toLowerCase()]);
    await db.setPendingHandler(userId, 'waitlist_consent');
    return { response: "Thanks! One more thing \u2014 can we send you fitness tips and BillyFit updates? (Yes/No)", dbAction: null };
  }

  if (user.pending_handler === 'waitlist_consent') {
    const yes = /^(y|yes|yeah|yep|sure|ok|okay)$/i.test(message.trim());
    const no = /^(n|no|nah|nope)$/i.test(message.trim());
    if (!yes && !no) return { response: "Just a simple Yes or No works!", dbAction: null };
    await db.query('UPDATE beta_waitlist SET marketing_consent = $2 WHERE telegram_id = $1', [String(userId), yes]);
    await db.clearPendingHandler(userId);
    const row = await db.queryOne('SELECT email FROM beta_waitlist WHERE telegram_id = $1', [String(userId)]);
    return { response: "You're on the list! We'll email you at " + (row ? row.email : 'your email') + " when spots open. Stay healthy! \u{1F410}", dbAction: null };
  }

  // Beta cap gate (new users only)
  if (currentStep === 0 && !user.first_name) {
    const BETA_CAP = config.betaCap;
    const countResult = await db.queryOne('SELECT COUNT(*) as cnt FROM coach_users WHERE onboarding_step = 0 AND first_name IS NOT NULL');
    const activeUsers = parseInt(countResult?.cnt || 0);
    if (activeUsers >= BETA_CAP) {
      const onWaitlist = await db.queryOne('SELECT 1 FROM beta_waitlist WHERE telegram_id = $1', [String(userId)]);
      if (onWaitlist) return { response: "You're on the waitlist! We'll reach out when spots open. \u{1F410}", dbAction: null };
      await db.query('INSERT INTO beta_waitlist (telegram_id, telegram_username, first_name) VALUES ($1, $2, $3) ON CONFLICT (telegram_id) DO NOTHING', [String(userId), user.telegram_username || null, user.first_name || null]);
      await db.setPendingHandler(userId, 'waitlist_email');
      return {
        response: "Hey! \u{1F44B} BillyFit beta is full right now (" + BETA_CAP + " spots taken).\n\nBut I don't want to lose you \u2014 drop your email address and I'll notify you as soon as a spot opens! \u{1F410}",
        dbAction: null,
      };
    }
  }

  // ── Handle commands during onboarding ──

  // /reset
  if (/^\/reset$/i.test(message.trim()) && currentStep > 0) {
    await db.query('UPDATE coach_users SET onboarding_step = 0, first_name = NULL, goal_type = NULL, age = NULL, gender = NULL, current_weight = NULL, height_cm = NULL, calorie_target = NULL, protein_target = NULL, steps_target = NULL, goal_weight = NULL, wake_time = NULL, learn_time = NULL, bed_time = NULL, personal_why = NULL, wig_text = NULL, pending_handler = NULL, pending_handler_data = NULL WHERE phone_number = $1 OR telegram_id::text = $1', [userId]);
    return { response: 'Reset. Send anything to start fresh.', dbAction: 'onboarding_reset', removeKeyboard: true };
  }

  // STOP
  if (/^STOP$/i.test(message.trim()) && currentStep > 0) {
    await db.query('UPDATE coach_users SET paused = true WHERE phone_number = $1 OR telegram_id::text = $1', [userId]);
    return { response: 'No problem. Send START whenever you want to come back.', dbAction: 'onboarding_paused' };
  }

  // OVERRIDE / /stuck
  if (/^(OVERRIDE|\/stuck)$/i.test(message.trim()) && currentStep > 0) {
    const nextStep = Math.min(currentStep + 1, 16);
    await db.query('UPDATE coach_users SET onboarding_step = $2 WHERE phone_number = $1 OR telegram_id::text = $1', [userId, nextStep]);
    const updatedUser = await db.getUser(userId);
    const nextState = STATES[nextStep];
    if (nextState) {
      const nextPrompt = typeof nextState.prompt === 'function' ? await Promise.resolve(nextState.prompt(updatedUser)) : nextState.prompt;
      return { response: ['Skipped. Moving on.', nextPrompt], dbAction: 'onboarding_skip', keyboard: nextState.keyboard || null };
    }
    return { response: 'Skipped. Moving on.', dbAction: 'onboarding_skip' };
  }

  // Already completed
  if (currentStep === 0 && user.first_name) return handleCompleted(user);

  // New user: send step 1
  if (currentStep === 0 && !user.first_name) {
    const welcomePrompt = typeof STATES[1].prompt === 'function' ? STATES[1].prompt(user) : STATES[1].prompt;
    await db.query('UPDATE coach_users SET onboarding_step = 1 WHERE phone_number = $1 OR telegram_id::text = $1', [userId]);
    return { response: welcomePrompt, dbAction: 'onboarding_welcome', removeKeyboard: true, keyboard: STATES[1].keyboard };
  }

  // /start during active onboarding
  if (message.trim().toLowerCase() === '/start' && currentStep > 0) {
    const name = user.first_name || 'friend';
    const state = STATES[currentStep];
    if (state) {
      const prompt = typeof state.prompt === 'function' ? await Promise.resolve(state.prompt(user)) : state.prompt;
      const keyboard = state.keyboard || null;
      return { response: ['You\'re already in setup, ' + name + '. Let\'s keep going from where we left off.', prompt], dbAction: null, keyboard };
    }
  }

  // Step 2 special: waiting for name
  if (currentStep === 2 && !user.first_name) {
    const nameResult = processName(message);
    if (nameResult.retry) return { response: nameResult.retry, dbAction: null };
    if (nameResult.updates.first_name) {
      await db.query('UPDATE coach_users SET first_name = $2, onboarding_step = 3 WHERE phone_number = $1 OR telegram_id::text = $1', [userId, nameResult.updates.first_name]);
    }
    debounceMap.set(debounceKey, Date.now());
    retryCountMap.delete(userId + '_step2');
    const updatedUser = await db.getUser(userId);
    const nextPrompt = STATES[3].prompt(updatedUser);
    return { response: nextPrompt, dbAction: 'onboarding_name_saved', keyboard: STATES[3].keyboard };
  }

  // Process current step
  const state = STATES[currentStep];
  if (!state) {
    console.error('[Onboarding] Invalid step: ' + currentStep);
    return { response: 'Something went wrong. Send /start to try again.', dbAction: null };
  }

  // Handle onboard_continue (resume)
  if (message === 'onboard_continue') {
    const prompt = typeof state.prompt === 'function' ? await Promise.resolve(state.prompt(user)) : state.prompt;
    return { response: prompt, dbAction: null, keyboard: state.keyboard || null };
  }

  const result = await state.process(message, user);

  // Retry with loop detection (auto-skip after 3)
  if (result.retry) {
    const retryKey = userId + '_step' + currentStep;
    const count = (retryCountMap.get(retryKey) || 0) + 1;
    retryCountMap.set(retryKey, count);
    if (count >= 3) {
      retryCountMap.delete(retryKey);
      const nextStep = Math.min(currentStep + 1, 16);
      await db.query('UPDATE coach_users SET onboarding_step = $2 WHERE phone_number = $1 OR telegram_id::text = $1', [userId, nextStep]);
      const skipMsg = "Looks like we're going in circles. Skipping this one \u2014 we can come back to it later.";
      const updatedUser = await db.getUser(userId);
      const nextState = STATES[nextStep];
      if (nextState) {
        const nextPrompt = typeof nextState.prompt === 'function' ? await Promise.resolve(nextState.prompt(updatedUser)) : nextState.prompt;
        return { response: [skipMsg, nextPrompt], dbAction: 'loop_auto_skip', keyboard: nextState.keyboard || null };
      }
      return { response: skipMsg, dbAction: 'loop_auto_skip' };
    }
    return { response: result.retry, dbAction: null };
  }

  // Apply DB updates
  const updates = { ...result.updates };
  if (Object.keys(updates).length > 0 || result.nextStep !== currentStep) {
    const setClauses = ['onboarding_step = $2'];
    const values = [result.nextStep];
    let paramIdx = 3;
    for (const [key, val] of Object.entries(updates)) {
      setClauses.push(key + ' = $' + paramIdx);
      values.push(val);
      paramIdx++;
    }
    await db.query('UPDATE coach_users SET ' + setClauses.join(', ') + ' WHERE phone_number = $1 OR telegram_id::text = $1', [userId, ...values]);

    // Weight log entry at step 6
    if (updates.current_weight) {
      await db.query("INSERT INTO weight_log (user_id, entry_date, weight, source) VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date, $2, 'billy') ON CONFLICT (user_id, entry_date, source) DO UPDATE SET weight = $2, logged_at = NOW()", [userId, updates.current_weight]);
    }
    debounceMap.set(debounceKey, Date.now());
    retryCountMap.delete(userId + '_step' + currentStep);
  }

  // ── Finale: onboarding complete ──
  if (result.isFinale) {
    // Atomic completion update
    // Calculate curriculum_start_date based on week_start_day
    const freshUser = await db.getUser(userId);
    const weekDay = freshUser.week_start_day || 'saturday';
    const nextStart = getNextWeekday(weekDay);
    const pacificToday = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    // If today IS their chosen day, curriculum starts today (no warm-up)
    // Otherwise curriculum_start_date = next occurrence of their chosen day
    const startDate = nextStart === pacificToday ? pacificToday : nextStart;

    await db.query("UPDATE coach_users SET onboarding_step = 0, onboarding_completed_at = NOW(), pending_handler = NULL, pending_handler_data = NULL, active_pillars = 1, curriculum_week = 1, curriculum_day = 1, curriculum_start_date = CASE WHEN $2::date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date THEN (CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date ELSE $2::date END WHERE phone_number = $1 OR telegram_id::text = $1", [userId, startDate]);

    const updatedUser = await db.getUser(userId);
    const finaleMessages = buildFinaleMessages(updatedUser);

    // Deliver first curriculum lesson
    try {
      const { formatDailyLesson, advanceAfterDelivery } = require('../patches/curriculum-auto-deliver');
      const lessonMsg = await formatDailyLesson(userId);
      if (lessonMsg) {
        // Insert lesson before the action item (last message)
        finaleMessages.splice(finaleMessages.length - 1, 0, lessonMsg.text);
        await advanceAfterDelivery(userId);
      }
    } catch (e) {
      console.error('[Onboarding] First lesson delivery failed:', e.message);
    }

    // Post-completion action buttons
    const actionKeyboard = [
      [{ text: '\u{1F634} Log Sleep', callback_data: 'sleep' }, { text: '\u{1F4AC} Ask Billy', callback_data: 'coaching' }],
      [{ text: '\u{1F4CB} Help', callback_data: 'HELP' }],
    ];

    return { response: finaleMessages, dbAction: 'onboarding_complete', keyboard: actionKeyboard, replyKeyboard: PERSISTENT_KEYBOARD };
  }

  // Same-step response (custom flow intermediate)
  if (result.nextStep === currentStep && result.response) {
    return { response: result.response, dbAction: null };
  }

  // Advance to next step
  const updatedUser = await db.getUser(userId);
  const nextState = STATES[result.nextStep];
  if (!nextState) return { response: 'You\'re all set! Text me anytime. \u{1F410}', dbAction: 'onboarding_complete' };

  const nextPrompt = typeof nextState.prompt === 'function' ? await Promise.resolve(nextState.prompt(updatedUser)) : nextState.prompt;
  const nextKeyboard = nextState.keyboard || null;

  if (result.response) {
    return { response: [result.response, nextPrompt], dbAction: 'onboarding_step_' + result.nextStep, keyboard: nextKeyboard };
  }

  return { response: nextPrompt, dbAction: 'onboarding_step_' + result.nextStep, keyboard: nextKeyboard };
}

// ─── Completed User Handler ────────────────────────────────────────────────

function handleCompleted(user) {
  const name = user.first_name || 'friend';
  return {
    response: 'You\'re already set up, ' + name + '! Use the buttons below or just text me anything. \u{1F410}',
    dbAction: null,
    keyboard: [
      [{ text: '\u{1F634} Log Sleep', callback_data: 'sleep' }, { text: '\u{1F4AC} Ask Billy', callback_data: 'coaching' }],
      [{ text: '\u{1F4CB} Help', callback_data: 'HELP' }],
    ],
  };
}

// ─── Finale Messages ───────────────────────────────────────────────────────

function buildFinaleMessages(user) {
  const name = user.first_name || 'friend';
  const wakeDisplay = formatTimeDisplay(user.wake_time || '07:00');

  // Message 1: Welcome
  const msg1 = 'Welcome to BillyFit, ' + name + '. \u{1F410}\n\n' +
    'Your scorecard is live. It has ONE pillar: Sleep.\n\n' +
    'Nail sleep this week and you\'ll have a perfect score. 100%. That\'s not a participation trophy \u2014 that\'s mastery of the first layer.';

  // Message 2: Dashboard link
  let msg2 = '';
  if (user.telegram_id) {
    try {
      const code = Math.random().toString(36).substring(2, 8);
      const token = generateMagicToken(String(user.telegram_id));
      db.query('INSERT INTO magic_links (code, token, telegram_id, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL \'7 days\')', [code, token, String(user.telegram_id)]).catch(err => console.error('[Onboarding] Magic link insert failed:', err.message));
      msg2 = '\u{1F4F1} Your dashboard: https://billyfitcoach.com/go/' + code + '\n(Bookmark this \u2014 it\'s your progress tracker.)';
    } catch (err) {
      console.error('[Onboarding] Magic link generation failed:', err.message);
      msg2 = '\u{1F4F1} Your dashboard will be available soon.';
    }
  }

  // Message 4: The single action item
  const msg4 = 'Your ONE job tonight: make your bedroom cool and dark. That\'s it. No food tracking yet. No exercise. Just sleep.\n\n' +
    'Tell me how you slept tomorrow morning. Billy checks in at ' + wakeDisplay + '. Don\'t ignore him.';

  const messages = [msg1];
  if (msg2) messages.push(msg2);
  messages.push(msg3);
  // Plan notification
  const msg3 = "📋 Your personalized 6-week plan is ready! Tap the Dashboard in the webapp to view it, or download it as a PDF.";

  // Lesson gets spliced in between msg2 and msg4 by the handle function
  messages.push(msg4);

  return messages;
}

// ─── TDEE Calculation ──────────────────────────────────────────────────────

function calculateTargets(user) {
  const weightLbs = user.current_weight || 200;
  const heightCm = user.height_cm || 178;
  const age = user.age || 35;
  const gender = user.gender || 'male';
  const goalType = user.goal_type || 'feel_better';

  const weightKg = weightLbs / 2.205;
  const genderConstant = gender === 'female' ? -161 : 5;
  const bmr = 10 * weightKg + 6.25 * heightCm - 5 * age + genderConstant;
  const tdee = Math.round(bmr * 1.375);

  let calorieTarget;
  let goalLine;
  if (goalType === 'lose_weight' || goalType === 'all') {
    calorieTarget = Math.round(tdee - 500);
    goalLine = 'To lose 1-2 lbs/week, we cut 500 calories below maintenance.';
  } else if (goalType === 'build_muscle') {
    calorieTarget = Math.round(tdee + 300);
    goalLine = 'To build lean muscle, we add 300 above maintenance.';
  } else {
    calorieTarget = Math.round(tdee);
    goalLine = 'To maintain and optimize, we keep you right at maintenance.';
  }

  const proteinTarget = Math.min(Math.round(weightLbs * 0.7 / 5) * 5, 220);

  return { tdee, calorieTarget, proteinTarget, goalLine };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function capitalize(str) {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1).toLowerCase();
}

function processName(message) {
  const raw = (message || '').trim();
  if (/^\//.test(raw)) return { nextStep: 2, updates: {}, retry: "That's a command, not a name! What should I call you? \u{1F410}" };
  if (/^(onboard_|goal_|wake_|bed_|level_|checkin|food|weight|coaching|HELP|STOP|START)/i.test(raw)) return { nextStep: 2, updates: {}, retry: "What's your name first? Just your first name. \u{1F410}" };
  if (raw.split(/\s+/).length > 4) return { nextStep: 2, updates: {}, retry: "That sounds like more than a name! What should I call you? Just your first name is perfect. \u{1F410}" };
  if (/\d,\d/.test(raw)) return { nextStep: 2, updates: {}, retry: "Hold up \u2014 we'll get to the numbers! What's your name first? \u{1F410}" };
  if (/^(I |i |my |the |what |how |why |can |do |is |are |was |had |just |help)/i.test(raw)) return { nextStep: 2, updates: {}, retry: "That sounds like a sentence, not a name. What should I call you? Just your first name. \u{1F410}" };

  let name;
  const namePatterns = raw.match(/(?:my name is|i'?m|call me|it'?s|they call me)\s+(\S+)/i);
  if (namePatterns) name = namePatterns[1];
  else name = raw.split(/\s+/)[0];

  const lowered = name.toLowerCase();
  if (['i', 'my', 'me', 'the', 'a', 'yes', 'yeah', 'sure', 'ok', 'okay', 'hi', 'hey', 'hello', 'yo', 'just', 'no', 'nah', 'sup', 'lol', 'haha', 'start', 'stop', 'help', 'menu'].includes(lowered)) {
    return { nextStep: 2, updates: {}, retry: "I need your actual name \u2014 what do your friends call you? \u{1F410}" };
  }
  if (name.length < 2 || name.length > 20) return { nextStep: 2, updates: {}, retry: "That doesn't look like a name. What should I call you? \u{1F410}" };
  return { nextStep: 3, updates: { first_name: capitalize(name) } };
}

function parseHeight(input) {
  let cleaned = input.trim().toLowerCase()
    .replace(/[\u2018\u2019\u201A\u02BC\u0060\u00B4]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/\s+/g, ' ');

  const inchesMatch = cleaned.match(/(\d{2})\s*(?:inches|inch|in)\b/);
  if (inchesMatch) { const inches = parseInt(inchesMatch[1], 10); if (inches >= 48 && inches <= 84) return inches * 2.54; }
  const cmMatch = cleaned.match(/(\d{2,3})\s*(?:cm|centimeters?)/);
  if (cmMatch) { const cm = parseFloat(cmMatch[1]); if (cm >= 120 && cm <= 230) return cm; }
  const ftInMatch = cleaned.match(/(\d)\s*(?:ft\.?\s*|['\''])\s*(\d{1,2})\s*(?:in(?:ches)?|["''])?/);
  if (ftInMatch) { const feet = parseInt(ftInMatch[1], 10); const inches = parseInt(ftInMatch[2], 10); if (feet >= 4 && feet <= 7 && inches >= 0 && inches <= 11) return (feet * 12 + inches) * 2.54; }
  const ftWordMatch = cleaned.match(/(\d)\s*(?:foot|feet|ft\.?)\s*(\d{1,2})/);
  if (ftWordMatch) { const feet = parseInt(ftWordMatch[1], 10); const inches = parseInt(ftWordMatch[2], 10); if (feet >= 4 && feet <= 7 && inches >= 0 && inches <= 11) return (feet * 12 + inches) * 2.54; }
  const ftOnlyMatch = cleaned.match(/(\d)\s*(?:['\'ft]|foot|feet)\.?(?!\s*\.?\s*\d)/);
  if (ftOnlyMatch) { const feet = parseInt(ftOnlyMatch[1], 10); if (feet >= 4 && feet <= 7) return feet * 12 * 2.54; }
  const spaceMatch = cleaned.match(/^(\d)\s+(\d{1,2})$/);
  if (spaceMatch) { const feet = parseInt(spaceMatch[1], 10); const inches = parseInt(spaceMatch[2], 10); if (feet >= 4 && feet <= 7 && inches >= 0 && inches <= 11) return (feet * 12 + inches) * 2.54; }
  const shortMatch = cleaned.match(/^([4-6])(\d{2})$/);
  if (shortMatch) { const feet = parseInt(shortMatch[1], 10); const inches = parseInt(shortMatch[2], 10); if (feet >= 4 && feet <= 7 && inches >= 0 && inches <= 11) return (feet * 12 + inches) * 2.54; }
  const meterMatch = cleaned.match(/(\d\.\d{1,2})\s*(?:m|meters?)\b/);
  if (meterMatch) { const meters = parseFloat(meterMatch[1]); if (meters >= 1.2 && meters <= 2.3) return meters * 100; }
  const bareMatch = cleaned.match(/^(\d{2,3})$/);
  if (bareMatch) { const val = parseFloat(bareMatch[1]); if (val >= 120 && val <= 230) return val; if (val >= 48 && val <= 84) return val * 2.54; }
  return null;
}

function parseTime(input) {
  const cleaned = input.trim().toLowerCase().replace(/\s+/g, '');
  const match = cleaned.match(/^(\d{1,2}):?(\d{2})?\s*(am|pm)?$/);
  if (!match) return null;
  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2] || '0', 10);
  const period = match[3];
  if (hours > 23 || minutes > 59) return null;
  if (period === 'pm' && hours < 12) hours += 12;
  if (period === 'am' && hours === 12) hours = 0;
  return String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0');
}

function formatTimeDisplay(timeStr) {
  if (!timeStr) return '7 AM';
  const parts = timeStr.toString().split(':');
  let hours = parseInt(parts[0], 10);
  const minutes = parseInt(parts[1] || '0', 10);
  const period = hours >= 12 ? 'PM' : 'AM';
  if (hours === 0) hours = 12;
  else if (hours > 12) hours -= 12;
  return minutes === 0 ? hours + ' ' + period : hours + ':' + String(minutes).padStart(2, '0') + ' ' + period;
}

function addMinutes(timeStr, mins) {
  const parts = (timeStr || '07:00').split(':');
  let h = parseInt(parts[0], 10);
  let m = parseInt(parts[1] || '0', 10);
  m += mins;
  while (m >= 60) { m -= 60; h++; }
  while (m < 0) { m += 60; h--; }
  h = ((h % 24) + 24) % 24;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

function formatHeight(cm) {
  const totalInches = cm / 2.54;
  const feet = Math.floor(totalInches / 12);
  const inches = Math.round(totalInches % 12);
  return feet + "'" + inches + '"';
}

module.exports = { handle, parseTime, parseHeight, PERSISTENT_KEYBOARD, LOG_ENTRY_KEYBOARD };
