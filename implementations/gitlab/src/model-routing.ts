export type IssuePriority = "critical" | "high" | "normal" | "low";
export type ModelFamily = "claude" | "codex" | "kimi" | "grok" | "antigravity";
export type ImplementerKind = "dev" | "dev_data" | "design" | "research" | "tech_writer";
/**
 * Canonical 4-Tier Model Ladder:
 * - `top`: Fable (`claude-fable-5-2`), Astra (`gpt-6.3-astra`), Carbon (`gemini-4-carbon-*`)
 * - `mid_complex`: Opus (`claude-opus-5-5`), Sol (`gpt-6.2-sol`), Neon (`gemini-4-neon-*`)
 * - `mid_everyday`: Sonnet (`claude-sonnet-5-5`), Terra (`gpt-6.1-terra`), Hydrogen (`gemini-4-hydrogen-*`)
 * - `fast` (ONLY repetitive/mechanical tasks like `reader`): Haiku (`claude-haiku-5-5`), Luna (`gpt-6-luna`), Gemini Flash (`gemini-3-flash`)
 */
export type ModelTier = "top" | "mid_complex" | "mid_everyday" | "fast";

export interface ModelSlotSpec {
  persona: string;
  family: ModelFamily;
  model: string;
  variant?: string;
}

export interface PlannedRoleModel {
  primary: ModelSlotSpec;
  fallback: ModelSlotSpec;
  secondaryFallback?: ModelSlotSpec;
}

/**
 * Dynamic reviewer selection keyed by the actual `authorFamily` that executed `implement`:
 * - `code_reviewer` is ALWAYS Claude Opus (`claude-opus-5-5-high`/`-medium` via `agy` on `antigravity_sub`,
 *   or `claude-opus-5-5` via `claude` / `opencode`).
 * - `security_reviewer` is ALWAYS `gpt-6.3-astra` or `claude-fable-5-2` (preferring opposite provider when funded).
 * - `qa_gate` / `docsReview` prefer a DIFFERENT provider with healthy credits (`>= reservePct`), falling back to
 *   same provider when no alternate provider has credits.
 */
export type DynamicReviewMatrix = Record<ModelFamily, PlannedRoleModel>;

export interface ProviderPoolStatus {
  available: boolean;
  headroomPct: number;
}

export interface AvailabilitySnapshot {
  claudeAvailable: boolean;
  claudeHeadroomPct: number;
  codexAvailable: boolean;
  codexHeadroomPct: number;
  fableAvailable?: boolean;
  fableHeadroomPct?: number;
  kimiAvailable?: boolean;
  kimiHeadroomPct?: number;
  grokAvailable?: boolean;
  grokHeadroomPct?: number;
  antigravityAvailable?: boolean;
  antigravityHeadroomPct?: number;
  antigravityOpusAvailable?: boolean;
  opencodeAvailable?: boolean;
  claudeSoftDrain?: boolean;
}

export interface IssueModelPlan {
  priority: IssuePriority;
  implementerKind: ImplementerKind;
  securitySensitive: boolean;
  docsImpact: boolean;
  topReviewRequested: boolean;
  implementer: PlannedRoleModel;
  ciFixer: PlannedRoleModel;
  docsWriter: PlannedRoleModel;
  reader: PlannedRoleModel;
  codeReview: DynamicReviewMatrix;
  docsReview: DynamicReviewMatrix;
  secReview: DynamicReviewMatrix;
  qaGate: DynamicReviewMatrix;
  topReview: DynamicReviewMatrix;
}

export const CROSS_PROVIDER_ROUTINE_RESERVE_PCT = 20;
export const CROSS_PROVIDER_CRITICAL_RESERVE_PCT = 10;
export const EXHAUSTED_PROVIDER_FLOOR_PCT = 5;

const ALL_FAMILIES: readonly ModelFamily[] = ["codex", "claude", "kimi", "antigravity", "grok"];

