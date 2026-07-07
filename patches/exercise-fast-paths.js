// LAST MODIFIED: 2026-05-08 — Exercise NLP fast paths for orchestrator
// patches/exercise-fast-paths.js — Natural language exercise fast-paths for orchestrator.js
// Catches common exercise descriptions BEFORE the LLM classification call.
// Saves ~$0.01/msg and ~500ms latency for obvious exercise logs.
//
// === WIRING INSTRUCTIONS ===
// In orchestrator.js, find the LAST fast-path block (the one right before
// the "LLM classification" comment). Add this AFTER the last fast-path
// and BEFORE the LLM call:
//
//   // Fast-path: natural language exercise logging (see patches/exercise-fast-paths.js)
//   const exerciseFastPath = require('./patches/exercise-fast-paths');
//   const exerciseMatch = exerciseFastPath.match(message);
//   if (exerciseMatch) return exerciseMatch;
//
// That's it. The match() function handles all pattern matching and returns
// the standard { intent, confidence, extracted } object or null.

/**
 * Patterns that indicate the user is reporting exercise they DID (past tense / present perfect).
 * These are ordered most-specific to least-specific to avoid false positives.
 *
 * NOT matched: "I want to run", "should I do legs?", "planning to go to the gym"
 * These stay in coaching where they belong.
 */
const EXERCISE_PATTERNS = [
  // "ran 3 miles", "jogged 5k", "walked 2 miles", "hiked for an hour"
  /^(?:I\s+)?(?:just\s+)?(ran|jogged|walked|hiked|biked|cycled|swam)\s+(.+)/i,

  // "did legs", "did arms", "did chest", "did cardio", "did yoga", "did pilates", "did crossfit"
  /^(?:I\s+)?(?:just\s+)?did\s+(legs|arms|chest|back|shoulders|cardio|yoga|pilates|crossfit|a\s+workout|my\s+workout)/i,

  // "went to the gym", "went to gym"
  /^(?:I\s+)?(?:just\s+)?went\s+to\s+(the\s+)?gym/i,

  // "hit the gym"
  /^(?:I\s+)?(?:just\s+)?hit\s+the\s+gym/i,

  // "worked out", "worked out for 45 min"
  /^(?:I\s+)?(?:just\s+)?worked\s+out/i,

  // "lifted weights", "lifted today", "lifted for an hour"
  /^(?:I\s+)?(?:just\s+)?lifted(\s+weights?|\s+today|\s+for\s+.+)?$/i,

  // "played basketball", "played soccer", "played tennis", "played pickup", "played ultimate"
  /^(?:I\s+)?(?:just\s+)?played\s+(basketball|soccer|football|tennis|ultimate|frisbee|pickup|volleyball|racquetball|pickleball|badminton|golf|hockey|baseball|softball|rugby|lacrosse)/i,

  // "just got back from the gym", "just finished working out"
  /^(?:I\s+)?just\s+(got\s+back\s+from\s+(the\s+)?gym|finished\s+(working\s+out|my\s+workout|exercising|a\s+run|a\s+walk))/i,

  // "did 30 minutes of cardio", "did an hour of yoga"
  /^(?:I\s+)?(?:just\s+)?did\s+(\d+\s+(?:min(?:ute)?s?|hours?)\s+(?:of\s+)?(?:cardio|yoga|pilates|stretching|running|walking|cycling|swimming))/i,

  // "got my steps in", "hit my steps"
  /^(?:I\s+)?(?:just\s+)?(got|hit)\s+my\s+steps/i,

  // "10k steps today", "12000 steps"
  /^\d+k?\s*steps/i,
];

/**
 * Test a message against exercise fast-path patterns.
 * Returns a classification object if matched, null otherwise.
 *
 * @param {string} message - raw user message
 * @returns {{ intent: string, confidence: number, extracted: string } | null}
 */
function match(message) {
  const trimmed = message.trim();

  for (const pattern of EXERCISE_PATTERNS) {
    if (pattern.test(trimmed)) {
      return {
        intent: 'exercise',
        confidence: 0.90,
        extracted: trimmed,
      };
    }
  }

  return null;
}

module.exports = { match, EXERCISE_PATTERNS };
