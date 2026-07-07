// LAST MODIFIED: 2026-05-10 — FAQ responses, common questions
// DESIGN VERSION: v2 (May 10, 2026)
// Implements: inline button menu, canned answers for 6 topics
// Missing: progressive scorecard explanation, calorie cycling FAQ, saved meals FAQ, feedback ticket FAQ
// Last reviewed: 2026-05-10
// handlers/faq.js — FAQ menu with inline buttons + knowledge base answers
// Shows inline button menu on "FAQ" / "help" / button tap, returns canned answers on callback.

const FAQ_ANSWERS = {
  faq_food: "How to log food:\n📝 Type: 500 cal 30g protein\n🔢 Shorthand: 500,30 (calories,protein)\n📸 Photo: snap your meal or nutrition label\n📱 Screenshot: send your MyFitnessPal or app totals\n💬 Describe it: \"I ate 2 eggs and toast\"\n\nBilly reads photos, numbers, and descriptions. No guessing. 🐐",
  faq_fix: "Made a mistake? Here's how to fix it:\n\n\u2022 Weight: just log again \u2014 Billy overwrites today's entry\n\u2022 Food: type /undo to remove your last food entry\n\u2022 Sleep: log again to overwrite\n\u2022 Wrong calories? Tap '\u26A0\uFE0F That doesn't look right' on the confirmation\n\nOr type 'fix my [weight/food/sleep]' and tell me the right number. \u{1F410}",
  faq_base6: "The Base 6 is Billy's system:\n\n\u{1F634} Sleep \u2014 the foundation\n\u{1F37D}\uFE0F Food \u2014 fuel, not punishment\n\u{1F3CB}\uFE0F Exercise \u2014 movement, not punishment\n\u270D\uFE0F Journal \u2014 process your day\n\u{1F64F} Religious Meditation \u2014 spiritual practice (prayer, scripture, devotional)\n\u{1F9D8} Mindfulness \u2014 2 minutes of breathing\n\nTouch all six daily, even badly. Systems > goals. \u{1F410}",
  faq_scoring: "Your Life Score (0-100) weights the six pillars:\n\u2022 Sleep: 25%\n\u2022 Food: 20%\n\u2022 Exercise: 15%\n\u2022 Journal: 15%\n\u2022 Religious Meditation: 13%\n\u2022 Meditation: 12%\n\nEach scored 0-2. Not logged = neutral (0.5). The cascade matters \u2014 sleep at the top tips everything. \u{1F410}",
  faq_progress: "See your progress:\n\n\u{1F4CA} Tap 'Today's Numbers' for daily status\n\u{1F4F1} Tap 'Dashboard' for your web dashboard\n\u{1F4DA} Tap 'Lessons' to review past lessons\n\nYour weekly scorecard arrives every Sunday. \u{1F410}",
  faq_settings: "To change your settings:\n\n\u{1F4F1} Open your dashboard: billyfitcoach.com\n\nFrom there you can update wake time, bed time, calorie targets, and more.\n\nOr just tell Billy: 'change my calorie target to 2000' \u{1F410}",
};

const FAQ_MENU_KEYBOARD = [
  [{ text: "How do I log food?", callback_data: "faq_food" }],
  [{ text: "How do I fix a mistake?", callback_data: "faq_fix" }],
  [{ text: "What's the Base 6?", callback_data: "faq_base6" }],
  [{ text: "How does scoring work?", callback_data: "faq_scoring" }],
  [{ text: "How do I see my progress?", callback_data: "faq_progress" }],
  [{ text: "How do I change my settings?", callback_data: "faq_settings" }],
];

// Legacy pattern-match responses (for NLP fallthrough from orchestrator faq intent)
const LEGACY_RESPONSES = {
  different: "Most apps track ONE thing. BillyFit tracks 6 \u2014 Sleep, Food, Exercise, Journal, Religious Meditation, Meditation. They're all connected. Bad sleep \u2192 bad food \u2192 skipped workout. I coach the cascade, not just the symptom. That's the Base 6. \u{1F410}",
  telegram: "Zero friction. No app store, no download, no account. You text me, I text back. Your dashboard lives at billyfitcoach.com for the visual stuff. \u{1F410}",
  who_built: "Built by a NASM-certified trainer and nutrition coach who lost 23 lbs on the same system I coach you on. I'm his methodology in goat form. \u{1F410}",
  data: "Your data is encrypted, never sold, and yours to export or delete anytime. No hostages. \u{1F410}",
  base6: "Six daily pillars: Sleep, Food, Exercise, Journal, Religious Meditation, Meditation. Score each 0-2. Perfect day = 12. The magic is the cascade \u2014 they feed each other. \u{1F410}",
  cost: "Beta is free \u2014 you're helping build this. When we launch publicly, pricing will be simple and fair. No hidden upsells. \u{1F410}",
  medical: "I'm a coaching goat, not a doctor. For medical questions, injuries, or mental health crises, I'll always point you to real professionals. I know my lane. \u{1F410}",
  apps: "I'm a meta-layer \u2014 I don't replace your apps, I track whether you USE them. StrongLifts, MyFitnessPal, Headspace \u2014 keep using what works. I monitor the whole picture. \u{1F410}",
};

const LEGACY_PATTERNS = [
  { regex: /different|unique|special|better|compare|vs|versus|other app/i, key: "different" },
  { regex: /telegram|why not app|download|headless/i, key: "telegram" },
  { regex: /who built|who made|who created|behind this/i, key: "who_built" },
  { regex: /data|privacy|safe|secure|sell/i, key: "data" },
  { regex: /base.?6|six pillar|what.*track/i, key: "base6" },
  { regex: /cost|price|how much|free|pay/i, key: "cost" },
  { regex: /doctor|medical|injur|diagnos/i, key: "medical" },
  { regex: /other app|myfitnesspal|noom|fitbit|strava|cal ai/i, key: "apps" },
];

/**
 * Handle FAQ intent
 * @param {{ message: string, extracted: string }} input
 * @param {object} user
 * @param {object} db
 * @returns {{ response: string|null, dbAction: string|null, keyboard?: Array }}
 */
async function handle(input, user, db) {
  const msg = (input.extracted || input.message || "").trim();

  // 1. Direct FAQ callback button tap (faq_food, faq_fix, etc.)
  if (FAQ_ANSWERS[msg]) {
    return { response: FAQ_ANSWERS[msg], dbAction: null };
  }

  // 2. FAQ menu trigger — button tap or text command
  if (msg === "faq_menu" || msg === "HELP" || /^(faq|help|\u2753)$/i.test(msg)) {
    return {
      response: "\u2753 Frequently Asked Questions",
      keyboard: FAQ_MENU_KEYBOARD,
      dbAction: null,
    };
  }

  // 3. Legacy pattern matching (NLP-routed faq intent from orchestrator)
  for (const { regex, key } of LEGACY_PATTERNS) {
    if (regex.test(input.message)) {
      return { response: LEGACY_RESPONSES[key], dbAction: null };
    }
  }

  // No match — return null so server.js falls through to coaching
  return { response: null, dbAction: null };
}

module.exports = { handle };
