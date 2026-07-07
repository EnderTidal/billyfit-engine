// api/routes/auth-routes.js -- Authentication routes (extracted from server.js)
const express = require("express");
const router = express.Router();
const db = require("../../services/db");
const { generateOTP, verifyOTP, verifyToken, generateMagicToken } = require("../../services/auth");
const { sendSMS } = require("../../services/twilio");

// POST /auth/request-otp
router.post("/request-otp", async (req, res) => {
  try {
    const phone = req.body.phone;
    if (!phone || !/^\+\d{10,15}$/.test(phone)) {
      return res.status(400).json({ error: "Valid phone number in E.164 format required" });
    }
    const user = await db.getUser(phone);
    if (!user) {
      return res.status(404).json({ error: "Phone number not registered." });
    }
    const code = await generateOTP(phone);
    await sendSMS(phone, "Your Billy verification code is: " + code + "\n\nExpires in 10 minutes.");
    res.json({ success: true });
  } catch (err) {
    console.error("[Auth] OTP request failed:", err.message);
    res.status(500).json({ error: "Failed to send OTP" });
  }
});

// POST /auth/verify-otp
router.post("/verify-otp", async (req, res) => {
  try {
    const { phone, code } = req.body;
    if (!phone || !code) return res.status(400).json({ error: "Phone and code are required" });
    if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: "Code must be 6 digits" });
    const token = await verifyOTP(phone, code);
    if (!token) return res.status(401).json({ error: "Invalid or expired code" });
    res.json({ token });
  } catch (err) {
    console.error("[Auth] OTP verify failed:", err.message);
    res.status(500).json({ error: "Verification failed" });
  }
});

// GET /auth/token-link/:token
router.get("/token-link/:token", (req, res) => {
  const identity = verifyToken(req.params.token);
  if (!identity) return res.status(401).send("Invalid or expired link.");
  const webappUrl = process.env.WEBAPP_URL || "/app";
  res.redirect(webappUrl + "?token=" + req.params.token);
});

// GET /auth/magic/:telegramId
router.get("/magic/:telegramId", async (req, res) => {
  try {
    const telegramId = req.params.telegramId;
    const user = await db.getUser(telegramId);
    if (!user) return res.status(404).send("User not found.");
    const token = generateMagicToken(telegramId);
    const webappUrl = process.env.WEBAPP_URL || "https://billyfitcoach.com";
    res.redirect(webappUrl + "?token=" + token);
  } catch (err) {
    console.error("[Auth] Magic link failed:", err.message);
    res.status(500).send("Something went wrong. Try again.");
  }
});

module.exports = router;
