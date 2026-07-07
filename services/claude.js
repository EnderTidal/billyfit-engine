// LAST MODIFIED: 2026-05-14 — Added LLM cost tracking (logCost helper)
// services/claude.js — Claude API helpers (Haiku + Sonnet + Opus) with cost logging
const Anthropic = require('@anthropic-ai/sdk');
const config = require('../config');
const db = require('./db');

const { checkTokenBudget, recordCall } = require('../middleware/token-budget');

const client = new Anthropic({ apiKey: config.anthropic.apiKey });

// Model pricing per million tokens
const MODEL_PRICING = {
  opus: { input: 15, output: 75 },
  sonnet: { input: 3, output: 15 },
  haiku: { input: 0.25, output: 1.25 },
};

/**
 * Log LLM cost to llm_cost_log (fire-and-forget)
 */
function logCost(model, caller, inputTokens, outputTokens, userId) {
  let tier = 'haiku';
  if (model && model.includes('opus')) tier = 'opus';
  else if (model && model.includes('sonnet')) tier = 'sonnet';
  const pricing = MODEL_PRICING[tier];
  const cost = (inputTokens * pricing.input + outputTokens * pricing.output) / 1000000;
  db.query(
    'INSERT INTO llm_cost_log (model, caller, input_tokens, output_tokens, estimated_cost, user_id) VALUES ($1, $2, $3, $4, $5, $6)',
    [model || 'unknown', caller, inputTokens, outputTokens, cost, userId || null]
  ).catch(err => console.error('[CostLog] Failed:', err.message));
}

/**
 * Call Claude with a system prompt and user message
 * @param {string} system - System prompt
 * @param {string} userMessage - User's message
 * @param {string} [model] - Model to use (defaults to Haiku)
 * @param {number} [maxTokens=500] - Max tokens in response
 * @param {string} [caller='unknown'] - Caller identifier for cost tracking
 * @returns {Promise<string>} - Text response
 */
async function callClaude(system, userMessage, model, maxTokens = 500, caller = 'unknown') {
  const selectedModel = model || config.anthropic.haikuModel;
  const response = await client.messages.create({
    model: selectedModel,
    max_tokens: maxTokens,
    system,
    messages: [{ role: 'user', content: userMessage }],
  });
  // Record the LLM call for budget tracking
  recordCall('_global');
  // Log cost
  const usage = response.usage || {};
  logCost(selectedModel, caller, usage.input_tokens || 0, usage.output_tokens || 0);
  return response.content[0].text;
}

/**
 * Call Claude with extended thinking (Sonnet only)
 * @param {string} thinkingTag - Tag for thinking budget
 * @param {string} system - System prompt
 * @param {string} userMessage - User's message
 * @param {number} [maxTokens=1024] - Max tokens in response
 * @param {string} [caller='unknown'] - Caller identifier for cost tracking
 * @returns {Promise<string>} - Text response
 */
async function callClaudeWithThinking(thinkingTag, system, userMessage, maxTokens = 1024, caller = 'unknown') {
  const response = await client.messages.create({
    model: config.anthropic.sonnetModel,
    max_tokens: maxTokens,
    thinking: { type: 'enabled', budget_tokens: 2048 },
    system,
    messages: [{ role: 'user', content: userMessage }],
  });
  // Log cost
  const usage = response.usage || {};
  logCost(config.anthropic.sonnetModel, caller, usage.input_tokens || 0, usage.output_tokens || 0);
  // Return the text block (skip thinking blocks)
  const textBlock = response.content.find((b) => b.type === 'text');
  return textBlock ? textBlock.text : '';
}

/**
 * Call Claude Haiku specifically
 */
async function callHaiku(system, userMessage, maxTokens = 300, caller = 'unknown') {
  return callClaude(system, userMessage, config.anthropic.haikuModel, maxTokens, caller);
}

/**
 * Call Claude Sonnet specifically
 */
async function callSonnet(system, userMessage, maxTokens = 500, caller = 'unknown') {
  return callClaude(system, userMessage, config.anthropic.sonnetModel, maxTokens, caller);
}

/**
 * Call Claude Opus specifically (for high-quality personalized responses)
 */
async function callOpus(system, userMessage, maxTokens = 500, caller = 'unknown') {
  return callClaude(system, userMessage, config.anthropic.opusModel, maxTokens, caller);
}

/**
 * Call Claude Haiku with an image (Vision)
 * @param {string} prompt - Text prompt to send with the image
 * @param {Buffer} imageBuffer - Image file buffer
 * @param {string} [mediaType='image/jpeg'] - MIME type
 * @param {number} [maxTokens=200] - Max tokens in response
 * @param {string} [caller='unknown'] - Caller identifier for cost tracking
 * @returns {Promise<string>} - Text response
 */
async function callClaudeVision(prompt, imageBuffer, mediaType = 'image/jpeg', maxTokens = 200, caller = 'unknown') {
  const base64 = imageBuffer.toString('base64');
  const response = await client.messages.create({
    model: config.anthropic.haikuModel,
    max_tokens: maxTokens,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: mediaType, data: base64 },
          },
          { type: 'text', text: prompt },
        ],
      },
    ],
  });
  // Log cost
  const usage = response.usage || {};
  logCost(config.anthropic.haikuModel, caller, usage.input_tokens || 0, usage.output_tokens || 0);
  return response.content[0].text;
}

module.exports = { callClaude, callClaudeWithThinking, callHaiku, callSonnet, callOpus, callClaudeVision, logCost, client };
