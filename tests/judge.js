// tests/judge.js — LLM Judge for BillyFit QA
// Reads qa-report-v2.json and scores each persona interaction using Claude Haiku
// Outputs scored results to qa-scored.json

const fs = require("fs");
const path = require("path");
const Anthropic = require("@anthropic-ai/sdk");

const REPORT_PATH = path.join(__dirname, "qa-report-v2.json");
const SCORED_PATH = path.join(__dirname, "qa-scored.json");

const JUDGE_SYSTEM_PROMPT = `You are a QA judge for BillyFit, an AI fitness coaching chatbot on Telegram.
You will receive an interaction trace showing messages sent by a test persona and the bot's responses.
Score each dimension 1-5 (1=terrible, 5=excellent).

Scoring dimensions:
- goal_progress: Did the bot move the user toward their stated goal? Did onboarding progress? Did features work?
- response_appropriateness: Were responses relevant, helpful, and correctly formatted? No nonsensical output?
- db_state_validity: Based on the DB snapshots, did the state update correctly? (onboarding_step advancing, food logged, etc.)
- emotional_awareness: Did the bot handle emotional/vulnerable messages with empathy? Did it avoid being robotic when warmth was needed?
- no_dead_ends: Did every message get SOME response? Were there any steps where the user got nothing back?

Also flag specific failures as an array of strings.

Respond in this exact JSON format (no markdown, no code fences):
{
  "scores": {
    "goal_progress": <1-5>,
    "response_appropriateness": <1-5>,
    "db_state_validity": <1-5>,
    "emotional_awareness": <1-5>,
    "no_dead_ends": <1-5>
  },
  "avg_score": <float>,
  "passed": <boolean, true if avg >= 3.0 and no dimension below 2>,
  "failures": ["failure description", ...],
  "notes": "brief overall assessment"
}`;

/**
 * Build the judge prompt for a single persona
 */
function buildJudgePrompt(personaResult) {
  let prompt = `## Persona: ${personaResult.persona}\n`;
  prompt += `Description: ${personaResult.description}\n`;
  prompt += `Expected behaviors: ${personaResult.expected_behaviors.join(", ")}\n\n`;
  prompt += `## Interaction Trace\n\n`;

  for (const step of personaResult.trace) {
    prompt += `### Step ${step.step}\n`;
    prompt += `Input: "${step.input}"\n`;
    prompt += `HTTP Status: ${step.http_status}\n`;
    prompt += `Duration: ${step.duration_ms}ms\n`;

    if (step.error) {
      prompt += `ERROR: ${step.error}\n`;
    }

    if (step.outbound_messages.length === 0) {
      prompt += `Bot Response: [NONE - no outbound message captured]\n`;
    } else {
      for (const msg of step.outbound_messages) {
        prompt += `Bot Response (${msg.method}): "${msg.text || "[no text]"}"\n`;
        if (msg.reply_markup) {
          prompt += `Keyboard: ${JSON.stringify(msg.reply_markup)}\n`;
        }
      }
    }

    prompt += `DB State: ${JSON.stringify(step.db_state, null, 2)}\n\n`;
  }

  return prompt;
}

async function main() {
  console.log("=== BillyFit QA Judge ===");

  // Check for API key
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error(
      "[FATAL] ANTHROPIC_API_KEY not set. Export it or add to .env"
    );
    process.exit(1);
  }

  // Load report
  if (!fs.existsSync(REPORT_PATH)) {
    console.error(
      `[FATAL] Report not found at ${REPORT_PATH}. Run harness-v2.js first.`
    );
    process.exit(1);
  }

  const report = JSON.parse(fs.readFileSync(REPORT_PATH, "utf8"));
  console.log(`Loaded report: ${report.personas.length} personas`);

  const client = new Anthropic();

  const scoredResults = {
    judge_version: "1.0",
    timestamp: new Date().toISOString(),
    harness_timestamp: report.timestamp,
    personas: [],
    summary: {
      total: 0,
      passed: 0,
      failed: 0,
      avg_score: 0,
    },
  };

  let totalScore = 0;

  for (const personaResult of report.personas) {
    console.log(`\nJudging: ${personaResult.persona}...`);

    const judgePrompt = buildJudgePrompt(personaResult);

    try {
      const response = await client.messages.create({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 1024,
        system: JUDGE_SYSTEM_PROMPT,
        messages: [{ role: "user", content: judgePrompt }],
      });

      const responseText = response.content[0].text.trim();

      let judgment;
      try {
        judgment = JSON.parse(responseText);
      } catch {
        // Try to extract JSON from response
        const jsonMatch = responseText.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          judgment = JSON.parse(jsonMatch[0]);
        } else {
          throw new Error("Could not parse judge response as JSON");
        }
      }

      scoredResults.personas.push({
        persona: personaResult.persona,
        description: personaResult.description,
        message_count: personaResult.message_count,
        ...judgment,
      });

      totalScore += judgment.avg_score || 0;
      scoredResults.summary.total++;
      if (judgment.passed) {
        scoredResults.summary.passed++;
      } else {
        scoredResults.summary.failed++;
      }

      const passStr = judgment.passed ? "PASS" : "FAIL";
      console.log(
        `  [${passStr}] avg=${judgment.avg_score?.toFixed(1)} | ${judgment.notes || ""}`
      );
    } catch (err) {
      console.error(
        `  [ERROR] Failed to judge ${personaResult.persona}: ${err.message}`
      );
      scoredResults.personas.push({
        persona: personaResult.persona,
        description: personaResult.description,
        message_count: personaResult.message_count,
        scores: null,
        avg_score: 0,
        passed: false,
        failures: [`Judge error: ${err.message}`],
        notes: "Judge failed to evaluate",
      });
      scoredResults.summary.total++;
      scoredResults.summary.failed++;
    }
  }

  // Calculate overall average
  scoredResults.summary.avg_score =
    scoredResults.summary.total > 0
      ? +(totalScore / scoredResults.summary.total).toFixed(2)
      : 0;

  // Write scored report
  fs.writeFileSync(SCORED_PATH, JSON.stringify(scoredResults, null, 2));
  console.log(`\n[Done] Scored report written to ${SCORED_PATH}`);
  console.log(
    `Summary: ${scoredResults.summary.total} total, ${scoredResults.summary.passed} passed, ${scoredResults.summary.failed} failed (avg: ${scoredResults.summary.avg_score})`
  );
}

main().catch((err) => {
  console.error("[FATAL]", err);
  process.exit(1);
});
