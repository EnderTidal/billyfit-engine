// api/middleware/api-auth.js — API key + JWT auth for v1 API
// Supports: x-api-key header (hashed lookup in api_keys table) OR Bearer JWT token

const crypto = require("crypto");
const db = require("../../services/db");
const { verifyToken } = require("../../services/auth");

function hashKey(key) {
  return crypto.createHash("sha256").update(key).digest("hex");
}

async function apiAuth(req, res, next) {
  // 1. Check x-api-key header
  const apiKey = req.headers["x-api-key"];
  if (apiKey) {
    try {
      const keyHash = hashKey(apiKey);
      const row = await db.queryOne(
        "SELECT id, name, user_id, permissions FROM api_keys WHERE key_hash = $1 AND active = true",
        [keyHash]
      );
      if (row) {
        req.userId = row.user_id;
        req.apiKeyId = row.id;
        req.apiKeyName = row.name;
        req.permissions = row.permissions || ["read"];
        // Update last_used_at (fire-and-forget)
        db.query("UPDATE api_keys SET last_used_at = NOW() WHERE id = $1", [row.id]).catch(() => {});
        return next();
      }
    } catch (err) {
      console.error("[API Auth] api_keys lookup error:", err.message);
      // Fall through to JWT check
    }
  }

  // 2. Check Bearer token (JWT)
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7);
    const identity = verifyToken(token);
    if (identity) {
      req.userId = identity.telegramId || identity.phone;
      req.permissions = ["read", "write"];
      return next();
    }
  }

  // 3. Check token query param (webapp compat — DEPRECATED, migrate to Authorization header)
  // WARNING: tokens in URLs leak via browser history, server logs, Referer headers, and proxy logs.
  // Only the /go/:code magic link redirect should put tokens in URLs. The webapp must be migrated
  // to read the token from the URL once, store it, then use Authorization: Bearer <token> for API calls.
  // See WL #86.
  if (req.query.token) {
    console.warn("[Auth] DEPRECATED: token passed via query param from", req.ip, "path:", req.path, "— Migrate to Authorization header.");
    const identity = verifyToken(req.query.token);
    if (identity) {
      req.userId = identity.telegramId || identity.phone;
      req.permissions = ["read", "write"];
      return next();
    }
  }

  return res.status(401).json({ error: "Authentication required. Provide x-api-key header or Bearer token." });
}

// Permission check middleware factory
function requirePermission(perm) {
  return (req, res, next) => {
    if (!req.permissions || !req.permissions.includes(perm)) {
      return res.status(403).json({ error: `Permission "${perm}" required.` });
    }
    next();
  };
}

module.exports = { apiAuth, requirePermission, hashKey };
