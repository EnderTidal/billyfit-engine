// LAST MODIFIED: 2026-04-22 — Qdrant vector search client
// services/qdrant.js — Qdrant vector search + Gemini embeddings
const https = require('https');
const http = require('http');
const config = require('../config');

/**
 * Generate embedding via Gemini API
 * @param {string} text - Text to embed
 * @returns {Promise<number[]>} - Embedding vector
 */
async function embed(text) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent?key=${config.gemini.apiKey}`;
  const body = JSON.stringify({
    content: { parts: [{ text }] },
  });

  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          resolve(parsed.embedding?.values || []);
        } catch (e) {
          reject(new Error('Failed to parse Gemini embedding response'));
        }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * Search a Qdrant collection
 * @param {string} collection - Collection name (coaching_context, user_coaching_history, etc.)
 * @param {string} queryText - Natural language query
 * @param {number} [limit=5] - Number of results
 * @returns {Promise<Array>} - Array of {score, payload} results
 */
async function searchCollection(collection, queryText, limit = 5) {
  const vector = await embed(queryText);
  if (!vector.length) return [];

  const qdrantUrl = new URL(`/collections/${collection}/points/search`, config.qdrant.url);
  const isHttps = qdrantUrl.protocol === 'https:';
  const transport = isHttps ? https : http;

  const body = JSON.stringify({
    vector,
    limit,
    with_payload: true,
  });

  const headers = { 'Content-Type': 'application/json' };
  if (config.qdrant.apiKey) {
    headers['api-key'] = config.qdrant.apiKey;
  }

  return new Promise((resolve, reject) => {
    const req = transport.request(qdrantUrl, { method: 'POST', headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          resolve(
            (parsed.result || []).map((r) => ({
              score: r.score,
              payload: r.payload,
            }))
          );
        } catch (e) {
          reject(new Error('Failed to parse Qdrant response'));
        }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

module.exports = { embed, searchCollection };
