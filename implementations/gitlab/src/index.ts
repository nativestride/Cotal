import { registry, type Command } from "@cotal-ai/core";
import { GitlabNativeAutomationClient } from "./gitlab-api.js";
import { startGitlabWebhookServer } from "./serve-webhook.js";

const USAGE = `cotal gitlab <subcommand> [options]

Subcommands:
  webhook-serve   Listen for signed GitLab webhooks on 127.0.0.1 and emit workflow triggers
  auto-merge      Enqueue a ready MR onto GitLab's native Merge Train (merge_when_pipeline_succeeds)
`;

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
    { name: "host", type: "string", value: "<host>", description: "webhook-serve: bind host (default 127.0.0.1)" },
    { name: "port", type: "string", value: "<port>", description: "webhook-serve: bind port (default 8478)" },
    { name: "secret-file", type: "string", value: "<path>", description: "webhook-serve: 0600 file with X-Gitlab-Token secret" },
    { name: "audit-log", type: "string", value: "<path>", description: "webhook-serve: JSONL audit receipt path" },
    { name: "token-file", type: "string", value: "<path>", description: "auto-merge: 0600 GitLab API token file" },
    { name: "project", type: "string", value: "<ns/repo>", description: "auto-merge: GitLab project path" },
    { name: "mr", type: "string", value: "<iid>", description: "auto-merge: Merge Request IID" },
    { name: "sha", type: "string", value: "<40-hex>", description: "auto-merge: expected verified head SHA" },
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
      process.stdout.write(JSON.stringify({ listening: `${handle.host}:${handle.port}` }) + "\n");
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
      process.stdout.write(JSON.stringify(res) + "\n");
      return;
    }
    throw new Error(`Unknown gitlab subcommand '${sub}'. Expected webhook-serve or auto-merge.`);
  },
};

registry.register(gitlabCommand);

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
} from "./gitlab-api.js";
export {
  MAX_WEBHOOK_BODY_BYTES,
  startGitlabWebhookServer,
  type RunningWebhookServer,
  type WebhookServerOptions,
} from "./serve-webhook.js";
