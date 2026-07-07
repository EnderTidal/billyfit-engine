// LAST MODIFIED: 2026-05-15 — Added PJ score + PJ reason fast-paths
// orchestrator.js — LLM-First Intent Classifier
// Routes incoming messages to the correct handler based on Claude Haiku classification
// Refactored: regex fast-paths ONLY for unambiguous inputs (buttons, callbacks, commands)
// ALL natural language goes to LLM classifier
const { callSonnet } = require('./services/claude');

const CLASSIFIER_SYSTEM = `You are an intent classifier for a fitness coaching bot. Given the user's message, classify into ONE category. Return ONLY the JSON object.

Categories:
- food_log: When the message describes specific food the user ate or is eating. This includes:
  - Explicit numbers: "500 cal 30g protein", "ate 800 calories"
  - Natural language with specific foods: "I just ate 398 grams of apple", "had 2 eggs and toast for breakfast", "ate a chicken breast with rice"
  - NOT vague mentions like "I had a good lunch" or "thinking about dinner" or "I need to eat better".
  - Lists of multiple foods or meals: "coffee, banana, goldfish, protein shake" = food_log
  - Messages starting with "This is everything I ate" or "Here is what I had" = food_log
  - Messages with bullet points or numbered lists of foods = food_log
  - The key test: did the user name a SPECIFIC FOOD they consumed? If yes = food_log. If no = coaching.
  - IMPORTANT: When in doubt between food_log and coaching for a message that mentions specific foods, ALWAYS choose food_log.
- check_in: ONLY when user sends Base 6 numeric scores ("2,1,1,1,1,0") or explicitly says "check-in" or "here are my scores". NOT feelings or status updates.
- weight: ONLY when the message is a bare number 100-500 with no other context, OR explicitly says "I weigh X" or "weight: X". NOT when someone mentions weight casually.
- journal: User is explicitly writing a journal/diary entry or says "journal entry:" or taps the Journal button.
- coaching: DEFAULT CATEGORY. Use this for: greetings, questions, conversations, feelings, status updates, struggles, celebrations, asking for advice, talking about their day, expressing emotions, or ANYTHING that doesn't clearly match another category. When in doubt, choose coaching.
- feedback: User is explicitly giving product feedback, reporting a bug, or requesting a feature. Must mention the product/app/Billy specifically.
- command: User sends a keyword: STOP, HELP, STATUS, SCORECARD, MENU, OVERRIDE, RESET, or any /command. Also "SET <number> cal <number>g protein" format (legacy command syntax).
- onboarding: Only when user state = onboarding.
- fix: User wants to undo, fix, or correct a logged entry (food, weight, sleep). Keywords: undo, fix, correct, mistake, wrong.
- faq: User asks about how the product works, pricing, data privacy. Must be a question ABOUT the product.
- habit_track: User wants to track, slip on, or check negative habit streaks. Keywords: "track [habit]", "slipped on [habit]", "how are my streaks", "clean streak", "broke my streak", "I chewed my nails", "habit status". NOT general coaching about habits/routines.
- settings_change: User wants to change a specific FLAT setting or target WITH a specific value. No day/weekend/weekday distinction. Examples:
  - "Set my calories to 2200" = settings_change (field: daily_calories, value: 2200)
  - "Change protein to 180g" = settings_change (field: protein_target, value: 180)
  - "Set my coaching checkin to 0515" = settings_change (field: wake_time, value: "05:15")
  - "Set my step goal to 10000" = settings_change (field: step_goal, value: 10000)
  - "I think my protein is too low" = coaching (no specific value)
  - Must include BOTH a field keyword AND a number/value.
- calorie_cycling: User wants to set DIFFERENT calorie OR PROTEIN targets for different days, or manage a calorie/protein schedule. Examples:
  - "set weekday calories to 1800 and weekend to 2200" = calorie_cycling
  - "set my weekend calorie goal to 2000" = calorie_cycling
  - "show my calorie schedule" = calorie_cycling (action: show)
  - "clear my calorie schedule" = calorie_cycling (action: clear)
  - "set weekend protein to 180g" = calorie_cycling
  - "set weekday protein to 160g and weekend to 200g" = calorie_cycling
  - "set my weekday protein goal to 150g" = calorie_cycling
  - Any per-day or weekday/weekend PROTEIN target change = calorie_cycling
  - "set Monday calories to 1600" = calorie_cycling (day-specific)
  - KEY DISTINCTION: If the user mentions "weekend", "weekday", a specific day name, or "calorie schedule" then it is calorie_cycling. If they just say "set my calories to X" with no day distinction then it is settings_change.
- nudge_manage: User wants to create, list, edit, or delete custom nudges or reminders. Keywords: "set a nudge", "add a nudge", "remind me to X at Y", "show my nudges", "list nudges", "edit nudge", "delete nudge", "remove nudge", "my reminders". NOT when user is talking about the built-in meal or workout nudge timing settings.
- workout_setup: User wants to CREATE, SET UP, or DESCRIBE their workout template. Keywords: "set my workout", "my workout is", "workout plan", "set up flow", "create template", "my lifts are", "I do [exercise list]". Must include at least one exercise name or rep scheme. NOT asking about exercise in general, NOT logging a completed workout, NOT asking for recommendations. This is specifically about DEFINING a workout template for future use.
- workout_setup_update: User wants to UPDATE a specific exercise weight, sets, or reps in an existing template. Keywords: "update squat to", "change bench to", "bump deadlift to", "raise my squat". Must reference a specific exercise AND a new value.
- workout_setup_list: User wants to SEE or LIST their saved workout templates. Keywords: "show my workouts", "list my templates", "my workout templates", "what are my workouts".
- crisis: ONLY active self-harm intent or suicidal ideation. NOT body image frustration, sadness, or stress.

CRITICAL RULES:
- "How do I [anything]?" or "What is [anything]?" = faq or coaching. NEVER food_log.
- "I slept 7.5 hours" = coaching (NOT food, NOT weight, NOT check_in)
- "Today the goal is to log calories" = coaching (NOT food_log)
- "I feel terrible" = coaching (NOT crisis)
- "Hi" / "Hey" / "What's up" = coaching
- Any sentence or conversational message = coaching unless it CLEARLY matches another category
- Bare numbers with no context: if 100-500 = weight, otherwise = coaching
- Numbers with "cal" or "protein" = food_log
- "should I take creatine?" = coaching
- "I ate chicken and rice" = food_log
- When in doubt: coaching

For settings_change, return structured extracted data like:
{"field": "daily_calories", "value": 2200}
{"field": "wake_time", "value": "05:15"}
{"field": "protein_target", "value": 180}

For calorie_cycling, return structured extracted data like:
{"action": "set", "weekday_calories": 1800, "weekend_calories": 2200}
{"action": "set", "weekday_calories": 1800, "weekend_calories": 2200, "weekday_protein": 150, "weekend_protein": 200}
{"action": "set", "day_specific": "weekend", "calories": 2400, "protein": 200}
{"action": "set", "day_specific": "monday", "calories": 1600, "protein": 150}
{"action": "set", "day_specific": "weekend", "value": 2000}
{"action": "show"}
{"action": "clear"}
IMPORTANT: When the user provides BOTH calories and protein (e.g. "2400/200", "2400 cal 200g protein"), ALWAYS extract BOTH values. The slash format "X/Y" means calories/protein.

Fields for settings_change: daily_calories, protein_target, step_goal, goal_weight, bedtime, wake_time, exercise_days, exercise_type, exercise_coaching_mode, breakfast_nudge_time, lunch_nudge_time, dinner_nudge_time, nudge_enabled, email, week_start_day, weekly_scorecard_day, weekly_scorecard_time.

Return: {"intent": "<category>", "confidence": 0.0-1.0, "extracted": <structured data or string>}`;

