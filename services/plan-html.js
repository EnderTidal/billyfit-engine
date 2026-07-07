// services/plan-html.js — Generates premium HTML coaching document for print/PDF
// Used by GET /api/plan/html

function buildPlanHTML(plan) {
  const weekCards = plan.weeks.map((w) => {
    const isCurrent = w.week === plan.current_week;
    const isPast = w.week < plan.current_week;
    const statusBadge = isCurrent ? '<span class="badge current">CURRENT WEEK</span>'
      : isPast ? '<span class="badge complete">COMPLETE</span>'
      : '<span class="badge upcoming">UPCOMING</span>';
    const statusClass = isCurrent ? 'week-current' : isPast ? 'week-past' : 'week-future';

    const topicTags = w.curriculum_topics.map(t => '<span class="topic-tag">' + t + '</span>').join('');

    return '<div class="week-card ' + statusClass + '">' +
      '<div class="week-header">' +
        '<div class="week-number">WEEK ' + w.week + '</div>' +
        '<div class="week-title">' + w.title + '</div>' +
        statusBadge +
      '</div>' +
      '<div class="week-body">' +
        '<div class="week-row"><div class="week-label">PILLAR FOCUS</div><div class="week-value">' + w.pillar_focus + '</div></div>' +
        '<div class="week-row"><div class="week-label">UNLOCKS</div><div class="week-value">' + w.pillar_unlocks + '</div></div>' +
        '<div class="week-row"><div class="week-label">WEIGHT TARGET</div><div class="week-value">' + w.weight_target + ' lbs</div></div>' +
        '<div class="week-row"><div class="week-label">CURRICULUM</div><div class="week-value">' + topicTags + '</div></div>' +
        '<div class="week-row"><div class="week-label">SUCCESS METRIC</div><div class="week-value accent">' + w.success_metric + '</div></div>' +
        '<div class="coaching-note">' +
          '<div class="note-icon">&#128016;</div>' +
          '<div class="note-text">' + w.coaching_notes + '</div>' +
        '</div>' +
      '</div>' +
    '</div>';
  }).join('\n');

  return '<!DOCTYPE html>\n' +
'<html lang="en">\n' +
'<head>\n' +
'<meta charset="UTF-8">\n' +
'<meta name="viewport" content="width=device-width, initial-scale=1.0">\n' +
'<title>BillyFit — ' + plan.user_name + '\'s Coaching Plan</title>\n' +
'<style>\n' +
'@import url(\'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap\');\n' +
'* { margin: 0; padding: 0; box-sizing: border-box; }\n' +
'body { font-family: \'Inter\', -apple-system, BlinkMacSystemFont, sans-serif; background: #0D1B2A; color: #F0F0F0; -webkit-font-smoothing: antialiased; padding: 0; }\n' +
'.doc-container { max-width: 800px; margin: 0 auto; padding: 40px 24px 60px; }\n' +
'.doc-header { text-align: center; padding: 48px 24px 40px; border-bottom: 1px solid #1E3350; margin-bottom: 40px; }\n' +
'.doc-brand { font-size: 14px; font-weight: 700; letter-spacing: 4px; text-transform: uppercase; color: #D4940A; margin-bottom: 8px; }\n' +
'.doc-title { font-size: 32px; font-weight: 900; color: #F0F0F0; margin-bottom: 6px; line-height: 1.2; }\n' +
'.doc-subtitle { font-size: 15px; color: #8899AA; font-weight: 500; }\n' +
'.doc-goat { font-size: 48px; margin-bottom: 16px; }\n' +
'.overview { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-bottom: 40px; }\n' +
'.overview-card { background: #132238; border: 1px solid #1E3350; border-radius: 12px; padding: 16px; text-align: center; }\n' +
'.overview-label { font-size: 10px; font-weight: 700; letter-spacing: 2px; text-transform: uppercase; color: #556677; margin-bottom: 6px; }\n' +
'.overview-value { font-size: 22px; font-weight: 800; color: #F0F0F0; }\n' +
'.overview-value.gold { color: #D4940A; }\n' +
'.overview-value.emerald { color: #00D4AA; }\n' +
'.overview-value.small { font-size: 14px; font-weight: 600; }\n' +
'.progress-section { margin-bottom: 40px; }\n' +
'.progress-label { font-size: 12px; font-weight: 700; letter-spacing: 2px; text-transform: uppercase; color: #8899AA; margin-bottom: 10px; }\n' +
'.progress-bar-outer { background: rgba(255,255,255,0.06); border-radius: 8px; height: 10px; overflow: hidden; }\n' +
'.progress-bar-inner { height: 100%; border-radius: 8px; background: linear-gradient(90deg, #D4940A, #F5B731); }\n' +
'.progress-weeks { display: flex; justify-content: space-between; margin-top: 6px; font-size: 10px; color: #556677; font-weight: 600; }\n' +
'.week-card { background: #132238; border: 1px solid #1E3350; border-radius: 16px; margin-bottom: 20px; overflow: hidden; }\n' +
'.week-card.week-current { border-color: #D4940A; box-shadow: 0 0 20px rgba(212, 148, 10, 0.15); }\n' +
'.week-card.week-past { opacity: 0.7; }\n' +
'.week-card.week-future { opacity: 0.85; }\n' +
'.week-header { padding: 16px 20px; display: flex; align-items: center; gap: 12px; border-bottom: 1px solid rgba(255,255,255,0.04); }\n' +
'.week-number { font-size: 11px; font-weight: 800; letter-spacing: 2px; color: #D4940A; }\n' +
'.week-title { font-size: 16px; font-weight: 700; color: #F0F0F0; flex: 1; }\n' +
'.badge { font-size: 9px; font-weight: 700; letter-spacing: 1.5px; text-transform: uppercase; padding: 4px 10px; border-radius: 20px; }\n' +
'.badge.current { background: #D4940A; color: #0D1B2A; }\n' +
'.badge.complete { background: rgba(0,212,170,0.15); color: #00D4AA; }\n' +
'.badge.upcoming { background: rgba(255,255,255,0.06); color: #556677; }\n' +
'.week-body { padding: 16px 20px 20px; }\n' +
'.week-row { display: flex; align-items: baseline; gap: 12px; margin-bottom: 10px; }\n' +
'.week-label { font-size: 10px; font-weight: 700; letter-spacing: 1.5px; text-transform: uppercase; color: #556677; min-width: 110px; flex-shrink: 0; }\n' +
'.week-value { font-size: 14px; font-weight: 500; color: #C8D6E5; line-height: 1.5; }\n' +
'.week-value.accent { color: #00D4AA; font-weight: 600; }\n' +
'.topic-tag { display: inline-block; background: rgba(212, 148, 10, 0.1); color: #D4940A; font-size: 11px; font-weight: 600; padding: 3px 10px; border-radius: 20px; margin: 2px 4px 2px 0; }\n' +
'.coaching-note { display: flex; gap: 10px; margin-top: 14px; padding: 14px; background: rgba(255,255,255,0.02); border-radius: 10px; border-left: 3px solid #D4940A; }\n' +
'.note-icon { font-size: 20px; flex-shrink: 0; }\n' +
'.note-text { font-size: 13px; color: #8899AA; line-height: 1.6; font-style: italic; }\n' +
'.guidance-section { margin-top: 40px; padding-top: 32px; border-top: 1px solid #1E3350; }\n' +
'.guidance-title { font-size: 18px; font-weight: 800; color: #F0F0F0; margin-bottom: 20px; }\n' +
'.guidance-card { background: #132238; border: 1px solid #1E3350; border-radius: 12px; padding: 16px 20px; margin-bottom: 12px; }\n' +
'.guidance-label { font-size: 11px; font-weight: 700; letter-spacing: 1.5px; text-transform: uppercase; margin-bottom: 6px; }\n' +
'.guidance-label.fast { color: #FF4D4D; }\n' +
'.guidance-label.stalled { color: #F59E0B; }\n' +
'.guidance-label.off { color: #8899AA; }\n' +
'.guidance-label.adjust { color: #00D4AA; }\n' +
'.guidance-text { font-size: 13px; color: #C8D6E5; line-height: 1.6; }\n' +
'.doc-footer { margin-top: 48px; padding-top: 24px; border-top: 1px solid #1E3350; text-align: center; }\n' +
'.doc-footer-text { font-size: 11px; color: #556677; line-height: 1.8; }\n' +
'.doc-footer-brand { font-size: 12px; font-weight: 700; color: #D4940A; letter-spacing: 2px; margin-top: 8px; }\n' +
'@media print {\n' +
'  body { background: white; color: #1a1a1a; }\n' +
'  .doc-container { padding: 20px; }\n' +
'  .doc-header { border-bottom-color: #ddd; }\n' +
'  .doc-brand { color: #8B6914; }\n' +
'  .doc-title { color: #1a1a1a; }\n' +
'  .doc-subtitle { color: #666; }\n' +
'  .overview-card { background: #f8f8f8; border-color: #ddd; }\n' +
'  .overview-label { color: #888; }\n' +
'  .overview-value { color: #1a1a1a; }\n' +
'  .overview-value.gold { color: #8B6914; }\n' +
'  .overview-value.emerald { color: #059669; }\n' +
'  .week-card { background: #f8f8f8; border-color: #ddd; break-inside: avoid; }\n' +
'  .week-card.week-current { border-color: #8B6914; box-shadow: none; }\n' +
'  .week-card.week-past { opacity: 1; }\n' +
'  .week-card.week-future { opacity: 1; }\n' +
'  .week-header { border-bottom-color: #eee; }\n' +
'  .week-number { color: #8B6914; }\n' +
'  .week-title { color: #1a1a1a; }\n' +
'  .badge.current { background: #8B6914; }\n' +
'  .badge.complete { background: #e8f8f3; color: #059669; }\n' +
'  .badge.upcoming { background: #f0f0f0; color: #888; }\n' +
'  .week-label { color: #888; }\n' +
'  .week-value { color: #333; }\n' +
'  .week-value.accent { color: #059669; }\n' +
'  .topic-tag { background: #f5f0e0; color: #8B6914; }\n' +
'  .coaching-note { background: #fafafa; border-left-color: #8B6914; }\n' +
'  .note-text { color: #666; }\n' +
'  .guidance-card { background: #f8f8f8; border-color: #ddd; }\n' +
'  .guidance-text { color: #333; }\n' +
'  .progress-bar-outer { background: #eee; }\n' +
'  .progress-bar-inner { background: #8B6914; }\n' +
'  .progress-weeks { color: #888; }\n' +
'  .doc-footer { border-top-color: #ddd; }\n' +
'  .doc-footer-text { color: #888; }\n' +
'  .doc-footer-brand { color: #8B6914; }\n' +
'}\n' +
'</style>\n' +
'</head>\n' +
'<body>\n' +
'<div class="doc-container">\n' +
'  <div class="doc-header">\n' +
'    <div class="doc-goat">&#128016;</div>\n' +
'    <div class="doc-brand">BILLYFIT COACHING</div>\n' +
'    <div class="doc-title">' + plan.user_name + '\'s 6-Week Plan</div>\n' +
'    <div class="doc-subtitle">Generated ' + plan.created_at + ' &middot; Personalized for your body and goals</div>\n' +
'  </div>\n' +
'\n' +
'  <div class="overview">\n' +
'    <div class="overview-card"><div class="overview-label">Start Weight</div><div class="overview-value">' + plan.start_weight + ' lbs</div></div>\n' +
'    <div class="overview-card"><div class="overview-label">Goal Weight</div><div class="overview-value emerald">' + plan.goal_weight + ' lbs</div></div>\n' +
'    <div class="overview-card"><div class="overview-label">Daily Calories</div><div class="overview-value gold">' + plan.calorie_target + '</div></div>\n' +
'    <div class="overview-card"><div class="overview-label">Daily Protein</div><div class="overview-value">' + plan.protein_target + 'g</div></div>\n' +
'    <div class="overview-card"><div class="overview-label">Weekly Target</div><div class="overview-value small">' + plan.weekly_loss_target + '</div></div>\n' +
'    <div class="overview-card"><div class="overview-label">Timeline</div><div class="overview-value small emerald">' + plan.estimated_timeline + '</div></div>\n' +
'  </div>\n' +
'\n' +
'  <div class="progress-section">\n' +
'    <div class="progress-label">Plan Progress — Week ' + plan.current_week + ' of 6</div>\n' +
'    <div class="progress-bar-outer"><div class="progress-bar-inner" style="width: ' + Math.round((plan.current_week / 6) * 100) + '%"></div></div>\n' +
'    <div class="progress-weeks"><span>Week 1</span><span>Week 2</span><span>Week 3</span><span>Week 4</span><span>Week 5</span><span>Week 6</span></div>\n' +
'  </div>\n' +
'\n' +
  weekCards + '\n' +
'\n' +
'  <div class="guidance-section">\n' +
'    <div class="guidance-title">Course Corrections</div>\n' +
'    <div class="guidance-card"><div class="guidance-label fast">LOSING TOO FAST</div><div class="guidance-text">' + plan.guidance.too_fast + '</div></div>\n' +
'    <div class="guidance-card"><div class="guidance-label stalled">STALLED</div><div class="guidance-text">' + plan.guidance.stalled + '</div></div>\n' +
'    <div class="guidance-card"><div class="guidance-label off">OFF TRACK</div><div class="guidance-text">' + plan.guidance.off_track + '</div></div>\n' +
'    <div class="guidance-card"><div class="guidance-label adjust">ADJUSTMENT POINTS</div><div class="guidance-text">' + plan.guidance.adjustment_points + '</div></div>\n' +
'  </div>\n' +
'\n' +
'  <div class="doc-footer">\n' +
'    <div class="doc-footer-text">This plan was generated by BillyFit based on your personal data.<br>Recalculate anytime as your body adapts — Billy will remind you every 2 weeks.</div>\n' +
'    <div class="doc-footer-brand">BILLYFIT &middot; YOUR POCKET COACH</div>\n' +
'  </div>\n' +
'</div>\n' +
'</body>\n' +
'</html>';
}

module.exports = { buildPlanHTML };
