import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source = readFileSync(process.env.MODEL_RECOVERY_SOURCE || new URL('../programs/resolve-gitlab-issue.cotal.js', import.meta.url), 'utf8');
const functions = source.slice(source.indexOf('function buildPersonaSpec'), source.indexOf('function pickCrossFamilyPlan'));
const plan = { primary: {model:'first'}, fallback: {model:'second'}, secondaryFallback: {model:'third'} };
function fixture(spawnFailure = () => false, turnFailure = () => null) {
  const calls = []; let clock = 0;
  const context = vm.createContext({ log: () => {}, now: () => clock, duration: x => parseInt(x) * (x.endsWith('h') ? 3600000 : x.endsWith('m') ? 60000 : 1),
    spawn: async (spec, options) => { calls.push({spec,options}); if (spawnFailure(calls.length)) throw {code:'429', detail:{execution:'not-started'}}; return {model:spec.model}; },
    notify: async () => {}, turn: async handle => { clock += 1000; const error=turnFailure(handle); if(error) throw error; } });
  vm.runInContext(functions, context);
  return {calls, context, run: () => context.spawnDynamic('reader','claude',plan,'reader','wt',{turns:2,wallClock:'30m'})};
}
{
 const f=fixture(n=>n<3); const result=await f.run(); assert.equal(result.handle.model,'third'); assert.equal(f.calls.length,3);
}
{
 const f=fixture(()=>true); await assert.rejects(f.context.spawnDynamic('reader','claude',{primary:plan.primary,fallback:plan.primary,secondaryFallback:plan.secondaryFallback},'reader','wt',{turns:2,wallClock:'30m'})); assert.equal(f.calls.length,2);
}
{
 const f=fixture(()=>false,h=>h.model==='third'?null:{code:'L4002',detail:{execution:'not-started'}});
 const result=await f.context.turnCandidate(await f.run(),h=>f.context.turn(h),{});
 assert.equal(result.handle.model,'third'); assert.equal(f.calls.length,3);
 assert.equal(f.calls[2].options.permits.wallClock,'1798000ms');
}
for(const error of [{code:'L4002'},{code:'timeout'},{code:'429'}]) {
 const f=fixture(()=>false,()=>error); await assert.rejects(f.context.turnCandidate(await f.run(),h=>f.context.turn(h),{})); assert.equal(f.calls.length,1);
}
assert.match(source,/`qa-\$\{issue\}`, \{ turns: 8, wallClock: "3h" \}/);
assert.ok(45+15+30+15+30+15 < 180);
{
 const f=fixture(()=>false,()=>({code:'L4002',detail:{execution:'not-started'}}));
 const allocation=await f.run(); allocation.recovery.startedAt=-1800000;
 await assert.rejects(f.context.turnCandidate(allocation,h=>f.context.turn(h),{})); assert.equal(f.calls.length,1);
}
{
 const f=fixture(); f.context.spawn=async()=>{throw {code:'timeout'};};
 await assert.rejects(f.run());
}
console.log('model recovery: third candidate, deduplication, safe pre-execution fallback, ambiguous no replay, remaining budget and QA owner wait PASS');
{
 let turns=0;
 const f=fixture(()=>false, h=>++turns===2?{code:'L4002',detail:{execution:'not-started'}}:null);
 let allocation=await f.run();
 allocation=await f.context.turnCandidate(allocation,h=>f.context.turn(h),{});
 allocation=await f.context.turnCandidate(allocation,h=>f.context.turn(h),{});
 assert.equal(f.calls[1].options.permits.turns,1);
 assert.equal(allocation.recovery.usedTurns,2);
}
{
 const runtime=readFileSync(new URL('../../runtime/src/mesh-turn-ask.ts',import.meta.url),'utf8');
 const block=runtime.slice(runtime.indexOf('      const deadlineMs = parseDuration(req.deadline'),runtime.indexOf('      const payload = JSON.stringify({ run: this.binding.runId, step, context, noticeIds:'));
 const check=new Function('parseDuration','req','entry','name','uid','EffectError',block);
 let clock=0;
 const state={binding:{defaultCheckpointTimeout:'45m'},turnsTaken:new Map(),now:()=>clock};
 const entry={spawnedAt:0,permits:{wallClockMs:180*60000,turns:8}};
 const run=minutes=>check.call(state,s=>parseInt(s)*60000,{deadline:`${minutes}m`},entry,'qa','fixture',Error);
 run(45); clock=60*60000; clock+=45*60000; run(30);
 entry.permits.wallClockMs=120*60000; assert.throws(()=>run(30));
 entry.permits.wallClockMs=180*60000; clock=160*60000; assert.throws(()=>run(30));
 console.log('real runtime permit block: QA owner wait fits 3h; old 2h and exhausted deadline rejected PASS');
}
{
 const f=fixture();
 let allocation=await f.run();
 allocation=await f.context.turnCandidate(allocation,h=>f.context.turn(h),{});
 const shifted={primary:plan.primary,fallback:{model:'second',family:'codex'},secondaryFallback:plan.secondaryFallback};
 allocation=await f.context.replanReviewer(allocation,'reader','claude',shifted,'new-review','new-wt',{turns:99,wallClock:'1d'},'claude');
 assert.equal(f.calls[1].options.permits.turns,1);
 assert.equal(f.calls[1].options.permits.wallClock,'1799000ms');
 assert.equal(allocation.recovery.startedAt,0);
 allocation.recovery.usedTurns=2;
 const exhausted=await f.context.replanReviewer(allocation,'reader','claude',plan,'new-review','new-wt',{turns:99,wallClock:'1d'},'codex');
 assert.equal(exhausted.recovery.usedTurns,2);
 assert.equal(f.calls.length,2);
}
{
 const f=fixture(); const allocation=await f.run();
 allocation.recovery.tried=['one','two','three'];
 const retained=await f.context.replanReviewer(allocation,'reader','claude',{primary:{model:'four',family:'codex'}},'new-review','new-wt',{turns:99,wallClock:'1d'},'claude');
 assert.equal(retained.recovery.tried.length,3);
 assert.equal(f.calls.length,1);
}
console.log('author family change preserves lane turns, start, and three-candidate ceiling PASS');
{
 const f=fixture(()=>false,()=>({code:'L4002',detail:{execution:'not-started'}}));
 const allocation=await f.run(); let replacements=0;
 f.context.spawn=async()=>{replacements++;throw {code:'L4008',kind:'worktree'};};
 await assert.rejects(f.context.turnCandidate(allocation,h=>f.context.turn(h),{}));
 assert.equal(replacements,1);
 console.log('live or unknown previous worktree holder blocks replacement; no unsafe retry PASS');
}
{
 const f=fixture(n=>n>1);
 let previous=await f.run();
 previous=await f.context.turnCandidate(previous,h=>f.context.turn(h),{});
 const shifted={primary:plan.primary,fallback:{model:'alternate',family:'codex'},secondaryFallback:{model:'third',family:'kimi'}};
 const retained=await f.context.replanReviewer(previous,'reader','claude',shifted,'new-review','new-wt',{turns:99,wallClock:'1d'},'claude');
 assert.equal(retained.handle,previous.handle);
 assert.equal(retained.recovery.tried.length,3);
 assert.equal(retained.recovery.usedTurns,1);
 assert.equal(f.calls.length,3);
 console.log('unavailable cross-family alternatives preserve independent same-family reviewer and budget PASS');
}
