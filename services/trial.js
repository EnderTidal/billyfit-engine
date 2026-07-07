// LAST MODIFIED: 2026-05-07 — Trial/conversion tracking
// services/trial.js — Trial management + Stripe payment link generation
// Kill switch: operational_state.payment_flow_enabled -- default: false
// Trial: 30 days from onboarding_completed_at

const db = require('./db');
const config = require('../config');

const TRIAL_DAYS = 30;
const PAYMENT_ENABLED_KEY = 'payment_flow_enabled';

// ──────────────────────────────────────────────
// KILL SWITCH
// ──────────────────────────────────────────────

/**
 * Check operational_state for the payment flow kill switch.
 * Default: false. Beta users stay active until admin flips it.
 */
async function isPaymentFlowEnabled() {
  try {
    const row = await db.queryOne(
      'SELECT value FROM operational_state WHERE key = $1',
      [PAYMENT_ENABLED_KEY]
    );
    return row?.value === 'true';
  } catch (err) {
    console.error('[Trial] Kill switch check failed:', err.message);
    return false; // Fail safe — payments OFF
  }
}

// ──────────────────────────────────────────────
// TRIAL LIFECYCLE
// ──────────────────────────────────────────────

/**
 * Start trial for a user. Sets trial_end_date = onboarding_completed_at + 30 days.
 * Call this when onboarding completes.
 * @param {number|string} userId - coach_users.id
 */
async function startTrial(userId) {
  try {
    const result = await db.query(
      `UPDATE coach_users
       SET trial_end_date = onboarding_completed_at + INTERVAL '${TRIAL_DAYS} days'
       WHERE id = $1
         AND onboarding_completed_at IS NOT NULL
         AND trial_end_date IS NULL
       RETURNING id, first_name, trial_end_date`,
      [userId]
    );
    if (result.rows.length > 0) {
      const row = result.rows[0];
      console.log(`[Trial] Started for ${row.first_name} (id=${row.id}), ends ${row.trial_end_date}`);
      return row;
    }
    return null;
  } catch (err) {
    console.error('[Trial] startTrial error:', err.message);
    return null;
  }
}

/**
 * Start trial by telegram_id -- convenience wrapper for onboarding flow.
 * @param {number|string} telegramId
 */
async function startTrialByTelegramId(telegramId) {
  try {
    const result = await db.query(
      `UPDATE coach_users
       SET trial_end_date = onboarding_completed_at + INTERVAL '${TRIAL_DAYS} days'
       WHERE telegram_id = $1
         AND onboarding_completed_at IS NOT NULL
         AND trial_end_date IS NULL
       RETURNING id, first_name, trial_end_date`,
      [telegramId]
    );
    if (result.rows.length > 0) {
      const row = result.rows[0];
      console.log(`[Trial] Started for ${row.first_name} (telegram_id=${telegramId}), ends ${row.trial_end_date}`);
      return row;
    }
    return null;
  } catch (err) {
    console.error('[Trial] startTrialByTelegramId error:', err.message);
    return null;
  }
}

/**
 * Get trial status for a user.
 * @param {number|string} userId - coach_users.id
 * @returns {{ active: boolean, daysRemaining: number, expired: boolean, trialEndDate: string|null }}
 */
async function getTrialStatus(userId) {
  try {
    const user = await db.queryOne(
      `SELECT trial_end_date, is_premium, onboarding_completed_at
       FROM coach_users WHERE id = $1`,
      [userId]
    );
    if (!user || !user.trial_end_date) {
      return { active: false, daysRemaining: 0, expired: false, trialEndDate: null };
    }

    const now = new Date();
    const endDate = new Date(user.trial_end_date);
    const msRemaining = endDate.getTime() - now.getTime();
    const daysRemaining = Math.ceil(msRemaining / (1000 * 60 * 60 * 24));

    return {
      active: daysRemaining > 0 && !user.is_premium,
      daysRemaining: Math.max(0, daysRemaining),
      expired: daysRemaining <= 0 && !user.is_premium,
      trialEndDate: user.trial_end_date,
    };
  } catch (err) {
    console.error('[Trial] getTrialStatus error:', err.message);
    return { active: false, daysRemaining: 0, expired: false, trialEndDate: null };
  }
}

/**
 * Check if a user's trial has expired. If payment flow is enabled and they
 * haven't paid, pause them and return true. If payment flow is disabled
 * (beta mode), do nothing and return false.
 *
 * @param {number|string} userId - coach_users.id
 * @returns {boolean} true if user was paused
 */
async function checkTrialExpiry(userId) {
  try {
    const status = await getTrialStatus(userId);
    if (!status.expired) return false;

    const paymentEnabled = await isPaymentFlowEnabled();
    if (!paymentEnabled) {
      // Beta mode — everyone stays active regardless of trial status
      return false;
    }

    // Payment flow is on + trial expired + not premium = pause
    await db.query(
      'UPDATE coach_users SET paused = true WHERE id = $1 AND is_premium IS NOT TRUE',
      [userId]
    );
    console.log(`[Trial] Paused user id=${userId} — trial expired, not premium`);
    return true;
  } catch (err) {
    console.error('[Trial] checkTrialExpiry error:', err.message);
    return false;
  }
}

// ──────────────────────────────────────────────
// STRIPE PAYMENT LINK
// ──────────────────────────────────────────────

/**
 * Generate a Stripe Checkout URL for the $50/mo subscription.
 * Uses STRIPE_SECRET_KEY and STRIPE_PRICE_ID from .env.
 *
 * @param {number|string} telegramId
 * @returns {string|null} Checkout URL or null on failure
 */
async function generatePaymentLink(telegramId) {
  try {
    const stripe = require('stripe')(config.stripe.secretKey);
    const priceId = config.stripe.priceId;

    if (!priceId) {
      console.error('[Trial] No STRIPE_PRICE_ID configured');
      return null;
    }

    const user = await db.queryOne(
      'SELECT stripe_customer_id, first_name FROM coach_users WHERE telegram_id = $1',
      [telegramId]
    );

    let customerId = user?.stripe_customer_id;

    if (!customerId) {
      const customer = await stripe.customers.create({
        metadata: { telegram_id: String(telegramId) },
        name: user?.first_name || undefined,
      });
      customerId = customer.id;
      await db.query(
        'UPDATE coach_users SET stripe_customer_id = $2 WHERE telegram_id = $1',
        [telegramId, customerId]
      );
    }

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      payment_method_types: ['card'],
      line_items: [{ price: priceId, quantity: 1 }],
      mode: 'subscription',
      success_url: 'https://billyfitcoach.com/premium-success?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: 'https://billyfitcoach.com/',
      metadata: { telegram_id: String(telegramId) },
      subscription_data: {
        metadata: { telegram_id: String(telegramId) },
      },
    });

    console.log(`[Trial] Payment link generated for telegram_id=${telegramId}: ${session.url}`);
    return session.url;
  } catch (err) {
    console.error('[Trial] generatePaymentLink error:', err.message);
    return null;
  }
}

module.exports = {
  TRIAL_DAYS,
  isPaymentFlowEnabled,
  startTrial,
  startTrialByTelegramId,
  getTrialStatus,
  checkTrialExpiry,
  generatePaymentLink,
};
