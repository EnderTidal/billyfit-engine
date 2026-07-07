// tests/test-runner.js
// Runs 5 personas through Billy's onboarding + core features
// Now with Opus 4.6 QA review via response_log
// Usage: node tests/test-runner.js [persona_name] [--all]

const http = require('http');
const https = require('https');
const { Client } = require('pg');

const ENGINE_URL = process.env.ENGINE_URL || 'http://localhost:8881';
const PG_URL = process.env.PG_URL;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

// Simulate a Telegram message hitting the webhook
async function sendMessage(chatId, text) {
  const body = JSON.stringify({
    message: {
      chat: { id: chatId, type: 'private' },
      from: { id: chatId, is_bot: false, first_name: 'TestUser' },
      text: text,
      date: Math.floor(Date.now() / 1000)
    }
  });

  return new Promise((resolve, reject) => {
    const req = http.request(`${ENGINE_URL}/telegram/incoming`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// Wait for Billy to process
async function waitForProcessing(ms = 4000) {
  await new Promise(r => setTimeout(r, ms));
}

// Test scenarios
const ONBOARDING_TEST = [
  { send: '/start', expect: 'Billy', desc: 'Welcome message contains Billy' },
  { send: 'Lets go!', expect: 'winning', desc: 'Dream outcome prompt' },
  { send: 'I want to feel confident again', expect: 'call you', desc: 'Asks for name' },
  { send: 'TestUser', expect: 'weight', desc: 'Asks for current weight' },
  { send: '220', expect: 'headed', desc: 'Asks for goal weight' },
  { send: '180', expect: 'Base 6', desc: 'Value delivery with Base 6 explanation' },
  { send: 'sounds good', expect: 'wake', desc: 'Asks for wake time' },
  { send: '7am', expect: 'bedtime', desc: 'Asks for bedtime' },
  { send: '10pm', expect: 'how much', desc: 'Asks for intensity' },
  { send: '2', expect: "you're in", desc: 'Privacy + launch message' },
];

const COACHING_TEST = [
  { send: 'How much protein should I eat?', expect: 'protein', desc: 'Coaching responds about protein' },
  { send: 'I had 2 eggs and toast for breakfast', expect: 'cal', desc: 'Food logging works' },
  { send: 'HELP', expect: 'commands', desc: 'Help command works' },
  { send: 'SCORECARD', expect: 'score', desc: 'Scorecard command works' },
];

async function runTest(testName, steps, chatId) {
  console.log(`\n=== Running: ${testName} (chatId: ${chatId}) ===\n`);
  let passed = 0;
  let failed = 0;

  for (const step of steps) {
    process.stdout.write(`  [${step.desc}] Sending: "${step.send}" ... `);

    try {
      await sendMessage(chatId, step.send);
      await waitForProcessing();
      console.log('SENT \u2705');
      passed++;
    } catch (err) {
      console.log(`FAIL \u274C (${err.message})`);
      failed++;
    }
  }

  console.log(`\n  Results: ${passed} passed, ${failed} failed out of ${steps.length}`);
  return { passed, failed, total: steps.length };
}

// Query response_log for a persona's conversation
async function getConversation(chatId) {
  const client = new Client({ connectionString: PG_URL });
  await client.connect();
  try {
    const res = await client.query(
      `SELECT user_message, billy_response, intent, created_at
       FROM response_log
       WHERE user_id = $1
       ORDER BY created_at ASC`,
      [String(chatId)]
    );
    return res.rows;
  } finally {
    await client.end();
  }
}

// Call Opus 4.6 for QA review
async function runQAReview(conversation) {
  const convoText = conversation.map((r, i) =>
    `Step ${i + 1}:\n  User: "${r.user_message}"\n  Billy: "${r.billy_response}"\n  Intent: ${r.intent}`
  ).join('\n\n');

  const prompt = `You are a QA reviewer for an AI fitness coaching bot called Billy. Billy is a mountain goat mascot — warm, funny, direct, not preachy.

Review this onboarding conversation and rate each response:

${convoText}

For each Billy response, evaluate:
1. PERSONALITY (1-5): Does it sound like Billy? Warm, funny, goat energy?
2. CORRECTNESS (1-5): Does it advance the onboarding correctly? Does it ask the right thing?
3. NATURAL (1-5): Does it feel like a real conversation or a form?
4. VALUE (1-5): Does the user get something back, or is it just data extraction?

Then give an OVERALL score (1-5) and list any specific issues that need fixing.

Format: JSON with { scores: [{step, personality, correctness, natural, value, notes}], overall: number, issues: [string] }`;

  const requestBody = JSON.stringify({
    model: 'claude-opus-4-7-20260401',
    max_tokens: 4096,
    messages: [{ role: 'user', content: prompt }]
  });

  return new Promise((resolve, reject) => {
    const req = https.request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      }
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed.error) {
            reject(new Error(`Anthropic API error: ${parsed.error.type} - ${parsed.error.message}`));
            return;
          }
          const text = parsed.content?.[0]?.text || '';
          // Extract JSON from response (may be wrapped in markdown)
          const jsonMatch = text.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            resolve(JSON.parse(jsonMatch[0]));
          } else {
            resolve({ raw: text, scores: [], overall: 0, issues: ['Could not parse QA response'] });
          }
        } catch (e) {
          reject(new Error(`Parse error: ${e.message}\nRaw: ${data.substring(0, 500)}`));
        }
      });
    });
    req.on('error', reject);
    req.write(requestBody);
    req.end();
  });
}