/**
 * Classify the intent of an incoming message
 * @param {string} message - The user's message text
 * @param {string} userState - Current user state (onboarding_step_N, active, paused)
 * @param {string} lastIntent - The intent of the previous message
 * @param {string} timeOfDay - morning | afternoon | evening | night
 * @returns {Promise<{intent: string, confidence: number, extracted: string}>}
 */
async function classifyIntent(message, userState, lastIntent, timeOfDay, userId) {
  // ===================================================================
  // FAST-PATH TIER 1: Button callbacks (deterministic, not NLP)
  // ===================================================================

  const buttonMap = {
    '\u{1F4DD} Log Entry': { intent: 'keyboard_swap', confidence: 1.0, extracted: 'log_entry_menu' },
    '\u2190 Back': { intent: 'keyboard_swap', confidence: 1.0, extracted: 'main_menu' },
    '\u{1F4F7} Progress Photo': { intent: 'progress_photo', confidence: 1.0, extracted: 'progress_photo_prompt' },
    '\u{1F4F8} Log Food': { intent: 'food_log', confidence: 1.0, extracted: 'food_prompt' },
    '\u2696\uFE0F Log Weight': { intent: 'weight', confidence: 1.0, extracted: 'weight_prompt' },
    '\u{1F634} Log Sleep': { intent: 'sleep', confidence: 1.0, extracted: 'sleep_prompt' },
    '\u{1F3CB}\uFE0F Exercise': { intent: 'exercise', confidence: 1.0, extracted: 'exercise_prompt' },
    '\u{1F463} Steps': { intent: 'steps', confidence: 1.0, extracted: 'steps_prompt' },
    '\u270D\uFE0F Journal': { intent: 'journal', confidence: 1.0, extracted: 'journal_prompt' },
    '\u{1F64F} Religious Meditation': { intent: 'mindfulness', confidence: 1.0, extracted: 'qt_prompt' },
    '\u{1F9D8} Mindfulness': { intent: 'mindfulness', confidence: 1.0, extracted: 'med_prompt' },
    "\u{1F4CA} Today's Numbers": { intent: 'command', confidence: 1.0, extracted: 'STATUS' },
    '\u{1F4F1} Dashboard': { intent: 'command', confidence: 1.0, extracted: 'DASHBOARD' },
    '\u2753 FAQ': { intent: 'faq', confidence: 1.0, extracted: 'faq_menu' },
    '\u{1F4AC} Feedback': { intent: 'feedback', confidence: 1.0, extracted: 'feedback_prompt' },
    '\u{1F3AF} Coach Me': { intent: 'coaching', confidence: 1.0, extracted: 'coach_session_start' },
    '\u{1F4DA} Lessons': { intent: 'lessons', confidence: 1.0, extracted: 'lessons_menu' },
  };
  if (buttonMap[message]) return buttonMap[message];

  // ===================================================================
  // FAST-PATH TIER 2: Inline button callbacks (prefix matching)
  // ===================================================================

  if (/^b6_/.test(message)) return { intent: 'check_in', confidence: 1.0, extracted: message };
  // Favorites callbacks and commands
  if (/^food_fav_/.test(message)) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^fav_name_default_/.test(message)) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^save_meal_/.test(message)) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^saved_pick_/.test(message)) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^(my )?favou?rites?$/i.test(message.trim())) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^(show |list )?favs?$/i.test(message.trim())) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^rename\s+(?:favou?rites?|favs?)\s+\d/i.test(message.trim())) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^(delete|remove)\s+(?:favou?rites?|favs?)\s+\d/i.test(message.trim())) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^food_addmore_/.test(message)) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^food_yes_/.test(message)) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^food_ok_/.test(message)) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^food_no_/.test(message)) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^food_wrong_/.test(message)) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^food_edit_/.test(message)) return { intent: 'food_log', confidence: 1.0, extracted: message };
  if (/^food_editentry_/.test(message)) return { intent: 'food_log_view', confidence: 1.0, extracted: message };
  if (/^food_deleteentry_/.test(message)) return { intent: 'food_log_view', confidence: 1.0, extracted: message };
  if (/^barcode_qty_/.test(message)) return { intent: 'food_log', confidence: 1.0, extracted: message };
  // badge_share_ route REMOVED — share button killed May 17
  if (/^habit_slip_/.test(message)) return { intent: 'habit_track', confidence: 1.0, extracted: message };
  if (/^coach_topic_/.test(message)) return { intent: 'coaching', confidence: 1.0, extracted: message };
  if (/^workout_/.test(message)) return { intent: 'exercise', confidence: 1.0, extracted: message };
  if (/^onboard_/.test(message)) return { intent: 'onboarding', confidence: 1.0, extracted: message };
  if (/^curriculum_ack_/.test(message)) return { intent: 'command', confidence: 1.0, extracted: message };
  if (/^curriculum_remind_/.test(message)) return { intent: 'command', confidence: 1.0, extracted: message };
  if (/^curriculum_action_/.test(message)) return { intent: 'command', confidence: 1.0, extracted: message };
  if (/^dailyquiz_/.test(message)) return { intent: 'quiz', confidence: 1.0, extracted: message };
  if (/^quiz_/.test(message)) return { intent: 'quiz', confidence: 1.0, extracted: message };
  if (/^lesson_week_\d+$/.test(message)) return { intent: 'lessons', confidence: 1.0, extracted: message };
  if (/^lesson_day_\d+_\d+$/.test(message)) return { intent: 'lessons', confidence: 1.0, extracted: message };
  if (/^feedback_cat_/.test(message)) return { intent: 'feedback', confidence: 1.0, extracted: message };
  if (/^faq_/.test(message)) return { intent: 'faq', confidence: 1.0, extracted: message };
  if (/^exercise_plan_/.test(message) || /^exercise_days_/.test(message)) return { intent: 'exercise', confidence: 1.0, extracted: message };
  // PJ Score callbacks
  if (/^pj_score_/.test(message)) return { intent: "pj_score", confidence: 1.0, extracted: message };
  if (message === "pj_reason_add" || message === "pj_reason_skip") return { intent: "pj_reason", confidence: 1.0, extracted: message };
  if (/^nudge_workout_plan_/.test(message)) return { intent: "nudge_workout_plan", confidence: 1.0, extracted: message };
  if (message === 'nudge_log_sleep') return { intent: 'sleep', confidence: 1.0, extracted: 'sleep_prompt' };
  if (message === 'nudge_log_weight') return { intent: 'weight', confidence: 1.0, extracted: 'weight_prompt' };
  if (/^nudge_workout_skip/.test(message)) return { intent: "exercise", confidence: 1.0, extracted: "exercise_no" };
  if (/^settings_confirm_/.test(message)) return { intent: 'settings_change', confidence: 1.0, extracted: message };

  // Exact-match callbacks
