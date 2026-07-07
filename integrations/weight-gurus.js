// integrations/weight-gurus.js — Weight Gurus scale sync adapter
// Auth: email/password → access_token
// Data: weight entries → weight_log (source='wg_sync')

const BaseAdapter = require("./base-adapter");
const db = require("../services/db");

const WG_BASE = "https://api.weightgurus.com/v3";

class WeightGurusAdapter extends BaseAdapter {
  constructor() {
    super("weight_gurus");
  }

  /**
   * Login to Weight Gurus, store token + encrypted credentials, run initial sync.
   * @param {string} userId
   * @param {{email: string, password: string}} credentials
   */
  async connect(userId, { email, password }) {
    if (!email || !password) {
      throw new Error("Weight Gurus requires email and password");
    }

    // Authenticate
    const loginRes = await fetch(`${WG_BASE}/account/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });

    if (!loginRes.ok) {
      const body = await loginRes.text();
      throw new Error(`Weight Gurus login failed (${loginRes.status}): ${body}`);
    }

    const loginData = await loginRes.json();
    const accessToken = loginData.accessToken;
    if (!accessToken) {
      throw new Error("Weight Gurus login returned no accessToken");
    }

    // Store credentials (email/password for re-auth) and access token
    // Note: credentials stored as JSON string. In production, encrypt these.
    await this._upsertIntegration(userId, {
      credentials: JSON.stringify({ email, password }),
      accessToken,
      scopes: ["weight"],
    });

    console.log(`[WeightGurus] Connected user ${userId}`);

    // Initial sync — pull all available weight data
    await this.syncData(userId);

    return { connected: true, provider: this.provider };
  }

  /**
   * Re-login using stored credentials to get a fresh token.
   * @param {string} userId
   */
  async refreshToken(userId) {
    const integration = await this._getIntegration(userId);
    if (!integration || !integration.credentials_encrypted) {
      throw new Error("No stored credentials for Weight Gurus re-auth");
    }

    const { email, password } = JSON.parse(integration.credentials_encrypted);

    const loginRes = await fetch(`${WG_BASE}/account/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });

    if (!loginRes.ok) {
      await this._updateSyncStatus(userId, "auth_failed", `Re-login failed: ${loginRes.status}`);
      throw new Error(`Weight Gurus re-login failed (${loginRes.status})`);
    }

    const loginData = await loginRes.json();
    const accessToken = loginData.accessToken;

    await db.query(
      `UPDATE user_integrations
       SET access_token_encrypted = $3, sync_status = $4, sync_error = NULL, updated_at = NOW()
       WHERE user_id = $1 AND provider = $2 AND active = true`,
      [userId, this.provider, accessToken, "connected"]
    );

    console.log(`[WeightGurus] Refreshed token for user ${userId}`);
    return accessToken;
  }

  /**
   * Pull weight entries since last_sync and write to weight_log.
   * @param {string} userId
   */
  async syncData(userId) {
    const integration = await this._getIntegration(userId);
    if (!integration) {
      throw new Error("No active Weight Gurus integration");
    }

    let token = integration.access_token_encrypted;

    // Fetch weight operations (entries)
    let res = await fetch(`${WG_BASE}/operation/`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    // If 401, try refreshing token and retry once
    if (res.status === 401) {
      console.log(`[WeightGurus] Token expired for user ${userId}, refreshing...`);
      token = await this.refreshToken(userId);
      res = await fetch(`${WG_BASE}/operation/`, {
        headers: { Authorization: `Bearer ${token}` },
      });
    }

    if (!res.ok) {
      const errBody = await res.text();
      await this._updateSyncStatus(userId, "sync_failed", `Fetch failed: ${res.status} ${errBody}`);
      throw new Error(`Weight Gurus data fetch failed (${res.status})`);
    }

    const data = await res.json();
    const entries = data.operations || data.entries || [];

    if (!Array.isArray(entries) || entries.length === 0) {
      await this._updateSyncStatus(userId, "synced");
      return { synced: 0 };
    }

    // Filter to entries since last_sync (if we have one)
    const since = integration.last_sync ? new Date(integration.last_sync) : new Date(0);
    let syncCount = 0;

    for (const entry of entries) {
      // Weight Gurus returns weight in tenths of a pound (e.g., 2770 = 277.0 lbs)
      const weightRaw = entry.weight || entry.entryWeight;
      if (!weightRaw) continue;

      const weight = weightRaw > 1000 ? weightRaw / 10 : weightRaw; // normalize (WG uses tenths)
      const entryDate = entry.entryTimestamp
        ? new Date(entry.entryTimestamp).toISOString().split("T")[0]
        : entry.date || new Date().toISOString().split("T")[0];

      const entryTime = entry.entryTimestamp ? new Date(entry.entryTimestamp) : new Date();

      // Skip entries older than last_sync (unless initial sync)
      if (integration.last_sync && entryTime <= since) continue;

      // Upsert into weight_log — avoid duplicates on same date+source
      await db.query(
        `INSERT INTO weight_log (user_id, entry_date, weight, logged_at, source)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING`,
        [userId, entryDate, weight, entryTime, "wg_sync"]
      );
      syncCount++;
    }

    await this._updateSyncStatus(userId, "synced");
    console.log(`[WeightGurus] Synced ${syncCount} entries for user ${userId}`);
    return { synced: syncCount };
  }
}

module.exports = new WeightGurusAdapter();
