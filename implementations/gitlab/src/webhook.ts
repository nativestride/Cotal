import { createHash, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";

export type GitlabTriggerAction =
  | "start_issue_lane"
  | "conflict_rebase"
  | "review_mr_head"
  | "ci_fixer"
  | "enable_auto_merge_train"
  | "open_blocking_discussion_and_fix"
  | "approve_and_auto_merge_train"
  | "post_merge_hygiene"
  | "merge_train_ejected"
  | "ignore";

export interface GitlabWorkflowTrigger {
  action: GitlabTriggerAction;
  reason: string;
  project: string;
  issueIid?: number;
  mrIid?: number;
  pipelineId?: number;
  sha?: string;
  sourceBranch?: string;
  draft?: boolean;
  labels?: string[];
  securitySensitive?: boolean;
}

const SECURITY_KEYWORDS = [
  "security::review",
  "team::security",
  "complexity::top",
  "risk::high",
  "[seguranca]",
  "[critico]",
  "security_model",
  "auth",
  "login",
  "oauth",
  "jwt",
  "rls",
  "set role",
  "secret",
  "token",
  "cookie",
  "session",
  "proxy",
  "gateway",
  ".gitlab-ci",
  "ci-config",
  "webhook",
  "sandbox",
];

/**
 * Load a secret from a strict 0600 regular file (never symlinks, never world/group readable).
 */
export function readStrictSecretFile(filePath: string): string {
  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`Secret path must be a regular file, not a symlink: ${filePath}`);
  }
  const mode = st.mode & 0o777;
  if (mode !== 0o600) {
    throw new Error(`Secret file must have mode 0600 (found 0${mode.toString(8)}): ${filePath}`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`Secret file uid mismatch for ${filePath}`);
  }
  const value = readFileSync(filePath, "utf8").trim();
  if (!value) {
    throw new Error(`Secret file is empty: ${filePath}`);
  }
  return value;
}

/**
 * Constant-time comparison of `X-Gitlab-Token` using fixed-width SHA-256 digests so token length
 * and prefix timing are never leaked. Fails closed on missing or blank expected secrets.
 */
export function verifyGitlabWebhookSecret(
  providedHeader: string | string[] | undefined,
  expectedSecret: string,
): boolean {
  const expected = expectedSecret.trim();
  if (!expected) return false;
  const candidate = Array.isArray(providedHeader) ? providedHeader[0] : providedHeader;
  if (typeof candidate !== "string" || !candidate.trim()) return false;
  const a = createHash("sha256").update(candidate.trim(), "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function extractLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") out.push(item);
    else if (item && typeof item === "object" && typeof (item as { title?: unknown }).title === "string") {
      out.push((item as { title: string }).title);
    }
  }
  return out;
}

function isSecuritySensitive(title: string, labels: string[]): boolean {
  const hay = `${title} ${labels.join(" ")}`.toLowerCase();
  return SECURITY_KEYWORDS.some((kw) => hay.includes(kw));
}

function extractProjectPath(payload: Record<string, unknown>): string {
  const proj = payload.project;
  if (proj && typeof proj === "object" && typeof (proj as { path_with_namespace?: unknown }).path_with_namespace === "string") {
    return (proj as { path_with_namespace: string }).path_with_namespace;
  }
  return "";
}

/**
 * Map a verified GitLab Webhook payload onto a deterministic Cotal / GitLab Merge Train trigger.
 */
