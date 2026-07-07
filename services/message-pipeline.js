// services/message-pipeline.js -- Sub-functions extracted from processMessage()
// LAST MODIFIED: 2026-05-23 -- Extracted from server.js processMessage()

const config = require('../config');
const db = require('./db');
const { filterVoice } = require('../utils/voice-filter');
const { logOutbound } = require('./conversation-logger');

/**
 * Handle voice message transcription.
 * @returns {string|null} Transcribed text, or null if not a voice message
 */
async function handleVoiceMessage(incoming, channel, replyTo, telegramChannel) {
  if (incoming.body || !incoming.hasMedia) return null;
  if (incoming.mediaType !== 'voice' && incoming.mediaType !== 'audio') return null;

  try {
    console.log(`[Engine] Voice message from ${incoming.from}, transcribing...`);
    await channel.sendMessage(replyTo, '\u{1F3A4} Processing your voice...');
    const { transcribeVoice } = require('./elevenlabs');
    const tgBot = telegramChannel.bot();
    if (tgBot && incoming.mediaFileId) {
      const fileInfo = await tgBot.getFile(incoming.mediaFileId);
      const fileUrl = `https://api.telegram.org/file/bot${config.telegram.botToken}/${fileInfo.file_path}`;
      const https = require('https');
      const audioBuffer = await new Promise((resolve, reject) => {
        https.get(fileUrl, (res) => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => resolve(Buffer.concat(chunks)));
          res.on('error', reject);
        });
      });
      const text = await transcribeVoice(audioBuffer);
      console.log(`[Engine] Transcribed: "${text.substring(0, 80)}"`);
      await channel.sendMessage(replyTo, `\u{1F3A4} I heard: "${text}"`);
      incoming._isVoice = true;
      return text;
    }
  } catch (err) {
    console.error('[Engine] Voice transcription failed:', err.message);
    await channel.sendMessage(replyTo, "Couldn't catch that voice message. Try typing it out?");
    return 'VOICE_ERROR';
  }
  return null;
}

/**
 * Handle photo messages (progress photos, feedback, exercise, food pipeline).
 * @returns {boolean} true if photo was handled (caller should return), false to continue
 */
