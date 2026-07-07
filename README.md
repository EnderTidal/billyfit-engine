# BillyFit Engine

An AI fitness coaching engine that combines agentic reasoning, multi-API nutrition lookup, and a structured coaching methodology (the "Base 6 Cascade") to deliver personalized coaching over Telegram and SMS. Built on Claude (Anthropic) with progressive cost controls, deterministic safety paths, and a 12-tool agent loop.

Production system serving real users since April 2026. ~25K lines of JavaScript, 10 dependencies, single Node.js process.

## Architecture

```
+--------------+     +--------------+
|  Telegram    |     |  Twilio SMS  |
|  (polling)   |     |  (webhook)   |
+------+-------+     +------+-------+
       |                    |
       +--------+-----------+
                |
    +-----------v-----------------+
    |    Per-User Message Queue    |  Sequential per user,
    |    (Map + Promise chain)     |  concurrent across users
    +-----------+-----------------+
                |
    +-----------v-----------------+
    |      Voice / Photo           |  ElevenLabs STT,
    |      Pre-processing          |  Claude Vision
    +-----------+-----------------+
                |
    +-----------v-----------------+
    |     Intent Classifier        |
    |  +----------------------+   |
    |  | Tier 1: Button maps  +---+  ~70% of traffic
    |  | Tier 2: Callback rx  |   |  handled here
    |  | Tier 3: Numeric fmt  |   |  (zero LLM cost)
    |  | Tier 4: Keywords     |   |
    |  | Tier 5: State route  |   |
    |  +----------+-----------+   |
    |             | fallback       |
    |  +----------v-----------+   |
    |  |  Claude Sonnet        |   |  ~30% of traffic
    |  |  (LLM classifier)    |   |
    |  +-----------------------+   |
    +-----------+-----------------+
                |
    +-----------v-----------------+
    |     Handler Router           |  26 intent handlers
    |     (food, coaching,         |
    |      workout, crisis...)     |
    +-----------+-----------------+
                |
    +-----------v-----------------+
    |     Response Delivery        |  Channel-appropriate
    |     + Badge Check            |  formatting + achievements
    +-----------------------------+
```

### Coaching Agent Loop

The coaching handler (`coaching-v2.js`) implements a real agent loop with Claude's tool_use API:

```
User: "I've been struggling with food lately"
  |
  v
Agent Round 1: calls read_today + cascade_diagnostic
  -> Gets today's cal/protein + finds Sleep is the broken link
  |
  v
Agent Round 2: calls search_conversation_memory("sleep food connection")
  -> Finds evidence from science corpus
  |
  v
Agent Round 3: composes response using real data
  -> "Your sleep dropped to 5 hours this week. Research shows
     sleep debt increases ghrelin by 28% -- you're not weak,
     you're hungry because you're tired. Fix the upstream first."
```

Max 5 tool rounds. 12 tools available. Progressive cost cap downgrades Sonnet -> Haiku -> template response after thresholds.

## Key Engineering Decisions

### Why five classification tiers before the LLM?
Button taps, numeric inputs, and callback prefixes are deterministic -- sending them through an LLM wastes money and adds latency. The five-tier fast-path handles ~70% of traffic at zero cost. Only genuinely ambiguous natural language hits the classifier.

### Why progressive cost capping instead of a hard limit?
A hard "you're cut off" message is bad UX. Instead: messages 1-40 get full Sonnet reasoning, 41-80 get Haiku (cheaper but competent), and 81+ get a pre-written template. The user never notices the transition. The system fails open -- if the count query breaks, it defaults to Sonnet rather than blocking coaching.

### Why is the crisis handler fully deterministic?
Safety-critical paths should never depend on probabilistic outputs. If Claude hallucinates a crisis response, someone could get hurt. The handler uses pre-written templates, flags the user in the database, and sends an alert to a human. No LLM involved.

### Why a 4-API nutrition fallback chain?
Real-world food data is messy. OpenFoodFacts has great branded products but poor generics. USDA has excellent generics but returns per-100g (not per-serving). FatSecret fills gaps. Edamam is the last resort. User corrections override everything -- if a user says "my protein shake is 200 cal," that wins forever.

### Why per-user message queuing?
Without it, if a user sends two messages while the first is being processed by the LLM, both hit the orchestrator simultaneously. This causes race conditions on user state, double food logging, and conflicting responses. The queue serializes per-user while maintaining concurrency across users. A 30-second timeout prevents deadlocks.

### Why inject a Self-Awareness Index into the system prompt?
Users unlock features progressively over a 6-week curriculum. Without SAI, the AI might suggest "log your exercise" to a user who hasn't unlocked exercise yet. The dynamic context block tells Claude exactly what this user can and can't do right now.

### Why a preview-before-mutate pattern for database writes?
The coaching agent can write to the database via the `mutate_db` tool, but every mutation requires a two-step flow: preview (confirmed=false) shows the agent what will change, then execute (confirmed=true) runs it. This prevents the agent from accidentally corrupting user data on a misunderstanding.

## 12 Coaching Tools (MCP-style)