export function inferImplementerKind(labels: string[]): ImplementerKind {
  const low = labels.map((l) => l.toLowerCase());
  if (low.some((l) => l === "team::docs" || l === "kind::docs" || l === "docs-only")) {
    return "tech_writer";
  }
  if (
    low.some(
      (l) =>
        l === "team::data" ||
        l === "app::data" ||
        l === "kind::data" ||
        l === "data-model" ||
        l === "db" ||
        l === "database" ||
        l.includes("migration"),
    )
  ) {
    return "dev_data";
  }
  if (low.some((l) => l === "team::product-design" || l === "kind::design")) {
    return "design";
  }
  if (low.some((l) => l === "team::research" || l === "kind::research")) {
    return "research";
  }
  return "dev";
}

export function inferPriorityFromLabels(labels: string[], securitySensitive = false): IssuePriority {
  const low = labels.map((l) => l.toLowerCase());
  if (low.some((l) => l.includes("priority::critical") || l.includes("severity::critical") || l.includes("p0"))) {
    return "critical";
  }
  if (
    securitySensitive ||
    low.some((l) => l.includes("priority::high") || l.includes("complexity::top") || l.includes("risk::high") || l.includes("p1"))
  ) {
    return "high";
  }
  if (low.some((l) => l.includes("priority::low") || l.includes("complexity::low") || l.includes("trivial"))) {
    return "low";
  }
  return "normal";
}

function normalizePools(a: AvailabilitySnapshot): Record<ModelFamily, ProviderPoolStatus> {
  return {
    claude: { available: a.claudeAvailable, headroomPct: a.claudeHeadroomPct },
    codex: { available: a.codexAvailable, headroomPct: a.codexHeadroomPct },
    kimi: { available: Boolean(a.kimiAvailable), headroomPct: a.kimiHeadroomPct ?? 0 },
    grok: { available: Boolean(a.grokAvailable), headroomPct: a.grokHeadroomPct ?? 0 },
    antigravity: { available: Boolean(a.antigravityAvailable), headroomPct: a.antigravityHeadroomPct ?? 0 },
  };
}

function specForRoleAndFamily(
  baseRole: string,
  family: ModelFamily,
  tier: ModelTier,
): ModelSlotSpec {
  const variant: "high" | "medium" | "low" =
    tier === "top" ? "high" : tier === "fast" ? "low" : "medium";

  switch (family) {
    case "claude": {
      // Cotal's native `@cotal-ai/connector-claude` catalog (`cotal models -H claude`) keys models as
      // `fable` (claude-fable-5-2), `opus` (claude-opus-5-5), `sonnet` (claude-sonnet-5-5), `haiku` (claude-haiku-5-5).
      const model =
        tier === "top"
          ? "fable"
          : tier === "mid_complex"
            ? "opus"
            : tier === "mid_everyday"
              ? "sonnet"
              : "haiku";
      return { persona: baseRole, family: "claude", model, variant };
    }
    case "codex": {
      const model =
        tier === "top"
          ? "gpt-6.3-astra"
          : tier === "mid_complex"
            ? "gpt-6.2-sol"
            : tier === "mid_everyday"
              ? "gpt-6.1-terra"
              : "gpt-6-luna";
      return { persona: `${baseRole}_codex`, family: "codex", model, variant };
    }
    case "kimi":
      // 4D benchmark: Kimi scores 100% RFT on codex (10.1s T4, 18.5s T2, 87-91% cache) and 0% on agy via Featherless (65536 token cap).
      return {
        persona: `${baseRole}_gateway`,
        family: "kimi",
        model: "moonshotai/Kimi-K3.1-Pro",
        variant,
      };
    case "grok":
      // 4D benchmark: Grok scores 100% RFT on agy (10.9s T4, 25.1s T2) and 0% on codex (105s responses-API timeout).
      return {
        persona: `${baseRole}_agy`,
        family: "grok",
        model: tier === "fast" ? "grok-3-mini-fast" : "grok-4.7",
        variant,
      };
    case "antigravity": {
      const model =
        tier === "top"
          ? "gemini-4-carbon-high"
          : tier === "mid_complex"
            ? "gemini-4-neon-medium"
            : tier === "mid_everyday"
              ? "gemini-4-hydrogen-medium"
              : "gemini-3-flash";
      return {
        persona: `${baseRole}_agy`,
        family: "antigravity",
        model,
        variant,
      };
    }
  }
}