async function handlePhotoMessage(incoming, userId, channel, replyTo, telegramChannel) {
  if (!incoming.hasMedia || incoming.mediaType !== 'photo') return false;

  // Progress photo pending handler
  const photoUser = await db.getUser(userId);
  if (photoUser && photoUser.pending_handler === 'progress_photo') {
    try {
      await db.query(
        'INSERT INTO progress_photos (user_id, telegram_file_id) VALUES ($1, $2)',
        [userId, incoming.mediaFileId]
      );
      await db.clearPendingHandler(userId);
      await channel.sendMessage(replyTo, '\u{1F4F7} Progress photo saved! Keep taking these weekly \u2014 the camera sees what the scale can\'t. \u{1F410}');
      return true;
    } catch (err) {
      console.error('[Engine] Progress photo save failed:', err.message);
      await db.clearPendingHandler(userId);
      await channel.sendMessage(replyTo, 'Something went wrong saving that photo. Try again? \u{1F410}');
      return true;
    }
  }

  // Feedback photo handler
  if (photoUser && photoUser.pending_handler === 'feedback') {
    await channel.sendMessage(replyTo, 'Screenshot received! Saving with your feedback. \u{1F410}');
    try {
      let category = 'other';
      try { const d = JSON.parse(photoUser.pending_handler_data || '{}'); category = d.category || 'other'; } catch(e){}
      const fbText = incoming.body ? incoming.body + ' [Photo attached]' : '[Photo feedback]';
      await db.query('INSERT INTO feedback (user_id, category, message_text, created_at) VALUES ($1, $2, $3, NOW())', [userId, category, fbText + ' - file_id: ' + incoming.mediaFileId]);
      await db.clearPendingHandler(userId);
      // Forward photo to feedback channel
      const https = require('https');
      const topicId = category === 'bug' ? 3075 : category === 'feature' ? 3079 : 3080;
      const userCaption = incoming.body || '';
      const caption = '\u{1F4AC} FEEDBACK [' + category.toUpperCase() + '] from ' + (photoUser.first_name || userId) + (userCaption ? ':\n\n"' + userCaption + '"' : '');
      const tgBot = telegramChannel.bot();
      const fileInfo2 = await tgBot.getFile(incoming.mediaFileId);
      const fileUrl2 = `https://api.telegram.org/file/bot${config.telegram.botToken}/${fileInfo2.file_path}`;
      const photoBuffer = await new Promise((resolve, reject) => {
        https.get(fileUrl2, (res2) => {
          const chunks = [];
          res2.on('data', chunk => chunks.push(chunk));
          res2.on('end', () => resolve(Buffer.concat(chunks)));
          res2.on('error', reject);
        });
      });
      const FormData = require('form-data');
      const form = new FormData();
      form.append('chat_id', process.env.FEEDBACK_ALERT_CHAT_ID);
      form.append('caption', caption);
      form.append('message_thread_id', String(topicId));
      form.append('photo', photoBuffer, { filename: 'feedback.jpg', contentType: 'image/jpeg' });
      const tlbToken = process.env.ALERT_BOT_TOKEN;
      const formHeaders = form.getHeaders();
      const photoReqOpts = { hostname: 'api.telegram.org', path: '/bot' + tlbToken + '/sendPhoto', method: 'POST', headers: formHeaders };
      const photoReq = https.request(photoReqOpts, (resp) => {
        let body = '';
        resp.on('data', d => body += d);
        resp.on('end', () => {
          try {
            if (!JSON.parse(body).ok) {
              console.error('[Engine] TLB photo upload failed:', body);
              const alert = '\u{1F4AC} FEEDBACK [' + category.toUpperCase() + '] from ' + (photoUser.first_name || userId) + ': [Screenshot - re-upload failed]';
              const fallbackPayload = {chat_id: process.env.FEEDBACK_ALERT_CHAT_ID, text: alert, message_thread_id: topicId};
              const fallbackData = JSON.stringify(fallbackPayload);
              const fallbackReq = https.request({hostname:'api.telegram.org',path:'/bot' + tlbToken + '/sendMessage',method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(fallbackData)}},()=>{});
              fallbackReq.write(fallbackData);fallbackReq.end();
            }
          } catch(e) { /* parse error, ignore */ }
        });
      });
      form.pipe(photoReq);
    } catch(e) { console.error('[Engine] Photo feedback save failed:', e.message); }
    await channel.sendMessage(replyTo, 'Thanks for the feedback! The team reads every one. \u{1F410}');
    return true;
  }

  // Exercise photo routing
  const caption = (incoming.body || '').toLowerCase();
  const isExerciseContext = /workout|exercise|program|routine|training|sets|reps|gym|lifting/.test(caption)
    || (photoUser && (photoUser.pending_handler === 'workout_session' || photoUser.pending_handler === 'workout_freeform' || photoUser.pending_handler === 'workout_photo_confirm'));
  if (isExerciseContext) {
    const { handleWorkoutPhoto } = require('../handlers/workout');
    const result = await handleWorkoutPhoto(incoming, userId, photoUser, channel, replyTo);
    if (result && result.response) {
      if (result.keyboard) {
        await telegramChannel.sendMessageWithKeyboard(replyTo, result.response, result.keyboard);
      } else {
        await channel.sendMessage(replyTo, result.response);
      }
    }
    return true;
  }

  // Food pipeline (default for photos)
  const { handlePhotoFood } = require('../handlers/food-pipeline');
  const pipelineUser = await db.getUser(userId);
  await handlePhotoFood(incoming, userId, pipelineUser, channel, replyTo, db);
  return true;
}

/**
 * Check for badges/streaks after a handler action.
 */
