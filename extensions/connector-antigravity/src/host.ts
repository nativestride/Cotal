import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { hardenPrivate, loadAgentFile, type CommandTarget, type PresenceCondition } from "@cotal-ai/core";
import {
  MeshAgent,
  briefing,
  CommandRefused,
  configFromEnv,
  controlFromEnv,
  cotalToolSpecs,
  fmtChannel,
  fmtFrom,
  formatInjection,
  parseToolArgs,
  registerOnceExit,
  scrubLaunchMaterial,
  startControlServer,
  type AgentConfig,
  type AgentTurn,
  type CommandDispatcher,
  type InboxItem,
  type ToolResult,
} from "@cotal-ai/connector-core";
import {
  AGY_EFFORT_LEVELS,
  CPA_GATEWAY_LABEL,
  normalizeAgyGatewayModel,
  resolveAgyGatewayCredentials,
} from "./models.js";

const MAX_RELAY_BYTES = 4 * 1024 * 1024;
const ERROR_RETRY_INITIAL_MS = 1_000;
const ERROR_RETRY_MAX_MS = 60_000;
const ERROR_RETRY_GIVE_UP = 8;

const SEAT_ATTRIBUTION_ENV: ReadonlySet<string> = new Set([
  "COTAL_SPACE",
  "COTAL_MANAGER_INSTANCE",
  "COTAL_NAME",
  "COTAL_ID",
  "COTAL_LIFECYCLE_UID",
  "COTAL_ACCEPTED_TOKEN",
  "COTAL_HOME",
]);

interface RelayEndpoint {
  readonly dir: string;
  readonly path: string;
  readonly token: string;
}

interface AgyResultPayload {
  readonly conversation_id?: string;
  readonly status?: string;
  readonly response?: string;
  readonly error?: string;
  readonly duration_seconds?: number;
  readonly num_turns?: number;
}

function log(msg: string): void {
  process.stderr.write(`[cotal-agy] ${msg}\n`);
}

function safeSlug(input: string): string {
  return input.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "default";
}

