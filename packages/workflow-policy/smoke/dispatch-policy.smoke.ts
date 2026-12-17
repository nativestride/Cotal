import assert from "node:assert/strict";
import { evaluateFrontier, parseDispatchPolicy, zonesCollide, mergeSquash, type FrontierTask } from "../src/dispatch-policy.js";
const policy = parseDispatchPolicy({
  version: 1,
  cooldownSeconds: 30,
  collisionMode: "sequential-sql",
  ordering: "priority-transitive-taskId",
  migrationDirectories: ["test-changes"],
  migrationSuffixes: ["-test-ddl"],
  merge: { defaultSquash: false, namespaces: {} },
});
const issue=(taskId:number, extra:Partial<FrontierTask>={}):FrontierTask=>({namespace:"p",taskId:String(taskId),ready:true,zones:["src"],hasAcceptance:true,openBlockers:[],...extra});
const evaluate=(tasks:FrontierTask[])=>evaluateFrontier({nowEpoch:100,tasks},policy);
assert.equal(zonesCollide(["src"],["src"],policy),false);
assert.equal(zonesCollide(["db/test-changes/001.sql"],["db/test-changes/002.sql"],policy),true);
assert.equal(zonesCollide(["db/test-changes/readme.md"],["db/test-changes"],policy),false);
assert.deepEqual(evaluate([issue(2),issue(1),issue(3,{openBlockers:[{namespace:"p",taskId:"2"}]}),issue(4,{openBlockers:[{namespace:"p",taskId:"3"}]})]).frontier.map(i=>i.taskId),["2","1"]);
assert.deepEqual(evaluate([issue(2),issue(1,{priority:0})]).frontier.map(i=>i.taskId),["1","2"]);
assert.equal(evaluate([issue(1),issue(1,{namespace:"other"})]).frontier.length,2);
assert.ok(evaluate([issue(1,{openBlockers:[{namespace:"other",taskId:"1"}]})]).decisions[0].reasons.includes("dependencies"));
assert.ok(evaluate([issue(1,{openBlockers:[{namespace:"p",taskId:"2"}]}),issue(2,{openBlockers:[{namespace:"p",taskId:"1"}]})]).decisions.every(d=>d.reasons.includes("dependency-cycle")));
assert.equal(evaluate([issue(1,{zones:["db/test-changes"]}),issue(2,{active:true,zones:["db/test-changes"],mrPaths:["src/a.ts"]})]).frontier.length,1);
assert.equal(evaluate([issue(1,{zones:["db/test-changes"]}),issue(2,{active:true,zones:["src"],mrPaths:["db/test-changes/001.sql"]})]).frontier.length,0);
assert.equal(evaluate([issue(1),issue(2,{mrPaths:null})]).frontier.length,0);
assert.equal(evaluate([issue(1),issue(2,{mrPaths:[]})]).frontier.length,1);
assert.equal(evaluate([issue(1,{lastDispatchEpoch:71})]).frontier.length,0);
assert.equal(evaluate([issue(1,{lastDispatchEpoch:70})]).frontier.length,1);
for (const extra of [{hasAcceptance:false},{zones:[]},{humanRequired:true},{active:true}]) assert.equal(evaluate([issue(1,extra)]).frontier.length,0);
assert.deepEqual(evaluate([issue(2,{zones:["db/test-changes"]}),issue(1,{zones:["db/test-changes"]})]).nonCollidingBatch,[{namespace:"p",taskId:"1"}]);
assert.equal(evaluate([issue(1)]).policyHash,evaluate([issue(2)]).policyHash);
assert.equal(mergeSquash({...policy,merge:{defaultSquash:true,namespaces:{other:false}}},"other"),false);
assert.throws(()=>parseDispatchPolicy({...policy,extra:true}));
assert.throws(()=>parseDispatchPolicy({...policy,version:2}));
assert.equal(zonesCollide(["db/versions/1.sql"],["db/versions/2.sql"],{...policy,migrationDirectories:["versions"]}),true);
console.log("dispatch policy parity fixtures passed");
assert.equal(zonesCollide(["src"],["src/a.ts"],{...policy,collisionMode:"exclusive-paths"}),true);
assert.equal(zonesCollide(["db/test-changes"],["db/test-changes"],{...policy,collisionMode:"none"}),false);
assert.deepEqual(evaluate([issue(1,{taskId:"alpha"}),issue(2,{taskId:"beta"})]).frontier.map(i=>i.taskId),["alpha","beta"]);