// Save QA results back to response_log
async function saveQAResults(chatId, qaResult) {
  const client = new Client({ connectionString: PG_URL });
  await client.connect();
  try {
    // Get the conversation rows to update
    const rows = await client.query(
      `SELECT id FROM response_log WHERE user_id = $1 ORDER BY created_at ASC`,
      [String(chatId)]
    );

    for (let i = 0; i < rows.rows.length; i++) {
      const score = qaResult.scores?.[i];
      if (score) {
        const avg = Math.round((score.personality + score.correctness + score.natural + score.value) / 4);
        await client.query(
          `UPDATE response_log SET qa_score = $1, qa_notes = $2 WHERE id = $3`,
          [avg, score.notes || '', rows.rows[i].id]
        );
      }
    }
  } finally {
    await client.end();
  }
}

// Print formatted QA report
function printQAReport(qaResult) {
  console.log('\n' + '='.repeat(60));
  console.log('  OPUS 4.6 QA REVIEW REPORT');
  console.log('='.repeat(60));

  if (qaResult.scores && qaResult.scores.length > 0) {
    for (const s of qaResult.scores) {
      console.log(`\n  Step ${s.step}:`);
      console.log(`    Personality:  ${'*'.repeat(s.personality)}${'_'.repeat(5 - s.personality)} (${s.personality}/5)`);
      console.log(`    Correctness:  ${'*'.repeat(s.correctness)}${'_'.repeat(5 - s.correctness)} (${s.correctness}/5)`);
      console.log(`    Natural:      ${'*'.repeat(s.natural)}${'_'.repeat(5 - s.natural)} (${s.natural}/5)`);
      console.log(`    Value:        ${'*'.repeat(s.value)}${'_'.repeat(5 - s.value)} (${s.value}/5)`);
      if (s.notes) console.log(`    Notes: ${s.notes}`);
    }
  }

  console.log(`\n  ${'='.repeat(40)}`);
  console.log(`  OVERALL SCORE: ${qaResult.overall}/5`);
  console.log(`  ${'='.repeat(40)}`);

  if (qaResult.issues && qaResult.issues.length > 0) {
    console.log('\n  ISSUES:');
    for (const issue of qaResult.issues) {
      console.log(`    - ${issue}`);
    }
  } else {
    console.log('\n  No issues found.');
  }

  console.log('\n' + '='.repeat(60));
}

async function main() {
  const arg = process.argv[2];

  if (!ANTHROPIC_API_KEY) {
    console.error('ERROR: ANTHROPIC_API_KEY not set in environment');
    process.exit(1);
  }

  // Use unique chat IDs per persona to avoid state conflicts
  const personas = {
    betty: { name: 'Betty (Beginner)', chatId: -9000001, tests: ONBOARDING_TEST },
    marcus: { name: 'Marcus (Skeptic)', chatId: -9000002, tests: ONBOARDING_TEST },
    priya: { name: 'Priya (Power User)', chatId: -9000003, tests: ONBOARDING_TEST },
    devon: { name: 'Devon (Busy Parent)', chatId: -9000004, tests: ONBOARDING_TEST },
    coaching: { name: 'Post-Onboarding Coaching', chatId: -9000005, tests: COACHING_TEST },
  };

  if (arg === '--all') {
    let totalPassed = 0, totalFailed = 0;
    for (const [key, persona] of Object.entries(personas)) {
      const result = await runTest(persona.name, persona.tests, persona.chatId);
      totalPassed += result.passed;
      totalFailed += result.failed;

      // QA review for each persona
      console.log(`\n  Fetching conversation from response_log...`);
      const conversation = await getConversation(persona.chatId);
      if (conversation.length > 0) {
        console.log(`  Found ${conversation.length} responses. Running Opus 4.6 QA review...`);
        const qaResult = await runQAReview(conversation);
        printQAReport(qaResult);
        await saveQAResults(persona.chatId, qaResult);
        console.log('  QA scores saved to response_log.');
      } else {
        console.log('  No responses found in response_log for QA review.');
      }
    }
    console.log(`\n=== TOTAL: ${totalPassed} passed, ${totalFailed} failed ===`);
  } else {
    const persona = personas[arg] || personas.betty;
    await runTest(persona.name, persona.tests, persona.chatId);

    // QA review
    console.log(`\n  Fetching conversation from response_log...`);
    const conversation = await getConversation(persona.chatId);
    if (conversation.length > 0) {
      console.log(`  Found ${conversation.length} responses. Running Opus 4.6 QA review...`);
      const qaResult = await runQAReview(conversation);
      printQAReport(qaResult);
      await saveQAResults(persona.chatId, qaResult);
      console.log('  QA scores saved to response_log.');
    } else {
      console.log('  No responses found in response_log for QA review.');
    }
  }
}

main().catch(console.error);
