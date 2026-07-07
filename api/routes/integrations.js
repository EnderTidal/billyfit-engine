// api/routes/integrations.js — REST endpoints for third-party integrations
// All routes require API key or JWT auth (apiAuth middleware applied at mount).

const express = require("express");
const router = express.Router();
const { getAdapter, listProviders } = require("../../integrations/registry");

// POST /api/v1/integrations/connect
// Body: { provider: "weight_gurus", credentials: { email, password } }
router.post("/connect", async (req, res) => {
  try {
    const { provider, credentials } = req.body;
    if (!provider || !credentials) {
      return res.status(400).json({ error: "provider and credentials required" });
    }

    const adapter = getAdapter(provider);
    const result = await adapter.connect(req.userId, credentials);
    res.json(result);
  } catch (err) {
    console.error("[Integrations] connect error:", err.message);
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/v1/integrations/status
// Returns all integrations for the authenticated user, or a specific one if ?provider= is given.
router.get("/status", async (req, res) => {
  try {
    const { provider } = req.query;

    if (provider) {
      const adapter = getAdapter(provider);
      const status = await adapter.getStatus(req.userId);
      return res.json({ provider, status });
    }

    // Return status for all known providers
    const statuses = {};
    for (const name of listProviders()) {
      const adapter = getAdapter(name);
      statuses[name] = await adapter.getStatus(req.userId) || { active: false };
    }
    res.json({ integrations: statuses });
  } catch (err) {
    console.error("[Integrations] status error:", err.message);
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/v1/integrations/sync
// Body: { provider: "weight_gurus" }
router.post("/sync", async (req, res) => {
  try {
    const { provider } = req.body;
    if (!provider) {
      return res.status(400).json({ error: "provider required" });
    }

    const adapter = getAdapter(provider);
    const result = await adapter.syncData(req.userId);
    res.json({ provider, ...result });
  } catch (err) {
    console.error("[Integrations] sync error:", err.message);
    res.status(500).json({ error: "Internal server error" });
  }
});

// DELETE /api/v1/integrations/disconnect
// Body: { provider: "weight_gurus" }
router.delete("/disconnect", async (req, res) => {
  try {
    const { provider } = req.body;
    if (!provider) {
      return res.status(400).json({ error: "provider required" });
    }

    const adapter = getAdapter(provider);
    const result = await adapter.disconnect(req.userId);
    res.json(result);
  } catch (err) {
    console.error("[Integrations] disconnect error:", err.message);
    res.status(500).json({ error: "Internal server error" });
  }
});

module.exports = router;
