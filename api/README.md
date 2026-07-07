# BillyFit API v1

Structured API layer for BillyFit engine. Mounted at /api/v1/.

## Auth Methods

### 1. API Key (x-api-key header)
Keys are SHA-256 hashed and checked against the api_keys table. Permissions are per-key (read, write, admin).

    curl -H "x-api-key: bf_your_key_here" https://host:8881/api/v1/dash/dashboard

### 2. JWT Bearer Token
Tokens issued by the existing auth system (magic links, OTP).

    curl -H "Authorization: Bearer <jwt_token>" https://host:8881/api/v1/dash/dashboard

### 3. Legacy (query params)

    curl "https://host:8881/api/v1/dash/dashboard?user_id=123456&token=jwt_here"

## Endpoints

### Dashboard (/api/v1/dash/)
- GET /dashboard -- Today metrics, Base 6, food totals
- GET /weekly -- 14-day history with 7-day averages
- GET /settings -- User settings (targets, times)
- PATCH /settings -- Update user settings
- PATCH /edit-today -- Edit today metrics (sleep, steps, weight, etc.)
- GET /export -- JSON export (90 days metrics + 500 food entries)
- GET /export/csv -- CSV export of checkin data
- GET /go/:code -- Magic link redirect

### Stripe (/api/v1/stripe/)
- POST /webhook -- Stripe webhook (signature-verified, no auth needed)
- POST /create-checkout -- Create checkout session

### Admin (/api/v1/admin/)
All admin routes require BILLY_ADMIN_TOKEN in Bearer header.
- GET /curriculum/:week -- Get curriculum week data
- PUT /curriculum/:week -- Update curriculum week
- GET /quiz/:week/:day -- Get quiz for a day
- PUT /quiz/:week/:day -- Update quiz

### Workout Import (/api/v1/workout/import/)
- POST / -- Upload CSV (Strong app or generic format). Needs API auth.

## Setup

### 1. Run migration

    cd /root/billy-engine
    node -e "require('./services/db').query(require('fs').readFileSync('./api/migration-api-keys.sql','utf8')).then(()=>{console.log('Done');process.exit(0)})"

### 2. Generate an API key
See api/middleware/api-auth.js for the hashKey() function. Generate a random key prefixed with bf_, hash it with SHA-256, insert into api_keys table.

### 3. Mount in server

    // In server-v2.js (or server.js when ready):
    const apiV1 = require('./api/router');
    app.use('/api/v1', apiV1);

## File Structure

    api/
    +-- router.js              Main router, mounts all sub-routes
    +-- middleware/
    |   +-- api-auth.js        API key + JWT auth middleware
    +-- routes/
    |   +-- dashboard.js       Dashboard API (copied from api-routes.js)
    |   +-- stripe.js          Thin wrapper -> routes/stripe.js
    |   +-- workout-import.js  Thin wrapper -> routes/workout-import.js
    |   +-- admin.js           Thin wrapper -> routes/admin-curriculum.js
    +-- migration-api-keys.sql DB migration for api_keys table
    +-- README.md              This file