function rankUsableFamilies(
  pools: Record<ModelFamily, ProviderPoolStatus>,
  minPct: number,
): ModelFamily[] {
  return ALL_FAMILIES.filter((f) => pools[f].available && pools[f].headroomPct >= minPct).sort(
    (a, b) => pools[b].headroomPct - pools[a].headroomPct,
  );
}

function pickWeightedFamily(
  candidates: ModelFamily[],
  pools: Record<ModelFamily, ProviderPoolStatus>,
  selectionSeed?: number,
): ModelFamily {
  if (candidates.length <= 1 || selectionSeed === undefined || !Number.isFinite(selectionSeed)) {
    return candidates[0]!;
  }
  const weights = candidates.map((f) => Math.max(1, Math.round(pools[f]?.headroomPct ?? 1)));
  const total = weights.reduce((acc, w) => acc + w, 0);
  const hash = (Math.imul(Math.trunc(selectionSeed) + 1, 2654435761) >>> 0) % total;
  let cursor = 0;
  for (let i = 0; i < candidates.length; i++) {
    cursor += weights[i]!;
    if (hash < cursor) {
      return candidates[i]!;
    }
  }
  return candidates[0]!;
}

function pickBestRoleModel(
  baseRole: string,
  tier: ModelTier,
  pools: Record<ModelFamily, ProviderPoolStatus>,
  reservePct: number,
  opts?: { selectionSeed?: number; conserveClaude?: boolean },
): PlannedRoleModel {
  const healthyAll = rankUsableFamilies(pools, reservePct);
  const anyUsableAll = rankUsableFamilies(pools, EXHAUSTED_PROVIDER_FLOOR_PCT + 0.01);
  const nonClaudeHealthy = opts?.conserveClaude ? healthyAll.filter((f) => f !== "claude") : [];
  const candidates =
    nonClaudeHealthy.length > 0
      ? nonClaudeHealthy
      : healthyAll.length > 0
        ? healthyAll
        : anyUsableAll;
  const primaryFam = pickWeightedFamily(candidates, pools, opts?.selectionSeed);
  const remainingHealthy = candidates.filter((f) => f !== primaryFam);
  const fallbackFam =
    remainingHealthy[0] ??
    anyUsableAll.find((f) => f !== primaryFam && (!opts?.conserveClaude || f !== "claude")) ??
    anyUsableAll.find((f) => f !== primaryFam) ??
    primaryFam;
  return {
    primary: specForRoleAndFamily(baseRole, primaryFam, tier),
    fallback: specForRoleAndFamily(baseRole, fallbackFam, tier),
  };
}

