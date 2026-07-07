// LAST MODIFIED: 2026-04-27 — ElevenLabs TTS/STT client
// services/elevenlabs.js — ElevenLabs Scribe STT (fixed: uses form-data package)
const https = require('https');
const FormData = require('form-data');
const config = require('../config');

async function transcribeVoice(audioBuffer, filename = 'audio.ogg') {
  const form = new FormData();
  form.append('model_id', 'scribe_v1');
  form.append('file', audioBuffer, { filename, contentType: 'audio/ogg' });

  return new Promise((resolve, reject) => {
    const req = https.request('https://api.elevenlabs.io/v1/speech-to-text', {
      method: 'POST',
      headers: {
        ...form.getHeaders(),
        'xi-api-key': config.elevenlabs.apiKey,
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed.text) {
            resolve(parsed.text);
          } else if (parsed.detail) {
            reject(new Error(parsed.detail.message || JSON.stringify(parsed.detail)));
          } else {
            resolve('');
          }
        } catch (e) {
          reject(new Error('Failed to parse ElevenLabs STT response: ' + data.substring(0, 200)));
        }
      });
    });
    req.on('error', reject);
    form.pipe(req);
  });
}

module.exports = { transcribeVoice };
