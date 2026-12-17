import { appendFileSync, mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import {
  classifyGitlabEvent,
  readStrictSecretFile,
  verifyGitlabWebhookSecret,
  type GitlabWorkflowTrigger,
} from "./webhook.js";

export const MAX_WEBHOOK_BODY_BYTES = 1_048_576; // 1 MiB strict DoS ceiling

export interface WebhookServerOptions {
  host?: string;
  port?: number;
  webhookSecretFile: string;
  auditJsonlPath?: string;
  onTrigger?: (trigger: GitlabWorkflowTrigger) => Promise<void> | void;
  onTriggerError?: (err: unknown, trigger: GitlabWorkflowTrigger) => void;
}

export interface RunningWebhookServer {
  server: Server;
  host: string;
  port: number;
  drain: () => Promise<void>;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void {
  const raw = Buffer.from(JSON.stringify(body) + "\n", "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(raw.byteLength),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
  res.end(raw);
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        settled = true;
        req.destroy();
        reject(Object.assign(new Error("Payload Too Large"), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function recordAudit(auditPath: string | undefined, trigger: GitlabWorkflowTrigger): void {
  if (!auditPath) return;
  mkdirSync(dirname(auditPath), { recursive: true, mode: 0o700 });
  const row = JSON.stringify({
    at: new Date().toISOString(),
    action: trigger.action,
    reason: trigger.reason,
    project: trigger.project,
    issueIid: trigger.issueIid ?? null,
    mrIid: trigger.mrIid ?? null,
    pipelineId: trigger.pipelineId ?? null,
    sha: trigger.sha ?? null,
  }) + "\n";
  appendFileSync(auditPath, row, { encoding: "utf8", mode: 0o600 });
}

/**
 * Start a localhost-only GitLab webhook ingress listener (intended behind Cloudflare Tunnel or Tailscale).
 */
export async function startGitlabWebhookServer(
  opts: WebhookServerOptions,
): Promise<RunningWebhookServer> {
  // Fail fast at startup if the 0600 webhook secret file is missing or insecure
  readStrictSecretFile(opts.webhookSecretFile);

  const host = opts.host ?? "127.0.0.1";
  const requestedPort = opts.port ?? 8478;
  let dispatchChain: Promise<void> = Promise.resolve();

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

    if (method === "GET" && urlPath === "/healthz") {
      sendJson(res, 200, { ok: true, service: "cotal-gitlab-webhook" });
      return;
    }

    if (urlPath !== "/webhooks/gitlab") {
      sendJson(res, 404, { ok: false, error: "not_found" });
      return;
    }

    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }

    let expectedSecret: string;
    try {
      expectedSecret = readStrictSecretFile(opts.webhookSecretFile);
    } catch {
      sendJson(res, 500, { ok: false, error: "webhook_secret_unavailable" });
      return;
    }

    if (!verifyGitlabWebhookSecret(req.headers["x-gitlab-token"], expectedSecret)) {
      sendJson(res, 401, { ok: false, error: "invalid_webhook_token" });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBoundedBody(req, MAX_WEBHOOK_BODY_BYTES);
    } catch (err) {
      const code = (err as { statusCode?: number })?.statusCode === 413 ? 413 : 400;
      sendJson(res, code, { ok: false, error: code === 413 ? "payload_too_large" : "bad_body" });
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      const val = JSON.parse(rawBody) as unknown;
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        sendJson(res, 400, { ok: false, error: "json_object_required" });
        return;
      }
      parsed = val as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { ok: false, error: "invalid_json" });
      return;
    }

    const evHeader = Array.isArray(req.headers["x-gitlab-event"])
      ? req.headers["x-gitlab-event"][0]
      : req.headers["x-gitlab-event"];
    const trigger = classifyGitlabEvent(evHeader, parsed);
    recordAudit(opts.auditJsonlPath, trigger);

    // Respond 202 Accepted immediately (< 10s GitLab webhook SLA) and process triggers sequentially in background:
    sendJson(res, 202, {
      ok: true,
      queued: Boolean(opts.onTrigger && trigger.action !== "ignore"),
      action: trigger.action,
      reason: trigger.reason,
      project: trigger.project,
    });

    if (opts.onTrigger && trigger.action !== "ignore") {
      const fn = opts.onTrigger;
      dispatchChain = dispatchChain.then(async () => {
        try {
          await fn(trigger);
        } catch (err) {
          if (opts.onTriggerError) {
            opts.onTriggerError(err, trigger);
          } else {
            console.error(
              "async onTrigger dispatch error:",
              trigger.action,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;

  return {
    server,
    host,
    port: actualPort,
    drain: () => dispatchChain,
    close: async () => {
      await dispatchChain;
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
