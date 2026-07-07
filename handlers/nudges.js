// LAST MODIFIED: 2026-05-13 — Custom nudge CRUD handler for BillyFit
// DESIGN VERSION: v1 (May 13, 2026)
// Implements: create, list, edit, delete custom user nudges
// handlers/nudges.js — Custom nudge management
// Natural language parsing for time and day patterns.

const db = require("../services/db");

// ──────────────────────────────────────────────
// TIME PARSING
// ──────────────────────────────────────────────

/**
 * Parse natural language time to HH:MM 24h format.
 * Supports: "10am", "3:30pm", "10:00", "3:30 PM", "at 10am", "1500", "15:00"
 * @returns {string|null} HH:MM or null
 */
function parseTime(input) {
  if (!input) return null;
  var s = input.trim().toLowerCase().replace(/^at\s+/, "");

  // "3:30pm", "10:00am", "3:30 pm"
  var m = s.match(/^(\d{1,2}):(\d{2})\s*(am|pm)?$/i);
  if (m) {
    var h = parseInt(m[1], 10);
    var min = parseInt(m[2], 10);
    var ampm = m[3] ? m[3].toLowerCase() : null;
    if (ampm === "pm" && h < 12) h += 12;
    if (ampm === "am" && h === 12) h = 0;
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      return String(h).padStart(2, "0") + ":" + String(min).padStart(2, "0");
    }
  }

  // "10am", "3pm", "10 am"
  m = s.match(/^(\d{1,2})\s*(am|pm)$/i);
  if (m) {
    var h2 = parseInt(m[1], 10);
    var ampm2 = m[2].toLowerCase();
    if (ampm2 === "pm" && h2 < 12) h2 += 12;
    if (ampm2 === "am" && h2 === 12) h2 = 0;
    if (h2 >= 0 && h2 <= 23) {
      return String(h2).padStart(2, "0") + ":00";
    }
  }

  // "1230pm", "130pm", "1230 pm" - digits without colon + am/pm
  m = s.match(/^(\d{3,4})\s*(am|pm)$/i);
  if (m) {
    var raw = m[1];
    var h4 = raw.length === 4 ? parseInt(raw.substring(0, 2), 10) : parseInt(raw.substring(0, 1), 10);
    var min4 = raw.length === 4 ? parseInt(raw.substring(2), 10) : parseInt(raw.substring(1), 10);
    var ampm4 = m[2].toLowerCase();
    if (ampm4 === "pm" && h4 < 12) h4 += 12;
    if (ampm4 === "am" && h4 === 12) h4 = 0;
    if (h4 >= 0 && h4 <= 23 && min4 >= 0 && min4 <= 59) {
      return String(h4).padStart(2, "0") + ":" + String(min4).padStart(2, "0");
    }
  }

  // "1500" military
  m = s.match(/^(\d{4})$/);
  if (m) {
    var h3 = parseInt(m[1].substring(0, 2), 10);
    var min3 = parseInt(m[1].substring(2), 10);
    if (h3 >= 0 && h3 <= 23 && min3 >= 0 && min3 <= 59) {
      return String(h3).padStart(2, "0") + ":" + String(min3).padStart(2, "0");
    }
  }

  return null;
}

/**
 * Format HH:MM to friendly display time.
 */
function formatTime(hhmm) {
  var parts = hhmm.split(":").map(Number);
  var h = parts[0];
  var m = parts[1];
  var ampm = h >= 12 ? "PM" : "AM";
  var hour12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return hour12 + ":" + String(m).padStart(2, "0") + " " + ampm;
}

// ──────────────────────────────────────────────
// DAY PARSING
// ──────────────────────────────────────────────

var DAY_ABBREVS = {
  mon: "mon", monday: "mon", tue: "tue", tuesday: "tue", wed: "wed", wednesday: "wed",
  thu: "thu", thursday: "thu", fri: "fri", friday: "fri", sat: "sat", saturday: "sat",
  sun: "sun", sunday: "sun",
};

/**
 * Parse natural language day patterns.
 * Returns: "daily", "weekdays", "weekends", "mon,wed,fri", etc.
 */
