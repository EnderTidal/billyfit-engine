-- Migration: Create api_keys table for API key authentication
-- Run: cd /root/billy-engine && node -e "require('./services/db').query(require('fs').readFileSync('./api/migration-api-keys.sql','utf8')).then(()=>{console.log('Done');process.exit(0)})"

CREATE TABLE IF NOT EXISTS api_keys (
  id SERIAL PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  user_id TEXT,
  permissions JSONB DEFAULT '["read"]',
  active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys (key_hash) WHERE active = true;
