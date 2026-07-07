// middleware/rate-limiter.js — In-memory rate limiting per user
// Max 10 msgs/min, 30 msgs/hour. No Redis needed at beta scale.

const userTimestamps = new Map();

// Cleanup stale entries every 10 minutes
setInterval(() => {
  const cutoff = Date.now() - 3600000; // 1 hour ago
  for (const [userId, timestamps] of userTimestamps) {
    const filtered = timestamps.filter(t => t > cutoff);
    if (filtered.length === 0) {
      userTimestamps.delete(userId);
    } else {
      userTimestamps.set(userId, filtered);
    }
  }
}, 600000);

/**
 * Check if a user has exceeded rate limits
 * @param {string} userId
 * @returns {{ allowed: boolean, response: string|null }}
 */
function checkRateLimit(userId) {
  const now = Date.now();
  const oneMinuteAgo = now - 60000;
  const oneHourAgo = now - 3600000;

  if (!userTimestamps.has(userId)) {
    userTimestamps.set(userId, []);
  }

  const timestamps = userTimestamps.get(userId);

  // Prune timestamps older than 1 hour
  const recent = timestamps.filter(t => t > oneHourAgo);
  userTimestamps.set(userId, recent);

  // Count messages in last minute and last hour
  const lastMinute = recent.filter(t => t > oneMinuteAgo).length;
  const lastHour = recent.length;

  if (lastMinute >= 30) {
    console.warn(`[RateLimit] User ${userId} hit per-minute limit (${lastMinute}/10)`);
    return {
      allowed: false,
      response: "Whoa \u2014 slow down. Billy can only handle so many messages at once. Try again in a minute. \uD83D\uDC10"
    };
  }

  if (lastHour >= 200) {
    console.warn(`[RateLimit] User ${userId} hit per-hour limit (${lastHour}/30)`);
    return {
      allowed: false,
      response: "Whoa \u2014 slow down. Billy can only handle so many messages at once. Try again in a minute. \uD83D\uDC10"
    };
  }

  // Record this message
  recent.push(now);
  return { allowed: true, response: null };
}

module.exports = { checkRateLimit };