function parseDays(input) {
  if (!input) return "daily";
  var s = input.trim().toLowerCase();

  if (/every\s*day|daily/i.test(s)) return "daily";
  if (/weekday/i.test(s)) return "weekdays";
  if (/weekend/i.test(s)) return "weekends";

  // Extract specific day names
  var found = [];
  var keys = Object.keys(DAY_ABBREVS);
  for (var i = 0; i < keys.length; i++) {
    var word = keys[i];
    var abbrev = DAY_ABBREVS[word];
    if (s.includes(word) && found.indexOf(abbrev) === -1) {
      found.push(abbrev);
    }
  }
  if (found.length > 0) {
    var ORDER = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    found.sort(function(a, b) { return ORDER.indexOf(a) - ORDER.indexOf(b); });
    return found.join(",");
  }

  return "daily";
}

/**
 * Parse recurring type from natural language.
 */
function parseRecurringType(input) {
  if (!input) return "daily";
  var s = input.trim().toLowerCase();
  if (/one[- ]?off|once|just once|one time/i.test(s)) return "one-off";
  if (/bi[- ]?weekly|every (two|2) weeks|fortnightly/i.test(s)) return "biweekly";
  if (/weekly|every week/i.test(s)) return "weekly";
  if (/monthly|every month/i.test(s)) return "monthly";
  if (/quarterly|every (3|three) months/i.test(s)) return "quarterly";
  if (/annual|yearly|every year/i.test(s)) return "annual";
  return "daily";
}

/**
 * Format days for display.
 */
function formatDays(days) {
  if (days === "daily") return "Every day";
  if (days === "weekdays") return "Weekdays";
  if (days === "weekends") return "Weekends";
  var NAMES = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
  return days.split(",").map(function(d) { return NAMES[d.trim()] || d.trim(); }).join(", ");
}

/**
 * Check if today matches the days pattern.
 * @param {string} days - "daily", "weekdays", "weekends", "mon,wed,fri", etc.
 * @returns {boolean}
 */
function matchesToday(days) {
  var now = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  var dow = now.getDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  var dayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  var todayName = dayNames[dow];

  if (days === "daily") return true;
  if (days === "weekdays") return dow >= 1 && dow <= 5;
  if (days === "weekends") return dow === 0 || dow === 6;
  // Specific days: "mon,wed,fri"
  var dayList = days.split(",").map(function(d) { return d.trim().toLowerCase(); });
  return dayList.indexOf(todayName) !== -1;
}

/**
 * Check if today matches the recurring_type schedule.
 * For daily/weekly, we just check the days field.
 * For biweekly/monthly/quarterly/annual, check against created_at.
 */
function matchesRecurring(nudge) {
  if (nudge.recurring_type === "one-off") {
    // One-off: check if one_off_date matches today
    if (nudge.one_off_date) {
      var now = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
      var today = now.toISOString().split("T")[0];
      var nudgeDate = new Date(nudge.one_off_date).toISOString().split("T")[0];
      return today === nudgeDate;
    }
    // No date set — fire today
    return true;
  }

  if (nudge.recurring_type === "daily" || nudge.recurring_type === "weekly") {
    return matchesToday(nudge.days);
  }

  // For biweekly/monthly/quarterly/annual, compute from created_at
  var now2 = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  var created = new Date(nudge.created_at);
  var daysDiff = Math.floor((now2 - created) / 86400000);

  switch (nudge.recurring_type) {
    case "biweekly": return daysDiff % 14 === 0 && matchesToday(nudge.days);
    case "monthly": return now2.getDate() === created.getDate();
    case "quarterly": return now2.getDate() === created.getDate() && Math.abs(now2.getMonth() - created.getMonth()) % 3 === 0;
    case "annual": return now2.getDate() === created.getDate() && now2.getMonth() === created.getMonth();
    default: return matchesToday(nudge.days);
  }
}

// ──────────────────────────────────────────────
// NUDGE CRUD HANDLER
// ──────────────────────────────────────────────

