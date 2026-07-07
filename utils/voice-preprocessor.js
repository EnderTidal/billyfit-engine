// LAST MODIFIED: 2026-05-01 — Voice message preprocessing
// utils/voice-preprocessor.js — Pre-processes voice transcripts before orchestrator
// Detects food logs in rambling voice messages and extracts structured items
// Uses Opus for high-quality extraction

const { callSonnet } = require('../services/claude');

const FOOD_EXTRACT_SYSTEM = `You are a food logging assistant. You receive voice transcripts from people logging what they ate. Your job is to determine if the transcript is about food logging, and if so, extract each distinct food item.

Rules:
- If the person is listing foods they ate/are eating/plan to eat, set is_food_log to true
- If the person is asking a question, making conversation, discussing coaching, or anything NOT about logging specific foods they consumed, set is_food_log to false
- Extract each food item separately — "coffee with creamer and a banana" = 2 items
- Include quantity info when mentioned, leave null when not specified
- For calories/protein: estimate if you can based on common knowledge, otherwise leave null
- Keep food names natural and descriptive (not overly simplified)
- Voice transcripts are messy — handle filler words, repetition, corrections gracefully
- If someone says "actually no, not that" or corrects themselves, use the correction

Return ONLY valid JSON, no markdown fences.`;

const FOOD_EXTRACT_PROMPT = `This is a voice transcript from someone using a fitness coaching app. Determine if they are logging food, and if so, extract each food item.

Return JSON:
{
  "is_food_log": true/false,
  "items": [
    {"name": "coffee with almond creamer", "quantity": "1 cup + 2 tbsp creamer", "calories": 50, "protein": 1},
    {"name": "banana", "quantity": "1 medium", "calories": 105, "protein": 1}
  ],
  "raw_transcript": "the original transcript"
}

If NOT about food, return: {"is_food_log": false, "items": [], "raw_transcript": "the original transcript"}

Transcript:
`;

/**
 * Pre-process a voice transcript to detect and extract food items
 * @param {string} transcript - The raw STT transcript
 * @returns {Promise<{is_food_log: boolean, items: Array, raw_transcript: string}|null>}
 *   Returns parsed result if voice message, null if processing fails
 */
async function preprocessVoiceTranscript(transcript) {
  if (!transcript || transcript.length < 5) return null;

  try {
    const raw = await callSonnet(FOOD_EXTRACT_SYSTEM, FOOD_EXTRACT_PROMPT + transcript, 800, 'voice-preprocessor');
    const cleaned = raw.trim().replace(/```json\n?/g, '').replace(/```/g, '').trim();

    let result;
    try {
      result = JSON.parse(cleaned);
    } catch (parseErr) {
      // Try regex extraction
      const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        result = JSON.parse(jsonMatch[0]);
      } else {
        console.error('[VoicePreprocessor] Failed to parse Opus response:', cleaned.substring(0, 200));
        return null;
      }
    }

    // Validate structure
    if (typeof result.is_food_log !== 'boolean') {
      console.warn('[VoicePreprocessor] Invalid response structure, missing is_food_log');
      return null;
    }

    result.raw_transcript = transcript;

    if (result.is_food_log && Array.isArray(result.items)) {
      console.log(`[VoicePreprocessor] Detected food log with ${result.items.length} items`);
    } else if (!result.is_food_log) {
      console.log('[VoicePreprocessor] Not a food log, passing through to orchestrator');
    }

    return result;
  } catch (err) {
    console.error('[VoicePreprocessor] Failed:', err.message);
    return null;
  }
}

module.exports = { preprocessVoiceTranscript };
