import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registry, type Connector, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import {
  aclEnv,
  connectorLaunchOptions,
  controlEndpoint,
  launchEnv,
  materialEnv,
  nameEnv,
} from "@cotal-ai/connector-core";
import { AGY_EFFORT_LEVELS, AGY_PROVIDER_KEYS, listAgyModels } from "./models.js";

const FROM_BUILD = import.meta.url.includes("/dist/");
const HOST_ENTRY = fileURLToPath(new URL(`./${FROM_BUILD ? "host.js" : "host-main.ts"}`, import.meta.url));
const HOST_ARGS = FROM_BUILD ? [HOST_ENTRY] : ["--import", import.meta.resolve("tsx"), HOST_ENTRY];

export const agyConnector: Connector = {
  kind: "connector",
  name: "agy",
  requires: ["agy"],
  install: {
    title: "Antigravity CLI",
    maker: "Google DeepMind",
    installers: {
      darwin: { script: "https://antigravity.google/cli/install.sh", shell: "bash", binDir: "~/.local/bin" },
      linux: { script: "https://antigravity.google/cli/install.sh", shell: "bash", binDir: "~/.local/bin" },
      win32: { script: "https://antigravity.google/cli/install.ps1", binDir: "%LOCALAPPDATA%\\agy\\bin" },
    },
  },
  supportsFreshStart: true,
  supportsPrompt: true,
  supportsModelVariant: true,
  supportsTurnRelay: true,
  supportsLaunchValidation: true,
  listModels: listAgyModels,

  buildLaunch(opts: LaunchOpts): LaunchSpec {
    if (opts.continueSession || opts.reopenSession || opts.resume) {
      throw new Error("agy connector: session resume/continuation is not enabled on managed stream-json seats");
    }
    if (opts.variant !== undefined && !(AGY_EFFORT_LEVELS as readonly string[]).includes(opts.variant)) {
      throw new Error(
        `agy connector: effort variant ${JSON.stringify(opts.variant)} is invalid (expected one of ${AGY_EFFORT_LEVELS.join(", ")})`,
      );
    }
    if (opts.mcpServers && Object.keys(opts.mcpServers).length > 0) {
      throw new Error("agy connector: external mcpServers sharing is not supported; the connector manages the private cotal MCP config");
    }
    if (opts.askPermissions) {
      throw new Error("agy connector: askPermissions is not supported on headless stream-json seats");
    }
    if (opts.modes && Object.keys(opts.modes).length > 0) {
      throw new Error("agy connector: modes are not supported on headless stream-json seats");
    }
    if (opts.fixedOptions && Object.keys(opts.fixedOptions).length > 0) {
      throw new Error("agy connector: fixedOptions are not supported");
    }
    const extraLaunchOpts = connectorLaunchOptions("agy", opts.launchOptions);
    if (extraLaunchOpts.length > 0) {
      throw new Error(`agy connector: unsupported launch option ${JSON.stringify(extraLaunchOpts[0]![0])}`);
    }

    const env: Record<string, string> = {
      ...launchEnv({ providerKeys: AGY_PROVIDER_KEYS, envAllow: opts.envAllow, path: opts.resolvedPath }),
      ...aclEnv(opts),
      COTAL_SPACE: opts.space,
      ...nameEnv(opts),
      COTAL_AGY_HOME: opts.workspaceRoot ?? process.cwd(),
    };

    if (opts.resolvedBinaries?.agy) env.COTAL_AGY_BIN = opts.resolvedBinaries.agy;
    if (opts.role) env.COTAL_ROLE = opts.role;
    if (opts.id) env.COTAL_ID = opts.id;
    if (opts.lifecycleUid) env.COTAL_LIFECYCLE_UID = opts.lifecycleUid;
    if (opts.once) {
      if (!opts.lifecycleUid) throw new Error("agy connector: a once seat requires a lifecycleUid");
      env.COTAL_AGY_ONCE = "1";
    }
    if (opts.backfillFloor !== undefined) env.COTAL_BACKFILL_FLOOR = String(opts.backfillFloor);
    if (opts.acceptedToken) env.COTAL_ACCEPTED_TOKEN = opts.acceptedToken;
    if (opts.workspaceRoot) env.COTAL_WORKSPACE_ROOT = opts.workspaceRoot;

    if (opts.prompt !== undefined) {
      const prompt = opts.prompt.trim();
      if (!prompt) throw new Error("agy connector: initial prompt cannot be empty");
      env.COTAL_AGY_PROMPT = prompt;
    }
    if (opts.configPath) env.COTAL_AGENT_FILE = resolve(opts.configPath);
    if (opts.model) env.COTAL_MODEL = opts.model;
    if (opts.variant) env.COTAL_VARIANT = opts.variant;

    if (opts.validateOnly) return { command: "", args: [] };

    const artifacts: string[] = [];
    const control = controlEndpoint(opts.space, opts.name, artifacts);
    env.COTAL_CONTROL_SOCKET = control.path;
    Object.assign(
      env,
      materialEnv(
        {
          creds: opts.creds,
          servers: opts.servers,
          control,
          eventsRequired: opts.eventsRequired,
          eventPayloads: opts.eventPayloads,
          userAuth: opts.userAuth,
        },
        artifacts,
      ),
    );

    return {
      command: process.execPath,
      args: HOST_ARGS,
      env,
      control,
      ...(artifacts.length > 0 ? { artifacts } : {}),
    };
  },
};

registry.register(agyConnector);