// Evening wrap callbacks
  if (message === 'checkin') return { intent: 'command', confidence: 1.0, extracted: 'STATUS' };
  if (message === 'skip') return { intent: 'command', confidence: 1.0, extracted: 'SKIP_CHECKIN' };
  if (message === 'badges' || message === 'achievements') return { intent: 'command', confidence: 1.0, extracted: 'BADGES' };
  if (message === 'habit_add' || message === 'habit_status' || message === 'habit_streaks') return { intent: 'habit_track', confidence: 1.0, extracted: message };
  if (message === 'reset_yes' || message === 'reset_no') return { intent: 'command', confidence: 1.0, extracted: message };
  if (message === 'lessons_menu_back') return { intent: 'lessons', confidence: 1.0, extracted: message };
  if (message === 'exercise_yes' || message === 'exercise_no') return { intent: 'exercise', confidence: 1.0, extracted: message };
  if (message === 'gate_morning_yes' || message === 'gate_evening_yes') return { intent: 'gate', confidence: 1.0, extracted: message };
  if (message === 'coach_helpful' || message === 'coach_not_helpful' || message === 'coach_feedback') return { intent: 'coaching', confidence: 1.0, extracted: message };

  // ===================================================================
  // FAST-PATH TIER 3: Unambiguous numeric formats (not NLP)
  // ===================================================================

  // Cal,protein format (e.g., "500,30" or "2200,180")
  const calProtMatch = message.match(/^(\d{1,4}(?:\.\d{1,2})?)\s*[,\/\s]\s*(\d{1,3}(?:\.\d{1,2})?)$/);
  if (calProtMatch) {
    const cal = parseFloat(calProtMatch[1]);
    const prot = parseFloat(calProtMatch[2]);
    if (cal >= 0 && cal <= 5000 && prot >= 0 && prot <= 500) {
      return { intent: 'food_log', confidence: 0.95, extracted: cal + ' cal ' + prot + 'g protein' };
    }
  }

  // Bare weight number: 100-500, with optional "lbs"
  const weightMatch = message.trim().match(/^(\d{2,3}\.?\d{0,1})\s*(?:lbs?\.?)?$/i);
  if (weightMatch && parseFloat(weightMatch[1]) >= 100 && parseFloat(weightMatch[1]) <= 500) {
    return { intent: 'weight', confidence: 1.0, extracted: message.trim() };
  }

  // /undo command
  const upperMsg = message.toUpperCase().trim();
  if (upperMsg === '/UNDO' || upperMsg === 'UNDO') {
    return { intent: 'fix', confidence: 1.0, extracted: message };
  }

  // Single letter A-D = quiz answer
  if (/^[A-Da-d]\.?$/.test(message.trim())) {
    return { intent: 'quiz', confidence: 0.95, extracted: message.trim().toUpperCase().charAt(0) };
  }

  // ===================================================================
