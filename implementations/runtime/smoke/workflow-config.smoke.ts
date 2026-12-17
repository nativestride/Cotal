import { cotalLangRunHost } from "../src/run-host.js";
import { run as runProgram, resume as resumeProgram, SimHandler, EffectError, type SpawnRequest, type EffectContext } from "@cotal-ai/lang";
import { isCommandFailure } from "@cotal-ai/workspace";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProgram, workflowArguments } from "../src/run-command.js";
class CapturingHandler extends SimHandler {
  readonly requests: SpawnRequest[] = [];
  override async spawn(request: SpawnRequest, context: EffectContext) {
    this.requests.push(request);
    return super.spawn(request, context);
  }
}
class FallbackHandler extends CapturingHandler {
  constructor(readonly execution: "not-started" | "unknown") {
    super({ turns: { build: { status: "done" }, review: { status: "done" } }, asks: { "build-output": { summary: "built" }, "review-output": { summary: "reviewed" } }, clock: { start: 0, turn: "1s", ask: "1s" } });
  }
  override async spawn(request: SpawnRequest, context: EffectContext) {
    if (this.requests.length === 0) {
      this.requests.push(request);
      throw new EffectError("L4000", "spawn", "fixture refusal", { execution: this.execution });
    }
    return super.spawn(request, context);
  }
}
let passed = 0;
const c = (name: string, value: boolean) => { if (!value) throw new Error(name); passed++; console.log(`  ✓ ${name}`); };
const gate = (positionals: string[], values: Record<string, string | boolean>) => {
  try { return workflowArguments({ values, positionals, raw: [] }); } catch (error) { return error as Error; }
};

