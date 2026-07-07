// middleware/token-budget.js — Per-user daily LLM call budget
// Max 50 LLM calls per user per day. Resets at midnight Pacific.

const userCallCounts = new Map();
let lastResetDate = getCurrentPacificDate();

const MAX_CALLS_PER_DAY = 5000;

/**
 * Get current date string in Pacific timezone
 */
function getCurrentPacificDate() {
  return new Date().toLocaleDateString("en-US", { timeZone: "America/Los_Angeles" });
}

/**
 * Reset all counts if the day has changed (Pacific time)
 */
function checkDayRollover() {
  const today = getCurrentPacificDate();
  if (today !== lastResetDate) {
    console.log(`[TokenBudget] Day rollover: ${lastResetDate} -> ${today}. Resetting all counts.`);
    userCallCounts.clear();
    lastResetDate = today;
  }
}

/**
 * Check if a user has remaining LLM budget
 * @param {string} userId
 * @returns {{ allowed: boolean, response: string|null, remaining: number }}
 */
function checkTokenBudget(userId) {
  checkDayRollover();

  const count = userCallCounts.get(userId) || 0;

  if (count >= MAX_CALLS_PER_DAY) {
    console.warn(`[TokenBudget] User ${userId} exceeded daily limit (${count}/${MAX_CALLS_PER_DAY})`);
    return {
      allowed: false,
      response: "Billy's brain is tired. You've used a lot of coaching today \u2014 come back tomorrow fresh. \uD83D\uDC10",
      remaining: 0
    };
  }

  return { allowed: true, response: null, remaining: MAX_CALLS_PER_DAY - count };
}

/**
 * Record an LLM call for a user
 * @param {string} userId
 */
function recordCall(userId) {
  checkDayRollover();
  const count = userCallCounts.get(userId) || 0;
  userCallCounts.set(userId, count + 1);
}

module.exports = { checkTokenBudget, recordCall };
