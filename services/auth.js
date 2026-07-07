// LAST MODIFIED: 2026-04-24 — Magic link auth, OTP generation
// services/auth.js — Webapp authentication module
// JWT tokens + OTP verification for The Coach webapp
//
// === SQL: Create auth_otps table ===
// CREATE TABLE IF NOT EXISTS auth_otps (
//   id SERIAL PRIMARY KEY,
//   phone VARCHAR(20) NOT NULL,
//   code_hash VARCHAR(128) NOT NULL,
//   expires_at TIMESTAMPTZ NOT NULL,
//   used BOOLEAN DEFAULT false,
//   created_at TIMESTAMPTZ DEFAULT NOW()
// );
// CREATE INDEX idx_auth_otps_phone ON auth_otps (phone, used, expires_at);
// ===================================

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('./db');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET === 'billy-coach-jwt-secret-change-me') {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: JWT_SECRET must be set in production. Exiting.');
    process.exit(1);
  } else {
    console.warn('[Auth] WARNING: Using insecure default JWT secret. Set JWT_SECRET in .env for production.');
  }
}
const SAFE_JWT_SECRET = JWT_SECRET || 'billy-dev-only-secret-' + crypto.randomBytes(16).toString('hex');
const JWT_EXPIRY = '24h';
const MAGIC_LINK_EXPIRY = '7d';
const OTP_EXPIRY_MINUTES = 10;

/**
 * Generate a signed JWT for a phone number
 * @param {string} phoneNumber - E.164 phone number
 * @returns {string} - Signed JWT
 */
function generateToken(phoneNumber) {
  return jwt.sign({ phone: phoneNumber }, SAFE_JWT_SECRET, { expiresIn: JWT_EXPIRY });
}

/**
 * Generate a signed JWT for a Telegram user (magic link — 7-day expiry)
 * @param {string} telegramId - Telegram user ID
 * @returns {string} - Signed JWT
 */
function generateMagicToken(telegramId) {
  return jwt.sign(
    { telegramId, type: 'magic_link' },
    SAFE_JWT_SECRET,
    { expiresIn: MAGIC_LINK_EXPIRY }
  );
}

/**
 * Verify a JWT and return the identity payload.
 * Supports both phone-based tokens (OTP) and telegramId-based tokens (magic link).
 * @param {string} token - JWT string
 * @returns {{ phone?: string, telegramId?: string, type?: string } | null}
 */
function verifyToken(token) {
  try {
    const decoded = jwt.verify(token, SAFE_JWT_SECRET);
    if (decoded.telegramId) {
      return { telegramId: decoded.telegramId, type: decoded.type || 'magic_link' };
    }
    if (decoded.phone) {
      return { phone: decoded.phone, type: 'otp' };
    }
    return null;
  } catch (err) {
    return null;
  }
}

/**
 * Generate a 6-digit OTP, store its hash in the DB, return the code
 * @param {string} phoneNumber - E.164 phone number
 * @returns {Promise<string>} - 6-digit OTP code
 */
async function generateOTP(phoneNumber) {
  // Invalidate any existing unused OTPs for this phone
  await db.query(
    `UPDATE auth_otps SET used = true WHERE phone = $1 AND used = false`,
    [phoneNumber]
  );

  // Generate 6-digit code (crypto-safe)
  const code = crypto.randomInt(100000, 999999).toString();

  // Hash the code before storing
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');

  // Store with expiry
  const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
  await db.query(
    `INSERT INTO auth_otps (phone, code_hash, expires_at) VALUES ($1, $2, $3)`,
    [phoneNumber, codeHash, expiresAt.toISOString()]
  );

  return code;
}

/**
 * Verify an OTP code against the DB. If valid, marks it used and returns a JWT.
 * @param {string} phoneNumber - E.164 phone number
 * @param {string} code - 6-digit OTP code
 * @returns {Promise<string|null>} - JWT token if valid, null if not
 */
async function verifyOTP(phoneNumber, code) {
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');

  const row = await db.queryOne(
    `SELECT id FROM auth_otps
     WHERE phone = $1 AND code_hash = $2 AND used = false AND expires_at > NOW()
     ORDER BY created_at DESC LIMIT 1`,
    [phoneNumber, codeHash]
  );

  if (!row) return null;

  // Mark as used
  await db.query(`UPDATE auth_otps SET used = true WHERE id = $1`, [row.id]);

  // Return a fresh JWT
  return generateToken(phoneNumber);
}

/**
 * Express middleware — checks Authorization header (Bearer) or ?token= query param.
 * Sets req.userPhone on success. Returns 401 on failure.
 */
function authMiddleware(req, res, next) {
  let token = null;

  // Check Authorization header
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7);
  }

  // Fallback to query param
  if (!token && req.query.token) {
    token = req.query.token;
  }

  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const identity = verifyToken(token);
  if (!identity) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }

  // Set req.userPhone for backward compatibility — works with both phone and telegramId
  // API routes already query by telegram_id::text, so passing telegramId here works
  req.userPhone = identity.phone || identity.telegramId;
  req.telegramId = identity.telegramId || null;
  next();
}

module.exports = { generateToken, generateMagicToken, verifyToken, generateOTP, verifyOTP, authMiddleware };