{
  const directory = mkdtempSync(join(tmpdir(), "run-workflow-json-"));
  const file = join(directory, "workflow.json");
  const input = {
    policy: { schemaVersion: 1, id: "example", floorPct: 5,
      profiles: [{ id: "worker", connector: "codex", family: "openai", model: "model", variant: "low", capabilities: [] }],
      tasks: [{ id: "build", prompt: "Complete the task", dependsOn: [], selection: { profileIds: ["worker"], reservePct: 10, minimumCapabilities: [] }, budget: { turns: 2, wallClock: "5m", deadline: "1m" } }] },
    catalogs: { codex: { models: [{ id: "model", variants: [{ name: "low" }] }], supportedCapabilities: [] } },
    availability: { worker: { available: true, headroomPct: 90 } },
  };
  try {
    writeFileSync(file, JSON.stringify(input));
    const source = readProgram({ workflow: file });
    const result = await runProgram(source, { runId: "workflow-json", handler: new SimHandler({ turns: { build: { status: "done" } }, asks: { "build-output": { summary: "done" } }, clock: { start: 0, turn: "1s", ask: "1s" } }) });
    c("workflow JSON compiles and executes on the existing language engine", result.journal.entries().some(entry => entry.kind === "spawn"));
    const replay = await resumeProgram(source, result.journal, { runId: "workflow-json", pins: result.pins, handler: new SimHandler({}) });
    c("compiled workflow resumes from recorded effects", replay.journal.entries().length === result.journal.entries().length);
    c("workflow source pins the profile and policy snapshot", source.includes('"connector":"codex"') && source.includes('"variant":"low"') && source.includes('"sha256"'));
    const variantless = JSON.parse(JSON.stringify(input));
    delete variantless.policy.profiles[0].variant;
    writeFileSync(file, JSON.stringify(variantless));
    const noVariant = await runProgram(readProgram({ workflow: file }), { runId: "workflow-no-variant", handler: new SimHandler({ turns: { build: { status: "done" } }, asks: { "build-output": { summary: "done" } }, clock: { start: 0, turn: "1s", ask: "1s" } }) });
    c("an optional variant can be absent through real execution", noVariant.journal.entries().some(entry => entry.kind === "spawn"));
    const unsupported = { ...input, policy: { ...input.policy, schemaVersion: 999 } };
    writeFileSync(file, JSON.stringify(unsupported));
    let schemaError: unknown;
    try { readProgram({ workflow: file }); } catch (caught) { schemaError = caught; }
    c("unsupported workflow version fails closed", isCommandFailure(schemaError) && schemaError.code === "SCHEMA_INVALID");
    const dependent = JSON.parse(JSON.stringify(input));
    dependent.policy.tasks[0].prompt = "private-prompt-sentinel-739a";
    dependent.policy.tasks.push({ ...dependent.policy.tasks[0], id: "review", dependsOn: ["build"] });
    writeFileSync(file, JSON.stringify(dependent));
    const output = "private-output-sentinel-91bd\n" + "detail ".repeat(40);
    const handler = new CapturingHandler({ turns: { build: { status: "done" }, review: { status: "done" } }, asks: { "build-output": { summary: output }, "review-output": { summary: "reviewed" } }, clock: { start: 0, turn: "1s", ask: "1s" } });
    const trace: { scope: string; values: readonly unknown[] }[] = [];
    await runProgram(readProgram({ workflow: file }), { runId: "workflow-dependency", handler, onLog: line => trace.push(line) });
    const encodedTrace = JSON.stringify(trace);
    c("workflow log events exclude prompt and output contents", !encodedTrace.includes("private-prompt-sentinel-739a") && !encodedTrace.includes("private-output-sentinel-91bd"));
    const policyLog = trace.find(line => line.values[0] === "workflow-policy")?.values[1];
    const taskLogs = trace.filter(line => line.values[0] === "task-completed");
    c("workflow log metadata uses explicit allowlists", !!policyLog && Object.keys(policyLog).sort().join(",") === "id,schemaVersion,sha256" && taskLogs.length === 2 && taskLogs.every(line => Object.keys(line.values[1] as object).sort().join(",") === "family,profile,taskId"));
    c("dependency output reaches the next inline prompt without truncation", handler.requests[1]?.inline?.prompt.includes(JSON.stringify(output).slice(1, -1)) === true);
    c("effective connector model and variant match the pinned profile", handler.requests.every(request => request.agent === "codex" && request.inline?.model === "model" && request.inline?.variant === "low"));
    const placed = JSON.parse(JSON.stringify(input));
    placed.policy.profiles[0].managerPlacement = { endpoint: "manager", instanceId: "fixture-manager" };
    writeFileSync(file, JSON.stringify(placed));
    const placedSource = readProgram({ workflow: file });
    const validation = cotalLangRunHost.validate(placedSource);
    c("hosted AST preflight extracts the exact literal manager placement", validation.ok && validation.placements?.length === 1 && validation.placements[0]?.endpoint === "manager" && validation.placements[0]?.instanceId === "fixture-manager");
    const placedHandler = new CapturingHandler({ turns: { build: { status: "done" } }, asks: { "build-output": { summary: "done" } }, clock: { start: 0, turn: "1s", ask: "1s" } });
    await runProgram(placedSource, { runId: "workflow-placed", handler: placedHandler });
    c("real spawn request carries the exact selected manager placement", placedHandler.requests[0]?.placement?.endpoint === "manager" && placedHandler.requests[0]?.placement?.instanceId === "fixture-manager");
    const fallback = JSON.parse(JSON.stringify(dependent));
    fallback.policy.profiles.push({ ...fallback.policy.profiles[0], id: "alternate", connector: "claude", family: "anthropic" });
    fallback.catalogs.claude = fallback.catalogs.codex;
    fallback.availability.alternate = { available: true, headroomPct: 90 };
    fallback.policy.tasks[0].selection.profileIds = ["worker", "alternate"];
    fallback.policy.tasks[1].selection.profileIds = ["alternate", "worker"];
    fallback.policy.tasks[1].selection.preferDifferentFamilyFrom = "build";
    writeFileSync(file, JSON.stringify(fallback));
    const fallbackSource = readProgram({ workflow: file });
    const fallbackHandler = new FallbackHandler("not-started");
    await runProgram(fallbackSource, { runId: "workflow-fallback", handler: fallbackHandler });
    c("proven nonexecution falls back and reviewer follows the actual author family", fallbackHandler.requests.map(request => request.agent).join(",") === "codex,claude,codex");
    const ambiguousHandler = new FallbackHandler("unknown");
    let failed = false;
    try { await runProgram(fallbackSource, { runId: "workflow-ambiguous", handler: ambiguousHandler }); } catch { failed = true; }
    c("ambiguous execution fails without trying another profile", failed && ambiguousHandler.requests.length === 1);
    writeFileSync(file, "{");
    let error: unknown;
    try { readProgram({ workflow: file }); } catch (caught) { error = caught; }
    c("invalid workflow JSON refuses before connecting", isCommandFailure(error) && error.code === "SCHEMA_INVALID");
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

c("workflow JSON is an explicit start input", !(gate(["start"], { workflow: "config.json" }) instanceof Error));
c("workflow JSON cannot accompany source", gate(["start", "program.js"], { workflow: "config.json" }) instanceof Error);
c("workflow JSON cannot accompany --file", gate(["start"], { file: "program.js", workflow: "config.json" }) instanceof Error);
c("resume uses recorded source, not a new workflow", gate(["resume", "run-example"], { workflow: "config.json" }) instanceof Error);

console.log(`COTAL_SMOKE_SENTINEL cells=${passed} passed=${passed} failed=0`);
