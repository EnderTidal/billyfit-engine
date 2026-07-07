// services/plan-generator.js — Personalized 6-week coaching plan generator
// Generates a plan from coach_users data: progressive pillar unlock, weight targets, curriculum mapping

const PILLAR_WEEKS = [
  {
    week: 1,
    title: 'Foundation — Sleep',
    pillar_focus: 'Sleep',
    pillar_unlocks: 'Sleep (active from day 1)',
    curriculum_topics: ['Environment design', 'Temperature & darkness', 'Phone-free bedroom', 'Caffeine cutoff rule'],
    success_metric: '7/7 sleep logged, bedroom cool & dark',
    coaching_notes: "This week is about building ONE habit. Don't try to fix everything. Just fix your sleep environment. Cool room, dark room, same time every night. That's it.",
  },
  {
    week: 2,
    title: 'Fuel Management — Food',
    pillar_focus: 'Food',
    pillar_unlocks: 'Food unlocks (Sleep + Food active)',
    curriculum_topics: ['Calorie awareness', 'Protein prioritization', 'Meal logging basics', 'Photo food tracking'],
    success_metric: '5/7 food logged, hit protein target 4+ days',
    coaching_notes: "You don't need a meal plan. You need awareness. Log what you eat — photos work. Hit your protein target and stay near your calorie number. Perfection isn't the goal; honesty is.",
  },
  {
    week: 3,
    title: 'Movement — Exercise',
    pillar_focus: 'Exercise',
    pillar_unlocks: 'Exercise unlocks (Sleep + Food + Exercise active)',
    curriculum_topics: ['Movement vs perfection', 'Progressive overload basics', 'Recovery importance', 'Step count foundation'],
    success_metric: '4/7 exercise logged, 7000+ avg steps',
    coaching_notes: "Exercise doesn't mean destroy yourself. A 20-minute walk counts. A bodyweight circuit counts. The goal is MOVEMENT — consistent, sustainable movement. Build the habit before you build the intensity.",
  },
  {
    week: 4,
    title: 'Clarity — Journal',
    pillar_focus: 'Journal',
    pillar_unlocks: 'Journal unlocks (4 pillars active)',
    curriculum_topics: ['Daily processing', 'Stress-to-page transfer', 'Pattern recognition', 'Gratitude practice'],
    success_metric: '5/7 journal entries, any format',
    coaching_notes: "Journaling isn't about writing poetry. It's about clearing your mental tabs. Even three sentences count. What happened, how you felt, what you'll do tomorrow. That's it.",
  },
  {
    week: 5,
    title: 'Stillness — Religious Meditation',
    pillar_focus: 'Religious Meditation',
    pillar_unlocks: 'Religious Meditation unlocks (5 pillars active)',
    curriculum_topics: ['Intentional stillness', 'Screen-free windows', 'Nature and reflection', 'Decision clarity'],
    success_metric: '4/7 religious meditation logged, 10+ min each',
    coaching_notes: "This is the pillar people skip — and it's the one that makes everything else click. 10 minutes of intentional quiet. No phone, no podcast, no input. Just you and your thoughts. The clarity that comes from this is the real performance hack.",
  },
  {
    week: 6,
    title: 'Integration — Meditation',
    pillar_focus: 'Meditation',
    pillar_unlocks: 'Meditation unlocks (all 6 pillars active)',
    curriculum_topics: ['Breathwork basics', 'Parasympathetic activation', 'Body scan technique', 'Full Base 6 integration'],
    success_metric: '4/7 meditation logged, full Base 6 score 4+ three times',
    coaching_notes: "All six pillars are live. This isn't about being perfect at all of them — it's about running the full system. Some days you'll hit 6/6. Most days you'll hit 4 or 5. That's winning. The goal is never perfection. The goal is the trend.",
  },
];

const GUIDANCE = {
  too_fast: "Losing more than 2% per week? You're likely losing muscle. Increase calories by 200 and add protein. Sustainable beats fast.",
  stalled: "2+ weeks with no change? Check: Are you logging accurately? Has your activity dropped? Time to recalculate — Billy can help.",
  off_track: "Missed a few days? Don't restart. Just log your next meal. The streak doesn't matter — the trend does.",
  adjustment_points: "Every 2 weeks, Billy will offer to recalculate your plan based on actual progress.",
};

function generatePlan(user) {
  const startWeight = user.start_weight || user.current_weight || 200;
  const goalWeight = user.goal_weight || startWeight - 20;
  const calorieTarget = user.calorie_target || 1800;
  const proteinTarget = user.protein_target || 150;
  const firstName = user.first_name || 'Friend';
  const goalType = user.goal_type || 'lose_weight';
  const curriculumWeek = user.curriculum_week || 1;

  // Calculate 1% weekly loss targets (compounding)
  const weeklyTargets = [];
  let w = startWeight;
  for (let i = 0; i < 6; i++) {
    w = w * 0.99; // 1% loss
    weeklyTargets.push(Math.round(w * 10) / 10);
  }

  // Estimated total timeline to goal
  const totalLossNeeded = startWeight - goalWeight;
  let weeksToGoal = 0;
  let simWeight = startWeight;
  if (totalLossNeeded > 0) {
    while (simWeight > goalWeight && weeksToGoal < 100) {
      simWeight *= 0.99;
      weeksToGoal++;
    }
  }
  const estimatedTimeline = totalLossNeeded > 0
    ? `${weeksToGoal} weeks to goal`
    : goalType === 'build_muscle' ? 'Ongoing — muscle building is a marathon'
    : 'Maintenance mode — keep running the system';

  // Weekly loss description
  const weeklyLossLbs = Math.round(startWeight * 0.01 * 10) / 10;
  const weeklyLossTarget = totalLossNeeded > 0
    ? `1% body weight (~${weeklyLossLbs} lbs/week initially)`
    : 'Maintenance — sustain current weight';

  const weeks = PILLAR_WEEKS.map((pw, idx) => ({
    ...pw,
    weight_target: weeklyTargets[idx],
  }));

  const now = new Date();
  const pacific = new Date(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  const createdAt = pacific.toISOString().split('T')[0];

  return {
    user_name: firstName,
    created_at: createdAt,
    start_weight: startWeight,
    goal_weight: goalWeight,
    weekly_loss_target: weeklyLossTarget,
    calorie_target: calorieTarget,
    protein_target: proteinTarget,
    estimated_timeline: estimatedTimeline,
    current_week: Math.min(curriculumWeek, 6),
    weeks,
    guidance: GUIDANCE,
  };
}

module.exports = { generatePlan };