function buildReviewMatrix(
  baseRole: string,
  tier: ModelTier,
  pools: Record<ModelFamily, ProviderPoolStatus>,
  crossReservePct: number,
): DynamicReviewMatrix {
  const anyUsable = rankUsableFamilies(pools, EXHAUSTED_PROVIDER_FLOOR_PCT + 0.01);
  const crossHealthy = rankUsableFamilies(pools, crossReservePct);

  const matrix = {} as DynamicReviewMatrix;
  for (const authorFam of ALL_FAMILIES) {
    // 1. Prefer a DIFFERENT provider that has credits >= crossReservePct
    const otherHealthy = crossHealthy.filter((f) => f !== authorFam);
    if (otherHealthy.length > 0) {
      const pFam = otherHealthy[0]!;
      const fbFam =
        otherHealthy[1] ??
        anyUsable.find((f) => f !== pFam && f !== authorFam) ??
        (anyUsable.includes(authorFam) ? authorFam : pFam);
      matrix[authorFam] = {
        primary: specForRoleAndFamily(baseRole, pFam, tier),
        fallback: specForRoleAndFamily(baseRole, fbFam, tier),
      };
      continue;
    }

    // 2. No other provider has credits >= crossReservePct -> explicitly permit SAME provider (or highest remaining usable)!
    const sameOrBest = anyUsable.includes(authorFam) && (pools[authorFam]?.headroomPct ?? 0) >= (pools[anyUsable[0]!]?.headroomPct ?? 0)
      ? authorFam
      : anyUsable[0]!;
    const fbFam = anyUsable.find((f) => f !== sameOrBest) ?? sameOrBest;
    matrix[authorFam] = {
      primary: specForRoleAndFamily(baseRole, sameOrBest, tier),
      fallback: specForRoleAndFamily(baseRole, fbFam, tier),
    };
  }
  return matrix;
}

function buildClaudeOpusCodeReviewMatrix(
  highTier: boolean,
  pools: Record<ModelFamily, ProviderPoolStatus>,
  crossReservePct: number,
  agyOpusExplicitlyAvailable = true,
  opencodeAvailable = true,
): DynamicReviewMatrix {
  // Policy: `code_reviewer` prefers Claude Opus 5.5 (`claude` native or `code_reviewer_agy`),
  // and when `opencodeAvailable` is false (or both Opus buckets are rate-limited), automatically fails over
  // to Antigravity Gemini (`gemini-4-carbon-high` / `gemini-4-neon-medium`) or Codex (`gpt-6.3-astra` / `gpt-6.2-sol`).
  const variant = highTier ? "high" : "medium";
  const tier: ModelTier = highTier ? "top" : "mid_complex";
  const opusAgy: ModelSlotSpec = {
    persona: "code_reviewer_agy",
    family: "claude",
    model: highTier ? "claude-opus-5-5-high" : "claude-opus-5-5-medium",
    variant,
  };
  const opusClaude: ModelSlotSpec = {
    persona: "code_reviewer",
    family: "claude",
    model: "opus",
    variant,
  };
  const opusOpenCode: ModelSlotSpec = {
    persona: "code_reviewer_opencode",
    family: "claude",
    model: "ecpa/anthropic/claude-opus-5.5",
  };
  const geminiAgy = specForRoleAndFamily("code_reviewer", "antigravity", tier);
  const codexRev = specForRoleAndFamily("code_reviewer", "codex", tier);

  const agyPoolUsable =
    pools.antigravity.available &&
    pools.antigravity.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const codexPoolUsable =
    pools.codex.available &&
    pools.codex.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const agyUsable = agyOpusExplicitlyAvailable && agyPoolUsable;
  const claudeUsable = pools.claude.available && pools.claude.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const agyHealthy = agyUsable && pools.antigravity.headroomPct >= crossReservePct;
  const claudeHealthy = claudeUsable && pools.claude.headroomPct >= crossReservePct;

  const pickNonOpusPair = (authorFam: ModelFamily): PlannedRoleModel => {
    if (opencodeAvailable && !agyPoolUsable && !codexPoolUsable) {
      return { primary: opusOpenCode, fallback: opusClaude };
    }
    if (agyPoolUsable && codexPoolUsable) {
      return authorFam === "codex"
        ? { primary: geminiAgy, fallback: codexRev }
        : authorFam === "antigravity"
          ? { primary: codexRev, fallback: geminiAgy }
          : pools.antigravity.headroomPct >= pools.codex.headroomPct
            ? { primary: geminiAgy, fallback: codexRev }
            : { primary: codexRev, fallback: geminiAgy };
    }
    if (agyPoolUsable) {
      return { primary: geminiAgy, fallback: opencodeAvailable ? opusOpenCode : codexRev };
    }
    if (codexPoolUsable) {
      return { primary: codexRev, fallback: opencodeAvailable ? opusOpenCode : geminiAgy };
    }
    return opencodeAvailable
      ? { primary: opusOpenCode, fallback: opusClaude }
      : { primary: codexRev, fallback: geminiAgy };
  };

  const matrix = {} as DynamicReviewMatrix;
  for (const authorFam of ALL_FAMILIES) {
    const nonOpus = pickNonOpusPair(authorFam);
    const emergencyFallback = opencodeAvailable ? opusOpenCode : nonOpus.primary;
    if (claudeHealthy && (authorFam !== "claude" || !agyHealthy)) {
      matrix[authorFam] = {
        primary: opusClaude,
        fallback: agyUsable ? opusAgy : emergencyFallback,
      };
    } else if (agyHealthy) {
      matrix[authorFam] = {
        primary: opusAgy,
        fallback: claudeUsable ? opusClaude : emergencyFallback,
      };
    } else if (claudeUsable) {
      matrix[authorFam] = {
        primary: opusClaude,
        fallback: agyUsable ? opusAgy : emergencyFallback,
      };
    } else if (agyUsable) {
      matrix[authorFam] = {
        primary: opusAgy,
        fallback: emergencyFallback,
      };
    } else {
      matrix[authorFam] = opencodeAvailable
        ? { primary: opusOpenCode, fallback: nonOpus.primary }
        : nonOpus;
    }
  }
  return matrix;
}

