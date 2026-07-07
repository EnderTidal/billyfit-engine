// LAST MODIFIED: 2026-05-09 — getTodayTargets() — per-day cal/protein from schedule or flat targets
// utils/daily-targets.js — Shared helper for calorie cycling
// Returns today's calorie/protein targets based on per-day schedule or flat targets

function getTodayTargets(user) {
  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  const today = days[now.getDay()];

  const cal = user.cal_schedule ? (user.cal_schedule[today] || user.calorie_target) : user.calorie_target;
  const protein = user.protein_schedule ? (user.protein_schedule[today] || user.protein_target) : user.protein_target;
  const isCustomDay = !!(user.cal_schedule && user.cal_schedule[today]);

  // Weekly average
  let weeklyAvgCal = user.calorie_target;
  if (user.cal_schedule) {
    const vals = Object.values(user.cal_schedule);
    weeklyAvgCal = Math.round(vals.reduce((s, v) => s + v, 0) / vals.length);
  }

  let weeklyAvgProtein = user.protein_target;
  if (user.protein_schedule) {
    const vals = Object.values(user.protein_schedule);
    weeklyAvgProtein = Math.round(vals.reduce((s, v) => s + v, 0) / vals.length);
  }

  // Day label for display
  const dayLabels = { sun: 'Sun', mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat' };
  const dayLabel = dayLabels[today] || today;

  return { cal, protein, isCustomDay, today, dayLabel, weeklyAvgCal, weeklyAvgProtein };
}

module.exports = { getTodayTargets };