// FAST-PATH: Ticket admin commands (admin only)  if (/^tickets?$|^open tickets$|^resolve BF-|^ticket BF-/i.test(message.trim())) {    return { intent: "feedback", confidence: 1.0, extracted: message.trim() };  }
  // FAST-PATH TIER 4: Bare keyword commands
  // ===================================================================

  const COMMAND_KEYWORDS = ['STOP', 'HELP', 'STATUS', 'SCORECARD', 'MENU', 'OVERRIDE', '/OVERRIDE', '/HELP', '/STUCK', '/RESET', 'RESET'];
  if (COMMAND_KEYWORDS.includes(upperMsg)) {
    if (upperMsg === '/RESET' || upperMsg === 'RESET') return { intent: 'command', confidence: 1.0, extracted: 'RESET' };
    if (upperMsg === '/OVERRIDE' || upperMsg === 'OVERRIDE' || upperMsg === '/STUCK') return { intent: 'command', confidence: 1.0, extracted: 'OVERRIDE' };
    if (upperMsg === '/HELP') return { intent: 'command', confidence: 1.0, extracted: 'HELP' };
    return { intent: 'command', confidence: 1.0, extracted: upperMsg };
  }

// Show settings fast-path
  if (/^(my )?settings$|^what can I (change|customize)$/i.test(message.trim())) {
    return { intent: "show_settings", confidence: 1.0, extracted: "show_settings" };
  }

  // Legacy SET command: "SET 2200 cal 180g protein" (bare numeric format only — backwards compat)
  if (/^SET\s+\d+\s*(?:cal|kcal)\s+\d+\s*g?\s*(?:protein|prot)$/i.test(message.trim())) {
    return { intent: 'command', confidence: 1.0, extracted: message.trim() };
  }

  // /start -> onboarding
  if (message.trim().toLowerCase() === '/start') {
    return { intent: 'onboarding', confidence: 1.0, extracted: message };
  }

  // Dev test commands
  if (upperMsg === 'TEST_CURRICULUM' || upperMsg === 'TEST_CHECKIN') {
    return { intent: 'command', confidence: 1.0, extracted: upperMsg };
  }

  // ===================================================================
  // FAST-PATH TIER 5: Stateful routing (pending handler / onboarding)
  // ===================================================================

  // If a handler set pending_handler, route back to it
  if (userState && userState.startsWith('pending:')) {
    const handler = userState.split(':')[1];
    const pendingMap = {
      'food': 'food_log',
      'weight': 'weight',
      'sleep': 'sleep',
      'exercise': 'exercise',
      'exercise_steps': 'exercise',
      'exercise_plan_type': 'exercise',
      'exercise_plan_days': 'exercise',
      'workout_session': 'exercise',
      'workout_freeform': 'exercise',
      'workout_describe': 'exercise',
      'workout_rec_goal': 'exercise',
      'workout_rec_exp': 'exercise',
      'workout_rec_equip': 'exercise',
      'workout_rec_days': 'exercise',
      'workout_rec_confirm': 'exercise',
      'journal': 'journal',
      'feedback': 'feedback',
      'steps': 'steps',
      'tdee_custom_cal': 'onboarding',
      'tdee_custom_protein': 'onboarding',
      'quiz': 'quiz',
      'fix_weight': 'fix',
      'fix_sleep': 'fix',
      'coach_session': 'coaching',
      'settings_confirm': 'settings_change',
      'food_confirm': 'food_log',
      'food_session': 'food_log',
      'food_session_adding': 'food_log',
      'food_edit_item': 'food_log',
      'food_editentry': 'food_log_view',
      'barcode_qty': 'food_log',
      'barcode_qty_custom': 'food_log',
      'food_fav_name': 'food_log',
      'progress_photo': 'progress_photo',
      'waitlist_email': 'onboarding',
      'waitlist_consent': 'onboarding',
      'nudge_create': 'nudge_manage',
      'nudge_edit': 'nudge_manage',
      'workout_setup_conflict': 'workout_setup',
      'workout_setup_name': 'workout_setup',
      'pj_reason': 'pj_reason',
    };
    const intent = pendingMap[handler] || handler;
    return { intent: intent, confidence: 1.0, extracted: message };
  }

  // If user is in onboarding, force onboarding intent
  if (userState && userState.startsWith('onboarding')) {
    return { intent: 'onboarding', confidence: 1.0, extracted: message };
  }

  // ===================================================================
  // FAST-PATH TIER 5.5: Saved meal name match (before LLM classifier)
  // ===================================================================
  // If message is short enough to be a meal reference, check user_meals.
  // This prevents the LLM from misclassifying "the standard" as coaching.
  if (message.length < 100 && userId) {
    const savedMealResult = await matchSavedMealFastPath(message, userId);
    if (savedMealResult) {
      return savedMealResult;
    }
  }

  // ===================================================================
  // FAST-PATH TIER 6: Exercise fast-paths (reliable for natural language)
  // ===================================================================

  // Exercise yes/no natural language
  if (/^exercise\s+(yes|no|done|did it|skipped)$/i.test(message.trim())) {
    return { intent: 'exercise', confidence: 0.95, extracted: /yes|done|did it/i.test(message) ? 'exercise_yes' : 'exercise_no' };
  }

  // Natural language exercise logging (ran 3 miles, walked 5k, etc.)
  const exerciseFastPath = require('./patches/exercise-fast-paths');
  const exerciseMatch = exerciseFastPath.match(message);
  if (exerciseMatch) return exerciseMatch;

  // Food log viewer fast-path
  if (/^(what did I eat|show.*food|food.*log|my food|food today|what I ate|what have I eaten|today.?s food)/i.test(message.trim()))
    return { intent: 'food_log_view', confidence: 1.0, extracted: 'food_log_view' };

  // Workout setup fast-paths
  if (/^(?:set|create|make)\s+(?:my\s+)?(?:workout|template|flow)/i.test(message.trim())) {
    return { intent: "workout_setup", confidence: 1.0, extracted: message };
  }
  if (/^(?:show|list|view|my)\s+(?:my\s+)?(?:workout|template|flow)\s*(?:template)?s?$/i.test(message.trim())) {
    return { intent: "workout_setup", confidence: 1.0, extracted: "workout_setup_list" };
  }
  if (/^(?:update|change|bump|raise|lower)\s+(?:my\s+)?(?:squat|bench|deadlift|ohp|press|row|curl|dl)/i.test(message.trim())) {
    return { intent: "workout_setup", confidence: 1.0, extracted: message };
  }
  if (/^(?:delete|remove)\s+(?:workout|template)/i.test(message.trim())) {
    return { intent: "workout_setup", confidence: 1.0, extracted: message };
  }
  // Nudge CRUD fast-paths
  if (/^(show|list|my)\s*(custom\s*)?(nudge|reminder)s?$/i.test(message.trim())) {
    return { intent: "nudge_manage", confidence: 1.0, extracted: "nudge_list" };
  }
  if (/^(delete|remove|cancel)\s+(nudge|reminder)\s*#?\d+/i.test(message.trim())) {
    return { intent: "nudge_manage", confidence: 1.0, extracted: message.trim() };
  }
  if (/^edit\s+(nudge|reminder)\s*#?\d+/i.test(message.trim())) {
    return { intent: "nudge_manage", confidence: 1.0, extracted: message.trim() };
  }
  // ===================================================================
  // LLM CLASSIFIER — all natural language routes here
  // ===================================================================

  const userPrompt = JSON.stringify({
    message,
    user_state: userState || 'active',
    last_intent: lastIntent || 'none',
    time_of_day: timeOfDay || getTimeOfDay(),
  });

  try {
    const raw = await callSonnet(CLASSIFIER_SYSTEM, userPrompt, 200, 'orchestrator');
    // Strip markdown fences and extra whitespace
    let cleaned = raw.trim().replace(/```(?:json)?\n?/g, '').replace(/```/g, '').trim();

    // Robust JSON extraction: try direct parse, then regex fallback
    let result;
    try {
      result = JSON.parse(cleaned);
    } catch (firstErr) {
      const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          result = JSON.parse(jsonMatch[0]);
          console.log('[Orchestrator] Extracted JSON via regex fallback');
        } catch (secondErr) {
          let fixed = jsonMatch[0].replace(/,\s*}/g, '}').replace(/,\s*]/g, ']');
          result = JSON.parse(fixed);
          console.log('[Orchestrator] Extracted JSON via fix-up fallback');
        }
      } else {
        throw new Error('No JSON object found in LLM response');
      }
    }

    // Apply confidence threshold — if low confidence, default to coaching
    if (result.confidence < 0.7) {
      result.intent = 'coaching';
    }

    // Normalize extracted: only settings_change and calorie_cycling want objects
    const STRUCTURED_INTENTS = ['settings_change', 'calorie_cycling'];
    const finalIntent = result.intent || 'coaching';
    let finalExtracted = result.extracted || message;
    if (typeof finalExtracted === 'object' && !STRUCTURED_INTENTS.includes(finalIntent)) {
      finalExtracted = message;
    }

    return {
      intent: finalIntent,
      confidence: result.confidence || 0.5,
      extracted: finalExtracted,
    };
  } catch (err) {
    console.error('[Orchestrator] Classification failed:', err.message);
    // Fallback: let Sonnet handle it as coaching
    return { intent: 'coaching', confidence: 0.3, extracted: message };
  }
}