function buildAstraOrFableSecurityMatrix(
  baseRole: "security_reviewer" | "top_reviewer",
  pools: Record<ModelFamily, ProviderPoolStatus>,
  fablePool: ProviderPoolStatus,
  crossReservePct: number,
  opencodeAvailable = true,
): DynamicReviewMatrix {
  // Mandatory policy: `security_reviewer` (and `top_reviewer`) runs on `gpt-6.3-astra` OR `claude-fable-5-2`
  // (falling back to Antigravity `gemini-4-carbon-high` when `opencodeAvailable` is false and one side is exhausted).
  const codexUsable = pools.codex.available && pools.codex.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const fableUsable = fablePool.available && fablePool.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const agyUsable = pools.antigravity.available && pools.antigravity.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const codexHealthy = codexUsable && pools.codex.headroomPct >= crossReservePct;
  const fableHealthy = fableUsable && fablePool.headroomPct >= crossReservePct;

  const astraCodex: ModelSlotSpec = {
    persona: `${baseRole}_codex`,
    family: "codex",
    model: "gpt-6.3-astra",
    variant: "high",
  };
  const astraOpenCode: ModelSlotSpec = {
    persona: `${baseRole}_opencode`,
    family: "codex",
    model: "ecpa/openai/gpt-6.3-astra",
  };
  const fableClaude: ModelSlotSpec = {
    persona: baseRole,
    family: "claude",
    model: "fable",
    variant: "high",
  };
  const fableOpenCode: ModelSlotSpec = {
    persona: `${baseRole}_opencode`,
    family: "claude",
    model: "ecpa/anthropic/claude-fable-5.2",
  };
  const carbonAgy = specForRoleAndFamily(baseRole, "antigravity", "top");

  const astra = codexUsable
    ? astraCodex
    : opencodeAvailable
      ? astraOpenCode
      : agyUsable
        ? carbonAgy
        : astraCodex;
  const fable = fableUsable
    ? fableClaude
    : opencodeAvailable
      ? fableOpenCode
      : agyUsable
        ? carbonAgy
        : astraCodex;

  const matrix = {} as DynamicReviewMatrix;
  for (const authorFam of ALL_FAMILIES) {
    if (authorFam === "codex") {
      // Author was Codex -> prefer cross-provider Claude Fable if funded (>= 10%), else Astra (same-provider permitted)
      matrix[authorFam] = fableHealthy
        ? { primary: fable, fallback: astra }
        : codexUsable
          ? { primary: astra, fallback: fable }
          : { primary: fable, fallback: astra };
    } else if (authorFam === "claude" || authorFam === "antigravity") {
      // Author was Claude/Antigravity -> prefer cross-provider Astra if funded (>= 10%), else Claude Fable
      matrix[authorFam] = codexHealthy
        ? { primary: astra, fallback: fable }
        : fableUsable
          ? { primary: fable, fallback: astra }
          : { primary: astra, fallback: fable };
    } else {
      // Author was Kimi/Grok -> pick whichever of Astra or Fable has higher headroom
      matrix[authorFam] =
        fablePool.headroomPct > pools.codex.headroomPct && fableUsable
          ? { primary: fable, fallback: astra }
          : { primary: astra, fallback: fable };
    }
  }
  return matrix;
}

