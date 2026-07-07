// LAST MODIFIED: 2026-05-01 — Premium status checker
// utils/premium.js — Premium tier check utilities for BillyFit
const db = require("../services/db");

/**
 * Check if a user has active premium subscription
 * @param {string|number} telegramId - Telegram user ID
 * @returns {Promise<boolean>}
 */
async function isPremium(telegramId) {
  const user = await db.queryOne(
    "SELECT is_premium, premium_expires FROM coach_users WHERE telegram_id = $1",
    [telegramId]
  );
  if (!user) return false;
  if (!user.is_premium) return false;
  if (user.premium_expires && new Date(user.premium_expires) < new Date()) {
    return false;
  }
  return true;
}

/**
 * Express middleware — blocks non-premium users with 403
 */
function requirePremium(req, res, next) {
  const telegramId = req.user?.telegram_id || req.userPhone;
  if (!telegramId) return res.status(401).json({ error: "Not authenticated" });

  isPremium(telegramId)
    .then((premium) => {
      if (!premium) {
        return res.status(403).json({
          error: "Premium required",
          upgrade_url: "/api/stripe/checkout",
          message: "This feature requires BillyFit Premium ($49.99/mo).",
        });
      }
      req.isPremium = true;
      next();
    })
    .catch((err) => {
      console.error("[Premium] Check failed:", err.message);
      next();
    });
}

/**
 * Non-blocking premium check — attaches req.isPremium without blocking
 */
function checkPremium(req, res, next) {
  const telegramId = req.user?.telegram_id || req.userPhone;
  if (!telegramId) {
    req.isPremium = false;
    return next();
  }

  isPremium(telegramId)
    .then((premium) => {
      req.isPremium = premium;
      next();
    })
    .catch(() => {
      req.isPremium = false;
      next();
    });
}

module.exports = { isPremium, requirePremium, checkPremium };
