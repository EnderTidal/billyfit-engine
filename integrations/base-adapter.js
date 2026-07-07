// integrations/base-adapter.js — Base class for all third-party fitness API adapters
// Every provider adapter extends this. disconnect() and getStatus() are universal.

const db = require("../services/db");

class BaseAdapter {
  constructor(provider) {
    this.provider = provider;
  }

  /**
   * Connect a user to this provider. Store credentials + do initial sync.
   * @param {string} userId
   * @param {object} credentials - provider-specific (email/password, OAuth token, etc.)
   */
  async connect(userId, credentials) {
    throw new Error(`${this.provider}.connect() not implemented`);
  }

  /**
   * Refresh an expired access token using stored credentials/refresh_token.
   * @param {string} userId
   */
  async refreshToken(userId) {
    throw new Error(`${this.provider}.refreshToken() not implemented`);
  }

  /**
   * Pull latest data from provider since last_sync, write to local tables.
   * @param {string} userId
   */
  async syncData(userId) {
    throw new Error(`${this.provider}.syncData() not implemented`);
  }

  /**
   * Disconnect user from this provider. Deactivates the integration row.
   * @param {string} userId
   */
  async disconnect(userId) {
    const result = await db.query(
      `UPDATE user_integrations
       SET active = false, updated_at = NOW()
       WHERE user_id = $1 AND provider = $2 AND active = true
       RETURNING id`,
      [userId, this.provider]
    );
    if (result.rows.length === 0) {
      throw new Error(`No active ${this.provider} integration found for user ${userId}`);
    }
    return { disconnected: true, provider: this.provider };
  }

  /**
   * Get integration status for this provider + user.
   * @param {string} userId
   * @returns {object|null} integration row or null
   */
  async getStatus(userId) {
    return db.queryOne(
      `SELECT id, provider, scopes, last_sync, sync_status, sync_error, active, created_at, updated_at
       FROM user_integrations
       WHERE user_id = $1 AND provider = $2
       ORDER BY created_at DESC LIMIT 1`,
      [userId, this.provider]
    );
  }

  /**
   * Helper: upsert integration row with credentials/tokens.
   * Used by adapter connect() implementations.
   */
  async _upsertIntegration(userId, { credentials, accessToken, refreshToken, scopes }) {
    await db.query(
      `INSERT INTO user_integrations (user_id, provider, credentials_encrypted, access_token_encrypted, refresh_token_encrypted, scopes, sync_status, active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true, NOW(), NOW())
       ON CONFLICT (user_id, provider) DO UPDATE SET
         credentials_encrypted = COALESCE(EXCLUDED.credentials_encrypted, user_integrations.credentials_encrypted),
         access_token_encrypted = COALESCE(EXCLUDED.access_token_encrypted, user_integrations.access_token_encrypted),
         refresh_token_encrypted = COALESCE(EXCLUDED.refresh_token_encrypted, user_integrations.refresh_token_encrypted),
         scopes = COALESCE(EXCLUDED.scopes, user_integrations.scopes),
         sync_status = EXCLUDED.sync_status,
         active = true,
         updated_at = NOW()`,
      [userId, this.provider, credentials || null, accessToken || null, refreshToken || null, scopes || null, "connected"]
    );
  }

  /**
   * Helper: get stored integration row (including encrypted tokens).
   * For internal adapter use only.
   */
  async _getIntegration(userId) {
    return db.queryOne(
      `SELECT * FROM user_integrations
       WHERE user_id = $1 AND provider = $2 AND active = true`,
      [userId, this.provider]
    );
  }

  /**
   * Helper: update sync status after a sync attempt.
   */
  async _updateSyncStatus(userId, status, error = null) {
    await db.query(
      `UPDATE user_integrations
       SET sync_status = $3, sync_error = $4, last_sync = NOW(), updated_at = NOW()
       WHERE user_id = $1 AND provider = $2 AND active = true`,
      [userId, this.provider, status, error]
    );
  }
}

module.exports = BaseAdapter;
