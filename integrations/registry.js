// integrations/registry.js — Central registry of all provider adapters
// Add new adapters here as they are built.

const weightGurus = require("./weight-gurus");

const adapters = {
  weight_gurus: weightGurus,
};

/**
 * Get adapter by provider name. Throws if unknown.
 * @param {string} provider
 * @returns {BaseAdapter}
 */
function getAdapter(provider) {
  const adapter = adapters[provider];
  if (!adapter) {
    const available = Object.keys(adapters).join(", ");
    throw new Error(`Unknown integration provider: "${provider}". Available: ${available}`);
  }
  return adapter;
}

/**
 * List all registered provider names.
 */
function listProviders() {
  return Object.keys(adapters);
}

module.exports = { getAdapter, listProviders };