async function handle(input, user) {
  var userId = user.phone_number || user.telegram_id;
  var message = (input.message || input.extracted || "").trim();
  var lowerMsg = message.toLowerCase();

  // === List/show nudges ===
  if (/^(show|list|my)\s*(custom\s*)?(nudge|reminder)s?$/i.test(lowerMsg) || lowerMsg === "nudge_list") {
    return await listNudges(userId);
  }

  // === Delete nudge N ===
  var deleteMatch = lowerMsg.match(/^(?:delete|remove|cancel)\s+(?:nudge|reminder)\s*#?(\d+)/i);
  if (deleteMatch) {
    return await deleteNudge(userId, parseInt(deleteMatch[1], 10));
  }

  // === Edit nudge N ===
  var editMatch = message.match(/^edit\s+(?:nudge|reminder)\s*#?(\d+)\s+(.*)/i);
  if (editMatch) {
    return await editNudge(userId, parseInt(editMatch[1], 10), editMatch[2]);
  }

  // === Pending handler: user providing nudge details ===
  if (user.pending_handler === "nudge_create") {
    return await processNudgeCreation(userId, message);
  }

  if (user.pending_handler === "nudge_edit") {
    var pendingData = user.pending_handler_data ? JSON.parse(user.pending_handler_data) : null;
    if (pendingData && pendingData.nudgeId) {
      return await processNudgeEdit(userId, pendingData.nudgeId, message);
    }
    await db.clearPendingHandler(userId);
    return { response: "That edit expired. Type \"show nudges\" to see your list. \uD83D\uDC10", dbAction: null };
  }

  // === Create nudge: parse natural language ===
  // "remind me to drink water at 10am" / "set a nudge at 3pm to stretch"
  // "nudge me at 10am every day: drink water"
  var createResult = parseCreateMessage(message);
  if (createResult.time && createResult.message) {
    return await createNudge(userId, createResult);
  }

  // If we got here and message looks like a create intent but we couldn't parse time,
  // enter pending_handler to collect details
  if (/remind|nudge|set.*(nudge|reminder)/i.test(lowerMsg)) {
    await db.setPendingHandler(userId, "nudge_create");
    return {
      response: "What do you want to be reminded about, and when?\n\nExample: \"Drink water at 10am every day\"\nOr: \"Stretch at 3:30pm on weekdays\"",
      dbAction: null,
    };
  }

  // Fallback: show list
  return await listNudges(userId);
}

/**
 * Parse a create message for time, days, and nudge text.
 * "remind me to drink water at 10am" -> { message: "drink water", time: "10:00", days: "daily" }
 * "set a nudge at 3pm on weekdays: stretch and move" -> { message: "stretch and move", time: "15:00", days: "weekdays" }
 */
function parseCreateMessage(input) {
  var s = input.trim();
  var result = { message: null, time: null, days: "daily", recurringType: "daily", oneOffDate: null };

  // Extract time first
  var timePatterns = [
    /at\s+(\d{1,4}(?::\d{2})?\s*(?:am|pm))/i,
    /at\s+(\d{1,2}:\d{2})/i,
    /at\s+(\d{4})/i,
    /(\d{1,4}(?::\d{2})?\s*(?:am|pm))/i,
    /(\d{4})(?=\s|$)/i,
  ];

  var timeStr = null;
  var timeMatch = null;
  for (var i = 0; i < timePatterns.length; i++) {
    timeMatch = s.match(timePatterns[i]);
    if (timeMatch) {
      timeStr = timeMatch[1];
      break;
    }
  }

  if (timeStr) {
    result.time = parseTime(timeStr);
  }

  if (!result.time) return result;

  // Extract days pattern
  if (/every\s*day|daily/i.test(s)) result.days = "daily";
  else if (/weekday/i.test(s)) result.days = "weekdays";
  else if (/weekend/i.test(s)) result.days = "weekends";
  else if (/one[- ]?off|once|just once|one time/i.test(s)) {
    result.recurringType = "one-off";
    result.days = "one-off";
  } else {
    result.days = parseDays(s);
  }

  result.recurringType = parseRecurringType(s);

  // Extract the nudge message: remove time/day/keyword noise
  var msg = s;
  // Remove common prefixes
  msg = msg.replace(/^(?:remind\s+me\s+to|set\s+(?:a\s+)?(?:nudge|reminder)\s*(?:to|for|:)?|nudge\s+me\s+(?:to|at)?|add\s+(?:a\s+)?(?:nudge|reminder)\s*(?:to|for|:)?)\s*/i, "");
  // Remove time references
  msg = msg.replace(/\b(?:at\s+)?\d{1,4}(?::\d{2})?\s*(?:am|pm)\b/gi, "");
  msg = msg.replace(/\b(?:at\s+)\d{4}\b/gi, "");
  msg = msg.replace(/\b(?:at\s+)\d{1,2}:\d{2}\b/gi, "");
  // Remove day references
  msg = msg.replace(/\b(?:every\s*day|daily|on\s+)?(?:weekdays?|weekends?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?)\b/gi, "");
  msg = msg.replace(/\b(?:every|on|each)\s+/gi, "");
  msg = msg.replace(/\b(?:one[- ]?off|once|just once)\b/gi, "");
  // Remove dangling "and", commas, colons
  msg = msg.replace(/^[\s,:;\-]+|[\s,:;\-]+$/g, "").replace(/\s{2,}/g, " ").trim();

  if (msg.length >= 2) {
    result.message = msg.charAt(0).toUpperCase() + msg.slice(1);
  }

  return result;
}

/**
 * Process nudge creation from pending handler (user typed free text)
 */
async function processNudgeCreation(userId, message) {
  var parsed = parseCreateMessage(message);
  if (parsed.time && parsed.message) {
    await db.clearPendingHandler(userId);
    return await createNudge(userId, parsed);
  }

  // Try to salvage: if they just typed a message with no time
  if (!parsed.time) {
    return {
      response: "I need a time for that nudge. Try: \"" + message + " at 10am\"",
      dbAction: null,
    };
  }
  if (!parsed.message) {
    return {
      response: "What should the nudge say? Try: \"Drink water at 10am\"",
      dbAction: null,
    };
  }

  await db.clearPendingHandler(userId);
  return { response: "Could not parse that. Try: \"Drink water at 10am on weekdays\" \uD83D\uDC10", dbAction: null };
}

/**
 * Create a new custom nudge.
 */
async function createNudge(userId, parsed) {
  // Check limit: max 20 active nudges per user
  var countRes = await db.queryOne(
    "SELECT COUNT(*) as cnt FROM user_nudges WHERE user_id = $1 AND active = true",
    [userId]
  );
  if (parseInt(countRes.cnt) >= 20) {
    return { response: "You have 20 active nudges already. Delete some first. \uD83D\uDC10", dbAction: null };
  }

  var nudgeMsg = parsed.message || "Custom nudge";
  var oneOffDate = parsed.recurringType === "one-off" ? parsed.oneOffDate || null : null;

  await db.query(
    "INSERT INTO user_nudges (user_id, message, nudge_time, days, recurring_type, one_off_date) VALUES ($1, $2, $3, $4, $5, $6)",
    [userId, nudgeMsg, parsed.time, parsed.days, parsed.recurringType, oneOffDate]
  );

  await db.clearPendingHandler(userId);

  var display = formatTime(parsed.time) + " " + formatDays(parsed.days);
  return {
    response: "Nudge set: \"" + nudgeMsg + "\"\nSchedule: " + display + " \u23F0\n\nType \"show nudges\" to see all your nudges. \uD83D\uDC10",
    dbAction: "nudge_created",
  };
}

/**
 * List all active nudges for a user.
 */
async function listNudges(userId) {
  var result = await db.query(
    "SELECT id, message, nudge_time, days, recurring_type, one_off_date FROM user_nudges WHERE user_id = $1 AND active = true ORDER BY nudge_time",
    [userId]
  );
  var rows = result.rows || result;

  if (rows.length === 0) {
    return {
      response: "No custom nudges set. You can add one:\n\"Remind me to drink water at 10am\"\n\"Set a nudge at 3pm on weekdays: stretch\" \uD83D\uDC10",
      dbAction: null,
    };
  }

  var resp = "\u23F0 Your Custom Nudges:\n\n";
  for (var i = 0; i < rows.length; i++) {
    var n = rows[i];
    var time = formatTime(String(n.nudge_time).substring(0, 5));
    var days = formatDays(n.days);
    resp += (i + 1) + ". \"" + n.message + "\"\n   " + time + " \u2022 " + days;
    if (n.recurring_type !== "daily" && n.recurring_type !== "weekly") {
      resp += " (" + n.recurring_type + ")";
    }
    resp += "\n\n";
  }

  resp += "Edit: \"edit nudge 1 at 11am\"\nDelete: \"delete nudge 1\"";
  return { response: resp.trim(), dbAction: null };
}

/**
 * Soft-delete a nudge by position number.
 */
async function deleteNudge(userId, position) {
  // Get active nudges sorted by time to map position -> id
  var result = await db.query(
    "SELECT id, message FROM user_nudges WHERE user_id = $1 AND active = true ORDER BY nudge_time",
    [userId]
  );
  var rows = result.rows || result;

  if (position < 1 || position > rows.length) {
    return { response: "Invalid nudge number. Type \"show nudges\" to see the list. \uD83D\uDC10", dbAction: null };
  }

  var nudge = rows[position - 1];
  await db.query(
    "UPDATE user_nudges SET active = false, updated_at = NOW() WHERE id = $1",
    [nudge.id]
  );

  return {
    response: "Deleted nudge #" + position + " (\"" + nudge.message + "\"). \uD83D\uDC10",
    dbAction: "nudge_deleted",
  };
}

/**
 * Edit a nudge. Supports changing time, days, or message.
 * "edit nudge 1 at 11am" — change time
 * "edit nudge 1 on weekdays" — change days
 * "edit nudge 1 message: Take vitamins" — change message
 */
async function editNudge(userId, position, changes) {
  var result = await db.query(
    "SELECT id, message, nudge_time, days FROM user_nudges WHERE user_id = $1 AND active = true ORDER BY nudge_time",
    [userId]
  );
  var rows = result.rows || result;

  if (position < 1 || position > rows.length) {
    return { response: "Invalid nudge number. Type \"show nudges\" to see the list. \uD83D\uDC10", dbAction: null };
  }

  var nudge = rows[position - 1];
  var updates = [];
  var vals = [];
  var idx = 1;

  // Parse time change
  var newTime = parseTime(changes);
  if (newTime) {
    updates.push("nudge_time = $" + idx);
    vals.push(newTime);
    idx++;
  }

  // Parse days change
  if (/weekday|weekend|every|daily|monday|tuesday|wednesday|thursday|friday|saturday|sunday/i.test(changes)) {
    var newDays = parseDays(changes);
    updates.push("days = $" + idx);
    vals.push(newDays);
    idx++;
  }

  // Parse message change
  var msgMatch = changes.match(/(?:message|text|say):\s*(.+)/i);
  if (msgMatch) {
    updates.push("message = $" + idx);
    vals.push(msgMatch[1].trim());
    idx++;
  }

  if (updates.length === 0) {
    // Could not parse — enter pending handler for freeform edit
    await db.setPendingHandler(userId, "nudge_edit", JSON.stringify({ nudgeId: nudge.id }));
    return {
      response: "What do you want to change for nudge #" + position + " (\"" + nudge.message + "\")?\n\nYou can change:\n- Time: \"at 11am\"\n- Days: \"on weekdays\"\n- Message: \"message: Take vitamins\"",
      dbAction: null,
    };
  }

  updates.push("updated_at = NOW()");
  vals.push(nudge.id);
  await db.query(
    "UPDATE user_nudges SET " + updates.join(", ") + " WHERE id = $" + idx,
    vals
  );

  return {
    response: "Updated nudge #" + position + ". \uD83D\uDC10",
    dbAction: "nudge_edited",
  };
}

/**
 * Process a pending nudge edit (freeform text).
 */
async function processNudgeEdit(userId, nudgeId, message) {
  var updates = [];
  var vals = [];
  var idx = 1;

  var newTime = parseTime(message);
  if (newTime) {
    updates.push("nudge_time = $" + idx);
    vals.push(newTime);
    idx++;
  }

  if (/weekday|weekend|every|daily|monday|tuesday|wednesday|thursday|friday|saturday|sunday/i.test(message)) {
    updates.push("days = $" + idx);
    vals.push(parseDays(message));
    idx++;
  }

  // If no time/days parsed, treat entire message as new nudge text
  if (updates.length === 0) {
    updates.push("message = $" + idx);
    vals.push(message.trim());
    idx++;
  }

  updates.push("updated_at = NOW()");
  vals.push(nudgeId);
  await db.query(
    "UPDATE user_nudges SET " + updates.join(", ") + " WHERE id = $" + idx,
    vals
  );

  await db.clearPendingHandler(userId);
  return { response: "Nudge updated. Type \"show nudges\" to see your list. \uD83D\uDC10", dbAction: "nudge_edited" };
}

// ──────────────────────────────────────────────
// EXPORTS (used by nudge-scheduler for tick check)
// ──────────────────────────────────────────────

module.exports = { handle, matchesToday, matchesRecurring, parseTime, formatTime };