function prepareSeatHome(root: string, space: string, name: string): { seatHome: string; geminiDir: string } {
  const cotalRoot = join(root, ".cotal");
  const managedRoot = join(cotalRoot, "agy");
  const seatHome = join(managedRoot, safeSlug(space), safeSlug(name));
  if (!resolve(seatHome).startsWith(resolve(managedRoot) + sep)) {
    throw new Error(`agy connector: seat home ${seatHome} escapes ${managedRoot}`);
  }
  for (const p of [cotalRoot, managedRoot, join(managedRoot, safeSlug(space)), seatHome]) {
    try {
      if (lstatSync(p).isSymbolicLink()) {
        throw new Error(`agy connector: refusing symlinked managed path ${p}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const geminiDir = join(seatHome, "gemini");
  mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    hardenPrivate(seatHome, "dir");
    hardenPrivate(geminiDir, "dir");
  }
  return { seatHome, geminiDir };
}

function publicConfig(config: AgentConfig): AgentConfig {
  return {
    ...config,
    creds: config.creds || config.userAuth ? "managed" : undefined,
    userAuth: undefined,
    token: undefined,
    user: undefined,
    pass: undefined,
    servers: "held by the Antigravity host",
    feedbackKey: undefined,
  };
}

function mcpEntry(): { command: string; args: string[] } {
  const built = import.meta.url.includes("/dist/");
  if (built) {
    return { command: process.execPath, args: [fileURLToPath(new URL("mcp.js", import.meta.url))] };
  }
  return {
    command: fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url)),
    args: [fileURLToPath(new URL("mcp-main.ts", import.meta.url))],
  };
}

function writeAtomicPrivateJson(filePath: string, payload: unknown): void {
  rmSync(filePath, { force: true });
  const fd = openSync(filePath, "wx", 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`);
  } finally {
    closeSync(fd);
  }
  if (process.platform !== "win32") hardenPrivate(filePath, "file");
}

function writeAgySeatConfigs(
  geminiDir: string,
  relay: RelayEndpoint,
  config: AgentConfig,
  model: string | undefined,
  gatewayCreds: { baseUrl: string; apiKey: string } | undefined,
): { modelFlag: string | undefined; inferredEffort: string | undefined } {
  const configDir = join(geminiDir, "config");
  const acliDir = join(geminiDir, "antigravity-cli");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(acliDir, { recursive: true, mode: 0o700 });

  const { command, args } = mcpEntry();
  writeAtomicPrivateJson(join(configDir, "mcp_config.json"), {
    mcpServers: {
      cotal: {
        command,
        args,
        disabled: false,
        env: {
          COTAL_AGY_MCP_SOCKET: relay.path,
          COTAL_AGY_MCP_TOKEN: relay.token,
          COTAL_AGY_MCP_CONFIG: JSON.stringify(publicConfig(config)),
        },
      },
    },
  });

  const settings: Record<string, unknown> = {
    toolPermission: "always-proceed",
    artifactReviewPolicy: "always-proceed",
    notifications: false,
    showTips: false,
    showFeedbackSurvey: false,
  };

  let modelFlag = model;
  let inferredEffort: string | undefined;
  if (model) {
    const normalized = normalizeAgyGatewayModel(model).toLowerCase();
    for (const sfx of ["low", "medium", "high", "xhigh"] as const) {
      if (normalized.endsWith(`-${sfx}`)) {
        inferredEffort = sfx;
        break;
      }
    }
  }
  if (gatewayCreds && model) {
    const effectiveModel = normalizeAgyGatewayModel(model);
    settings.modelProvider = "gemini";
    settings.customModelsConfig = {
      customModels: {
        [CPA_GATEWAY_LABEL]: {
          modelName: effectiveModel,
        },
      },
    };
    writeAtomicPrivateJson(join(acliDir, "cpa-connection.json"), {
      provider: "cpa",
      baseUrl: gatewayCreds.baseUrl,
      apiKey: gatewayCreds.apiKey,
      model: effectiveModel,
    });
    modelFlag = CPA_GATEWAY_LABEL;
  }
  writeAtomicPrivateJson(join(acliDir, "settings.json"), settings);
  return { modelFlag, inferredEffort };
}

function relayEndpoint(space: string, name: string): RelayEndpoint {
  const token = randomBytes(32).toString("base64url");
  const id = createHash("sha256").update(`${space}\0${name}\0${process.pid}\0${token}`).digest("base64url").slice(0, 32);
  if (process.platform === "win32") {
    return { dir: "", path: `\\\\.\\pipe\\cotal-agy-${id}`, token };
  }
  const dir = join("/tmp", `cotal-agy-${id}`);
  return { dir, path: join(dir, "relay.sock"), token };
}

function constantTokenMatches(presented: unknown, expected: string): boolean {
  if (typeof presented !== "string") return false;
  const actual = Buffer.from(presented);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

async function startRelay(agent: MeshAgent, config: AgentConfig, endpoint: RelayEndpoint): Promise<Server> {
  const specs = new Map(cotalToolSpecs(config, "agy").map((spec) => [spec.name, spec]));
  if (process.platform !== "win32") {
    mkdirSync(endpoint.dir, { recursive: true, mode: 0o700 });
    hardenPrivate(endpoint.dir, "dir");
    rmSync(endpoint.path, { force: true });
  }
  const server = createServer((socket) => {
    let input = "";
    let handled = false;
    const deadline = setTimeout(() => socket.destroy(), 5_000);
    deadline.unref?.();
    socket.setEncoding("utf8");
    socket.on("close", () => clearTimeout(deadline));
    socket.on("data", (chunk: string) => {
      if (handled) return;
      input += chunk;
      if (input.length > MAX_RELAY_BYTES) return socket.destroy();
      const newline = input.indexOf("\n");
      if (newline < 0) return;
      handled = true;
      clearTimeout(deadline);
      void (async () => {
        try {
          const frame = JSON.parse(input.slice(0, newline)) as { token?: unknown; name?: unknown; args?: unknown };
          if (!constantTokenMatches(frame.token, endpoint.token)) return socket.destroy();
          if (typeof frame.name !== "string" || !specs.has(frame.name)) throw new Error("unknown cotal tool");
          const spec = specs.get(frame.name)!;
          const args = parseToolArgs(spec, frame.args);
          const result: ToolResult = await spec.run(
            agent,
            config,
            spec.name === "cotal_inbox" ? { ...args, scope: "pull-only" } : args,
          );
          const payload = Buffer.byteLength(JSON.stringify({ result })) >= MAX_RELAY_BYTES
            ? { ...result, images: undefined }
            : result;
          socket.end(JSON.stringify({ result: payload }) + "\n");
        } catch (error) {
          socket.end(JSON.stringify({ error: (error as Error).message }) + "\n");
        }
      })();
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(endpoint.path, () => {
      server.removeListener("error", reject);
      resolvePromise();
    });
  });
  return server;
}

async function retireRelay(server: Server | undefined, endpoint: RelayEndpoint): Promise<void> {
  await new Promise<void>((resolvePromise) => server?.close(() => resolvePromise()) ?? resolvePromise());
  if (process.platform !== "win32" && endpoint.dir) {
    rmSync(endpoint.dir, { recursive: true, force: true });
  }
}

class AgyStreamSession {
  private child: ChildProcessWithoutNullStreams | undefined;
  private conversationId: string | undefined;
  private pendingTurn: {
    resolve: (result: AgyResultPayload) => void;
    reject: (error: Error) => void;
  } | undefined;
  private stderrTail = "";

  constructor(
    private readonly binary: string,
    private readonly geminiDir: string,
    private readonly cwd: string,
    private readonly baseEnv: NodeJS.ProcessEnv,
    private modelFlag: string | undefined,
    private effort: string | undefined,
  ) {}

  get activeConversationId(): string | undefined {
    return this.conversationId;
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    const args = [
      `--gemini_dir=${this.geminiDir}`,
      "-p=",
      "--input-format=stream-json",
      "--output-format=stream-json",
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
    ];
    if (this.modelFlag) args.push("--model", this.modelFlag);
    if (this.effort) args.push("--effort", this.effort);
    if (this.conversationId) args.push("--conversation", this.conversationId);

    this.stderrTail = "";
    const proc = spawn(this.binary, args, {
      cwd: this.cwd,
      env: this.baseEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = proc;

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000);
    });

    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on("line", (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let parsed: { event?: unknown; conversation_id?: unknown; result?: AgyResultPayload };
      try {
        parsed = JSON.parse(trimmed) as { event?: unknown; conversation_id?: unknown; result?: AgyResultPayload };
      } catch {
        return;
      }
      if (parsed.event === "init" && typeof parsed.conversation_id === "string" && parsed.conversation_id) {
        this.conversationId = parsed.conversation_id;
        return;
      }
      if (parsed.event === "result" && parsed.result) {
        if (typeof parsed.result.conversation_id === "string" && parsed.result.conversation_id) {
          this.conversationId = parsed.result.conversation_id;
        }
        const waiter = this.pendingTurn;
        this.pendingTurn = undefined;
        if (!waiter) return;
        if (parsed.result.status === "SUCCESS") {
          waiter.resolve(parsed.result);
        } else {
          waiter.reject(new Error(parsed.result.error || `agy turn ended with status ${String(parsed.result.status)}`));
        }
      }
    });

    proc.once("close", (code, signal) => {
      if (this.child === proc) this.child = undefined;
      const waiter = this.pendingTurn;
      this.pendingTurn = undefined;
      if (waiter) {
        const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim().split("\n").slice(-3).join(" | ")}` : "";
        waiter.reject(new Error(`agy exited during turn (code=${String(code)}, signal=${String(signal)})${detail}`));
      }
    });
    proc.once("error", (err) => {
      const waiter = this.pendingTurn;
      this.pendingTurn = undefined;
      if (waiter) waiter.reject(err);
    });

    return proc;
  }

  async runTurn(text: string): Promise<AgyResultPayload> {
    if (this.pendingTurn) {
      throw new Error("agy session already has a turn in flight");
    }
    const proc = this.ensureStarted();
    return new Promise<AgyResultPayload>((resolvePromise, reject) => {
      this.pendingTurn = { resolve: resolvePromise, reject };
      const frame = JSON.stringify({ event: "user", message: { content: text } }) + "\n";
      proc.stdin.write(frame, (err) => {
        if (err && this.pendingTurn) {
          const waiter = this.pendingTurn;
          this.pendingTurn = undefined;
          waiter.reject(err);
        }
      });
    });
  }

  async reconfigure(newModelFlag: string | undefined, newEffort: string | undefined): Promise<void> {
    await this.stopChild();
    this.modelFlag = newModelFlag;
    this.effort = newEffort;
  }

  async stopChild(): Promise<void> {
    const proc = this.child;
    this.child = undefined;
    if (!proc || proc.exitCode !== null) return;
    await new Promise<void>((resolvePromise) => {
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // already gone
        }
        resolvePromise();
      }, 1_500);
      timer.unref?.();
      proc.once("close", () => {
        clearTimeout(timer);
        resolvePromise();
      });
      try {
        proc.stdin.end();
        proc.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolvePromise();
      }
    });
  }
}

function buildBriefingText(config: AgentConfig, persona: string | undefined): string {
  const base = briefing(config, "gateway");
  const delivery = "Peer messages are delivered into your turns as blocks marked 📨.";
  const combined = `${base}\n\n${delivery}`;
  return persona ? `${persona}\n\n${combined}` : combined;
}

export async function runAgyHost(): Promise<void> {
  const config = configFromEnv();
  config.connector = "agy";
  const control = controlFromEnv();
  if (!control) throw new Error("agy connector: managed session has no control endpoint");

  const binary = process.env.COTAL_AGY_BIN?.trim() || "agy";
  let pendingKickoff = process.env.COTAL_AGY_PROMPT?.trim() || undefined;
  const workspaceRoot = process.env.COTAL_AGY_HOME?.trim() || process.cwd();
  const agentFilePath = process.env.COTAL_AGENT_FILE?.trim();
  const agentDef = agentFilePath ? loadAgentFile(agentFilePath) : undefined;
  let currentModel = process.env.COTAL_MODEL?.trim() || config.model || agentDef?.model;
  let currentVariant = process.env.COTAL_VARIANT?.trim() || agentDef?.variant;
  const gatewayCreds = resolveAgyGatewayCredentials(process.env);

  const { geminiDir } = prepareSeatHome(workspaceRoot, config.space, config.name);
  const relay = relayEndpoint(config.space, config.name);

  scrubLaunchMaterial();
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("COTAL_")) {
      if (SEAT_ATTRIBUTION_ENV.has(key)) childEnv[key] = value;
      delete process.env[key];
    } else {
      childEnv[key] = value;
    }
  }
  if (gatewayCreds) {
    childEnv.GOOGLE_GEMINI_BASE_URL = gatewayCreds.baseUrl;
    childEnv.GEMINI_API_KEY = gatewayCreds.apiKey;
    delete childEnv.GOOGLE_API_KEY;
  }

  let { modelFlag, inferredEffort } = writeAgySeatConfigs(geminiDir, relay, config, currentModel, gatewayCreds);
  if (inferredEffort) currentVariant = inferredEffort;
  const agySession = new AgyStreamSession(binary, geminiDir, process.cwd(), childEnv, modelFlag, currentVariant);

  let briefed = false;
  let driving = false;
  let turnActive = false;
  let stopping = false;
  let wakeQueued = false;
  let pendingMentionWake: string | undefined;
  let consecutiveFailures = 0;
  let errorRetryMs = ERROR_RETRY_INITIAL_MS;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  let runOwnerTurn: ((turn: AgentTurn) => Promise<void>) | undefined;

  const commands: CommandDispatcher = {
    targets: new Set<CommandTarget>(),
    list: async () => [],
    dispatch: async () => {
      throw new CommandRefused("not-found", "agy connector exposes no slash command catalog on the agent endpoint");
    },
    turn: (turn) => runOwnerTurn!(turn),
    interrupt: async () => {
      if (!turnActive) return "idle";
      await agySession.stopChild();
      return "interrupted";
    },
    setModel: async (nextModel, nextVariant) => {
      if (turnActive || driving) {
        throw new CommandRefused("failed-precondition", "agy changes model between turns; wait for the active turn to finish");
      }
      if (nextVariant !== undefined && !(AGY_EFFORT_LEVELS as readonly string[]).includes(nextVariant)) {
        throw new CommandRefused("failed-precondition", `agy effort must be one of ${AGY_EFFORT_LEVELS.join(", ")}`);
      }
      const targetModel = nextModel ?? currentModel;
      const targetVariant = nextVariant ?? currentVariant;
      const updated = writeAgySeatConfigs(geminiDir, relay, config, targetModel, gatewayCreds);
      modelFlag = updated.modelFlag;
      currentModel = targetModel;
      currentVariant = updated.inferredEffort ?? targetVariant;
      await agySession.reconfigure(modelFlag, currentVariant);
      return {
        model: currentModel ?? "default",
        ...(currentVariant ? { variant: currentVariant } : {}),
      };
    },
  };

  const agent = new MeshAgent(config, undefined, { commands });
  const relayServer = await startRelay(agent, config, relay);

  const shutdown = async (exitCode = 0): Promise<void> => {
    if (stopping) return;
    stopping = true;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    controlServer?.close();
    await agySession.stopChild().catch(() => {});
    await retireRelay(relayServer, relay).catch(() => {});
    await agent.stop().catch(() => {});
    process.exit(exitCode);
  };

  const controlServer = startControlServer(
    agent,
    control,
    async () => ({ ok: false, error: "agy uses persistent stream-json turns without external hook callbacks" }),
    {
      fatalBind: true,
      onShutdown: () => void shutdown(0),
    },
  );

  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGHUP", () => void shutdown(0));
  registerOnceExit(() => void shutdown(1));

  const hasWork = (): boolean =>
    pendingKickoff !== undefined ||
    pendingMentionWake !== undefined ||
    wakeQueued ||
    agent.pendingWake() > 0 ||
    agent.queuedCommands > 0 ||
    agent.peekPendingTurns() !== undefined;

  const scheduleRetry = (): void => {
    if (stopping || retryTimer) return;
    if (consecutiveFailures >= ERROR_RETRY_GIVE_UP) {
      log(`giving up after ${consecutiveFailures} consecutive failed turns; waiting for a new mesh wake`);
      return;
    }
    const delay = errorRetryMs;
    errorRetryMs = Math.min(errorRetryMs * 2, ERROR_RETRY_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!stopping && !driving && !turnActive && hasWork()) void drive();
    }, delay);
    retryTimer.unref?.();
  };

  const prependBriefingIfNeeded = (parts: string[]): void => {
    if (briefed) return;
    briefed = true;
    parts.unshift(buildBriefingText(config, agentDef?.persona));
  };

  const executePrompt = async (opts: {
    text: string;
    inboxIds: string[];
    turnIds: string[];
    clearMention?: string;
    accepted?: (err?: unknown) => void;
  }): Promise<void> => {
    turnActive = true;
    await agent.setCondition(null).catch(() => {});
    await agent.setStatus("working").catch(() => {});
    try {
      if (opts.turnIds.length > 0) {
        if (stopping || !agent.claimTurns(opts.turnIds)) {
          throw new Error("once/run turn lapsed before dispatch");
        }
        agent.commitSurfacedTurns(opts.turnIds);
      }
      opts.accepted?.();
      await agySession.runTurn(opts.text);
      if (opts.inboxIds.length > 0) {
        agent.drainInboxDeliveries(opts.inboxIds);
        agent.releaseInFlight(opts.inboxIds);
      }
      if (opts.clearMention && pendingMentionWake === opts.clearMention) {
        pendingMentionWake = undefined;
      }
      consecutiveFailures = 0;
      errorRetryMs = ERROR_RETRY_INITIAL_MS;
    } catch (error) {
      opts.accepted?.(error);
      if (opts.inboxIds.length > 0) {
        agent.releaseInFlight(opts.inboxIds);
      }
      consecutiveFailures += 1;
      const message = (error as Error).message;
      const cond: PresenceCondition = {
        code: /429|quota|rate.?limit/i.test(message) ? "rate_limit" : "failed",
        source: "agy",
        message: message.slice(0, 240),
        since: Date.now(),
      };
      await agent.setCondition(cond).catch(() => {});
      log(`turn failed (${consecutiveFailures} in a row): ${message}`);
    } finally {
      turnActive = false;
    }
  };

  runOwnerTurn = (turn: AgentTurn): Promise<void> => {
    if (stopping || turnActive) {
      return Promise.reject(new CommandRefused("failed-precondition", "agy session is busy"));
    }
    const parts = turn.text ? [turn.text] : [];
    prependBriefingIfNeeded(parts);
    return new Promise<void>((resolvePromise, reject) => {
      let settled = false;
      const accepted = (err?: unknown): void => {
        if (settled) return;
        settled = true;
        if (err === undefined) resolvePromise();
        else reject(err);
      };
      void executePrompt({ text: parts.join("\n\n"), inboxIds: [], turnIds: [], accepted });
    });
  };

  const drive = async (): Promise<void> => {
    if (driving || turnActive || stopping) return;
    driving = true;
    try {
      while (!stopping) {
        if (agent.queuedCommands > 0) {
          const outcome = await agent.dispatchNextCommand();
          if (outcome !== "empty") continue;
        }

        if (pendingKickoff === undefined) {
          await agent.takeChosen("automatic", (preview) => [...preview]);
        }
        if (stopping) break;

        wakeQueued = false;
        const parts: string[] = [];
        let inboxIds: string[] = [];
        let turnIds: string[] = [];
        const mentionHint = pendingKickoff === undefined ? pendingMentionWake : undefined;
        const pendingTurns = agent.peekPendingTurns();

        if (pendingKickoff !== undefined) {
          parts.push(pendingKickoff);
          pendingKickoff = undefined;
        } else {
          const inbox = agent.peekInbox("automatic");
          const injection = formatInjection(inbox);
          if (!injection && !pendingTurns && !mentionHint) {
            break;
          }
          if (injection) {
            inboxIds = inbox.map((i) => i.recvKey);
            parts.push(injection);
          }
        }
        if (mentionHint) parts.push(mentionHint);
        if (pendingTurns) {
          turnIds = pendingTurns.goalIds;
          parts.push(pendingTurns.text);
        }
        prependBriefingIfNeeded(parts);

        if (inboxIds.length > 0 && !agent.holdInFlight(inboxIds)) {
          break;
        }
        await executePrompt({
          text: parts.join("\n\n"),
          inboxIds,
          turnIds,
          clearMention: mentionHint,
        });
        if (consecutiveFailures > 0) break;
      }
    } finally {
      driving = false;
      if (!stopping) {
        if (consecutiveFailures > 0) {
          await agent.setStatus("waiting").catch(() => {});
          scheduleRetry();
        } else {
          await agent.setStatus("idle").catch(() => {});
          if (hasWork()) void drive();
        }
      }
    }
  };

  agent.on("wake", () => {
    if (!driving && !turnActive && !stopping) void drive();
  });
  agent.on("command", () => {
    if (!driving && !turnActive && !stopping) void drive();
  });
  agent.on("mention-wake", (item: InboxItem) => {
    pendingMentionWake = `You were mentioned by ${fmtFrom(item)} on #${fmtChannel(item.channel)}. Pull it with cotal_inbox.`;
    if (!driving && !turnActive && !stopping) void drive();
  });
  agent.on("incoming", (item: InboxItem) => {
    if (agent.inboxScope(item.recvKey) !== "automatic") return;
    wakeQueued = true;
    const directed = item.kind !== "channel" || item.mentionsMe;
    if (!driving && !turnActive && !stopping && (directed || agent.attention === "open")) {
      void drive();
    }
  });

  try {
    await agent.start();
    if (hasWork()) await drive();
  } catch (error) {
    await shutdown(1);
    throw error;
  }
}
