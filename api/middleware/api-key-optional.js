const crypto = require("crypto");
const db = require("../../services/db");

async function optionalApiKey(req, res, next) {
  const apiKey = req.headers["x-api-key"];
  if (apiKey && !req.userId) {
    try {
      const keyHash = crypto.createHash("sha256").update(apiKey).digest("hex");
      const result = await db.query("SELECT user_id, permissions FROM api_keys WHERE key_hash = $1 AND active = true", [keyHash]);
      if (result.rows.length > 0) {
        req.userId = result.rows[0].user_id;
        req.apiKeyPermissions = result.rows[0].permissions;
        db.query("UPDATE api_keys SET last_used_at = NOW() WHERE key_hash = $1", [keyHash]).catch(() => {});
      }
    } catch(e) { /* silent */ }
  }
  next();
}

module.exports = { optionalApiKey };
