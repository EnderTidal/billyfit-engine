// ecosystem.config.js — PM2 process config for billy-engine
// Hardening (2026-06-19): exp backoff restart prevents crash-loop storms; mem ceiling catches leaks.
// Env is loaded by the app itself via dotenv (.env) — none injected here.
module.exports = {
  apps: [{
    name: "billy-engine",
    script: "server.js",
    cwd: __dirname,
    exec_mode: "fork",
    instances: 1,
    autorestart: true,
    exp_backoff_restart_delay: 1000, // 1s->2s->4s... capped ~15s, resets after min_uptime; kills tight restart loops
    max_memory_restart: "400M",      // currently ~105MB; restart if it leaks past 400MB
    min_uptime: "30s",               // must stay up 30s to count as a clean start
    watch: false,
  }],
};