async function handleBadgeCheck(userId, result, intent, channel, replyTo, checkBadges, updateStreak, formatUnlock, getBadgeCardPath) {
  const triggerActions = ['food_logged', 'weight_logged', 'exercise_logged', 'checkin_saved', 'quiz_answered', 'daily_quiz_answered', 'sleep_logged', 'steps_logged'];
  if (!result || !triggerActions.includes(result.dbAction)) return;

  try {
    const streakResult = await updateStreak(userId);
    const intentMap = { food_log: 'food_log', check_in: 'checkin', weight: 'weight', quiz: 'quiz', exercise: 'exercise', sleep: 'sleep', steps: 'steps', lessons: 'curriculum' };
    const badgeTrigger = intentMap[intent] || intent;
    const newBadges = await checkBadges(userId, badgeTrigger);
    if (newBadges.length > 0) {
      for (const badge of newBadges) {
        const unlockMsg = formatUnlock(badge);
        await channel.sendMessage(replyTo, unlockMsg);
        const cardPath = getBadgeCardPath(badge.id);
        if (cardPath && channel.sendPhoto) {
          try {
            await channel.sendPhoto(replyTo, cardPath, null, null);
          } catch (photoErr) { console.error('[Engine] Badge card photo failed:', photoErr.message); }
        }
      }
    }
    if (streakResult && streakResult.resumed) {
      await channel.sendMessage(replyTo, '\u{1F525} Streak resumed! You\'re back at ' + streakResult.streak + ' days. The pause saved you.');
    }
  } catch (badgeErr) {
    console.error('[Engine] Badge check failed:', badgeErr.message);
  }
}

/**
 * Deliver handler response to user via channel adapter.
 */
async function deliverResponse(result, userId, messageText, intent, incoming, channel, replyTo) {
  if (!result || !result.response) return;

  const messages = Array.isArray(result.response) ? result.response : [result.response];
  for (let i = 0; i < messages.length; i++) {
    let msgObj = messages[i];
    let embeddedKeyboard = null;
    if (msgObj && typeof msgObj === 'object' && msgObj.keyboard) {
      embeddedKeyboard = msgObj.keyboard;
      msgObj = msgObj.text || '';
      if (!msgObj) continue;
    }
    const msg = await filterVoice(msgObj, intent);
    try {
      await db.query(
        'INSERT INTO response_log (user_id, channel, intent, user_message, billy_response, created_at) VALUES ($1, $2, $3, $4, $5, NOW())',
        [userId, incoming.channel, intent || 'unknown', messageText, msg]
      );
    } catch (logErr) {
      console.error('[Engine] Response log failed:', logErr.message);
    }
    logOutbound(userId, msg, { handler: intent }).catch(() => {});

    const isLastMessage = i === messages.length - 1;
    try {
      let sendResult;
      if (embeddedKeyboard && incoming.channel === 'telegram') {
        sendResult = await channel.sendMessageWithKeyboard(replyTo, msg, embeddedKeyboard);
      } else if (isLastMessage && result.replyKeyboard && incoming.channel === 'telegram') {
        sendResult = await channel.sendMessageWithReplyKeyboard(replyTo, msg, result.replyKeyboard);
      } else if (isLastMessage && result.keyboard && incoming.channel === 'telegram') {
        sendResult = await channel.sendMessageWithKeyboard(replyTo, msg, result.keyboard);
      } else {
        sendResult = await channel.sendMessage(replyTo, msg);
      }
      if (!sendResult) {
        console.warn('[Engine] Message delivery returned empty, retrying once...');
        if (isLastMessage && result.replyKeyboard && incoming.channel === 'telegram') {
          await channel.sendMessageWithReplyKeyboard(replyTo, msg, result.replyKeyboard);
        } else if (isLastMessage && result.keyboard && incoming.channel === 'telegram') {
          await channel.sendMessageWithKeyboard(replyTo, msg, result.keyboard);
        } else {
          await channel.sendMessage(replyTo, msg);
        }
      }
    } catch (sendErr) {
      console.error('[Engine] Message delivery failed, retrying once...', sendErr.message);
      try {
        if (isLastMessage && result.replyKeyboard && incoming.channel === 'telegram') {
          await channel.sendMessageWithReplyKeyboard(replyTo, msg, result.replyKeyboard);
        } else if (isLastMessage && result.keyboard && incoming.channel === 'telegram') {
          await channel.sendMessageWithKeyboard(replyTo, msg, result.keyboard);
        } else {
          await channel.sendMessage(replyTo, msg);
        }
      } catch (retryErr) {
        console.error('[Engine] Message delivery retry also failed:', retryErr.message);
      }
    }
  }
}

module.exports = { handleVoiceMessage, handlePhotoMessage, handleBadgeCheck, deliverResponse };
