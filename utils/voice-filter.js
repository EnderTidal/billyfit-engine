// LAST MODIFIED: 2026-05-01 — Voice message content filter
// utils/voice-filter.js — Post-processor to scrub AI-sounding language
// Two passes: regex (free, deterministic) then optional Haiku (cheap, for coaching text)

const { callSonnet } = require('../services/claude');

// === PASS 1: Regex scrub (always runs) ===

const KILL_PHRASES = [
  /Let['']s dig into this\.?\s*/gi,
  /Let['']s unpack that\.?\s*/gi,
  /Let['']s break this down\.?\s*/gi,
  /That['']s a great question\.?\s*/gi,
  /Great question[.!]?\s*/gi,
  /I appreciate you sharing[^.]*\.?\s*/gi,
  /Thank you for sharing[^.]*\.?\s*/gi,
  /I hear you\.?\s*/gi,
  /That['']s completely valid\.?\s*/gi,
  /It['']s important to\s+/gi,
  /I want you to know\s+/gi,
  /Here['']s the thing:\s*/gi,
  /Here['']s what I think:\s*/gi,
  /It['']s worth noting that\s*/gi,
  /^Absolutely!\s*/gim,
];

const WORD_SWAPS = [
  [/\bHowever,/g, 'But'],
  [/\bAdditionally,/g, 'Also'],
  [/\bFurthermore,/g, 'And'],
  [/\bI completely understand/gi, 'I get it'],
];

/**
 * Deterministic regex pass — always free, always runs
 */
function regexPass(text) {
  let out = text;

  // Kill AI filler phrases
  for (const re of KILL_PHRASES) {
    out = out.replace(re, '');
  }

  // Word swaps
  for (const [pattern, replacement] of WORD_SWAPS) {
    out = out.replace(pattern, replacement);
  }

  // Replace em dashes with context-appropriate punctuation
  // Em dash between words mid-sentence → comma
  out = out.replace(/(\w)\s*[—–]\s*(\w)/g, '$1, $2');
  // Em dash at start of a clause after punctuation → period + new sentence
  out = out.replace(/([.!?])\s*[—–]\s*/g, '$1 ');
  // Remaining em dashes → period
  out = out.replace(/\s*[—–]\s*/g, '. ');

  // Cap exclamation marks: max 1 per message
  let bangCount = 0;
  out = out.replace(/!/g, () => {
    bangCount++;
    return bangCount <= 1 ? '!' : '.';
  });

  // Break paragraphs longer than 3 sentences
  out = out.replace(/([^\n]+)/g, (paragraph) => {
    // Split on sentence boundaries (period/question/exclamation followed by space and capital)
    const sentences = paragraph.split(/(?<=[.!?])\s+(?=[A-Z])/);
    if (sentences.length <= 3) return paragraph;
    const chunks = [];
    for (let i = 0; i < sentences.length; i += 3) {
      chunks.push(sentences.slice(i, i + 3).join(' '));
    }
    return chunks.join('\n\n');
  });

  // Clean up double spaces and leading/trailing whitespace
  out = out.replace(/  +/g, ' ').trim();
  // Clean up double newlines that might stack
  out = out.replace(/\n{3,}/g, '\n\n');

  return out;
}

// === PASS 2: Haiku rewrite (only for long coaching messages) ===

const HAIKU_PROMPT = `Rewrite this coaching message to sound like a professional fitness coach who is approachable and warm but not overly casual. Think personal trainer at a good gym. Rules:
- No em dashes. Use periods or commas.
- Short sentences. Max 15 words per sentence when possible.
- No rhetorical question stacks (max 1 question, then answer it)
- Sound like a friendly coach, not a buddy. Warm and direct, not stiff or bro-ish
- Keep all specific data points (numbers, weights, dates) exactly as-is
- Use casual language: 'look', 'honestly', 'real talk', 'here\'s the deal'
- Don't say 'journey' or 'mindset' unless absolutely necessary
- Break into multiple short paragraphs, not walls of text
- Personality: direct, slightly funny, gives a shit but doesn't coddle
- NEVER use em dashes
- Keep the goat emoji at the end if present
- Do NOT add greetings or sign-offs that weren't in the original

Original message:
{message}

Rewritten:`;

/**
 * Haiku rewrite pass — only for coaching-style text > 200 chars
 */
async function haikuPass(text) {
  try {
    const prompt = HAIKU_PROMPT.replace('{message}', text);
    const rewritten = await callSonnet(
      'You rewrite messages to sound human and casual. Return ONLY the rewritten text, nothing else.',
      prompt,
      500,
      'voice-filter'
    );
    // Sanity check: if Haiku returns something way shorter or empty, keep original
    if (!rewritten || rewritten.length < text.length * 0.3) {
      console.warn('[VoiceFilter] Haiku returned suspiciously short result, keeping regex version');
      return text;
    }
    return rewritten.trim();
  } catch (err) {
    console.error('[VoiceFilter] Haiku pass failed, using regex-only result:', err.message);
    return text;
  }
}

// === INTENTS that should get the full filter treatment ===
const COACHING_INTENTS = new Set([
  'coaching',
  'check_in',
  'exercise',
  'journal',
  'sleep',
  'crisis',
  'onboarding',
]);

/**
 * Main entry point: filter a message before sending
 * @param {string} text - The response text to filter
 * @param {string} [intent] - The classified intent (used to decide if Haiku pass runs)
 * @returns {Promise<string>} - Filtered text
 */
async function filterVoice(text, intent) {
  if (!text || text.length < 20) return text;

  // Pass 1: regex (always)
  let filtered = regexPass(text);

  // Pass 2: Haiku (only for coaching content > 200 chars)
  const isCoaching = intent && COACHING_INTENTS.has(intent);
  if (isCoaching && filtered.length > 200) {
    filtered = await haikuPass(filtered);
    // Run regex again after Haiku in case it reintroduced any AI-isms
    filtered = regexPass(filtered);
  }

  return filtered;
}

module.exports = { filterVoice, regexPass };
