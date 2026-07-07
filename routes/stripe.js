// routes/stripe.js — Stripe webhook + checkout session endpoints
const express = require("express");
const router = express.Router();
const config = require("../config");
const db = require("../services/db");

const stripe = require("stripe")(config.stripe.secretKey);
const { authMiddleware } = require("../services/auth");

// === Webhook — raw body needed for signature verification ===
router.post(
  "/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    // SECURITY: Reject all webhooks if secret not configured
    if (!config.stripe.webhookSecret) {
      console.error("[Stripe] CRITICAL: STRIPE_WEBHOOK_SECRET not set. Rejecting all webhooks.");
      return res.status(503).json({ error: "Webhook verification not configured" });
    }
    const sig = req.headers["stripe-signature"];
    let event;

    if (config.stripe.webhookSecret) {
      try {
        event = stripe.webhooks.constructEvent(
          req.body,
          sig,
          config.stripe.webhookSecret
        );
      } catch (err) {
        console.error("[Stripe] Webhook signature failed:", err.message);
        return res.status(400).send("Webhook signature verification failed");
      }
    } else {
      try {
        event = JSON.parse(req.body);
      } catch (err) {
        return res.status(400).send("Invalid JSON");
      }
    }

    console.log("[Stripe] Event:", event.type);

    try {
      switch (event.type) {
        case "checkout.session.completed": {
          const session = event.data.object;
          const telegramId = session.metadata?.telegram_id;
          if (!telegramId) {
            console.warn("[Stripe] checkout.session.completed missing telegram_id metadata");
            break;
          }
          await db.query(
            "UPDATE coach_users SET is_premium = true, stripe_customer_id = $2, stripe_subscription_id = $3, premium_since = NOW(), premium_expires = NULL WHERE telegram_id = $1",
            [telegramId, session.customer, session.subscription]
          );
          console.log("[Stripe] Premium activated for telegram_id:", telegramId);

          try {
            const tgChannel = require("../channels/telegram");
            const bot = tgChannel.bot();
            if (bot) {
              await bot.sendMessage(
                telegramId,
                "Welcome to BillyFit Premium! You now have full access to all features. Let's crush it together."
              );
            }
          } catch (e) {
            console.error("[Stripe] Telegram notification failed:", e.message);
          }
          break;
        }

        case "customer.subscription.deleted": {
          const sub = event.data.object;
          const customerId = sub.customer;
          await db.query(
            "UPDATE coach_users SET is_premium = false, premium_expires = NOW() WHERE stripe_customer_id = $1",
            [customerId]
          );
          console.log("[Stripe] Premium cancelled for customer:", customerId);
          break;
        }

        case "customer.subscription.updated": {
          const sub = event.data.object;
          const customerId = sub.customer;
          if (sub.cancel_at_period_end) {
            await db.query(
              "UPDATE coach_users SET premium_expires = to_timestamp($2) WHERE stripe_customer_id = $1",
              [customerId, sub.current_period_end]
            );
            console.log("[Stripe] Subscription cancelling at period end for:", customerId);
          }
          break;
        }

        case "invoice.payment_failed": {
          const invoice = event.data.object;
          const customerId = invoice.customer;
          console.warn("[Stripe] Payment failed for customer:", customerId);

          const user = await db.queryOne(
            "SELECT telegram_id, first_name FROM coach_users WHERE stripe_customer_id = $1",
            [customerId]
          );
          if (user?.telegram_id) {
            try {
              const tgChannel = require("../channels/telegram");
              const bot = tgChannel.bot();
              if (bot) {
                await bot.sendMessage(
                  user.telegram_id,
                  "Heads up -- your BillyFit Premium payment didn't go through. Please update your payment method to keep your premium features active."
                );
              }
            } catch (e) {
              console.error("[Stripe] Payment failed notification error:", e.message);
            }
          }
          break;
        }

        default:
          console.log("[Stripe] Unhandled event type:", event.type);
      }
    } catch (err) {
      console.error("[Stripe] Webhook processing error:", err.message);
    }

    res.json({ received: true });
  }
);

// === Create Checkout Session (auth required) ===
router.post("/checkout", express.json(), authMiddleware, async (req, res) => {
  try {
    const telegram_id = req.telegramId || req.body.telegram_id;
    if (!telegram_id) {
      return res.status(400).json({ error: "telegram_id required" });
    }

    const priceId = config.stripe.priceId;
    if (!priceId) {
      return res.status(500).json({ error: "Stripe price not configured" });
    }

    const user = await db.queryOne(
      "SELECT stripe_customer_id, is_premium, first_name FROM coach_users WHERE telegram_id = $1",
      [telegram_id]
    );

    if (user?.is_premium) {
      return res.status(400).json({ error: "Already premium" });
    }

    let customerId = user?.stripe_customer_id;

    if (!customerId) {
      const customer = await stripe.customers.create({
        metadata: { telegram_id: String(telegram_id) },
        name: user?.first_name || undefined,
      });
      customerId = customer.id;
      await db.query(
        "UPDATE coach_users SET stripe_customer_id = $2 WHERE telegram_id = $1",
        [telegram_id, customerId]
      );
    }

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      payment_method_types: ["card"],
      line_items: [{ price: priceId, quantity: 1 }],
      mode: "subscription",
      success_url: "https://billyfitcoach.com/premium-success?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: "https://billyfitcoach.com/",
      metadata: { telegram_id: String(telegram_id) },
      subscription_data: {
        metadata: { telegram_id: String(telegram_id) },
      },
    });

    res.json({ url: session.url, session_id: session.id });
  } catch (err) {
    console.error("[Stripe] Checkout error:", err.message);
    res.status(500).json({ error: "Failed to create checkout session" });
  }
});

// === Get subscription status (auth + ownership required) ===
router.get("/status/:telegram_id", authMiddleware, async (req, res) => {
  try {
    // Ownership check: user can only query their own status
    const requestedId = req.params.telegram_id;
    const authId = req.telegramId || req.userPhone;
    if (String(authId) !== String(requestedId)) {
      return res.status(403).json({ error: "You can only check your own subscription status" });
    }

    const user = await db.queryOne(
      "SELECT is_premium, premium_since, premium_expires, stripe_subscription_id FROM coach_users WHERE telegram_id = $1",
      [req.params.telegram_id]
    );
    if (!user) return res.status(404).json({ error: "User not found" });

    res.json({
      is_premium: user.is_premium || false,
      premium_since: user.premium_since,
      premium_expires: user.premium_expires,
      has_subscription: !!user.stripe_subscription_id,
    });
  } catch (err) {
    console.error("[Stripe] Status check error:", err.message);
    res.status(500).json({ error: "Failed to check status" });
  }
});

module.exports = router;
