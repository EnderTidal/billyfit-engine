#!/bin/bash
# tests/run-qa.sh — Full BillyFit QA suite runner
# Runs the harness then the LLM judge, prints summary
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR/.."

echo "=== BillyFit QA Suite ==="
echo "Time: $(date)"
echo ""

# Check engine health
echo "Checking engine health..."
if ! curl -s http://localhost:8881/health > /dev/null 2>&1; then
  echo "[FATAL] Engine not running at localhost:8881"
  exit 1
fi
echo "[OK] Engine is live"
echo ""

# Run harness
echo "--- Running harness ---"
node tests/harness-v2.js
echo ""

# Run judge
echo "--- Running judge ---"
node tests/judge.js
echo ""

# Print summary
echo "=== Complete ==="
cat tests/qa-scored.json | node -e "
const d=[];
process.stdin.on('data',c=>d.push(c));
process.stdin.on('end',()=>{
  const r=JSON.parse(d.join(''));
  console.log('Total:', r.summary.total, 'Pass:', r.summary.passed, 'Fail:', r.summary.failed, 'Avg:', r.summary.avg_score);
  console.log('');
  for (const p of r.personas) {
    const status = p.passed ? 'PASS' : 'FAIL';
    console.log('  [' + status + '] ' + p.persona + ' (avg: ' + (p.avg_score || 0).toFixed(1) + ')');
    if (p.failures && p.failures.length > 0) {
      for (const f of p.failures) {
        console.log('        ! ' + f);
      }
    }
  }
})"
