#!/bin/bash
# deploy.sh — Git-enforced deploy for billy-engine
# Usage: ./deploy.sh "commit message describing what changed"

set -e

export ENGINE="billy-engine"

if [ -z "$1" ]; then
  echo "Usage: ./deploy.sh \"commit message\""
  echo "Example: ./deploy.sh \"Fix weight handler object coercion\""
  exit 1
fi

# Check for changes
FILES_CHANGED=$(git diff --name-only | wc -l)
UNTRACKED=$(git ls-files --others --exclude-standard | wc -l)
TOTAL=$((FILES_CHANGED + UNTRACKED))

if [ "$TOTAL" -eq 0 ]; then
  echo "No changes to commit. Restarting PM2 only."
else
  echo "Committing $TOTAL changed file(s)..."
  git add -A
  git commit -m "$1"
fi

# Restart
echo "Restarting $ENGINE..."
pm2 restart $ENGINE

# Verify
sleep 2
echo "--- Last 5 log lines ---"
pm2 logs $ENGINE --nostream --lines 5

# Log to PostgreSQL
export COMMIT_HASH=$(git rev-parse HEAD)
node -e "
const {Client} = require('pg');
const c = new Client({connectionString: process.env.PG_URL});
c.connect()
  .then(() => c.query('CREATE TABLE IF NOT EXISTS deploys (id SERIAL PRIMARY KEY, engine TEXT NOT NULL, commit_hash TEXT, message TEXT, files_changed INT, deployed_at TIMESTAMPTZ DEFAULT NOW())'))
  .then(() => c.query('INSERT INTO deploys (engine, commit_hash, message, files_changed) VALUES (\$1, \$2, \$3, \$4)', [process.env.ENGINE, process.env.COMMIT_HASH, process.argv[1], parseInt(process.argv[2])]))
  .then(() => { console.log('Deploy logged to DB.'); c.end(); })
  .catch(e => { console.error('DB log failed:', e.message); c.end(); });
" "$1" "$TOTAL"

echo "Pushing to GitHub..."
git push origin main 2>&1 | tail -3 || echo "WARN: git push failed — change is committed locally only"

echo "Done."