export function classifyGitlabEvent(
  eventHeader: string | undefined,
  payload: Record<string, unknown>,
): GitlabWorkflowTrigger {
  const ev = (eventHeader ?? "").trim();
  const project = extractProjectPath(payload);
  const attrs = (payload.object_attributes && typeof payload.object_attributes === "object"
    ? (payload.object_attributes as Record<string, unknown>)
    : {});

  if (ev === "Issue Hook") {
    const state = String(attrs.state ?? "");
    const issueIid = Number(attrs.iid ?? 0);
    const title = String(attrs.title ?? "");
    const labels = extractLabels(payload.labels);
    const inReadyQueue = labels.includes("queue::ready");
    const active = labels.includes("status::in-progress") || labels.includes("status::in-review");
    if (state === "opened" && issueIid > 0 && inReadyQueue && !active) {
      return {
        action: "start_issue_lane",
        reason: "issue entered queue::ready",
        project,
        issueIid,
        labels,
        securitySensitive: isSecuritySensitive(title, labels),
      };
    }
    return { action: "ignore", reason: "issue not in actionable queue::ready state", project };
  }

  if (ev === "Merge Request Hook") {
    const state = String(attrs.state ?? "");
    const mrIid = Number(attrs.iid ?? 0);
    const action = String(attrs.action ?? "");
    const title = String(attrs.title ?? "");
    const draft = Boolean(attrs.draft ?? attrs.work_in_progress);
    const mergeStatus = String(attrs.merge_status ?? "");
    const detailedStatus = String(attrs.detailed_merge_status ?? "");
    const hasConflicts = Boolean(attrs.has_conflicts) || mergeStatus === "cannot_be_merged" || detailedStatus === "conflict";
    const lastCommit = attrs.last_commit && typeof attrs.last_commit === "object"
      ? (attrs.last_commit as Record<string, unknown>)
      : {};
    const sha = typeof lastCommit.id === "string" ? lastCommit.id : "";
    const sourceBranch = String(attrs.source_branch ?? "");
    const targetBranch = String(attrs.target_branch ?? "");
    const labels = extractLabels(payload.labels);

    if ((state === "merged" || action === "merge") && mrIid > 0 && (!targetBranch || targetBranch === "main")) {
      return {
        action: "post_merge_hygiene",
        reason: `merge request !${mrIid} merged into ${targetBranch || "main"}`,
        project,
        mrIid,
        sha,
        sourceBranch,
        labels,
      };
    }

    if (state !== "opened" || mrIid <= 0) {
      return { action: "ignore", reason: "merge request not open", project };
    }
    if (hasConflicts) {
      return {
        action: "conflict_rebase",
        reason: "merge request reported Git conflict against target branch",
        project,
        mrIid,
        sha,
        sourceBranch,
        draft,
        labels,
      };
    }
    if (["open", "reopen", "update"].includes(action) && sha) {
      return {
        action: "review_mr_head",
        reason: `merge request ${action} at head ${sha.slice(0, 12)}`,
        project,
        mrIid,
        sha,
        sourceBranch,
        draft,
        labels,
        securitySensitive: isSecuritySensitive(title, labels),
      };
    }
    return { action: "ignore", reason: `unhandled MR action ${action}`, project };
  }

  if (ev === "Pipeline Hook") {
    const status = String(attrs.status ?? "");
    const pipelineId = Number(attrs.id ?? 0);
    const sha = String(attrs.sha ?? "");
    const ref = String(attrs.ref ?? "");
    const source = String(attrs.source ?? "");
    const mrObj = payload.merge_request && typeof payload.merge_request === "object"
      ? (payload.merge_request as Record<string, unknown>)
      : undefined;
    const refMrMatch = /^refs\/merge-requests\/(\d+)\/(?:merge|train)$/.exec(ref);
    const rawMrIid = (mrObj ? Number(mrObj.iid ?? 0) : 0) || (refMrMatch ? Number(refMrMatch[1]) : 0);
    const mrIid = rawMrIid > 0 ? rawMrIid : undefined;
    const draft = mrObj ? Boolean(mrObj.draft ?? mrObj.work_in_progress) : undefined;

    const isMergeTrainRef = /^refs\/merge-requests\/\d+\/train$/.test(ref);
    if (source === "merge_train" || isMergeTrainRef) {
      if (status === "failed" && pipelineId > 0) {
        return {
          action: "merge_train_ejected",
          reason: `merge_train pipeline ${pipelineId} failed and ejected${mrIid ? ` MR !${mrIid}` : " car"}`,
          project,
          pipelineId,
          mrIid,
          sha,
          sourceBranch: ref,
        };
      }
      return { action: "ignore", reason: "merge_train pipeline is managed natively by GitLab", project };
    }
    if (status === "failed" && pipelineId > 0) {
      return {
        action: "ci_fixer",
        reason: `pipeline ${pipelineId} failed on ${ref}`,
        project,
        pipelineId,
        mrIid,
        sha,
        sourceBranch: ref,
      };
    }
    if (status === "success" && mrIid && draft === false) {
      return {
        action: "enable_auto_merge_train",
        reason: `pipeline ${pipelineId} succeeded on ready MR !${mrIid}`,
        project,
        pipelineId,
        mrIid,
        sha,
        sourceBranch: ref,
        draft: false,
      };
    }
    return { action: "ignore", reason: `pipeline status ${status} requires no dispatch`, project };
  }

  if (ev === "Note Hook") {
    const noteableType = String(attrs.noteable_type ?? "");
    const note = String(attrs.note ?? "");
    const mrObj = payload.merge_request && typeof payload.merge_request === "object"
      ? (payload.merge_request as Record<string, unknown>)
      : undefined;
    const mrIid = mrObj ? Number(mrObj.iid ?? 0) : 0;
    const lastCommit = mrObj && mrObj.last_commit && typeof mrObj.last_commit === "object"
      ? (mrObj.last_commit as Record<string, unknown>)
      : {};
    const sha = typeof lastCommit.id === "string" ? lastCommit.id : "";

    if (noteableType !== "MergeRequest" || mrIid <= 0) {
      return { action: "ignore", reason: "note is not on an active merge request", project };
    }
    if (
      attrs.system === true &&
      /removed this merge request from the merge train/i.test(note)
    ) {
      return {
        action: "merge_train_ejected",
        reason: `GitLab system note reported MR !${mrIid} removed from merge train`,
        project,
        mrIid,
        sha,
      };
    }
    const headMatch = /Head:\s*([0-9a-f]{40})/i.exec(note);
    const verdictSha = headMatch ? headMatch[1]!.toLowerCase() : "";
    if (verdictSha && sha && verdictSha !== sha.toLowerCase()) {
      return { action: "ignore", reason: "review note targets an older commit SHA", project };
    }
    if (/Veredito:\s*BLOQUEADO/i.test(note) || /DEVOLVER AO AUTOR/i.test(note)) {
      return {
        action: "open_blocking_discussion_and_fix",
        reason: "canonical review verdict blocked current MR head",
        project,
        mrIid,
        sha,
      };
    }
    if (/Decis[aã]o:\s*passa\b/i.test(note)) {
      return {
        action: "approve_and_auto_merge_train",
        reason: "QA gate passed current MR head",
        project,
        mrIid,
        sha,
      };
    }
    return { action: "ignore", reason: "ordinary MR comment", project };
  }

  return { action: "ignore", reason: `unsupported GitLab event ${ev}`, project };
}