| Tool | Purpose |
|------|---------|
| `read_today` | LIVE: today's cal/protein/weight/sleep (forced first call) |
| `read_trends` | CACHED: 7-day averages, 14-day weight trend |
| `read_user_profile` | Goals, targets, personal memories |
| `query_food_log` | N-day food history |
| `check_base6_status` | Today + weekly Base 6 scores |
| `cascade_diagnostic` | Find first broken link in Sleep->Food->Exercise chain |
| `search_conversation_memory` | Qdrant semantic search over science corpus |
| `search_user_history` | User's past messages (SQL ILIKE) |
| `get_next_lesson` | Curriculum progression |
| `advance_curriculum` | Bump lesson counter |
| `get_guarantee_status` | 10-in-6 compliance tracking |
| `mutate_db` | Preview+confirm database mutations (whitelisted tables only) |

## Stack

| Component | Technology | Why |
|-----------|-----------|-----|
| Runtime | Node.js 20 | Single-threaded event loop matches the per-user queue model |
| LLM | Claude (Sonnet, Haiku, Opus) via @anthropic-ai/sdk | Tool use API, extended thinking, vision |
| Database | PostgreSQL | Relational data with JSONB for flexible schemas |
| Messaging | Telegram Bot API + Twilio | Two-channel strategy: Telegram for rich UI, SMS for reach |
| Nutrition APIs | OpenFoodFacts, FatSecret, USDA, Edamam | Fallback chain for coverage |
| Voice | ElevenLabs Scribe (STT) | Voice message transcription |
| Payments | Stripe | Subscription management |
| Process Manager | PM2 | Exponential backoff restart, memory ceiling |
| Auth | JWT + Magic Links | Passwordless webapp authentication |

## Project Structure

```
server.js               # Express app, message processing coordinator
orchestrator.js          # 5-tier intent classification
scheduler.js             # Unified cron: nudges, nightly tasks, curriculum
config.js                # Central configuration
channels/                # Telegram + SMS adapters
handlers/                # 26 intent-specific handlers
  coaching-v2.js         #   Agentic coaching with tool_use loop (max 5 rounds)
  food.js                #   NLP food logging: regex -> Sonnet -> 4-API nutrition
  food-pipeline.js       #   Photo food: vision -> caption -> barcode -> label
  workout.js             #   Exercise logging, photo detection, set tracking
  crisis.js              #   Safety handler -- fully deterministic, NO LLM
  checkin.js             #   Daily Base 6 scoring
  onboarding.js          #   New user flow, 17 progressive DB queries
  settings.js            #   Target management, calorie cycling schedules
  ...                    #   16 more: quiz, habits, nudges, achievements, etc.
services/                # Shared business logic
  claude.js              #   Anthropic SDK client + per-call cost logging
  coaching-tools.js      #   12 MCP-style tool definitions for agent loop
  nutrition.js           #   4-API fallback chain with sanity validation
  self-awareness-index.js#   Dynamic context injection into system prompt
  cascade-trigger.js     #   Two-phase cascade: flag + delayed delivery
  cost-report.js         #   Daily LLM cost summary
  db.js                  #   PostgreSQL pool + helpers
  ...                    #   15 more: auth, qdrant, compliance, trial, etc.
middleware/              # Rate limiting, token budget, sanitization, moderation
patches/                 # Progressive enhancements (cost cap, fast paths)
api/routes/              # REST API for webapp (12 route files)
utils/                   # Helpers (daily targets, voice filter, etc.)
integrations/            # External device integrations (Weight Gurus)
curriculum/              # 6-week progressive education content (JSON)
corpus/                  # Fitness science evidence base (43K entries)
tests/                   # QA harnesses + chaos monkey
```

## Running Locally

```bash
# Prerequisites: Node.js 20+, PostgreSQL 15+

# Clone and install
git clone https://github.com/EnderTidal/billyfit-engine.git
cd billyfit-engine
npm install

# Configure
cp .env.example .env
# Edit .env with your API keys:
#   ANTHROPIC_API_KEY    (required -- Claude API)
#   PG_URL               (required -- PostgreSQL connection)
#   BILLY_BOT_TOKEN      (required for Telegram, or use SMS only)
#   TWILIO_*             (required for SMS, or use Telegram only)
#   USDA_API_KEY         (free at fdc.nal.usda.gov)
#   FATSECRET_*          (free tier available)

# Set up database (schema not included -- see table structure in services/db.js)

# Run
node server.js
# Or with PM2:
pm2 start ecosystem.config.js
```

## Cost Profile

Running in production with progressive cost caps:
- **Sonnet** ($3/$15 per M tokens): Intent classification + coaching (first 40 messages/user/day)
- **Haiku** ($0.25/$1.25 per M tokens): Food parsing, check-in processing, coaching overflow
- **Vision** (Haiku): Food photos, nutrition labels, workout form photos
- **Zero cost**: ~70% of messages handled by deterministic fast-paths

All LLM calls are logged to `llm_cost_log` with model, caller, token counts, and computed cost.

## License

MIT
