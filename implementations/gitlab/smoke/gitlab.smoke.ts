import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SimHandler,
  dryRun,
  run,
  runInWorker,
  transform,
  validate,
  type JournalEntry,
  type SimScript,
} from "@cotal-ai/lang";
import {
  GitlabNativeAutomationClient,
  classifyGitlabEvent,
  inferDifficultyFromLabels,
  inferPriorityFromLabels,
  readStrictSecretFile,
  selectIssueModelPlan,
  startGitlabWebhookServer,
  verifyGitlabWebhookSecret,
  type GitlabWorkflowTrigger,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const programFile = "resolve-gitlab-issue.cotal.js";
const programPath = join(here, "..", "programs", programFile);
const programSrc = readFileSync(programPath, "utf8");
const WORKER_ENTRY = new URL(import.meta.resolve("@cotal-ai/lang/engine/worker-entry"));

async function main(): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "cotal-gitlab-smoke-"));
  try {
    // 1. Strict 0600 secret enforcement & constant-time webhook auth
    const insecureFile = join(tmp, "bad-secret");
    writeFileSync(insecureFile, "whsec_test_123\n", { mode: 0o644 });
    chmodSync(insecureFile, 0o644);
    assert.throws(() => readStrictSecretFile(insecureFile), /mode 0600/);

    const secureFile = join(tmp, "webhook-secret");
    writeFileSync(secureFile, "whsec_live_super_secret\n", { mode: 0o600 });
    chmodSync(secureFile, 0o600);
    assert.equal(readStrictSecretFile(secureFile), "whsec_live_super_secret");
    assert.equal(verifyGitlabWebhookSecret("whsec_live_super_secret", "whsec_live_super_secret"), true);
    assert.equal(verifyGitlabWebhookSecret("wrong", "whsec_live_super_secret"), false);
    assert.equal(verifyGitlabWebhookSecret("whsec_live_super_secret", ""), false);

    // 2. Event classification across Issue, Merge Request, Pipeline, and Note hooks
    const tIssue = classifyGitlabEvent("Issue Hook", {
      project: { path_with_namespace: "ns-platform2/ns-platform" },
      object_attributes: { iid: 1011, state: "opened", title: "Caderno: auth session writer" },
      labels: [{ title: "queue::ready" }, { title: "app::caderno" }],
    });
    assert.equal(tIssue.action, "start_issue_lane");
    assert.equal(tIssue.issueIid, 1011);
    assert.equal(tIssue.securitySensitive, true);

    const sha1 = "a".repeat(40);
    const tConflict = classifyGitlabEvent("Merge Request Hook", {
      project: { path_with_namespace: "ns-platform2/ns-platform" },
      object_attributes: {
        iid: 271,
        state: "opened",
        action: "update",
        has_conflicts: true,
        source_branch: "caderno/1011-writer",
        last_commit: { id: sha1 },
      },
    });
    assert.equal(tConflict.action, "conflict_rebase");

    const tMerged = classifyGitlabEvent("Merge Request Hook", {
      project: { path_with_namespace: "ns-platform2/ns-platform" },
      object_attributes: {
        iid: 276,
        state: "merged",
        action: "merge",
        target_branch: "main",
        source_branch: "fix/962-migrations",
        last_commit: { id: sha1 },
      },
    });
    assert.equal(tMerged.action, "post_merge_hygiene");
    assert.equal(tMerged.mrIid, 276);

    const tTrainOk = classifyGitlabEvent("Pipeline Hook", {
      project: { path_with_namespace: "ns-platform2/ns-platform" },
      object_attributes: { id: 901, status: "running", source: "merge_train", ref: "refs/merge-requests/273/train", sha: sha1 },
      merge_request: { iid: 273, draft: false },
    });
    assert.equal(tTrainOk.action, "ignore");

    const tTrainFail = classifyGitlabEvent("Pipeline Hook", {
      project: { path_with_namespace: "ns-platform2/ns-platform" },
      object_attributes: { id: 902, status: "failed", source: "merge_request_event", ref: "refs/merge-requests/273/train", sha: sha1 },
    });
    assert.equal(tTrainFail.action, "merge_train_ejected");
    assert.equal(tTrainFail.mrIid, 273);
    assert.equal(tTrainFail.pipelineId, 902);

    const tTrainPassRealSource = classifyGitlabEvent("Pipeline Hook", {
      project: { path_with_namespace: "ns-platform2/ns-platform" },
      object_attributes: { id: 903, status: "success", source: "merge_request_event", ref: "refs/merge-requests/273/train", sha: sha1 },
      merge_request: { iid: 273, draft: false },
    });
    assert.equal(tTrainPassRealSource.action, "ignore");

    const tTrainSysNote = classifyGitlabEvent("Note Hook", {
      project: { path_with_namespace: "ns-platform2/ns-platform" },
      object_attributes: {
        noteable_type: "MergeRequest",
        system: true,
        note: "removed this merge request from the merge train because source branch has conflicts with target branch.",
      },
      merge_request: { iid: 289, last_commit: { id: sha1 } },
    });
    assert.equal(tTrainSysNote.action, "merge_train_ejected");
    assert.equal(tTrainSysNote.mrIid, 289);

    // Spoofed non-system user comment MUST NOT trigger merge_train_ejected:
    const tSpoofedTrainNote = classifyGitlabEvent("Note Hook", {
      project: { path_with_namespace: "ns-platform2/ns-platform" },
      object_attributes: {
        noteable_type: "MergeRequest",
        system: false,
        note: "removed this merge request from the merge train",
      },
      merge_request: { iid: 289, last_commit: { id: sha1 } },
    });
    assert.equal(tSpoofedTrainNote.action, "ignore");

    const tBlockNote = classifyGitlabEvent("Note Hook", {
      project: { path_with_namespace: "ns-platform2/ns-platform" },
      object_attributes: {
        noteable_type: "MergeRequest",
        note: `Pré-revisão independente\nHead: ${sha1}\nVeredito: BLOQUEADO`,
      },
      merge_request: { iid: 271, last_commit: { id: sha1 } },
    });
    assert.equal(tBlockNote.action, "open_blocking_discussion_and_fix");

    const tPassNote = classifyGitlabEvent("Note Hook", {
      project: { path_with_namespace: "ns-platform2/ns-platform" },
      object_attributes: {
        noteable_type: "MergeRequest",
        note: `# Portão de Qualidade (!271)\nHead: ${sha1}\nDecisão: passa`,
      },
      merge_request: { iid: 271, last_commit: { id: sha1 } },
    });
    assert.equal(tPassNote.action, "approve_and_auto_merge_train");

    // 3. Native GitLab Blocking Discussion + Auto-Merge Train API payloads
    const apiCalls: Array<{ url: string; method: string; body: unknown }> = [];
    const glClient = new GitlabNativeAutomationClient({
      baseUrl: "https://gitlab.example",
      tokenFile: secureFile,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        apiCalls.push({
          url: String(input),
          method: init?.method ?? "GET",
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(
          JSON.stringify({ id: "disc-99", state: "opened", merge_when_pipeline_succeeds: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof globalThis.fetch,
    });
    const disc = await glClient.openBlockingDiscussion("ns-platform2/ns-platform", 271, "Blocking finding");
    assert.equal(disc.discussionId, "disc-99");
    const am = await glClient.enqueueAutoMergeTrain("ns-platform2/ns-platform", 271, sha1);
    assert.equal(am.mergeWhenPipelineSucceeds, true);
    assert.equal(apiCalls[1]?.method, "POST");
    assert.match(String(apiCalls[1]?.url), /\/merge_trains\/merge_requests\/271$/);
    assert.deepEqual(apiCalls[1]?.body, {
      sha: sha1,
      squash: true,
      auto_merge: false,
    });

    // 4. Live HTTP webhook server (auth rejection + valid trigger dispatch + audit JSONL)
    const triggers: GitlabWorkflowTrigger[] = [];
    const auditLog = join(tmp, "audit", "webhooks.jsonl");
    const srv = await startGitlabWebhookServer({
      host: "127.0.0.1",
      port: 0,
      webhookSecretFile: secureFile,
      auditJsonlPath: auditLog,
      onTrigger: (tr) => {
        triggers.push(tr);
      },
    });
    try {
      const hResp = await fetch(`http://127.0.0.1:${srv.port}/healthz`);
      assert.equal(hResp.status, 200);

      const unauth = await fetch(`http://127.0.0.1:${srv.port}/webhooks/gitlab`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gitlab-Token": "bad" },
        body: "{}",
      });
      assert.equal(unauth.status, 401);

      const validResp = await fetch(`http://127.0.0.1:${srv.port}/webhooks/gitlab`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gitlab-Token": "whsec_live_super_secret",
          "X-Gitlab-Event": "Issue Hook",
        },
        body: JSON.stringify({
          project: { path_with_namespace: "ns-platform2/ns-platform" },
          object_attributes: { iid: 1011, state: "opened", title: "Caderno writer" },
          labels: [{ title: "queue::ready" }],
        }),
      });
      assert.equal(validResp.status, 202);
      await srv.drain();
      assert.equal(triggers.length, 1);
      assert.equal(triggers[0]?.action, "start_issue_lane");
      const auditLines = readFileSync(auditLog, "utf8").trim().split("\n");
      assert.equal(auditLines.length, 1);
    } finally {
      await srv.close();
    }

    // 5. Cotal-lang program validation, dryRun, tree-walker and compiled worker differential check
    const val = validate(programSrc, programFile);
    assert.equal(val.warnings.length, 0);

    const S1 = "1".repeat(40);
    const S2 = "2".repeat(40);
    const S3 = "3".repeat(40);
    const done = { status: "done" } as const;

    // 5a. Routine issue (dev on Codex, securitySensitive: false, docsNeeded: false)
    //     -> code_reviewer MUST be Claude Opus (`claude-opus-5-5*`) + cross-family qa_gate!
    const routineModels = selectIssueModelPlan({
      priority: "normal",
      implementerKind: "dev",
      securitySensitive: false,
      docsImpact: false,
      availability: { claudeAvailable: true, claudeHeadroomPct: 75, codexAvailable: true, codexHeadroomPct: 85 },
    });
    assert.match(routineModels.codeReview.codex.primary.model, /^(opus|claude-opus-5-5)/);
    assert.ok(routineModels.secReview.codex.primary.model);
    const routineScript: SimScript = {
      checkpoints: {
        issue: {
          status: "resolved",
          value: { issue: 1010, priority: "normal", implementerKind: "dev", securitySensitive: false, docsImpact: false, models: routineModels },
          by: "gitlab-webhook",
        },
      },
      turns: {
        implement: done,
        "grade-code": done,
        "enqueue-merge-train": done,
      },
      asks: {
        "mr-opened": {
          sha: S1,
          mr: 270,
          ciGreen: true,
          docsNeeded: false,
          docsTouched: false,
          securitySensitive: false,
          trustBoundaryChanged: false,
        },
        "verdict-code": { verdict: "APPROVE", sha: S1, blockers: [] },
        "train-enqueued": { enqueued: true, codeownersOk: true, owners: [] },
      },
    };
    const routinePlan = await dryRun(programSrc, routineScript, { runId: "smoke-gitlab-1010", file: programFile });
    assert.equal(routinePlan.unusedScript.length, 0);
    const routineLogs: unknown[][] = [];
    await run(programSrc, {
      runId: "smoke-gitlab-1010",
      file: programFile,
      handler: new SimHandler(routineScript),
      onLog: (l) => routineLogs.push([...l.values]),
    });
    const routineRecord = routineLogs.find((row) => row[0] === "lane")?.[1] as Record<string, unknown>;
    assert.equal(routineRecord?.outcome, "enqueued_merge_train");
    assert.equal(routineRecord?.authorFamily, "codex");
    assert.equal(routineRecord?.docsReviewed, false);
    assert.equal(routineRecord?.securityReviewed, false);
    assert.equal(routineRecord?.topReviewed, false);
    assert.equal(routineRecord?.crossFamilyVerified, true);
    assert.equal(routineRecord?.rounds, 1);

    // 5b. Full multi-persona lane: `design` (Codex higher quota -> authorFamily = "codex"!)
    //     + `tech_writer` writes docs + `reader` & `ci_fixer` fix red CI
    //     + cross-family 3-axis `fanOut(["code", "docs", "sec"])` on CLAUDE!
    //     + BLOCK round 1 -> address-findings round 2 -> APPROVE
    //     + `top_reviewer` (Claude, opposite of Codex author!) on `trustBoundaryChanged: true`
    //     + `qa_gate` (Claude) + CODEOWNERS ok -> Merge Train!
    const fullModels = selectIssueModelPlan({
      priority: "high",
      implementerKind: "design",
      securitySensitive: true,
      docsImpact: true,
      availability: { claudeAvailable: true, claudeHeadroomPct: 60, codexAvailable: true, codexHeadroomPct: 90 },
    });
    const simScript: SimScript = {
      checkpoints: {
        issue: {
          status: "resolved",
          value: {
            issue: 1011,
            priority: "high",
            implementerKind: "design",
            securitySensitive: true,
            docsImpact: true,
            topReviewRequested: false,
            models: fullModels,
          },
          by: "gitlab-webhook",
        },
      },
      turns: {
        implement: done,
        "write-docs": done,
        "inspect-ci-log": done,
        "repair-ci-1": done,
        "grade-code": done,
        "grade-docs": done,
        "grade-sec": done,
        "address-findings": done,
        "regrade-code": done,
        "regrade-docs": done,
        "regrade-sec": done,
        "grade-top": done,
        "enqueue-merge-train": done,
      },
      asks: {
        "mr-opened": {
          sha: S1,
          mr: 271,
          ciGreen: false,
          docsNeeded: true,
          docsTouched: false,
          securitySensitive: true,
          trustBoundaryChanged: true,
        },
        "docs-updated": { sha: S1, ciGreen: false },
        "ci-failure-summary": { summary: "lint failure in auth redirect callback" },
        "ci-repaired-1": { sha: S2, ciGreen: true },
        "verdict-code": { verdict: "BLOCK", sha: S2, blockers: ["missing deferred COMMIT handler"] },
        "verdict-docs": { verdict: "APPROVE", sha: S2, blockers: [] },
        "verdict-sec": { verdict: "APPROVE", sha: S2, blockers: [] },
        "mr-revised": { sha: S3, mr: 271, ciGreen: true },
        "reverdict-code": { verdict: "APPROVE", sha: S3, blockers: [] },
        "reverdict-docs": { verdict: "APPROVE", sha: S3, blockers: [] },
        "reverdict-sec": { verdict: "APPROVE", sha: S3, blockers: [] },
        "verdict-top": { verdict: "APPROVE", sha: S3, blockers: [] },
        "train-enqueued": { enqueued: true, codeownersOk: true, owners: [] },
      },
    };
    const runId = "smoke-gitlab-1011";
    const plan = await dryRun(programSrc, simScript, { runId, file: programFile });
    assert.equal(plan.unusedScript.length, 0);

    const walkerLogs: unknown[][] = [];
    await run(programSrc, {
      runId,
      file: programFile,
      handler: new SimHandler(simScript),
      onLog: (l) => walkerLogs.push([...l.values]),
    });

    const engineLogs: unknown[][] = [];
    const stored: JournalEntry[] = [];
    const engine = await runInWorker(
      {
        source: programSrc,
        module: transform(programSrc, { file: programFile }).module,
        runId,
        file: programFile,
        handler: "bridged",
      },
      {
        entry: WORKER_ENTRY,
        bridge: {
          handler: new SimHandler(simScript),
          store: { append: async (e) => { stored.push(e); } },
        },
        onLog: (l) => engineLogs.push([...l.values]),
      },
    ).done;
    assert.equal(engine.ok, true);

    const laneRecord = walkerLogs.find((row) => row[0] === "lane")?.[1] as Record<string, unknown>;
    const workerRecord = engineLogs.find((row) => row[0] === "lane")?.[1] as Record<string, unknown>;
    assert.equal(laneRecord?.outcome, "enqueued_merge_train");
    assert.equal(laneRecord?.implementerKind, "design");
    assert.equal(laneRecord?.authorFamily, "codex");
    assert.equal(laneRecord?.docsReviewed, true);
    assert.equal(laneRecord?.securityReviewed, true);
    assert.equal(laneRecord?.topReviewed, true);
    assert.equal(laneRecord?.crossFamilyVerified, true);
    assert.equal(laneRecord?.mergeTrainEnqueued, true);
    assert.equal(laneRecord?.rounds, 2);
    assert.equal(laneRecord?.sha, S3);
    assert.deepEqual(workerRecord, laneRecord);

    // 5c. Scarce Claude credits (8%) + Codex (85%) + Kimi (90%) + Antigravity (88%) + Grok (75%):
    //     Zero `claude_sub` credits spent; Kimi implements, Antigravity runs Claude Opus (`claude-opus-5-5-medium`)!
    //     And for `security_reviewer`, when `fable` has no credits (8% < 10%), Astra (`gpt-6.3-astra`) is used!
    const multiHarnessModels = selectIssueModelPlan({
      priority: "normal",
      implementerKind: "dev",
      securitySensitive: true,
      docsImpact: false,
      availability: {
        claudeAvailable: true,
        claudeHeadroomPct: 8,
        codexAvailable: true,
        codexHeadroomPct: 85,
        kimiAvailable: true,
        kimiHeadroomPct: 90,
        antigravityAvailable: true,
        antigravityHeadroomPct: 88,
        grokAvailable: true,
        grokHeadroomPct: 75,
      },
    });
    assert.equal(multiHarnessModels.implementer.primary.family, "kimi");
    assert.equal(multiHarnessModels.implementer.primary.model, "kimi-k3.1-pro");
    assert.equal(multiHarnessModels.codeReview.kimi.primary.persona, "code_reviewer_agy");
    assert.equal(multiHarnessModels.codeReview.kimi.primary.family, "claude");
    assert.equal(multiHarnessModels.codeReview.kimi.primary.model, "claude-opus-5-5-medium");
    // Routine D2 watched zone (`trustBoundaryRisk: false`) uses `mid_complex` (`kimi-k3.1-pro` / `gemini-4-neon-medium` / `gpt-6.2-sol`)
    // instead of burning `top` (`Astra`/`Fable`), while `secReviewBoundary` preserves `top` (`gpt-6.3-astra`)!
    assert.equal(multiHarnessModels.secReview.codex.primary.model, "kimi-k3.1-pro");
    assert.equal(multiHarnessModels.secReviewBoundary.codex.primary.model, "gemini-4-carbon-high");
    assert.equal(multiHarnessModels.secReviewBoundary.antigravity.primary.model, "gpt-6.3-astra");

    // 5c-bis. `dev_data` policy: primary `gpt-6.3-astra` (high), fallback `agy` `gemini-4-carbon-medium`,
    //         and low-tier Antigravity tasks (`reader`, `ci_fixer`) use `gemini-4-hydrogen-medium`!
    const dataModels = selectIssueModelPlan({
      priority: "high",
      implementerKind: "dev_data",
      securitySensitive: true,
      docsImpact: false,
      availability: {
        claudeAvailable: true,
        claudeHeadroomPct: 8,
        fableAvailable: true,
        fableHeadroomPct: 75,
        codexAvailable: true,
        codexHeadroomPct: 82,
        antigravityAvailable: true,
        antigravityHeadroomPct: 92,
      },
    });
    assert.equal(dataModels.implementer.primary.model, "gpt-6.3-astra");
    assert.equal(dataModels.implementer.fallback.persona, "dev_agy");
    assert.equal(dataModels.implementer.fallback.model, "gemini-4-carbon-medium");
    assert.equal(dataModels.ciFixer.primary.model, "gemini-4-hydrogen-medium");
    assert.equal(dataModels.docsWriter.primary.model, "gemini-4-hydrogen-medium");
    assert.equal(dataModels.reader.primary.model, "gemini-3-flash");
    assert.equal(dataModels.codeReview.codex.primary.model, "claude-opus-5-5-high");
    assert.equal(dataModels.secReview?.codex.primary.model, "fable");
    assert.equal(dataModels.secReview?.claude.primary.model, "gpt-6.3-astra");

    // 5d. Scarce Claude credits (2% <= 5%) and ONLY Codex (85%) available:
    //     Codex implements, `code_reviewer` STILL uses Claude Opus (via OpenRouter `code_reviewer_opencode`),
    //     and `qa_gate` falls back to same-provider Codex (recording `sameProviderReason` without blocking)!
    const lowClaudeOnlyCodex = selectIssueModelPlan({
      priority: "normal",
      implementerKind: "dev",
      securitySensitive: true,
      docsImpact: false,
      availability: {
        claudeAvailable: false,
        claudeHeadroomPct: 2,
        codexAvailable: true,
        codexHeadroomPct: 85,
      },
    });
    assert.equal(lowClaudeOnlyCodex.implementer.primary.family, "codex");
    assert.match(lowClaudeOnlyCodex.codeReview.codex.primary.model, /claude-opus-5\.5|claude-opus-5-5/);
    assert.equal(lowClaudeOnlyCodex.secReview.codex.primary.model, "gpt-6.2-sol");
    assert.equal(lowClaudeOnlyCodex.secReviewBoundary.codex.primary.model, "gpt-6.3-astra");
    assert.equal(lowClaudeOnlyCodex.qaGate.codex.primary.model, "gpt-6.1-terra");

    // 5d-bis. Claude rate-limited (`claudeAvailable: false`, `antigravityOpusAvailable: false`) AND `opencodeAvailable: false`:
    //         ZERO `*_opencode` or `claude` slots emitted — automatic failover to Antigravity (Carbon/Neon) & Codex (Astra/Sol)!
    const claudeRateLimitedNoOpenCode = selectIssueModelPlan({
      priority: "high",
      implementerKind: "dev",
      securitySensitive: true,
      docsImpact: true,
      availability: {
        claudeAvailable: false,
        claudeHeadroomPct: 0,
        fableAvailable: false,
        fableHeadroomPct: 0,
        codexAvailable: true,
        codexHeadroomPct: 85,
        antigravityAvailable: true,
        antigravityHeadroomPct: 90,
        antigravityOpusAvailable: false,
        opencodeAvailable: false,
      },
    });
    assert.equal(claudeRateLimitedNoOpenCode.implementer.primary.persona, "dev_agy");
    assert.equal(claudeRateLimitedNoOpenCode.implementer.primary.model, "gemini-4-neon-high");
    assert.equal(claudeRateLimitedNoOpenCode.codeReview.codex.primary.persona, "code_reviewer_agy");
    assert.equal(claudeRateLimitedNoOpenCode.codeReview.codex.primary.model, "gemini-4-carbon-high");
    assert.equal(claudeRateLimitedNoOpenCode.codeReview.antigravity.primary.persona, "code_reviewer_codex");
    assert.equal(claudeRateLimitedNoOpenCode.codeReview.antigravity.primary.model, "gpt-6.3-astra");
    assert.doesNotMatch(JSON.stringify(claudeRateLimitedNoOpenCode), /_opencode/);

    // 5d-ter. Preventive multi-provider continuity:
    //   - `dev_data` has 3-level fallback (`gpt-6.3-astra` -> `gemini-4-carbon-medium` -> `opus` 5.5, and promotes `opus` when Codex+Gemini are exhausted);
    //   - `claudeSoftDrain: true` conserves scarce Claude for review while `selectionSeed` spreads `dev` across Codex, Kimi, Antigravity & Grok!
    assert.equal(dataModels.implementer.secondaryFallback?.model, "opus");
    const devDataOpusRescue = selectIssueModelPlan({
      priority: "high",
      implementerKind: "dev_data",
      securitySensitive: true,
      availability: {
        claudeAvailable: true,
        claudeHeadroomPct: 60,
        codexAvailable: false,
        codexHeadroomPct: 0,
        antigravityAvailable: false,
        antigravityHeadroomPct: 0,
        opencodeAvailable: false,
      },
    });
    assert.equal(devDataOpusRescue.implementer.primary.persona, "dev");
    assert.equal(devDataOpusRescue.implementer.primary.model, "opus");

    const sampledFamilies = new Set<string>();
    for (let seed = 1; seed <= 40; seed++) {
      const p = selectIssueModelPlan({
        priority: "normal",
        implementerKind: "dev",
        securitySensitive: false,
        selectionSeed: seed,
        availability: {
          claudeAvailable: true,
          claudeHeadroomPct: 75,
          claudeSoftDrain: true,
          codexAvailable: true,
          codexHeadroomPct: 85,
          kimiAvailable: true,
          kimiHeadroomPct: 85,
          antigravityAvailable: true,
          antigravityHeadroomPct: 85,
          grokAvailable: true,
          grokHeadroomPct: 75,
          opencodeAvailable: false,
        },
      });
      assert.notEqual(p.implementer.primary.family, "claude", "claudeSoftDrain must conserve Claude on dev");
      sampledFamilies.add(p.implementer.primary.family);
    }
    assert.ok(sampledFamilies.size >= 3, `expected >=3 providers across seeds, got ${[...sampledFamilies].join(",")}`);
    assert.equal(lowClaudeOnlyCodex.qaGate.codex.primary.family, "codex");
    const sameProvLogs: unknown[][] = [];
    await run(programSrc, {
      runId: "smoke-same-provider-1012",
      file: programFile,
      handler: new SimHandler({
        checkpoints: {
          issue: {
            status: "resolved",
            value: {
              issue: 1012,
              priority: "normal",
              implementerKind: "dev",
              securitySensitive: false,
              docsImpact: false,
              models: lowClaudeOnlyCodex,
            },
            by: "gitlab-webhook",
          },
        },
        turns: { implement: done, "grade-code": done, "enqueue-merge-train": done },
        asks: {
          "mr-opened": {
            sha: S1,
            mr: 272,
            ciGreen: true,
            docsNeeded: false,
            docsTouched: false,
            securitySensitive: false,
            trustBoundaryChanged: false,
          },
          "verdict-code": { verdict: "APPROVE", sha: S1, blockers: [] },
          "train-enqueued": { enqueued: true, codeownersOk: true, owners: [] },
        },
      }),
      onLog: (l) => sameProvLogs.push([...l.values]),
    });
    const sameProvRec = sameProvLogs.find((row) => row[0] === "lane")?.[1] as Record<string, unknown>;
    assert.equal(sameProvRec?.outcome, "enqueued_merge_train");
    assert.equal(sameProvRec?.authorFamily, "codex");
    assert.equal(sameProvRec?.crossFamilyPreferred, true);
    assert.equal(sameProvRec?.crossFamilyVerified, false);
    assert.equal(typeof sameProvRec?.sameProviderReason, "string");

    // 5e. Docs-only (`implementerKind: "tech_writer"`) spawns `tech_writer_helper*` (never the coordinator `tech_writer`)
    //     and propagates explicit `project` + `cloud` sandbox placement into the lane record:
    const twModels = selectIssueModelPlan({
      priority: "normal",
      implementerKind: "tech_writer",
      securitySensitive: false,
      docsImpact: true,
      availability: {
        claudeAvailable: true,
        claudeHeadroomPct: 12,
        codexAvailable: true,
        codexHeadroomPct: 80,
        antigravityAvailable: true,
        antigravityHeadroomPct: 90,
      },
    });
    assert.equal(twModels.implementer.primary.persona, "tech_writer_helper_agy");
    assert.equal(twModels.implementer.fallback.persona, "tech_writer_helper_codex");
    const twLogs: unknown[][] = [];
    await run(programSrc, {
      runId: "smoke-docs-lane-207",
      file: programFile,
      handler: new SimHandler({
        checkpoints: {
          issue: {
            status: "resolved",
            value: {
              project: "ns-platform2/ci-config",
              cloud: "vercel-sandbox",
              issue: 207,
              priority: "normal",
              implementerKind: "tech_writer",
              securitySensitive: false,
              docsImpact: true,
              models: twModels,
            },
            by: "gitlab-webhook",
          },
        },
        turns: { implement: done, "grade-code": done, "grade-docs": done, "enqueue-merge-train": done },
        asks: {
          "mr-opened": {
            sha: S1,
            mr: 85,
            ciGreen: true,
            docsNeeded: false,
            docsTouched: true,
            securitySensitive: false,
            trustBoundaryChanged: false,
          },
          "verdict-code": { verdict: "APPROVE", sha: S1, blockers: [] },
          "verdict-docs": { verdict: "APPROVE", sha: S1, blockers: [] },
          "train-enqueued": { enqueued: true, codeownersOk: true, owners: [] },
        },
      }),
      onLog: (l) => twLogs.push([...l.values]),
    });
    const twRec = twLogs.find((row) => row[0] === "lane")?.[1] as Record<string, unknown>;
    assert.equal(twRec?.project, "ns-platform2/ci-config");
    assert.equal(twRec?.cloud, "vercel-sandbox");
    assert.equal(twRec?.outcome, "enqueued_merge_train");
    assert.equal(twRec?.docsReviewed, true);

    // 5f. Adopting an existing green pre-cutover MR (`existingMr`) skips upfront `implementer` spawn
    //     and jumps directly into cross-family reviews -> `qa_gate` -> Merge Train:
    const adoptedLogs: unknown[][] = [];
    await run(programSrc, {
      runId: "smoke-adopted-mr-286",
      file: programFile,
      handler: new SimHandler({
        checkpoints: {
          issue: {
            status: "resolved",
            value: {
              project: "ns-platform2/ns-platform",
              cloud: "vercel-sandbox",
              issue: 1228,
              priority: "normal",
              implementerKind: "dev",
              securitySensitive: false,
              docsImpact: false,
              models: routineModels,
              existingMr: {
                mr: 286,
                sha: S1,
                ciGreen: true,
                docsNeeded: false,
                docsTouched: false,
                securitySensitive: false,
                trustBoundaryChanged: false,
                authorFamily: "antigravity",
                authorModel: "gemini-4-neon-medium",
              },
            },
            by: "cotal-adopt",
          },
        },
        turns: { "grade-code": done, "enqueue-merge-train": done },
        asks: {
          "verdict-code": { verdict: "APPROVE", sha: S1, blockers: [] },
          "train-enqueued": { enqueued: true, codeownersOk: true, owners: [] },
        },
      }),
      onLog: (l) => adoptedLogs.push([...l.values]),
    });
    const adoptedRec = adoptedLogs.find((row) => row[0] === "lane")?.[1] as Record<string, unknown>;
    assert.equal(adoptedRec?.outcome, "enqueued_merge_train");
    assert.equal(adoptedRec?.mr, 286);
    assert.equal(adoptedRec?.authorFamily, "antigravity");
    assert.equal(adoptedRec?.crossFamilyVerified, true);

    // 5g. Top reviewer finding on pass 1 enters fix loop (`address-findings` -> `regrade-code` + `regrade-top`)
    //     and 2nd fix attempt (`REVIEW_ROUNDS = 3`: `address-findings-2` -> `regrade-code-2` + `regrade-top-2`) succeeds!
    const S4 = "4".repeat(40);
    const topFixLogs: unknown[][] = [];
    await run(programSrc, {
      runId: "smoke-top-fix-loop-836",
      file: programFile,
      handler: new SimHandler({
        checkpoints: {
          issue: {
            status: "resolved",
            value: {
              project: "ns-platform2/ns-platform",
              cloud: "local",
              issue: 836,
              priority: "high",
              implementerKind: "dev",
              securitySensitive: false,
              docsImpact: false,
              topReviewRequested: true,
              models: routineModels,
              existingMr: {
                mr: 288,
                sha: S1,
                ciGreen: true,
                docsNeeded: false,
                docsTouched: false,
                securitySensitive: false,
                trustBoundaryChanged: true,
                authorFamily: "codex",
                authorModel: "gpt-6.2-sol",
              },
            },
            by: "cotal-adopt",
          },
        },
        turns: {
          "grade-code": done,
          "grade-sec": done,
          "grade-top": done,
          "address-findings": done,
          "regrade-code": done,
          "regrade-sec": done,
          "regrade-top": done,
          "address-findings-2": done,
          "regrade-code-2": done,
          "regrade-sec-2": done,
          "regrade-top-2": done,
          "enqueue-merge-train": done,
        },
        asks: {
          "verdict-code": { verdict: "APPROVE", sha: S1, blockers: [] },
          "verdict-sec": { verdict: "APPROVE", sha: S1, blockers: [] },
          "verdict-top": { verdict: "BLOCK", sha: S1, blockers: ["c7: missing rollback receipt guard"] },
          "mr-revised": { sha: S2, mr: 288, ciGreen: true },
          "reverdict-code": { verdict: "APPROVE", sha: S2, blockers: [] },
          "reverdict-sec": { verdict: "APPROVE", sha: S2, blockers: [] },
          "reverdict-top": { verdict: "BLOCK", sha: S2, blockers: ["c7: edge case on duplicate undo"] },
          "mr-revised-2": { sha: S4, mr: 288, ciGreen: true },
          "reverdict-code-2": { verdict: "APPROVE", sha: S4, blockers: [] },
          "reverdict-sec-2": { verdict: "APPROVE", sha: S4, blockers: [] },
          "reverdict-top-2": { verdict: "APPROVE", sha: S4, blockers: [] },
          "train-enqueued": { enqueued: true, codeownersOk: true, owners: [] },
        },
      }),
      onLog: (l) => topFixLogs.push([...l.values]),
    });
    const topFixRec = topFixLogs.find((row) => row[0] === "lane")?.[1] as Record<string, unknown>;
    assert.equal(topFixRec?.outcome, "enqueued_merge_train");
    assert.equal(topFixRec?.rounds, 3);
    assert.equal(topFixRec?.topReviewed, true);
    assert.equal(topFixRec?.sha, S4);

    // 5h. Segregated CODEOWNERS domain_reviewer (`A1`) + late `top_reviewer` debut on pass 3 (`M2`):
    const S5 = "5".repeat(40);
    const segLogs: unknown[][] = [];
    await run(programSrc, {
      runId: "smoke-segregated-codeowners-and-top-bonus",
      file: programFile,
      handler: new SimHandler({
        checkpoints: {
          issue: {
            status: "resolved",
            value: {
              project: "ns-platform2/ns-platform",
              cloud: "local",
              issue: 1233,
              priority: "high",
              implementerKind: "dev_data",
              securitySensitive: false,
              docsImpact: false,
              topReviewRequested: true,
              models: routineModels,
              existingMr: {
                mr: 273,
                sha: S1,
                ciGreen: true,
                docsNeeded: false,
                docsTouched: false,
                securitySensitive: false,
                trustBoundaryChanged: false,
                authorFamily: "codex",
                authorModel: "gpt-6.3-astra",
              },
            },
            by: "cotal-adopt",
          },
        },
        turns: {
          "grade-code": done,
          "address-findings": done,
          "regrade-code": done,
          "address-findings-2": done,
          "regrade-code-2": done,
          "grade-top": done,
          "address-findings-top": done,
          "regrade-code-3": done,
          "regrade-top": done,
          "enqueue-merge-train": done,
          "grade-domain": done,
          "enqueue-merge-train-after-owners": done,
        },
        asks: {
          "verdict-code": { verdict: "BLOCK", sha: S1, blockers: ["B1: missing slice check"] },
          "mr-revised": { sha: S2, mr: 273, ciGreen: true },
          "reverdict-code": { verdict: "BLOCK", sha: S2, blockers: ["B2: different assertion missing"] },
          "mr-revised-2": { sha: S4, mr: 273, ciGreen: true },
          "reverdict-code-2": { verdict: "APPROVE", sha: S4, blockers: [] },
          "verdict-top": { verdict: "BLOCK", sha: S4, blockers: ["T1: debut finding on pass 3"] },
          "mr-revised-top": { sha: S5, mr: 273, ciGreen: true },
          "reverdict-code-3": { verdict: "APPROVE", sha: S5, blockers: [] },
          "reverdict-top": { verdict: "APPROVE", sha: S5, blockers: [] },
          "train-enqueued": { enqueued: false, codeownersOk: false, owners: ["ns2-app-lead-caderno", "ns2-app-lead-caderno"] },
          "verdict-domain": { verdict: "APPROVE", sha: S5, blockers: [] },
          "train-enqueued-after-owners": { enqueued: true, codeownersOk: true },
        },
      }),
      onLog: (l) => segLogs.push([...l.values]),
    });
    const segRec = segLogs.find((row) => row[0] === "lane")?.[1] as Record<string, unknown>;
    assert.equal(segRec?.outcome, "enqueued_merge_train");
    assert.equal(segRec?.rounds, 4);
    assert.equal(segRec?.sha, S5);

    // 5i. Persona-by-persona & intra-subscription tier calibration (`D1..D4` + `trustBoundaryRisk`):
    assert.equal(inferDifficultyFromLabels(["complexity::simple"]), "D1");
    assert.equal(inferDifficultyFromLabels(["difficulty::D2"]), "D2");
    assert.equal(inferDifficultyFromLabels(["complexity::complex"]), "D3");
    assert.equal(inferDifficultyFromLabels(["complexity::top"]), "D4");
    // Routine watched security path MUST NOT inflate priority to "high" unless `trustBoundaryRisk` is true:
    assert.equal(inferPriorityFromLabels(["queue::ready", "app::caderno"], false), "normal");
    assert.equal(inferPriorityFromLabels(["queue::ready", "app::caderno"], true), "high");

    const allFiveHealthy = {
      claudeAvailable: true,
      claudeHeadroomPct: 60,
      fableAvailable: true,
      fableHeadroomPct: 60,
      codexAvailable: true,
      codexHeadroomPct: 85,
      kimiAvailable: true,
      kimiHeadroomPct: 90,
      antigravityAvailable: true,
      antigravityHeadroomPct: 88,
      grokAvailable: true,
      grokHeadroomPct: 80,
      opencodeAvailable: false,
    };

    // D1 simple ticket: `dev` and `code_reviewer` drop to `mid_everyday` (`kimi-k2.8-code` / `gemini-4-hydrogen-high`),
    // `qa_gate` uses `mid_everyday (low)`, `reader` uses `fast` (`kimi-k2.6` / `gemini-3-flash` / `grok-3-mini-fast`).
    const d1Plan = selectIssueModelPlan({
      priority: "low",
      difficulty: "D1",
      implementerKind: "dev",
      securitySensitive: false,
      trustBoundaryRisk: false,
      availability: allFiveHealthy,
    });
    assert.equal(d1Plan.implementer.primary.model, "kimi-k2.8-code");
    assert.equal(d1Plan.codeReview.kimi.primary.model, "gemini-4-hydrogen-high");
    assert.equal(d1Plan.codeReview.kimi.primary.variant, "high");
    assert.equal(d1Plan.qaGate.kimi.primary.model, "gemini-4-hydrogen-low");
    assert.equal(d1Plan.qaGate.kimi.primary.variant, "low");
    assert.equal(d1Plan.reader.primary.model, "kimi-k2.6");
    assert.equal(d1Plan.domainReview.kimi.primary.model, "gemini-4-hydrogen-medium");

    // Grok-led intra-subscription check (`grok-4.7` vs `grok-4.7-build-fast` vs `grok-3-mini-fast`):
    const grokTierPlan = selectIssueModelPlan({
      priority: "normal",
      difficulty: "D2",
      implementerKind: "dev",
      securitySensitive: false,
      availability: {
        claudeAvailable: false,
        claudeHeadroomPct: 0,
        codexAvailable: true,
        codexHeadroomPct: 40,
        grokAvailable: true,
        grokHeadroomPct: 95,
        opencodeAvailable: false,
      },
    });
    assert.equal(grokTierPlan.implementer.primary.model, "grok-4.7");
    assert.equal(grokTierPlan.ciFixer.primary.model, "grok-4.7-build-fast");
    assert.equal(grokTierPlan.docsWriter.primary.model, "grok-4.7-build-fast");
    assert.equal(grokTierPlan.reader.primary.model, "grok-3-mini-fast");
    assert.equal(grokTierPlan.qaGate.codex.primary.model, "grok-4.7-build-fast");
    assert.equal(grokTierPlan.docsReview.codex.primary.model, "grok-4.7-build-fast");

    // D2 seeded multi-provider `code_reviewer` balancing across subscriptions + `security_reviewer` routine (`mid_complex`) vs boundary (`top`):
    const revFamilies = new Set<string>();
    for (let s = 1; s <= 40; s++) {
      const p = selectIssueModelPlan({
        priority: "normal",
        difficulty: "D2",
        implementerKind: "dev",
        securitySensitive: true,
        trustBoundaryRisk: false,
        selectionSeed: s,
        availability: allFiveHealthy,
      });
      revFamilies.add(p.codeReview.codex.primary.family);
      // Routine watched path NEVER burns top-tier Astra/Fable/Carbon on `secReview`:
      assert.doesNotMatch(p.secReview.codex.primary.model, /^(gpt-6\.3-astra|fable|gemini-4-carbon-high)$/);
      // Boundary matrix and `topReview` ALWAYS keep top-tier models:
      assert.match(p.secReviewBoundary.codex.primary.model, /^(fable|gemini-4-carbon-high|gpt-6\.3-astra)$/);
      assert.match(p.topReview.codex.primary.model, /^(fable|gemini-4-carbon-high|gpt-6\.3-astra)$/);
    }
    assert.ok(revFamilies.size >= 3, `expected D2 code_reviewer spread across >=3 providers, got ${[...revFamilies].join(",")}`);

    // Dynamic Cotal Lang runtime escalation: issue starts with `trustBoundaryRisk: false` (`secReview` = `mid_complex`),
    // implementer reports `trustBoundaryChanged: true`, and `resolve-gitlab-issue.cotal.js` upgrades `security_reviewer` to `secReviewBoundary` (`top` tier)!
    const dynEscPlan = selectIssueModelPlan({
      priority: "normal",
      difficulty: "D2",
      implementerKind: "dev",
      securitySensitive: true,
      trustBoundaryRisk: false,
      selectionSeed: 7,
      availability: allFiveHealthy,
    });
    const dynLogs: unknown[][] = [];
    await run(programSrc, {
      runId: "smoke-dynamic-sec-boundary-upgrade",
      file: programFile,
      handler: new SimHandler({
        checkpoints: {
          issue: {
            status: "resolved",
            value: {
              issue: 1250,
              priority: "normal",
              implementerKind: "dev",
              securitySensitive: true,
              docsImpact: false,
              models: dynEscPlan,
            },
            by: "gitlab-webhook",
          },
        },
        turns: {
          implement: done,
          "grade-code": done,
          "grade-sec": done,
          "grade-top": done,
          "enqueue-merge-train": done,
        },
        asks: {
          "mr-opened": {
            sha: S1,
            mr: 300,
            ciGreen: true,
            docsNeeded: false,
            docsTouched: false,
            securitySensitive: true,
            trustBoundaryChanged: true,
          },
          "verdict-code": { verdict: "APPROVE", sha: S1, blockers: [] },
          "verdict-sec": { verdict: "APPROVE", sha: S1, blockers: [] },
          "verdict-top": { verdict: "APPROVE", sha: S1, blockers: [] },
          "train-enqueued": { enqueued: true, codeownersOk: true, owners: [] },
        },
      }),
      onLog: (l) => dynLogs.push([...l.values]),
    });
    const dynRec = dynLogs.find((row) => row[0] === "lane")?.[1] as Record<string, unknown>;
    const dynUsed = (dynRec?.modelsUsed ?? {}) as Record<string, string>;
    assert.equal(dynRec?.outcome, "enqueued_merge_train");
    assert.match(String(dynUsed.secReviewer), /gpt-6\.3-astra|fable|gemini-4-carbon-high/);
    assert.match(String(dynUsed.topReviewer), /gpt-6\.3-astra|fable|gemini-4-carbon-high/);

    console.log("✓ @cotal-ai/gitlab smoke & cotal-lang differential engine checks passed");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

await main();
