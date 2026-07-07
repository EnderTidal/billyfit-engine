// scripts/stripe-setup.js — One-time: creates BillyFit Premium product + price in Stripe
// Run once: node scripts/stripe-setup.js
// Saves price_id to .env automatically

require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const fs = require("fs");
const path = require("path");

const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);

async function setup() {
  console.log("[Stripe Setup] Creating BillyFit Premium product...");

  // Check if product already exists
  const existingProducts = await stripe.products.list({ limit: 100 });
  let product = existingProducts.data.find(
    (p) => p.name === "BillyFit Premium"
  );

  if (product) {
    console.log("[Stripe Setup] Product already exists:", product.id);
  } else {
    product = await stripe.products.create({
      name: "BillyFit Premium",
      description:
        "Full access to BillyFit coaching features including advanced analytics, personalized workout plans, and priority support.",
      metadata: { app: "billyfit", tier: "premium" },
    });
    console.log("[Stripe Setup] Product created:", product.id);
  }

  // Check if price already exists
  const existingPrices = await stripe.prices.list({
    product: product.id,
    active: true,
    limit: 10,
  });
  let price = existingPrices.data.find(
    (p) =>
      p.unit_amount === 4999 &&
      p.recurring?.interval === "month" &&
      p.currency === "usd"
  );

  if (price) {
    console.log("[Stripe Setup] Price already exists:", price.id);
  } else {
    price = await stripe.prices.create({
      product: product.id,
      unit_amount: 4999, // $49.99
      currency: "usd",
      recurring: { interval: "month" },
      metadata: { app: "billyfit", tier: "premium" },
    });
    console.log("[Stripe Setup] Price created:", price.id);
  }

  // Update .env with price_id
  const envPath = path.join(__dirname, "../.env");
  let envContent = fs.readFileSync(envPath, "utf8");
  if (envContent.includes("STRIPE_PRICE_ID=")) {
    envContent = envContent.replace(
      /STRIPE_PRICE_ID=.*/,
      `STRIPE_PRICE_ID=${price.id}`
    );
  } else {
    envContent += `\nSTRIPE_PRICE_ID=${price.id}\n`;
  }
  fs.writeFileSync(envPath, envContent);

  console.log("[Stripe Setup] Done!");
  console.log("  Product ID:", product.id);
  console.log("  Price ID:", price.id);
  console.log("  .env updated with STRIPE_PRICE_ID");
  console.log(
    "\nNext: Configure webhook in Stripe Dashboard pointing to:"
  );
  console.log("  https://your-domain.com/api/stripe/webhook");
  console.log(
    "  Events: checkout.session.completed, customer.subscription.deleted, customer.subscription.updated, invoice.payment_failed"
  );
}

setup().catch((err) => {
  console.error("[Stripe Setup] Failed:", err.message);
  process.exit(1);
});
