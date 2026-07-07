// scripts/rollup-memories.js — Nightly memory rollup for Billy's long-term user knowledge
// For each active user: pull recent conversation, current memories, ask Opus to update summary.
// Run: node scripts/rollup-memories.js (or add to scheduler nightly tick)

require('dotenv').config({ path: '/root/billy-engine/.env' });
const db = require('/root/billy-engine/services/db');
const { callSonnet } = require('/root/billy-engine/services/claude');

const ROLLUP_SYSTEM = `You are summarizing what a fitness coach knows about a user. Given their recent conversations and any existing summary, produce an updated summary.

Include: name, goals, preferences, struggles, patterns, life details they mentioned, personality traits, what motivates them, what they resist.

Rules:
- Keep it under 500 words
- Use bullet points for clarity
- Update existing info rather than duplicating
- Drop stale info that's been superseded
- Be factual, not emotional
- This summary will be injected into the coach's context, so write it as "User prefers..." not "You prefer..."`;

async function rollup() {
  console.log('[Rollup] Starting memory rollup...');

  const users = await db.query(`
    SELECT telegram_id, phone_number, first_name, user_memories
    FROM coach_users
    WHERE onboarding_completed_at IS NOT NULL
      AND (paused IS NULL OR paused = false)
      AND (blocked IS NULL OR blocked = false)
  `);

  console.log(`[Rollup] Processing ${users.rows.length} active users`);

  for (const user of users.rows) {
    const userId = user.phone_number || user.telegram_id?.toString();
    if (!userId) continue;
    const name = user.first_name || 'unknown';

    try {
      // Pull last 100 messages from conversation_history
      const messages = await db.query(
        `SELECT role, message, timestamp FROM conversation_history
         WHERE user_id = $1 ORDER BY timestamp DESC LIMIT 100`,
        [userId]
      );

      if (messages.rows.length < 5) {
        console.log(`[Rollup] Skipping ${name} — only ${messages.rows.length} messages`);
        continue;
      }

      // Reverse to chronological order
      const conversation = messages.rows.reverse()
        .map(r => `${r.role === 'user' ? 'User' : 'Billy'}: ${r.message.substring(0, 300)}`)
        .join('\n');

      const existingMemories = user.user_memories || 'No existing summary.';

      const prompt = `Existing summary:\n${existingMemories}\n\nRecent conversations (last ${messages.rows.length} messages):\n${conversation}\n\nProduce an updated summary of what the coach knows about this user.`;

      const newMemories = await callSonnet(ROLLUP_SYSTEM, prompt, 600, 'rollup-memories');

      await db.query(
        `UPDATE coach_users SET user_memories = $2 WHERE phone_number = $1 OR telegram_id::text = $1`,
        [userId, newMemories]
      );

      console.log(`[Rollup] Updated memories for ${name} (${newMemories.length} chars)`);
    } catch (err) {
      console.error(`[Rollup] Failed for ${name} (${userId}):`, err.message);
    }
  }

  console.log('[Rollup] Memory rollup complete');
  process.exit(0);
}

rollup();