function pickDevDataModel(
  pools: Record<ModelFamily, ProviderPoolStatus>,
  agyOpusAvailable = true,
): PlannedRoleModel {
  // Mandatory policy for `dev_data`:
  //   1. Primary: `gpt-6.3-astra` (high) on `codex`
  //   2. Fallback 1: `agy` `gemini-4-carbon-medium`
  //   3. Fallback 2: Claude Opus 5.5 (`opus` on `claude` when healthy/usable, else `claude-opus-5-5-medium` via `dev_agy`)
  const astraPrimary: ModelSlotSpec = {
    persona: "dev_codex",
    family: "codex",
    model: "gpt-6.3-astra",
    variant: "high",
  };
  const carbonFallback: ModelSlotSpec = {
    persona: "dev_agy",
    family: "antigravity",
    model: "gemini-4-carbon-medium",
    variant: "medium",
  };
  const opusClaude: ModelSlotSpec = {
    persona: "dev",
    family: "claude",
    model: "opus",
    variant: "high",
  };
  const opusAgy: ModelSlotSpec = {
    persona: "dev_agy",
    family: "claude",
    model: "claude-opus-5-5-medium",
    variant: "medium",
  };
  const codexUsable = pools.codex.available && pools.codex.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const agyUsable = pools.antigravity.available && pools.antigravity.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const claudeUsable = pools.claude.available && pools.claude.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const opusSlot = claudeUsable ? opusClaude : agyOpusAvailable && agyUsable ? opusAgy : opusClaude;

  if (codexUsable && agyUsable) {
    return { primary: astraPrimary, fallback: carbonFallback, secondaryFallback: opusSlot };
  }
  if (codexUsable) {
    return {
      primary: astraPrimary,
      fallback: claudeUsable ? opusClaude : carbonFallback,
      secondaryFallback: carbonFallback,
    };
  }
  if (agyUsable) {
    return {
      primary: carbonFallback,
      fallback: claudeUsable || agyOpusAvailable ? opusSlot : astraPrimary,
      secondaryFallback: astraPrimary,
    };
  }
  if (claudeUsable) {
    return { primary: opusClaude, fallback: carbonFallback, secondaryFallback: astraPrimary };
  }
  const generic = pickBestRoleModel("dev", "top", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT);
  return { primary: generic.primary, fallback: carbonFallback, secondaryFallback: opusSlot };
}

/**
 * Dynamically build the complete multi-provider model plan across all 5 families
 * (`claude`, `codex`, `kimi`, `grok`, `antigravity`):
 * - `code_reviewer` is ALWAYS Claude Opus (`claude-opus-5-5-high`/`-medium` via `agy` or `claude-opus-5-5` via `claude`).
 * - `security_reviewer` & `top_reviewer` are ALWAYS `gpt-6.3-astra` or `claude-fable-5-2`.
 * - `dev_data` uses `gpt-6.3-astra` (`high`) with mandatory `agy` `gemini-4-carbon-medium` fallback.
 * - Less complex tasks (`reader`, `ci_fixer`, `tech_writer`) use `gpt-6.1-terra`, `claude-sonnet-5-5`, or `gemini-4-hydrogen`.
 */
