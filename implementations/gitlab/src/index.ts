import { registry, type Command } from "@cotal-ai/core";
import { GitlabNativeAutomationClient } from "./gitlab-api.js";
import {
  selectIssueModelPlan,
  type ImplementerKind,
  type IssuePriority,
} from "./model-routing.js";
import { startGitlabWebhookServer } from "./serve-webhook.js";

const USAGE = `cotal gitlab <subcommand> [options]

Subcommands:
  webhook-serve    Listen for signed GitLab webhooks on 127.0.0.1 and emit workflow triggers
  auto-merge       Enqueue a ready MR onto GitLab's native Merge Train (merge_when_pipeline_succeeds)
  inspect-project  Read native GitLab project rules (Blocking Discussions, Merge Trains, Auto-close)
  inspect-mr       Read native GitLab Merge Request readiness and Blocking Discussions status
  plan-models      Select dynamic primary + fallback models per role from live quota & priority
`;

function emitOutput(
  values: Record<string, unknown>,
  record: Record<string, unknown>,
  plainLine: string,
): void {
  if (values.plain === true) {
    process.stdout.write(plainLine + "\n");
    return;
  }
  process.stdout.write(JSON.stringify(record) + "\n");
}

const gitlabCommand: Command = {
  kind: "command",
  name: "gitlab",
  group: "Integrations",
  summary: "GitLab webhooks, Blocking Discussions, and native Merge Train Auto-Merge",
  usage: USAGE,
  positionals: "<subcommand> …",
  prepareMeshTarget: false,
  outputs: ["json", "plain"],
  flags: [
    { name: "json", short: "j", type: "boolean", description: "structured output on stdout" },
    { name: "plain", type: "boolean", description: "plain line-oriented output" },
    { name: "host", type: "string", value: "<host>", description: "webhook-serve: bind host (default 127.0.0.1)" },
    { name: "port", type: "string", value: "<port>", description: "webhook-serve: bind port (default 8478)" },
    { name: "secret-file", type: "string", value: "<path>", description: "webhook-serve: 0600 file with X-Gitlab-Token secret" },
    { name: "audit-log", type: "string", value: "<path>", description: "webhook-serve: JSONL audit receipt path" },
    { name: "token-file", type: "string", value: "<path>", description: "auto-merge/inspect-*: 0600 GitLab API token file" },
    { name: "project", type: "string", value: "<ns/repo>", description: "auto-merge/inspect-*: GitLab project path" },
    { name: "mr", type: "string", value: "<iid>", description: "auto-merge/inspect-mr: Merge Request IID" },
    { name: "sha", type: "string", value: "<40-hex>", description: "auto-merge: expected verified head SHA" },
    { name: "priority", type: "string", value: "<critical|high|normal|low>", description: "plan-models: issue priority tier" },
    { name: "kind", type: "string", value: "<dev|design|research|tech_writer>", description: "plan-models: implementer persona kind" },
    { name: "security", type: "boolean", description: "plan-models: whether the issue is security-sensitive" },
    { name: "docs", type: "boolean", description: "plan-models: whether the issue impacts documentation" },
    { name: "top", type: "boolean", description: "plan-models: whether top_reviewer was explicitly requested" },
    { name: "claude-pct", type: "string", value: "<0..100>", description: "plan-models: live Claude remaining quota %" },
    { name: "codex-pct", type: "string", value: "<0..100>", description: "plan-models: live Codex remaining quota %" },
  ],
  run: async (ctx) => {
    const sub = ctx.positionals[0] ?? "";
    const flag = (k: string): string | undefined => {
      const v = ctx.values[k];
      return typeof v === "string" ? v : undefined;
    };
    if (sub === "webhook-serve") {
      const secretFile = flag("secret-file");
      if (!secretFile) throw new Error("webhook-serve requires --secret-file <0600-path>");
      const host = flag("host") ?? "127.0.0.1";
      const port = Number(flag("port") ?? "8478");
      const auditJsonlPath = flag("audit-log");
      const handle = await startGitlabWebhookServer({
        host,
        port,
        webhookSecretFile: secretFile,
        ...(auditJsonlPath ? { auditJsonlPath } : {}),
      });
      emitOutput(
        ctx.values,
        { listening: `${handle.host}:${handle.port}` },
        `${handle.host}:${handle.port}`,
      );
      await new Promise<void>((resolve) => {
        const stop = () => {
          void handle.close().finally(resolve);
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      return;
    }
    if (sub === "auto-merge") {
      const tokenFile = flag("token-file");
      const project = flag("project");
      const mr = Number(flag("mr") ?? "0");
      const sha = flag("sha") ?? "";
      if (!tokenFile || !project || mr <= 0 || !sha) {
        throw new Error("auto-merge requires --token-file, --project, --mr, and --sha");
      }
      const client = new GitlabNativeAutomationClient({ tokenFile });
      const res = await client.enqueueAutoMergeTrain(project, mr, sha);
      emitOutput(
        ctx.values,
        res as unknown as Record<string, unknown>,
        `!${res.mrIid}\t${res.state}\tauto_merge=${res.mergeWhenPipelineSucceeds}`,
      );
      return;
    }
    if (sub === "inspect-project") {
      const tokenFile = flag("token-file");
      const project = flag("project");
      if (!tokenFile || !project) {
        throw new Error("inspect-project requires --token-file and --project");
      }
      const client = new GitlabNativeAutomationClient({ tokenFile });
      const res = await client.inspectProjectRules(project);
      emitOutput(
        ctx.values,
        res as unknown as Record<string, unknown>,
        `${res.pathWithNamespace}\tblocking_discussions=${res.onlyAllowMergeIfAllDiscussionsAreResolved}\tmerge_trains=${res.mergeTrainsEnabled}\tpipeline_required=${res.onlyAllowMergeIfPipelineSucceeds}`,
      );
      return;
    }
    if (sub === "inspect-mr") {
      const tokenFile = flag("token-file");
      const project = flag("project");
      const mr = Number(flag("mr") ?? "0");
      if (!tokenFile || !project || mr <= 0) {
        throw new Error("inspect-mr requires --token-file, --project, and --mr");
      }
      const client = new GitlabNativeAutomationClient({ tokenFile });
      const res = await client.inspectMergeRequest(project, mr);
      emitOutput(
        ctx.values,
        res as unknown as Record<string, unknown>,
        `!${res.mrIid}\t${res.state}\tdraft=${res.draft}\tstatus=${res.detailedMergeStatus}\tblocking_resolved=${res.blockingDiscussionsResolved}`,
      );
      return;
    }
    if (sub === "plan-models") {
      const rawPrio = (flag("priority") ?? "normal") as IssuePriority;
      const priority: IssuePriority = ["critical", "high", "normal", "low"].includes(rawPrio)
        ? rawPrio
        : "normal";
      const rawKind = (flag("kind") ?? "dev") as ImplementerKind;
      const implementerKind: ImplementerKind = ["dev", "design", "research", "tech_writer"].includes(rawKind)
        ? rawKind
        : "dev";
      const securitySensitive = ctx.values.security === true;
      const docsImpact = ctx.values.docs === true || implementerKind === "tech_writer";
      const topReviewRequested = ctx.values.top === true;
      const claudePct = Number(flag("claude-pct") ?? "80");
      const codexPct = Number(flag("codex-pct") ?? "80");
      const plan = selectIssueModelPlan({
        priority,
        implementerKind,
        securitySensitive,
        docsImpact,
        topReviewRequested,
        availability: {
          claudeAvailable: claudePct > 0,
          claudeHeadroomPct: claudePct,
          codexAvailable: codexPct > 0,
          codexHeadroomPct: codexPct,
        },
      });
      emitOutput(
        ctx.values,
        plan as unknown as Record<string, unknown>,
        `prio=${plan.priority}\tkind=${plan.implementerKind}\timpl=${plan.implementer.primary.persona}:${plan.implementer.primary.model}\tcode_if_claude=${plan.codeReview.whenAuthorClaude.primary.persona}:${plan.codeReview.whenAuthorClaude.primary.model}\tsec=${plan.secReview ? plan.secReview.whenAuthorClaude.primary.persona : "skip"}`,
      );
      return;
    }
    throw new Error(
      `Unknown gitlab subcommand '${sub}'. Expected webhook-serve, auto-merge, inspect-project, inspect-mr, or plan-models.`,
    );
  },
};

registry.register(gitlabCommand);

export {
  inferImplementerKind,
  inferPriorityFromLabels,
  selectIssueModelPlan,
  type AvailabilitySnapshot,
  type CrossFamilyPair,
  type ImplementerKind,
  type IssueModelPlan,
  type IssuePriority,
  type ModelFamily,
  type ModelSlotSpec,
  type PlannedRoleModel,
} from "./model-routing.js";

export {
  classifyGitlabEvent,
  readStrictSecretFile,
  verifyGitlabWebhookSecret,
  type GitlabTriggerAction,
  type GitlabWorkflowTrigger,
} from "./webhook.js";
export {
  GitlabNativeAutomationClient,
  type AutoMergeTrainResult,
  type GitlabClientOptions,
  type MergeRequestNativeSummary,
  type ProjectNativeRulesSummary,
} from "./gitlab-api.js";
export {
  MAX_WEBHOOK_BODY_BYTES,
  startGitlabWebhookServer,
  type RunningWebhookServer,
  type WebhookServerOptions,
} from "./serve-webhook.js";
