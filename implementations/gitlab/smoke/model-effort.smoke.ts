import assert from 'node:assert/strict';
import { selectIssueModelPlan } from '../src/model-routing.js';
for (const difficulty of ['D1', 'D2', 'D3', 'D4'] as const) {
  const plan = selectIssueModelPlan({ securitySensitive: false,
    difficulty, priority: 'normal', implementerKind: 'dev',
    availability: { claudeAvailable: true, claudeHeadroomPct: 90, codexAvailable: true, codexHeadroomPct: 90, antigravityAvailable: true, antigravityHeadroomPct: 90 },
  });
  for (const role of ['ciFixer', 'docsWriter'] as const) {
    const slots = [plan[role].primary, plan[role].fallback, plan[role].secondaryFallback].filter(Boolean);
    assert.equal(slots.length, 3);
    assert.equal(new Set(slots.map(slot => slot!.family)).size, 3);
    for (const slot of slots) assert.equal(slot!.variant, 'low');
  }
}
console.log('model effort: CI/docs low; three distinct eligible families across D1–D4 PASS');
for (const headroom of [10, 90]) {
  for (const difficulty of ['D1', 'D2', 'D4'] as const) {
    const availability = { claudeAvailable: true, claudeHeadroomPct: headroom, codexAvailable: true, codexHeadroomPct: headroom, antigravityAvailable: true, antigravityHeadroomPct: headroom, kimiAvailable: true, kimiHeadroomPct: headroom, grokAvailable: true, grokHeadroomPct: headroom, fableAvailable: true, fableHeadroomPct: headroom };
    const p = selectIssueModelPlan({ securitySensitive: false, difficulty, priority: 'normal', implementerKind: 'dev', availability });
    for (const matrix of [p.qaGate, p.docsReview, p.codeReview]) {
      for (const pair of Object.values(matrix)) assert.ok(pair.secondaryFallback, `${difficulty}/${headroom} missing third`);
    }
  }
}
for (const family of ['claude', 'codex', 'antigravity'] as const) {
  const availability = { claudeAvailable: false, claudeHeadroomPct: 0, codexAvailable: false, codexHeadroomPct: 0, antigravityAvailable: false, antigravityHeadroomPct: 0, [`${family}Available`]: true, [`${family}HeadroomPct`]: 90, antigravityOpusAvailable: false };
  const p = selectIssueModelPlan({ securitySensitive: false,difficulty:'D3',priority:'normal',implementerKind:'dev_data',availability});
  for (const slot of [p.implementer.primary,p.implementer.fallback,p.implementer.secondaryFallback].filter(Boolean)) assert.equal(slot!.family,family);
}
console.log('low reserve and high-risk review third candidates; dev_data unavailable families excluded PASS');
