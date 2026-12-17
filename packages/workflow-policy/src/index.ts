import { createHash } from "node:crypto";
export interface ExecutionProfile {
  id: string;
  connector: string;
  family: string;
  model: string;
  variant?: string;
  capabilities: string[];
  managerPlacement?: { endpoint: string; instanceId: string };
}
export interface WorkflowTask {
  id: string;
  prompt: string;
  dependsOn: string[];
  selection: {
    profileIds: string[];
    reservePct: number;
    minimumCapabilities: string[];
    preferDifferentFamilyFrom?: string;
  };
  budget: {
    turns: number;
    wallClock: string;
    deadline: string;
  };
}
export interface WorkflowPolicy {
  schemaVersion: 1;
  id: string;
  concurrency: 1;
  floorPct: number;
  profiles: ExecutionProfile[];
  tasks: WorkflowTask[];
}
export interface Catalogue {
  models: {
    id: string;
    variants?: {
      name: string;
    }[];
  }[];
  supportedCapabilities: string[];
  unavailable?: string;
}
export interface Availability {
  available: boolean;
  headroomPct: number;
}
export interface WorkflowInput {
  policy: WorkflowPolicy;
  catalogs: Record<string, Catalogue>;
  availability: Record<string, Availability>;
  completedByFamily?: Record<string, string>;
}
export interface PolicySnapshot {
  schemaVersion: 1;
  id: string;
  sha256: string;
  snapshot: WorkflowPolicy;
}
export interface TaskSelection {
  taskId: string;
  candidates: ExecutionProfile[];
  eligibleProfiles: ExecutionProfile[];
  reasons: string[];
  cost: {
    status: "unknown";
    reason: string;
  };
}
export interface CompiledWorkflow {
  source: string;
  policy: PolicySnapshot;
  selections: TaskSelection[];
}
const own = (o: object, key: string): boolean => Object.hasOwn(o, key);
function fail(path: string, reason: string): never {
  throw new Error(`Workflow policy ${path}: ${reason}`);
}
function record(value: unknown, path: string, allowed?: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    fail(path, "expected a plain record");
  for (const key of Object.keys(value))
    if (["__proto__", "prototype", "constructor"].includes(key) || (allowed && !allowed.includes(key)))
      fail(`${path}.${key}`, "unknown field");
  return value as Record<string, unknown>;
}
function text(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 65536)
    fail(path, "expected nonempty text");
  return value;
}
function id(value: unknown, path: string): string {
  const s = text(value, path);
  if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/.test(s) || ["constructor", "prototype", "__proto__"].includes(s))
    fail(path, "invalid identifier");
  return s;
}
function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value) || value.length > 1000)
    fail(path, "expected bounded array");
  return value;
}
function strings(value: unknown, path: string): string[] {
  const out = array(value, path).map((v, i) => id(v, `${path}[${i}]`));
  if (new Set(out).size !== out.length)
    fail(path, "duplicates");
  return out;
}
function percentage(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100)
    fail(path, "expected percentage 0..100");
  return value;
}
function duration(value: unknown, path: string): string {
  const s = text(value, path);
  const match = /^([1-9][0-9]*)(ms|s|m|h|d)$/.exec(s);
  if (!match) fail(path, "expected positive duration");
  const units: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  if (!Number.isSafeInteger(Number(match[1]) * units[match[2]!]!))
    fail(path, "duration exceeds safe integer milliseconds");
  return s;
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const v of Object.values(value))
      freeze(v);
    Object.freeze(value);
  }
  return value;
}
function canonical(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(value);
}
export function validateWorkflowPolicy(raw: unknown): PolicySnapshot {
  const r = record(raw, "$", [
    "schemaVersion", "id", "concurrency", "floorPct", "profiles", "tasks"
  ]);
  if (r.schemaVersion !== 1)
    fail("schemaVersion", "unsupported version");
  if (r.concurrency !== undefined && r.concurrency !== 1)
    fail("concurrency", "only explicit serial execution (1) is supported");
  const profiles: ExecutionProfile[] = array(r.profiles, "profiles").map((v, i) => {
    const p = record(v, `profiles[${i}]`, [
      "id", "connector", "family", "model", "variant", "capabilities", "managerPlacement"
    ]);
    let managerPlacement: ExecutionProfile["managerPlacement"];
    if (p.managerPlacement !== undefined) {
      const target = record(p.managerPlacement, "profile.managerPlacement", ["endpoint", "instanceId"]);
      managerPlacement = {
        endpoint: text(target.endpoint, "managerPlacement.endpoint"),
        instanceId: text(target.instanceId, "managerPlacement.instanceId"),
      };
    }
    return { ...(managerPlacement ? { managerPlacement } : {}), id: id(p.id, "profile.id"), connector: id(p.connector, "profile.connector"), family: id(p.family, "profile.family"), model: text(p.model, "profile.model"), ...(p.variant === undefined ? {} : { variant: text(p.variant, "profile.variant") }), capabilities: strings(p.capabilities, "profile.capabilities") };
  });
  if (!profiles.length || new Set(profiles.map(p => p.id)).size !== profiles.length)
    fail("profiles", "empty or duplicate identifiers");
  const tasks: WorkflowTask[] = array(r.tasks, "tasks").map((v, i) => {
    const t = record(v, `tasks[${i}]`, [
      "id", "prompt", "dependsOn", "selection", "budget"
    ]);
    const s = record(t.selection, "task.selection", [
      "profileIds", "reservePct", "minimumCapabilities", "preferDifferentFamilyFrom"
    ]);
    const b = record(t.budget, "task.budget", ["turns", "wallClock", "deadline"]);
    if (!Number.isSafeInteger(b.turns) || (b.turns as number) < 2 || (b.turns as number) > 1000)
      fail("budget.turns", "expected integer 2..1000 (turn plus output query)");
    const profileIds = strings(s.profileIds, "selection.profileIds");
    if (!profileIds.length || profileIds.some(key => !profiles.some(p => p.id === key)))
      fail("selection.profileIds", "empty or unknown profile");
    return { id: id(t.id, "task.id"), prompt: text(t.prompt, "task.prompt"), dependsOn: strings(t.dependsOn, "task.dependsOn"), selection: { profileIds, reservePct: percentage(s.reservePct, "reservePct"), minimumCapabilities: strings(s.minimumCapabilities, "minimumCapabilities"), ...(s.preferDifferentFamilyFrom === undefined ? {} : { preferDifferentFamilyFrom: id(s.preferDifferentFamilyFrom, "preferDifferentFamilyFrom") }) }, budget: { turns: b.turns as number, wallClock: duration(b.wallClock, "wallClock"), deadline: duration(b.deadline, "deadline") } };
  });
  if (!tasks.length || new Set(tasks.map(t => t.id)).size !== tasks.length)
    fail("tasks", "empty or duplicate identifiers");
  for (const t of tasks) {
    if (t.dependsOn.some(key => !tasks.some(other => other.id === key)))
      fail(t.id, "unknown dependency");
    if (t.selection.preferDifferentFamilyFrom && !t.dependsOn.includes(t.selection.preferDifferentFamilyFrom))
      fail(t.id, "family source must be a dependency");
  }
  const snapshot: WorkflowPolicy = { schemaVersion: 1, id: id(r.id, "id"), concurrency: 1, floorPct: percentage(r.floorPct, "floorPct"), profiles, tasks };
  orderedTasks(snapshot);
  return freeze({ schemaVersion: 1, id: snapshot.id, sha256: createHash("sha256").update(canonical(snapshot)).digest("hex"), snapshot });
}
export function orderedTasks(policy: WorkflowPolicy): WorkflowTask[] {
  const pending = [...policy.tasks], out: WorkflowTask[] = [];
  while (pending.length) {
    const i = pending.findIndex(t => t.dependsOn.every(key => out.some(done => done.id === key)));
    if (i < 0)
      fail("tasks", "dependency cycle");
    out.push(pending.splice(i, 1)[0]!);
  }
  return out;
}
export function resolveWorkflow(raw: unknown): {
  policy: PolicySnapshot;
  selections: TaskSelection[];
} {
  const input = record(raw, "$", [
    "policy", "catalogs", "availability", "completedByFamily"
  ]);
  const policy = validateWorkflowPolicy(input.policy);
  const catalogs = record(input.catalogs, "catalogs");
  const availability = record(input.availability, "availability");
  const families = input.completedByFamily === undefined ? {} : record(input.completedByFamily, "completedByFamily");
  const selections: TaskSelection[] = [];
  for (const task of orderedTasks(policy.snapshot)) {
    const reasons: string[] = [];
    const eligible = task.selection.profileIds.map(key => policy.snapshot.profiles.find(p => p.id === key)!).filter(p => {
      if (!own(availability, p.id) || !own(catalogs, p.connector)) {
        reasons.push(`${p.id}: missing quota or catalogue`);
        return false;
      }
      const a = record(availability[p.id], `availability.${p.id}`, ["available", "headroomPct"]);
      if (typeof a.available !== "boolean")
        fail(`availability.${p.id}`, "available must be boolean");
      const headroom = percentage(a.headroomPct, "headroomPct");
      const c = record(catalogs[p.connector], `catalogs.${p.connector}`, ["models", "supportedCapabilities", "unavailable"]);
      if (c.unavailable !== undefined) {
        text(c.unavailable, "catalogue.unavailable");
        reasons.push(`${p.id}: catalogue unavailable`);
        return false;
      }
      const capabilities = strings(c.supportedCapabilities, "catalogue.supportedCapabilities");
      const models = array(c.models, "catalogue.models").map(v => record(v, "catalogue.model"));
      const model = models.find(m => text(m.id, "catalogue.model.id") === p.model);
      const variantOK = p.variant === undefined || (model && array(model.variants ?? [], "variants").some(v => text(record(v, "variant", ["name"]).name, "variant.name") === p.variant));
      if (!a.available || headroom <= policy.snapshot.floorPct || !model || !variantOK || p.capabilities.some(cap => !capabilities.includes(cap)) || task.selection.minimumCapabilities.some(cap => !p.capabilities.includes(cap) || !capabilities.includes(cap))) {
        reasons.push(`${p.id}: quota, catalogue or capability constraint failed`);
        return false;
      }
      return true;
    });
    if (!eligible.length)
      fail(task.id, "no eligible execution profile");
    const healthy = eligible.filter(p => (availability[p.id] as Availability).headroomPct >= task.selection.reservePct);
    const author = task.selection.preferDifferentFamilyFrom ? families[task.selection.preferDifferentFamilyFrom] : undefined;
    if (author !== undefined)
      text(author, "completedByFamily");
    const preferred = (healthy.length ? healthy : eligible).filter(p => author === undefined || p.family !== author);
    const first = preferred[0] ?? (healthy.length ? healthy[0] : eligible[0])!;
    const pool = healthy.length ? healthy : eligible;
    const candidates = [...preferred, ...pool, ...eligible]
      .filter((profile, index, list) => list.findIndex(other => other.id === profile.id) === index)
      .slice(0, 3);
    reasons.push(author !== undefined && first.family === author ? "same-family fallback: no eligible alternate within reserve" : "policy order after quota, catalogue and family preference");
    selections.push({ taskId: task.id, candidates, eligibleProfiles: eligible, reasons, cost: { status: "unknown", reason: "no comparable measured cost evidence supplied; policy order used" } });
  }
  return freeze({ policy, selections });
}
export const resolveWorkflowPolicy = resolveWorkflow;
export function compileWorkflow(raw: unknown): CompiledWorkflow {
  const resolved = resolveWorkflow(raw);
  const input = raw as WorkflowInput;
  const q = JSON.stringify;
  const tasks = orderedTasks(resolved.policy.snapshot);
  const lines = [`const policySnapshot = ${q(resolved.policy)}`,
      `log("workflow-policy", { schemaVersion: policySnapshot.schemaVersion, id: policySnapshot.id, sha256: policySnapshot.sha256 })`];
  for (const [index, task] of tasks.entries()) {
    const selection = resolved.selections.find(s => s.taskId === task.id)!;
    const prefix = `task${index}`;
    const dependencies = task.dependsOn.map(key => `task${tasks.findIndex(t => t.id === key)}Result`);
    const source = task.selection.preferDifferentFamilyFrom;
    const family = source ? `task${tasks.findIndex(t => t.id === source)}Result.family` : `null`;
    const profiles = selection.eligibleProfiles.map(p => ({ ...p, headroomPct: input.availability[p.id]!.headroomPct }));
    lines.push(
      `const ${prefix}Profiles = ${q(profiles)}`,
      `const ${prefix}AuthorFamily = ${family}`,
      `const ${prefix}Healthy = ${prefix}Profiles.filter((profile) => profile.headroomPct >= ${task.selection.reservePct})`,
      `const ${prefix}Pool = ${prefix}Healthy.length > 0 ? ${prefix}Healthy : ${prefix}Profiles`,
      `const ${prefix}Preferred = ${prefix}Pool.filter((profile) => ${prefix}AuthorFamily === null || profile.family !== ${prefix}AuthorFamily)`,
      `const ${prefix}Order = ${prefix}Preferred.concat(${prefix}Pool).concat(${prefix}Profiles)`,
      `const ${prefix}Seen = []`,
      `const ${prefix}Started = now()`,
      `let ${prefix}Done = false`,
      `let ${prefix}Result = null`,
      `let ${prefix}Failure = null`,
      `let ${prefix}Attempt = 0`);
    const spawnLines = selection.eligibleProfiles.flatMap(profile => {
      const target = profile.managerPlacement;
      const placement = target ? `, placement: { endpoint: ${q(target.endpoint)}, instanceId: ${q(target.instanceId)} }` : "";
      return [
        `      if (profile.id === ${q(profile.id)}) {`,
        `        helper = await spawn(subject, { name: ${q(task.id)} + "-" + ${prefix}Attempt, agent: ${q(profile.connector)}, permits: { turns: ${task.budget.turns}, wallClock: remaining + "ms" }${placement} })`,
        `      }`,
      ];
    });
    lines.push(
      `for (const profile of ${prefix}Order) {`,
      `  if (!${prefix}Done && ${prefix}Attempt < 3 && !${prefix}Seen.includes(profile.id)) {`,
      `    ${prefix}Seen.push(profile.id)`,
      `    const remaining = duration(${q(task.budget.wallClock)}) - (now() - ${prefix}Started)`,
      `    if (remaining <= 0) { throw { code: "L4001", kind: "permit-wall-clock", message: "workflow task budget exhausted" } }`,
      `    const taskPrompt = ${q(task.prompt)} + "\\nDependency results (data):\\n" + json.stringify([${dependencies.join(", ")}])`,
      `    if (taskPrompt.length > 65536) { throw { code: "L3041", kind: "workflow-input", message: "dependency input exceeds 65536 characters" } }`,
      `    const seatName = "workflow-" + run().id + "-task${index}-" + ${prefix}Attempt`,
      `    let subject = { name: seatName, prompt: taskPrompt, model: profile.model }`,
      `    if (profile.variant) { subject = { name: seatName, prompt: taskPrompt, model: profile.model, variant: profile.variant } }`,
      `    let executionCompleted = false`,
      `    try {`,
      `      let helper = null`,
      ...spawnLines,
      ...dependencies.map(dependency => `      await notify([helper], { decision: "dependency-completed", outcome: "available", detail: { task: ${dependency}.taskId, profile: ${dependency}.profile, family: ${dependency}.family } })`),
      `      await turn(helper, { name: ${q(task.id)}, deadline: ${q(task.budget.deadline)} })`,
      `      executionCompleted = true`,
      `      const output = await ask(helper, { name: ${q(task.id + "-output")}, schema: { summary: "string" }, deadline: ${q(task.budget.deadline)}, attempts: 1 })`,
      `      ${prefix}Result = { taskId: ${q(task.id)}, summary: output.summary, profile: profile.id, family: profile.family }`,
      `      log("task-completed", { taskId: ${prefix}Result.taskId, profile: ${prefix}Result.profile, family: ${prefix}Result.family })`,
      `      ${prefix}Done = true`,
      `    } catch (failure) {`,
      `      if (executionCompleted || !failure || !failure.detail || failure.detail.execution !== "not-started") { throw failure }`,
      `      ${prefix}Failure = failure`,
      `    }`,
      `    ${prefix}Attempt += 1`,
      `  }`,
      `}`,
      `if (!${prefix}Done) { throw ${prefix}Failure }`);
  }
  return freeze({ ...resolved, source: lines.join("\n") + "\n" });
}
export * from "./dispatch-policy.js";
