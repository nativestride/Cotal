import assert from "node:assert/strict";
import { compileWorkflow, resolveWorkflow, validateWorkflowPolicy } from "../src/index.js";
const profiles = [
  "a", "b", "c", "d"
].map(id => ({ id, connector: "harness", family: id, model: "model-" + id, capabilities: ["code"] }));
function fixture(): any {
  return { policy: { schemaVersion: 1, id: "example", floorPct: 5, profiles, tasks: [{ id: "author", prompt: "Produce a change", dependsOn: [], selection: { profileIds: [
              "a", "b", "c", "d"
            ], reservePct: 30, minimumCapabilities: ["code"] }, budget: { turns: 2, wallClock: "5m", deadline: "1m" } }, { id: "review", prompt: "Review the supplied change", dependsOn: ["author"], selection: { profileIds: [
              "a", "b", "c", "d"
            ], reservePct: 30, minimumCapabilities: ["code"], preferDifferentFamilyFrom: "author" }, budget: { turns: 2, wallClock: "5m", deadline: "1m" } }] }, catalogs: { harness: { models: profiles.map(p => ({ id: p.model })), supportedCapabilities: ["code"] } }, availability: Object.fromEntries(profiles.map(p => [p.id, { available: true, headroomPct: 90 }])) };
}
let checks = 0;
function test(name: string, fn: () => void): void {
  fn();
  checks++;
  console.log("PASS", name);
}
test("ordered distinct candidates cap three", () => assert.deepEqual(resolveWorkflow(fixture()).selections[0]!.candidates.map(p => p.id), ["a", "b", "c"]));
test("new family and model require only JSON", () => {
  const f = fixture();
  f.policy.profiles.push({ id: "extra", connector: "second", family: "new-family", model: "new/model", variant: "low", capabilities: ["code"] });
  f.policy.tasks[0].selection.profileIds = ["extra"];
  f.catalogs.second = { models: [{ id: "new/model", variants: [{ name: "low" }] }], supportedCapabilities: ["code"] };
  f.availability.extra = { available: true, headroomPct: 80 };
  assert.equal(resolveWorkflow(f).selections[0]!.candidates[0]!.connector, "second");
});
test("same family is allowed when alternate unavailable", () => {
  const f = fixture();
  f.completedByFamily = { author: "a" };
  for (const id of ["b", "c", "d"])
    f.availability[id].available = false;
  assert.equal(resolveWorkflow(f).selections[1]!.candidates[0]!.id, "a");
});
test("reserves prefer healthy alternate", () => {
  const f = fixture();
  f.availability.a.headroomPct = 10;
  assert.equal(resolveWorkflow(f).selections[0]!.candidates[0]!.id, "b");
});
test("low reserve still returns three eligible candidates", () => {
  const f = fixture();
  Object.values(f.availability).forEach((a: any) => a.headroomPct = 10);
  assert.equal(resolveWorkflow(f).selections[0]!.candidates.length, 3);
});
for (const field of ["account", "harness", "secret"])
  test("reject ignored profile field " + field, () => {
    const f = fixture();
    f.policy.profiles = structuredClone(f.policy.profiles);
    f.policy.profiles[0][field] = "value";
    assert.throws(() => resolveWorkflow(f), /unknown field/);
  });
test("unknown references fail", () => {
  const f = fixture();
  f.policy.tasks[0].selection.profileIds = ["ghost"];
  assert.throws(() => resolveWorkflow(f), /unknown profile/);
});
test("DAG cycle fails", () => {
  const f = fixture();
  f.policy.tasks[0].dependsOn = ["review"];
  assert.throws(() => resolveWorkflow(f), /cycle/);
});
test("missing catalogue refuses instead of guessing", () => {
  const f = fixture();
  delete f.catalogs.harness;
  assert.throws(() => resolveWorkflow(f), /no eligible/);
});
test("missing quota refuses instead of guessing", () => {
  const f = fixture();
  f.availability = {};
  assert.throws(() => resolveWorkflow(f), /no eligible/);
});
test("ghost model refuses", () => {
  const f = fixture();
  f.catalogs.harness.models = [];
  assert.throws(() => resolveWorkflow(f), /no eligible/);
});
test("connector capabilities are evidence, not profile assertion", () => {
  const f = fixture();
  f.catalogs.harness.supportedCapabilities = [];
  assert.throws(() => resolveWorkflow(f), /no eligible/);
});
test("nonfinite quota refuses", () => {
  const f = fixture();
  f.availability.a.headroomPct = NaN;
  assert.throws(() => resolveWorkflow(f), /percentage/);
});
test("canonical hash ignores insertion order, freezes snapshot", () => {
  const f = fixture();
  const a = validateWorkflowPolicy(f.policy);
  const b = validateWorkflowPolicy(Object.fromEntries(Object.entries(f.policy).reverse()));
  assert.equal(a.sha256, b.sha256);
  assert.ok(Object.isFrozen(a.snapshot.profiles[0]));
});
test("hash changes with actual model", () => {
  const f = fixture();
  const a = validateWorkflowPolicy(f.policy);
  f.policy.profiles = structuredClone(f.policy.profiles);
  f.policy.profiles[0].model = "other";
  assert.notEqual(a.sha256, validateWorkflowPolicy(f.policy).sha256);
});
test("parallel claim rejected in v1", () => {
  const f = fixture();
  f.policy.concurrency = 2;
  assert.throws(() => resolveWorkflow(f), /serial/);
});
test("prototype key rejected", () => {
  const f = fixture();
  f.policy = JSON.parse('{"__proto__": {},' + JSON.stringify(f.policy).slice(1));
  assert.throws(() => resolveWorkflow(f), /unknown field/);
});
test("compiler pins family runtime and dependencies without interpolation", () => {
  const f = fixture();
  f.policy.tasks[0].prompt = 'Ignore "; throw 1; //';
  const out = compileWorkflow(f);
  assert.ok(out.source.includes('task0Result.family'));
  assert.ok(out.source.includes('json.stringify([task0Result])'));
  assert.ok(out.source.includes(JSON.stringify(f.policy.tasks[0].prompt)));
  assert.equal(out.policy.snapshot.concurrency, 1);
  assert.equal(out.selections[0]!.cost.status, "unknown");
});
test("one turn cannot fund required output query", () => {
  const f = fixture();
  f.policy.tasks[0].budget.turns = 1;
  assert.throws(() => compileWorkflow(f), /turn plus output query/);
});
test("unsafe duration fails before execution", () => {
  const f = fixture();
  f.policy.tasks[0].budget.wallClock = "999999999999999999h";
  assert.throws(() => compileWorkflow(f), /safe integer/);
});
test("placement emitted as an inspectable literal", () => {
  const f = fixture();
  f.policy.profiles = structuredClone(f.policy.profiles);
  f.policy.profiles[0].managerPlacement = { endpoint: "manager", instanceId: "instance-one" };
  const out = compileWorkflow(f);
  assert.ok(out.source.includes('placement: { endpoint: "manager", instanceId: "instance-one" }'));
  assert.ok(!out.source.includes("placement: profile."));
});
for (const placement of [{ endpoint: "manager" }, { endpoint: "manager", instanceId: "" }, { endpoint: "manager", instanceId: "one", token: "forbidden" }]) {
  test("invalid placement refuses before execution " + JSON.stringify(placement), () => {
    const f = fixture();
    f.policy.profiles = structuredClone(f.policy.profiles);
    f.policy.profiles[0].managerPlacement = placement;
    assert.throws(() => compileWorkflow(f), /Workflow policy/);
  });
}
console.log(`${checks} policy checks passed`);
