// config.js — Central configuration loaded from environment variables
// All keys, tokens, URLs in one place. Never hardcode secrets.
require('dotenv').config();

const config = {
  // Server
  port: parseInt(process.env.PORT || '8881', 10),
  env: process.env.NODE_ENV || 'development',

  // PostgreSQL
  databaseUrl: process.env.PG_URL || process.env.DATABASE_URL,

  // Twilio
  twilio: {
    accountSid: process.env.TWILIO_ACCOUNT_SID,
    authToken: process.env.TWILIO_AUTH_TOKEN,
    phoneNumber: process.env.TWILIO_PHONE_NUMBER,
  },

  // Anthropic (Claude)
  anthropic: {
    apiKey: process.env.ANTHROPIC_API_KEY,
    haikuModel: 'claude-haiku-4-5-20251001',
    sonnetModel: 'claude-sonnet-4-6',
    opusModel: 'claude-opus-4-7',
  },

  // ElevenLabs
  elevenlabs: {
    apiKey: process.env.ELEVENLABS_API_KEY,
  },

  // API Ninjas (Nutrition)
  // FatSecret
  fatsecret: {
    clientId: process.env.FATSECRET_CLIENT_ID,
    clientSecret: process.env.FATSECRET_CLIENT_SECRET,
  },

  apiNinjas: {
    key: process.env.API_NINJAS_KEY,
  },

  // Qdrant
  qdrant: {
    url: process.env.QDRANT_URL || 'http://localhost:6333',
    apiKey: process.env.QDRANT_API_KEY || '',
  },

  // Gemini (Embeddings)
  gemini: {
    apiKey: process.env.GEMINI_API_KEY,
  },

  // Telegram
  telegram: {
    botToken: process.env.BILLY_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN,
    adminChatId: process.env.TELEGRAM_ADMIN_CHAT_ID,
  },

  // Crisis escalation
  crisis: {
    alertChatId: process.env.CRISIS_ALERT_CHAT_ID,
  },

  // Beta

  edamam: {
    appId: process.env.EDAMAM_APP_ID,
    appKey: process.env.EDAMAM_APP_KEY,
  },

  edamamNutrition: {
    appId: process.env.EDAMAM_NUTRITION_APP_ID,
    appKey: process.env.EDAMAM_NUTRITION_APP_KEY,
  },

  // Stripe
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
    priceId: process.env.STRIPE_PRICE_ID || '',
  },
  betaCap: parseInt(process.env.BETA_CAP || '100', 10),
};

module.exports = config;