/**
 * Get time of day bucket
 */
function getTimeOfDay() {
  const now = new Date();
  const hours = parseInt(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hour12: false }));
  if (hours >= 5 && hours < 12) return 'morning';
  if (hours >= 12 && hours < 17) return 'afternoon';
  if (hours >= 17 && hours < 21) return 'evening';
  return 'night';
}


/**
 * Fast-path: check if message matches a saved meal name for this user.
 * Runs a quick DB query - only called for short messages (< 100 chars).
 * Returns classification object or null.
 */
async function matchSavedMealFastPath(message, userId) {
  if (!userId) return null;
  const db = require("./services/db");
  const lower = message.toLowerCase().trim();
  // Strip common prefixes: "ate", "had", "i ate", "i had", "just had", "log", "add"
  const stripped = lower.replace(/^(i\s+)?(ate|had|just\s+had|log|add)\s+(my\s+)?/i, "").trim();
  if (!stripped || stripped.length < 2) return null;
  try {
    const meals = await db.query("SELECT meal_name FROM user_meals WHERE user_id = $1", [userId]);
    if (!meals || !meals.rows || meals.rows.length === 0) return null;
    for (const m of meals.rows) {
      const mealLower = m.meal_name.toLowerCase();
      // Exact match on stripped text, or stripped text contains the meal name at word boundary
      if (stripped === mealLower || stripped.includes(mealLower) || mealLower.includes(stripped)) {
        return { intent: "food_log", confidence: 1.0, extracted: message };
      }
    }
  } catch (err) {
    console.error("[Orchestrator] Saved meal fast-path error:", err.message);
  }
  return null;
}

module.exports = { classifyIntent, getTimeOfDay };
