import { readStrictSecretFile } from "./webhook.js";

export interface GitlabClientOptions {
  baseUrl?: string;
  tokenFile: string;
  fetchImpl?: typeof globalThis.fetch;
}

export interface AutoMergeTrainResult {
  mrIid: number;
  state: string;
  mergeWhenPipelineSucceeds: boolean;
  detailedMergeStatus?: string;
}

/**
 * Thin client over GitLab's native Merge Request, Blocking Discussions, and Merge Train Auto-Merge APIs.
 * Reads its Bearer token exclusively from a mode-0600 file at request time and never logs credentials.
 */
export class GitlabNativeAutomationClient {
  private readonly baseUrl: string;
  private readonly tokenFile: string;
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(opts: GitlabClientOptions) {
    this.baseUrl = (opts.baseUrl ?? "https://gitlab.com").replace(/\/+$/, "");
    this.tokenFile = opts.tokenFile;
    this.fetchFn = opts.fetchImpl ?? globalThis.fetch;
  }

  private async requestJson(
    method: string,
    apiPath: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const token = readStrictSecretFile(this.tokenFile);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const resp = await this.fetchFn(`${this.baseUrl}${apiPath}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await resp.text();
    const parsed = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!resp.ok) {
      const msg = typeof parsed.message === "string"
        ? parsed.message
        : JSON.stringify(parsed.message ?? text.slice(0, 240));
      throw new Error(`GitLab API ${method} ${apiPath} failed (HTTP ${resp.status}): ${msg}`);
    }
    return parsed;
  }

  /**
   * Open a native GitLab Blocking Discussion thread on an MR. With
   * `only_allow_merge_if_all_discussions_are_resolved: true` on the project, GitLab natively
   * blocks Merge Train entry until the thread is resolved.
   */
  async openBlockingDiscussion(
    project: string,
    mrIid: number,
    body: string,
  ): Promise<{ discussionId: string }> {
    const enc = encodeURIComponent(project);
    const res = await this.requestJson(
      "POST",
      `/api/v4/projects/${enc}/merge_requests/${mrIid}/discussions`,
      { body },
    );
    return { discussionId: String(res.id ?? "") };
  }

  /**
   * Resolve or unresolve a native GitLab Blocking Discussion thread.
   */
  async resolveDiscussion(
    project: string,
    mrIid: number,
    discussionId: string,
    resolved = true,
  ): Promise<void> {
    const enc = encodeURIComponent(project);
    const dEnc = encodeURIComponent(discussionId);
    await this.requestJson(
      "PUT",
      `/api/v4/projects/${enc}/merge_requests/${mrIid}/discussions/${dEnc}`,
      { resolved },
    );
  }

  /**
   * Mark a Draft Merge Request as Ready via GitLab's native GraphQL mutation.
   */
  async markMergeRequestReady(project: string, mrIid: number): Promise<void> {
    const res = await this.requestJson("POST", "/api/graphql", {
      query: `mutation($projectPath: ID!, $iid: String!) {
        mergeRequestSetDraft(input: { projectPath: $projectPath, iid: $iid, draft: false }) {
          errors
        }
      }`,
      variables: { projectPath: project, iid: String(mrIid) },
    });
    const data = (res.data ?? {}) as Record<string, unknown>;
    const mut = (data.mergeRequestSetDraft ?? {}) as Record<string, unknown>;
    const errs = Array.isArray(mut.errors) ? mut.errors : [];
    if (errs.length > 0) {
      throw new Error(`GraphQL mergeRequestSetDraft errors: ${errs.join("; ")}`);
    }
  }

  /**
   * Delegate final queue & fast-forward squash merge to GitLab's native Merge Train (`auto_merge`),
   * guarded by the exact verified `expectedHeadSha` so an unreviewed concurrent push is rejected (HTTP 409).
   */
  async enqueueAutoMergeTrain(
    project: string,
    mrIid: number,
    expectedHeadSha: string,
  ): Promise<AutoMergeTrainResult> {
    if (!/^[0-9a-f]{40}$/i.test(expectedHeadSha)) {
      throw new Error(`expectedHeadSha must be a 40-char hex commit SHA, got: ${expectedHeadSha}`);
    }
    const enc = encodeURIComponent(project);
    const res = await this.requestJson(
      "PUT",
      `/api/v4/projects/${enc}/merge_requests/${mrIid}/merge`,
      {
        sha: expectedHeadSha,
        squash: true,
        should_remove_source_branch: true,
        auto_merge: true,
        merge_when_pipeline_succeeds: true,
      },
    );
    return {
      mrIid,
      state: String(res.state ?? ""),
      mergeWhenPipelineSucceeds: Boolean(res.merge_when_pipeline_succeeds ?? true),
      ...(typeof res.detailed_merge_status === "string"
        ? { detailedMergeStatus: res.detailed_merge_status }
        : {}),
    };
  }
}
