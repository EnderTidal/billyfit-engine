// api/routes/misc-routes.js -- Misc routes: wg-pull, plan, voice-transcribe (extracted from server.js)
const express = require("express");
const router = express.Router();
const db = require("../../services/db");
const { generatePlan } = require("../../services/plan-generator");

router.get('/wg-pull', async (req, res) => {
  try {
    const loginResp = await fetch('https://api.weightgurus.com/v3/account/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({email: process.env.WG_EMAIL, password: process.env.WG_PASSWORD})
    });
    const loginData = await loginResp.json();
    const token = loginData.accessToken;
    if (!token) return res.json({ found: false, error: 'login_failed' });

    const opsResp = await fetch('https://api.weightgurus.com/v3/operation/', {
      headers: { 'Authorization': 'Bearer ' + token }
    });
    const opsData = await opsResp.json();
    const ops = opsData.operations || [];
    const creates = ops.filter(o => o.operationType === 'create')
      .sort((a,b) => new Date(b.entryTimestamp) - new Date(a.entryTimestamp));

    const now = new Date();
    const pacific = new Date(now.toLocaleString('en-US', {timeZone: 'America/Los_Angeles'}));
    const todayStr = pacific.toISOString().split('T')[0];
    const todayEntry = creates.find(e => {
      const d = new Date(e.entryTimestamp);
      const dp = new Date(d.toLocaleString('en-US', {timeZone: 'America/Los_Angeles'}));
      return dp.toISOString().split('T')[0] === todayStr;
    });

    if (todayEntry) {
      const lbs = (todayEntry.weight / 10).toFixed(1);
      const weightNum = parseFloat(lbs);
      const userId = req.userPhone || process.env.TELEGRAM_ADMIN_CHAT_ID;
      // Upsert to weight_log so the pull actually saves
      await db.query(
        "INSERT INTO weight_log (user_id, entry_date, weight, source, logged_at) VALUES ($1, $2, $3, 'billy', NOW()) ON CONFLICT (user_id, entry_date, source) DO UPDATE SET weight = $3, logged_at = NOW()",
        [userId, todayStr, weightNum]
      );
      // Update coach_users current_weight
      await db.query(
        "UPDATE coach_users SET current_weight = $2 WHERE telegram_id::text = $1",
        [userId, weightNum]
      );
      res.json({ found: true, weight: weightNum, date: todayStr, saved: true });
    } else {
      const latest = creates[0] ? (creates[0].weight / 10).toFixed(1) : null;
      res.json({ found: false, latest: latest ? parseFloat(latest) : null });
    }
  } catch(e) {
    res.json({ found: false, error: e.message });
  }
});


// === Coaching Plan API ===
router.get('/plan', async (req, res) => {
  try {
    if (!req.userPhone) return res.status(401).json({ error: 'Authentication required' });
    const user = await db.getUser(req.userPhone);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const plan = generatePlan(user);
    res.json(plan);
  } catch (err) {
    console.error('[Plan] Error generating plan:', err.message);
    res.status(500).json({ error: 'Failed to generate plan' });
  }
});

router.post('/plan/regenerate', async (req, res) => {
  try {
    if (!req.userPhone) return res.status(401).json({ error: 'Authentication required' });
    const user = await db.getUser(req.userPhone);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const plan = generatePlan(user);
    res.json({ success: true, plan });
  } catch (err) {
    console.error('[Plan] Error regenerating plan:', err.message);
    res.status(500).json({ error: 'Failed to regenerate plan' });
  }
});

// === Plan HTML (printable coaching document) ===
router.get('/plan/html', async (req, res) => {
  try {
    if (!req.userPhone) return res.status(401).json({ error: 'Authentication required' });
    const user = await db.getUser(req.userPhone);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const plan = generatePlan(user);
    const { buildPlanHTML } = require('../../services/plan-html');
    const html = buildPlanHTML(plan);
    res.setHeader('Content-Type', 'text/html');
    res.send(html);
  } catch (err) {
    console.error('[Plan HTML] Error:', err.message);
    res.status(500).send('Failed to generate plan document');
  }
});



router.post('/voice-transcribe', async (req, res) => {
  try {
    const { file_id, bot_token } = req.body;
    if (!file_id || !bot_token) return res.json({ success: false, error: 'missing params' });

    // Step 1: Get file path from Telegram
    const tgUrl = 'https://api.telegram.org/bot' + bot_token + '/getFile?file_id=' + file_id;
    const fileResp = await fetch(tgUrl);
    const fileData = await fileResp.json();
    if (!fileData.ok) return res.json({ success: false, error: 'telegram getFile failed', detail: fileData });

    // Step 2: Download the file
    const filePath = fileData.result.file_path;
    const dlUrl = 'https://api.telegram.org/file/bot' + bot_token + '/' + filePath;
    const downloadResp = await fetch(dlUrl);
    const fileBuffer = Buffer.from(await downloadResp.arrayBuffer());

    // Minimum file size check — very short clips fail to transcribe
    if (fileBuffer.length < 2000) {
      console.log("[VoiceTranscribe] File too short:", fileBuffer.length, "bytes");
      return res.json({ success: false, error: "Audio too short to transcribe. Try recording a longer message (at least 2-3 seconds)." });
    }
    // Step 3: Send to ElevenLabs STT
    const FormData = require('form-data');
    const form = new FormData();
    form.append('file', fileBuffer, { filename: 'voice.oga', contentType: 'audio/ogg' });
    form.append('model_id', 'scribe_v1');

    // Use form.getBuffer() + getHeaders() for Node 20 native fetch compatibility
    const formBuffer = form.getBuffer();
    const formHeaders = form.getHeaders();
    formHeaders['xi-api-key'] = process.env.ELEVENLABS_API_KEY;

    const sttResp = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
      method: 'POST',
      headers: formHeaders,
      body: formBuffer
    });
    const sttData = await sttResp.json();

    console.log('[VoiceTranscribe] Success:', sttData.text ? sttData.text.substring(0, 50) + '...' : 'empty');
    if (!sttData.text || sttData.text.trim().length === 0) {
      console.log("[VoiceTranscribe] Empty transcription result");
      return res.json({ success: false, error: "Could not transcribe — try speaking louder or recording a longer clip." });
    }
    res.json({ success: true, text: sttData.text });
  } catch(e) {
    console.error('[VoiceTranscribe] Error:', e.message);
    res.json({ success: false, error: e.message });
  }
});


module.exports = router;