export function selectIssueModelPlan(opts: {
  priority: IssuePriority;
  implementerKind?: ImplementerKind;
  securitySensitive: boolean;
  docsImpact?: boolean;
  topReviewRequested?: boolean;
  selectionSeed?: number;
  availability: AvailabilitySnapshot;
}): IssueModelPlan {
  const {
    priority,
    implementerKind = "dev",
    securitySensitive,
    docsImpact = implementerKind === "tech_writer",
    topReviewRequested = false,
    selectionSeed,
    availability,
  } = opts;

  const pools = normalizePools(availability);
  const fablePool: ProviderPoolStatus = {
    available: availability.fableAvailable ?? availability.claudeAvailable,
    headroomPct: availability.fableHeadroomPct ?? availability.claudeHeadroomPct,
  };
  const anyUsable = rankUsableFamilies(pools, EXHAUSTED_PROVIDER_FLOOR_PCT + 0.01);
  if (anyUsable.length === 0) {
    throw new Error(
      "No model provider has available capacity (Claude, Codex, Kimi, Grok, and Antigravity all unavailable or <= 5% headroom)",
    );
  }

  const highTier = priority === "critical" || priority === "high";
  const implTier: ModelTier =
    implementerKind === "tech_writer"
      ? "mid_everyday"
      : priority === "critical"
        ? "top"
        : priority === "high" || priority === "normal"
          ? "mid_complex"
          : "mid_everyday";

  const conserveClaude = Boolean(availability.claudeSoftDrain);
  const baseImplRole = implementerKind === "tech_writer" ? "tech_writer_helper" : implementerKind;
  const implementer =
    implementerKind === "dev_data"
      ? pickDevDataModel(pools, availability.antigravityOpusAvailable !== false)
      : pickBestRoleModel(baseImplRole, implTier, pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT, {
          selectionSeed,
          conserveClaude,
        });

  return {
    priority,
    implementerKind,
    securitySensitive,
    docsImpact,
    topReviewRequested,
    implementer,
    // `mid_everyday` (Sonnet / Terra / Hydrogen) for everyday authoring & CI fixes;
    // `fast` (Haiku / Luna / Gemini Flash) ONLY for repetitive/mechanical inspection (`reader`).
    ciFixer: pickBestRoleModel("ci_fixer", "mid_everyday", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT, {
      selectionSeed: selectionSeed !== undefined ? selectionSeed + 17 : undefined,
      conserveClaude,
    }),
    docsWriter: pickBestRoleModel("tech_writer_helper", "mid_everyday", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT, {
      selectionSeed: selectionSeed !== undefined ? selectionSeed + 31 : undefined,
      conserveClaude,
    }),
    reader: pickBestRoleModel("reader", "fast", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT, {
      selectionSeed: selectionSeed !== undefined ? selectionSeed + 47 : undefined,
      conserveClaude,
    }),
    codeReview: buildClaudeOpusCodeReviewMatrix(
      highTier,
      pools,
      CROSS_PROVIDER_ROUTINE_RESERVE_PCT,
      availability.antigravityOpusAvailable !== false,
      availability.opencodeAvailable !== false,
    ),
    docsReview: buildReviewMatrix("tech_writer_reviewer", "mid_everyday", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT),
    // Always populate `secReview` (Astra or Fable) so dynamic diff escalation (`opened.securitySensitive` / `[Critico]` paths)
    // always gets the top-tier security reviewer matrix even when the initial issue title had `securitySensitive: false`.
    secReview: buildAstraOrFableSecurityMatrix(
      "security_reviewer",
      pools,
      fablePool,
      CROSS_PROVIDER_CRITICAL_RESERVE_PCT,
      availability.opencodeAvailable !== false,
    ),
    qaGate: buildReviewMatrix("qa_gate", "mid_complex", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT),
    topReview: buildAstraOrFableSecurityMatrix(
      "top_reviewer",
      pools,
      fablePool,
      CROSS_PROVIDER_CRITICAL_RESERVE_PCT,
      availability.opencodeAvailable !== false,
    ),
  };
}
