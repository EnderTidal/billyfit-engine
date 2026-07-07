// api/router.js — Express router for /api/v1/
// Mounts all v1 API routes with CORS, rate limiting, and auth

const express = require("express");
const router = express.Router();
const { apiAuth } = require("./middleware/api-auth");

// === In-memory IP-based rate limiter (WL #88) ===
const apiRateLimits = new Map();
const API_WINDOW_MS = 60000;
const API_MAX_REQUESTS = 60;

// Cleanup stale entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of apiRateLimits) {
    if (now > entry.resetAt) apiRateLimits.delete(key);
  }
}, 300000);

function apiRateLimit(max = API_MAX_REQUESTS) {
  return (req, res, next) => {
    const key = req.ip || req.connection.remoteAddress;
    const now = Date.now();
    let entry = apiRateLimits.get(key);
    if (!entry || now > entry.resetAt) {
      entry = { count: 0, resetAt: now + API_WINDOW_MS };
    }
    entry.count++;
    apiRateLimits.set(key, entry);
    if (entry.count > max) {
      console.warn(`[APIRateLimit] IP ${key} exceeded ${max} req/min`);
      return res.status(429).json({ error: "Too many requests. Try again later." });
    }
    next();
  };
}

// Apply general rate limit (60/min per IP) as first middleware
router.use(apiRateLimit(API_MAX_REQUESTS));

// === CORS whitelist for all /api/v1/ routes ===
const ALLOWED_ORIGINS = ["https://billyfitcoach.com", "https://billyfit.pages.dev"];
if (process.env.NODE_ENV !== "production") {
  ALLOWED_ORIGINS.push("http://localhost:3000", "http://localhost:5173", "http://127.0.0.1:3000", "http://127.0.0.1:5173");
}

router.use((req, res, next) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.header("Access-Control-Allow-Origin", origin);
    res.header("Vary", "Origin");
  }
  res.header("Access-Control-Allow-Headers", "Authorization, Content-Type, x-api-key");
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.header("Access-Control-Allow-Credentials", "true");
  // Prevent browser caching of API responses
  res.header("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.header("Pragma", "no-cache");
  res.header("Expires", "0");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

// === Optional API key auth (sets req.userId if valid, non-blocking) ===
const { optionalApiKey } = require("./middleware/api-key-optional");
router.use(optionalApiKey);

// === Mount routes ===

// Dashboard routes — have their own auth (skip global auth for /go/ redirects)
const dashboardRoutes = require("./routes/dashboard");
router.use("/dash", dashboardRoutes);

// Stripe — has its own webhook signature verification, no API auth
// Tighter rate limit on checkout (10/min per IP)
const stripeRoutes = require("./routes/stripe");
router.use("/stripe", apiRateLimit(10), stripeRoutes);

// Admin curriculum — has its own admin token auth
const adminRoutes = require("./routes/admin");
router.use("/admin", adminRoutes);

// Integrations — tighter rate limit (10/min per IP) + auth
router.use("/integrations", apiRateLimit(10), apiAuth, require("./routes/integrations"));
// Workout import — needs auth
router.use("/workout/import", apiAuth, require("./routes/workout-import"));

module.exports = router;
