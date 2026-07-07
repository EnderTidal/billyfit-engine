// LAST MODIFIED: 2026-05-10 — Curriculum lesson listing and navigation
// DESIGN VERSION: v2 (May 10, 2026)
// Implements: curriculum browser, week/lesson navigation
// Missing: none — current
// Last reviewed: 2026-05-10
// handlers/lessons.js — Lessons browser: browse past curriculum lessons
const fs = require("fs");
const path = require("path");

// Same mapping as scheduler.js PILLAR_ORDER
const PILLAR_ORDER = ["activation", "food", "exercise", "journal", "journal-qt", "meditation"];
const WEEK_NAMES = {
  1: "Sleep",
  2: "Food",
  3: "Exercise",
  4: "Journal",
  5: "Religious Meditation",
  6: "Meditation",
};

function loadCurriculum(week) {
  const pillar = PILLAR_ORDER[week - 1];
  if (!pillar) return null;
  const filePath = path.join(__dirname, "..", "curriculum", `week${week}-${pillar}.json`);
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch (e) {
    console.error(`[Lessons] Failed to load week ${week}:`, e.message);
    return null;
  }
}

async function handle(input, user) {
  const message = (input.extracted || input.message || "").trim();

  const currentWeek = user.curriculum_week || 1;
  const currentDay = user.curriculum_day || 1;

  // Show week menu
  if (message === "lessons_menu" || message === "lessons_menu_back") {
    const keyboard = [];
    for (let w = 1; w <= currentWeek; w++) {
      keyboard.push([{
        text: "Week " + w + ": " + (WEEK_NAMES[w] || "Week " + w),
        callback_data: "lesson_week_" + w,
      }]);
    }
    return {
      response: "\ud83d\udcda Your Lessons\n\nTap a week to review:",
      dbAction: null,
      keyboard,
    };
  }

  // Show days for a week
  if (message.startsWith("lesson_week_")) {
    const week = parseInt(message.replace("lesson_week_", ""), 10);
    if (week < 1 || week > 6) return { response: "Invalid week.", dbAction: null };

    const curriculum = loadCurriculum(week);
    if (!curriculum) return { response: "Curriculum not found for week " + week + ".", dbAction: null };

    // Completed weeks show all days; current week shows up to current day
    const maxDay = week < currentWeek ? 7 : currentDay;

    const keyboard = [];
    for (let d = 0; d < Math.min(maxDay, curriculum.days.length); d++) {
      const day = curriculum.days[d];
      keyboard.push([{
        text: "Day " + (d + 1) + ": " + day.title,
        callback_data: "lesson_day_" + week + "_" + (d + 1),
      }]);
    }
    keyboard.push([{ text: "\u2190 Back to Weeks", callback_data: "lessons_menu_back" }]);

    return {
      response: "\ud83d\udcda Week " + week + ": " + (curriculum.pillar || WEEK_NAMES[week]) + "\n\nTap a day to review:",
      dbAction: null,
      keyboard,
    };
  }

  // Show a specific lesson
  if (message.startsWith("lesson_day_")) {
    const parts = message.replace("lesson_day_", "").split("_");
    const week = parseInt(parts[0], 10);
    const day = parseInt(parts[1], 10);

    const curriculum = loadCurriculum(week);
    if (!curriculum || !curriculum.days[day - 1]) {
      return { response: "Lesson not found.", dbAction: null };
    }

    const lesson = curriculum.days[day - 1];

    let text = "\ud83d\udcd6 Week " + week + ", Day " + day + ": " + lesson.title + "\n\n";
    text += lesson.lesson + "\n\n";
    if (lesson.action) text += "\ud83c\udfaf Action: " + lesson.action + "\n\n";
    if (lesson.challenge) text += "\ud83d\udcaa Challenge: " + lesson.challenge;

    const keyboard = [
      [{ text: "\u2190 Back to Week " + week, callback_data: "lesson_week_" + week }],
    ];

    return { response: text, dbAction: null, keyboard };
  }

  return { response: "Tap \ud83d\udcda Lessons to browse your curriculum.", dbAction: null };
}

module.exports = { handle };
