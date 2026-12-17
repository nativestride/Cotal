export type IssuePriority = "critical" | "high" | "normal" | "low";
export type IssueDifficulty = "D1" | "D2" | "D3" | "D4";
export type ModelFamily = "claude" | "codex" | "kimi" | "grok" | "antigravity";
export type ImplementerKind = "dev" | "dev_data" | "design" | "research" | "tech_writer";
export type ReasoningVariant = "high" | "medium" | "low";

/**
 * Canonical 4-Tier Intra-Subscription Model Ladder (cost & quota calibrated per persona):
 * - `top` (reserved for `top_reviewer`, boundary `security_reviewer`, `dev_data`, and `D4`/`critical`):
 *     Claude `fable` (`claude-fable-5-2`), Codex `gpt-6.3-astra`, Antigravity `gemini-4-carbon-high`,
 *     Kimi `kimi-k3.1-pro` (`high`), Grok `grok-4.7` (`high`).
 * - `mid_complex` (standard `D2`–`D3` `dev`, `code_reviewer`, routine `security_reviewer`, `D3`–`D4` `domain_reviewer_*`):
 *     Claude `opus` (`claude-opus-5-5`), Codex `gpt-6.2-sol`, Antigravity `gemini-4-neon-medium`/`-high`,
 *     Kimi `kimi-k3.1-pro` (`medium`), Grok `grok-4.7` (`medium`).
 * - `mid_everyday` (`qa_gate`, `tech_writer_reviewer`, `tech_writer_helper`, `ci_fixer`, `D1` `dev` & `D1` `code_reviewer`, `D1`–`D2` `domain_reviewer_*`):
 *     Claude `sonnet` (`claude-sonnet-5-5`), Codex `gpt-6.1-terra`, Antigravity `gemini-4-hydrogen-medium`/`-high`/`-low`,
 *     Kimi `kimi-k2.8-code`, Grok `grok-4.7-build-fast`.
 * - `fast` (strictly mechanical inspection `reader`):
 *     Claude `haiku` (`claude-haiku-5-5`), Codex `gpt-6-luna`, Antigravity `gemini-3-flash`,
 *     Kimi `kimi-k2.6`, Grok `grok-3-mini-fast`.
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
 * enforces cross-family diversity whenever an alternate healthy provider (`>= reservePct`) exists,
 * and calibrates the model tier to each reviewer persona's cognitive complexity.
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
  difficulty: IssueDifficulty;
  implementerKind: ImplementerKind;
  securitySensitive: boolean;
  trustBoundaryRisk: boolean;
  docsImpact: boolean;
  topReviewRequested: boolean;
  implementer: PlannedRoleModel;
  ciFixer: PlannedRoleModel;
  docsWriter: PlannedRoleModel;
  reader: PlannedRoleModel;
  codeReview: DynamicReviewMatrix;
  docsReview: DynamicReviewMatrix;
  secReview: DynamicReviewMatrix;
  secReviewBoundary: DynamicReviewMatrix;
  qaGate: DynamicReviewMatrix;
  topReview: DynamicReviewMatrix;
  domainReview: DynamicReviewMatrix;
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

export function inferDifficultyFromLabels(labels: string[]): IssueDifficulty {
  const low = labels.map((l) => l.toLowerCase().trim());
  if (
    low.some(
      (l) =>
        l === "difficulty::d4" ||
        l === "d4" ||
        l === "complexity::top" ||
        l.includes("priority::critical") ||
        l.includes("severity::critical") ||
        l === "p0",
    )
  ) {
    return "D4";
  }
  if (
    low.some(
      (l) =>
        l === "difficulty::d3" ||
        l === "d3" ||
        l === "complexity::complex" ||
        l === "complexity::high",
    )
  ) {
    return "D3";
  }
  if (
    low.some(
      (l) =>
        l === "difficulty::d1" ||
        l === "d1" ||
        l === "complexity::simple" ||
        l === "complexity::low" ||
        l === "trivial",
    )
  ) {
    return "D1";
  }
  return "D2";
}

/**
 * Infer ticket priority from explicit labels and actual trust-boundary risk.
 * Note: routine `securitySensitive` watched paths (`packages/sdk`, `apps/caderno/db`, etc.) activate
 * the `security_reviewer` axis without inflating `priority` to `"high"`; only explicit high-priority/top
 * labels or `trustBoundaryRisk === true` elevate `priority` to `"high"`.
 */
export function inferPriorityFromLabels(labels: string[], trustBoundaryRisk = false): IssuePriority {
  const low = labels.map((l) => l.toLowerCase().trim());
  if (low.some((l) => l.includes("priority::critical") || l.includes("severity::critical") || l === "p0")) {
    return "critical";
  }
  if (
    trustBoundaryRisk ||
    low.some(
      (l) =>
        l.includes("priority::high") ||
        l === "complexity::top" ||
        l === "difficulty::d4" ||
        l.includes("risk::high") ||
        l === "p1",
    )
  ) {
    return "high";
  }
  if (
    low.some(
      (l) =>
        l.includes("priority::low") ||
        l === "complexity::low" ||
        l === "complexity::simple" ||
        l === "difficulty::d1" ||
        l === "trivial",
    )
  ) {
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
  variantOverride?: ReasoningVariant,
): ModelSlotSpec {
  const defaultVariant: ReasoningVariant =
    tier === "top" ? "high" : tier === "fast" ? "low" : "medium";
  const variant: ReasoningVariant = variantOverride ?? defaultVariant;

  switch (family) {
    case "claude": {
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
    case "kimi": {
      // Kimi OAuth via EasyCLIProxyAPI (`:8317/v1`) differentiates intra-subscription cost by tier:
      // `kimi-k3.1-pro` for `top`/`mid_complex`, `kimi-k2.8-code` for `mid_everyday`, `kimi-k2.6` for `fast`.
      const model =
        tier === "top" || tier === "mid_complex"
          ? "kimi-k3.1-pro"
          : tier === "mid_everyday"
            ? "kimi-k2.8-code"
            : "kimi-k2.6";
      return {
        persona: `${baseRole}_gateway`,
        family: "kimi",
        model,
        variant,
      };
    }
    case "grok": {
      // Grok via `:8317/v1` differentiates `grok-4.7` (`top`/`mid_complex`),
      // `grok-4.7-build-fast` (`mid_everyday`), and `grok-3-mini-fast` (`fast`).
      const model =
        tier === "top" || tier === "mid_complex"
          ? "grok-4.7"
          : tier === "mid_everyday"
            ? "grok-4.7-build-fast"
            : "grok-3-mini-fast";
      return {
        persona: `${baseRole}_agy`,
        family: "grok",
        model,
        variant,
      };
    }
    case "antigravity": {
      const model =
        tier === "top"
          ? "gemini-4-carbon-high"
          : tier === "mid_complex"
            ? variant === "high"
              ? "gemini-4-neon-high"
              : "gemini-4-neon-medium"
            : tier === "mid_everyday"
              ? variant === "high"
                ? "gemini-4-hydrogen-high"
                : variant === "low"
                  ? "gemini-4-hydrogen-low"
                  : "gemini-4-hydrogen-medium"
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
  opts?: { selectionSeed?: number; conserveClaude?: boolean; variantOverride?: ReasoningVariant },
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
  const thirdFam = anyUsableAll.find((f) => f !== primaryFam && f !== fallbackFam);
  return {
    ...(thirdFam ? { secondaryFallback: specForRoleAndFamily(baseRole, thirdFam, tier, opts?.variantOverride) } : {}),
    primary: specForRoleAndFamily(baseRole, primaryFam, tier, opts?.variantOverride),
    fallback: specForRoleAndFamily(baseRole, fallbackFam, tier, opts?.variantOverride),
  };
}

function buildReviewMatrix(
  baseRole: string,
  tier: ModelTier,
  pools: Record<ModelFamily, ProviderPoolStatus>,
  crossReservePct: number,
  opts?: {
    selectionSeed?: number;
    conserveClaude?: boolean;
    variantOverride?: ReasoningVariant;
    allowedFamilies?: readonly ModelFamily[];
  },
): DynamicReviewMatrix {
  const allowed = opts?.allowedFamilies ? new Set(opts.allowedFamilies) : null;
  const anyUsableRaw = rankUsableFamilies(pools, EXHAUSTED_PROVIDER_FLOOR_PCT + 0.01);
  const crossHealthyRaw = rankUsableFamilies(pools, crossReservePct);
  const anyUsableFiltered = allowed ? anyUsableRaw.filter((f) => allowed.has(f)) : anyUsableRaw;
  const anyUsable = anyUsableFiltered.length > 0 ? anyUsableFiltered : anyUsableRaw;
  const crossHealthyFiltered = allowed ? crossHealthyRaw.filter((f) => allowed.has(f)) : crossHealthyRaw;
  const crossHealthy = crossHealthyFiltered;

  const matrix = {} as DynamicReviewMatrix;
  for (let idx = 0; idx < ALL_FAMILIES.length; idx++) {
    const authorFam = ALL_FAMILIES[idx]!;
    const rawOtherHealthy = crossHealthy.filter((f) => f !== authorFam);
    const nonClaudeOther = opts?.conserveClaude ? rawOtherHealthy.filter((f) => f !== "claude") : [];
    const otherHealthy = nonClaudeOther.length > 0 ? nonClaudeOther : rawOtherHealthy;

    if (otherHealthy.length > 0) {
      const seedForAuthor =
        opts?.selectionSeed !== undefined ? opts.selectionSeed + idx * 7 : undefined;
      const pFam = pickWeightedFamily(otherHealthy, pools, seedForAuthor);
      const remOther = otherHealthy.filter((f) => f !== pFam);
      const fbFam =
        remOther[0] ??
        anyUsable.find((f) => f !== pFam && f !== authorFam && (!opts?.conserveClaude || f !== "claude")) ??
        anyUsable.find((f) => f !== pFam && f !== authorFam) ??
        (anyUsable.includes(authorFam) ? authorFam : pFam);
      const thirdFam = anyUsable.find((f) => f !== pFam && f !== fbFam && f !== authorFam) ?? anyUsable.find((f) => f !== pFam && f !== fbFam);
      matrix[authorFam] = {
        ...(thirdFam ? { secondaryFallback: specForRoleAndFamily(baseRole, thirdFam, tier, opts?.variantOverride) } : {}),
        primary: specForRoleAndFamily(baseRole, pFam, tier, opts?.variantOverride),
        fallback: specForRoleAndFamily(baseRole, fbFam, tier, opts?.variantOverride),
      };
      continue;
    }

    const nonClaudeAny = opts?.conserveClaude ? anyUsable.filter((f) => f !== "claude") : [];
    const usablePool = nonClaudeAny.length > 0 ? nonClaudeAny : anyUsable;
    const sameOrBest =
      usablePool.includes(authorFam) &&
      (pools[authorFam]?.headroomPct ?? 0) >= (pools[usablePool[0]!]?.headroomPct ?? 0)
        ? authorFam
        : usablePool[0]!;
    const fbFam = usablePool.find((f) => f !== sameOrBest) ?? anyUsable.find((f) => f !== sameOrBest) ?? sameOrBest;
    const thirdFam = anyUsable.find((f) => f !== sameOrBest && f !== fbFam);
    matrix[authorFam] = {
      ...(thirdFam ? { secondaryFallback: specForRoleAndFamily(baseRole, thirdFam, tier, opts?.variantOverride) } : {}),
      primary: specForRoleAndFamily(baseRole, sameOrBest, tier, opts?.variantOverride),
      fallback: specForRoleAndFamily(baseRole, fbFam, tier, opts?.variantOverride),
    };
  }
  return matrix;
}

function buildCodeReviewMatrix(opts: {
  difficulty: IssueDifficulty;
  highRiskCodeReview: boolean;
  pools: Record<ModelFamily, ProviderPoolStatus>;
  crossReservePct: number;
  agyOpusExplicitlyAvailable: boolean;
  opencodeAvailable: boolean;
  conserveClaude: boolean;
  selectionSeed?: number;
}): DynamicReviewMatrix {
  const {
    difficulty,
    highRiskCodeReview,
    pools,
    crossReservePct,
    agyOpusExplicitlyAvailable,
    opencodeAvailable,
    conserveClaude,
    selectionSeed,
  } = opts;

  // 1. D1 / simple changes without trust-boundary risk: `mid_everyday` (`variant: "high"`) across providers
  //    (Terra high, Hydrogen high, Kimi-K2.8-Code high, Grok-4.7-Build-Fast high, Sonnet high when !conserveClaude).
  if (difficulty === "D1" && !highRiskCodeReview) {
    return buildReviewMatrix("code_reviewer", "mid_everyday", pools, crossReservePct, {
      selectionSeed,
      conserveClaude,
      variantOverride: "high",
    });
  }

  const variant: ReasoningVariant = highRiskCodeReview ? "high" : "medium";
  const nonOpusTier: ModelTier = highRiskCodeReview ? "top" : "mid_complex";

  const opusAgy: ModelSlotSpec = {
    persona: "code_reviewer_agy",
    family: "claude",
    model: highRiskCodeReview ? "claude-opus-5-5-high" : "claude-opus-5-5-medium",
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

  const agyPoolUsable =
    pools.antigravity.available && pools.antigravity.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const codexPoolUsable =
    pools.codex.available && pools.codex.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const kimiPoolUsable =
    pools.kimi.available && pools.kimi.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const grokPoolUsable =
    pools.grok.available && pools.grok.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const agyOpusUsable = agyOpusExplicitlyAvailable && agyPoolUsable;
  const claudeUsable =
    pools.claude.available && pools.claude.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const agyOpusHealthy = agyOpusUsable && pools.antigravity.headroomPct >= crossReservePct;
  const claudeHealthy = !conserveClaude && claudeUsable && pools.claude.headroomPct >= crossReservePct;

  // 2. When `conserveClaude` is active on standard D2–D3 tickets (or seeded load-sharing is enabled with `conserveClaude`),
  //    avoid draining native `claude-sub` Opus if non-Claude `mid_complex` reviewers (`Neon`, `Sol`, `Kimi-K3.1-Pro`, `Grok-4.7`) are healthy!
  if (!highRiskCodeReview && conserveClaude && !agyOpusHealthy) {
    const nonClaudeMatrix = buildReviewMatrix("code_reviewer", "mid_complex", pools, crossReservePct, {
      selectionSeed,
      conserveClaude: true,
      variantOverride: "medium",
    });
    return nonClaudeMatrix;
  }

  // 3. On seeded standard D2–D3 tickets (`!highRiskCodeReview` and `selectionSeed !== undefined`), balance `code_reviewer`
  //    across healthy cross-family `mid_complex` (`medium`) providers (including Claude Opus when `!conserveClaude`,
  //    `gemini-4-neon-medium`, `gpt-6.2-sol`, `kimi-k3.1-pro`, and `grok-4.7`) so no single subscription absorbs 100% of reviews!
  if (!highRiskCodeReview && selectionSeed !== undefined) {
    const balanced = buildReviewMatrix("code_reviewer", "mid_complex", pools, crossReservePct, {
      selectionSeed,
      conserveClaude,
      variantOverride: "medium",
    });
    // Upgrade any selected `claude` slot when native `claude` is low/conserved but `code_reviewer_agy` Opus 5.5 is healthy:
    if (!claudeHealthy && agyOpusHealthy) {
      for (const authorFam of ALL_FAMILIES) {
        if (authorFam !== "claude" && balanced[authorFam].primary.family === "antigravity" && (selectionSeed % 2 === 0)) {
          balanced[authorFam] = {
            primary: opusAgy,
            fallback: balanced[authorFam].primary,
            secondaryFallback: balanced[authorFam].fallback,
          };
        }
      }
    }
    return balanced;
  }

  // 4. High-risk / D4 (`highRiskCodeReview`) or unseeded deterministic plan:
  //    prefer Claude Opus (`high`/`medium`) cross-family, with clean failover to Carbon/Neon, Astra/Sol, Kimi-K3.1-Pro, or Grok-4.7.
  const geminiRev = specForRoleAndFamily("code_reviewer", "antigravity", nonOpusTier, variant);
  const codexRev = specForRoleAndFamily("code_reviewer", "codex", nonOpusTier, variant);
  const kimiRev = specForRoleAndFamily("code_reviewer", "kimi", nonOpusTier === "top" ? "top" : "mid_complex", variant);
  const grokRev = specForRoleAndFamily("code_reviewer", "grok", nonOpusTier === "top" ? "top" : "mid_complex", variant);

  const pickNonOpusPair = (authorFam: ModelFamily): PlannedRoleModel => {
    if (opencodeAvailable && !agyPoolUsable && !codexPoolUsable && !kimiPoolUsable && !grokPoolUsable) {
      return { primary: opusOpenCode, fallback: opusClaude };
    }
    const candidates: ModelSlotSpec[] = [];
    if (agyPoolUsable) candidates.push(geminiRev);
    if (codexPoolUsable) candidates.push(codexRev);
    if (kimiPoolUsable) candidates.push(kimiRev);
    if (grokPoolUsable) candidates.push(grokRev);
    candidates.sort((a, b) => (pools[b.family]?.headroomPct ?? 0) - (pools[a.family]?.headroomPct ?? 0));

    const diffFam = candidates.filter((c) => c.family !== authorFam);
    if (diffFam.length >= 2) {
      return { primary: diffFam[0]!, fallback: diffFam[1]!, ...(diffFam[2] ? { secondaryFallback: diffFam[2] } : {}) };
    }
    if (diffFam.length === 1) {
      const fb = candidates.find((c) => c.family !== diffFam[0]!.family) ?? (opencodeAvailable ? opusOpenCode : codexRev);
      return { primary: diffFam[0]!, fallback: fb };
    }
    if (candidates.length >= 1) {
      return { primary: candidates[0]!, fallback: opencodeAvailable ? opusOpenCode : codexRev };
    }
    return opencodeAvailable
      ? { primary: opusOpenCode, fallback: opusClaude }
      : { primary: codexRev, fallback: geminiRev };
  };

  const matrix = {} as DynamicReviewMatrix;
  for (const authorFam of ALL_FAMILIES) {
    const nonOpus = pickNonOpusPair(authorFam);
    const emergencyFallback = opencodeAvailable ? opusOpenCode : nonOpus.primary;
    if (claudeHealthy && (authorFam !== "claude" || !agyOpusHealthy)) {
      matrix[authorFam] = {
        primary: opusClaude,
        fallback: agyOpusUsable ? opusAgy : emergencyFallback,
      };
    } else if (agyOpusHealthy) {
      matrix[authorFam] = {
        primary: opusAgy,
        fallback: claudeUsable && !conserveClaude ? opusClaude : emergencyFallback,
      };
    } else if (claudeUsable && !conserveClaude) {
      matrix[authorFam] = {
        primary: opusClaude,
        fallback: agyOpusUsable ? opusAgy : emergencyFallback,
      };
    } else if (agyOpusUsable) {
      matrix[authorFam] = {
        primary: opusAgy,
        fallback: emergencyFallback,
      };
    } else {
      matrix[authorFam] = opencodeAvailable
        ? { primary: opusOpenCode, fallback: nonOpus.primary }
        : nonOpus;
    }
    const pair = matrix[authorFam];
    const third = [nonOpus.primary, nonOpus.fallback, nonOpus.secondaryFallback]
      .find((slot) => slot && pools[slot.family].available && pools[slot.family].headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT
        && [pair.primary, pair.fallback].every((chosen) => chosen.persona !== slot.persona || chosen.model !== slot.model || chosen.variant !== slot.variant));
    if (!pair.secondaryFallback && third) pair.secondaryFallback = third;
  }
  return matrix;
}

function buildTopTierSecurityOrTopMatrix(
  baseRole: "security_reviewer" | "top_reviewer",
  pools: Record<ModelFamily, ProviderPoolStatus>,
  fablePool: ProviderPoolStatus,
  crossReservePct: number,
  opencodeAvailable = true,
  conserveClaude = false,
): DynamicReviewMatrix {
  // Top-tier cross-family matrix for `top_reviewer` and trust-boundary `security_reviewer`:
  // distributes across `gpt-6.3-astra (high)`, `claude-fable-5-2 (high)`, and `gemini-4-carbon-high`.
  const codexUsable = pools.codex.available && pools.codex.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const fableUsable = fablePool.available && fablePool.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const agyUsable = pools.antigravity.available && pools.antigravity.headroomPct > EXHAUSTED_PROVIDER_FLOOR_PCT;
  const codexHealthy = codexUsable && pools.codex.headroomPct >= crossReservePct;
  const fableHealthy = !conserveClaude && fableUsable && fablePool.headroomPct >= crossReservePct;
  const agyHealthy = agyUsable && pools.antigravity.headroomPct >= crossReservePct;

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
    : agyUsable
      ? carbonAgy
      : opencodeAvailable
        ? fableOpenCode
        : astraCodex;

  const matrix = {} as DynamicReviewMatrix;
  for (const authorFam of ALL_FAMILIES) {
    if (authorFam === "codex") {
      if (fableHealthy) {
        matrix[authorFam] = { primary: fableClaude, fallback: agyHealthy ? carbonAgy : astra };
      } else if (agyHealthy) {
        matrix[authorFam] = { primary: carbonAgy, fallback: fableUsable ? fableClaude : astra };
      } else if (fableUsable && !conserveClaude) {
        matrix[authorFam] = { primary: fableClaude, fallback: astra };
      } else {
        matrix[authorFam] = codexUsable ? { primary: astra, fallback: fable } : { primary: fable, fallback: astra };
      }
    } else if (authorFam === "claude") {
      if (codexHealthy) {
        matrix[authorFam] = { primary: astraCodex, fallback: agyHealthy ? carbonAgy : fable };
      } else if (agyHealthy) {
        matrix[authorFam] = { primary: carbonAgy, fallback: codexUsable ? astraCodex : fable };
      } else {
        matrix[authorFam] = fableUsable ? { primary: fable, fallback: astra } : { primary: astra, fallback: fable };
      }
    } else if (authorFam === "antigravity") {
      if (codexHealthy) {
        matrix[authorFam] = { primary: astraCodex, fallback: fableUsable ? fableClaude : carbonAgy };
      } else if (fableHealthy) {
        matrix[authorFam] = { primary: fableClaude, fallback: codexUsable ? astraCodex : carbonAgy };
      } else {
        matrix[authorFam] = codexUsable ? { primary: astraCodex, fallback: fable } : { primary: carbonAgy, fallback: astra };
      }
    } else {
      // Author was Kimi or Grok -> pick healthiest among Astra, Fable (when !conserveClaude), and Carbon-high
      if (fableHealthy && fablePool.headroomPct > pools.codex.headroomPct && fablePool.headroomPct >= pools.antigravity.headroomPct) {
        matrix[authorFam] = { primary: fableClaude, fallback: codexHealthy ? astraCodex : carbonAgy };
      } else if (codexHealthy && pools.codex.headroomPct >= pools.antigravity.headroomPct) {
        matrix[authorFam] = { primary: astraCodex, fallback: agyHealthy ? carbonAgy : fable };
      } else if (agyHealthy) {
        matrix[authorFam] = { primary: carbonAgy, fallback: codexUsable ? astraCodex : fable };
      } else {
        matrix[authorFam] = { primary: astra, fallback: fable };
      }
    }
    const pair = matrix[authorFam];
    const candidates = [
      ...(codexUsable ? [astraCodex] : []),
      ...(fableUsable ? [fableClaude] : []),
      ...(agyUsable ? [carbonAgy] : []),
    ];
    const third = candidates.find((slot) => [pair.primary, pair.fallback].every((chosen) => chosen.persona !== slot.persona || chosen.model !== slot.model));
    if (third) pair.secondaryFallback = third;
  }
  return matrix;
}

function pickDevDataModel(
  pools: Record<ModelFamily, ProviderPoolStatus>,
  agyOpusAvailable = true,
): PlannedRoleModel {
  // Mandatory 3-tier cascade for `dev_data`:
  //   1. Primary: `gpt-6.3-astra` (high) on `codex`
  //   2. Fallback 1: `agy` `gemini-4-carbon-medium`
  //   3. Fallback 2: Claude Opus 5.5 (`opus` on `claude` when usable, else `claude-opus-5-5-medium` via `dev_agy`)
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
  const candidates = [
    ...(codexUsable ? [astraPrimary] : []),
    ...(agyUsable ? [carbonFallback] : []),
    ...(claudeUsable ? [opusClaude] : agyOpusAvailable && agyUsable ? [opusAgy] : []),
  ];
  if (candidates.length === 0) {
    return pickBestRoleModel("dev", "top", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT);
  }
  return {
    primary: candidates[0]!,
    fallback: candidates[1] ?? candidates[0]!,
    ...(candidates[2] ? { secondaryFallback: candidates[2] } : {}),
  };
}

/**
 * Persona-differentiated, difficulty-aware (`D1..D4`) multi-provider model planner across all 5 families
 * (`claude`, `codex`, `kimi`, `grok`, `antigravity`):
 * - `qa_gate`: `mid_everyday` (`Terra`, `Hydrogen`, `kimi-k2.8-code`, `grok-4.7-build-fast`, `Sonnet` when abundant).
 * - `tech_writer_reviewer`: `mid_everyday` (`medium` routine, `high` on ADR/trust-boundary specs).
 * - `code_reviewer`: `mid_everyday (high)` on `D1`; balanced `mid_complex (medium)` on `D2`–`D3`; `mid_complex (high)`/`top` on `D4`/high-risk.
 * - `security_reviewer`: `mid_complex` on routine watched paths (`secReview`), automatically escalating to `top` (`secReviewBoundary`: `Astra` / `Carbon-high` / `Fable`) when `trustBoundaryRisk` or `opened.trustBoundaryChanged` is true.
 * - `top_reviewer`: always `top` (`Astra` / `Carbon-high` / `Fable`), cross-family from author.
 * - `domain_reviewer_*`: `mid_everyday` on `D1`–`D2`, `mid_complex (medium)` on `D3`–`D4`.
 * - `dev`: `mid_everyday` on `D1`, `mid_complex (medium)` on `D2`–`D3`, `top` on `D4`/`critical`; `dev_data` keeps `Astra -> Carbon -> Opus 5.5`.
 */
export function selectIssueModelPlan(opts: {
  priority: IssuePriority;
  difficulty?: IssueDifficulty;
  implementerKind?: ImplementerKind;
  securitySensitive: boolean;
  trustBoundaryRisk?: boolean;
  docsImpact?: boolean;
  topReviewRequested?: boolean;
  selectionSeed?: number;
  availability: AvailabilitySnapshot;
}): IssueModelPlan {
  const {
    priority,
    difficulty: explicitDifficulty,
    implementerKind = "dev",
    securitySensitive,
    trustBoundaryRisk = false,
    docsImpact = implementerKind === "tech_writer",
    topReviewRequested = false,
    selectionSeed,
    availability,
  } = opts;

  const difficulty: IssueDifficulty =
    explicitDifficulty ??
    (priority === "critical"
      ? "D4"
      : priority === "low"
        ? "D1"
        : "D2");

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

  const highRiskOrTop =
    priority === "critical" ||
    priority === "high" ||
    difficulty === "D4" ||
    trustBoundaryRisk ||
    topReviewRequested;

  const implTier: ModelTier =
    implementerKind === "tech_writer"
      ? "mid_everyday"
      : priority === "critical" || difficulty === "D4"
        ? "top"
        : difficulty === "D1" && !highRiskOrTop
          ? "mid_everyday"
          : "mid_complex";
  const implVariant: ReasoningVariant | undefined =
    implTier === "mid_complex" && (priority === "high" || trustBoundaryRisk)
      ? "high"
      : implTier === "mid_everyday" && difficulty === "D1" && implementerKind !== "tech_writer"
        ? "medium"
        : undefined;

  const conserveClaude = Boolean(availability.claudeSoftDrain);
  const conserveClaudeOnEverydayGates = conserveClaude || pools.claude.headroomPct < 50;

  const baseImplRole = implementerKind === "tech_writer" ? "tech_writer_helper" : implementerKind;
  const implementer =
    implementerKind === "dev_data"
      ? pickDevDataModel(pools, availability.antigravityOpusAvailable !== false)
      : pickBestRoleModel(baseImplRole, implTier, pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT, {
          selectionSeed,
          conserveClaude,
          variantOverride: implVariant,
        });

  const secReviewBoundary = buildTopTierSecurityOrTopMatrix(
    "security_reviewer",
    pools,
    fablePool,
    CROSS_PROVIDER_CRITICAL_RESERVE_PCT,
    availability.opencodeAvailable !== false,
    conserveClaude,
  );

  // Routine watched zones (`D1`–`D3` without `trustBoundaryRisk` or explicit `priority: "high"`/`"critical"`)
  // run `security_reviewer` on `mid_complex` (`Sol`, `Neon`, `Kimi-K3.1-Pro`, `Opus medium`) instead of burning `top` (`Astra`/`Fable`/`Carbon`)!
  const secReview: DynamicReviewMatrix = highRiskOrTop
    ? secReviewBoundary
    : buildReviewMatrix("security_reviewer", "mid_complex", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT, {
        selectionSeed: selectionSeed !== undefined ? selectionSeed + 61 : undefined,
        conserveClaude,
        variantOverride: difficulty === "D3" ? "high" : "medium",
        allowedFamilies: ["codex", "antigravity", "kimi", "claude"],
      });

  const domainTier: ModelTier = difficulty === "D3" || difficulty === "D4" || trustBoundaryRisk ? "mid_complex" : "mid_everyday";

  return {
    priority,
    difficulty,
    implementerKind,
    securitySensitive,
    trustBoundaryRisk,
    docsImpact,
    topReviewRequested,
    implementer,
    ciFixer: pickBestRoleModel("ci_fixer", "mid_everyday", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT, {
      selectionSeed: selectionSeed !== undefined ? selectionSeed + 17 : undefined,
      variantOverride: "low",
      conserveClaude: conserveClaudeOnEverydayGates,
    }),
    docsWriter: pickBestRoleModel("tech_writer_helper", "mid_everyday", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT, {
      selectionSeed: selectionSeed !== undefined ? selectionSeed + 31 : undefined,
      variantOverride: "low",
      conserveClaude: conserveClaudeOnEverydayGates,
    }),
    reader: pickBestRoleModel("reader", "fast", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT, {
      selectionSeed: selectionSeed !== undefined ? selectionSeed + 47 : undefined,
      conserveClaude: conserveClaudeOnEverydayGates,
    }),
    codeReview: buildCodeReviewMatrix({
      difficulty,
      highRiskCodeReview: highRiskOrTop,
      pools,
      crossReservePct: CROSS_PROVIDER_ROUTINE_RESERVE_PCT,
      agyOpusExplicitlyAvailable: availability.antigravityOpusAvailable !== false,
      opencodeAvailable: availability.opencodeAvailable !== false,
      conserveClaude,
      selectionSeed: selectionSeed !== undefined ? selectionSeed + 11 : undefined,
    }),
    docsReview: buildReviewMatrix("tech_writer_reviewer", "mid_everyday", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT, {
      selectionSeed: selectionSeed !== undefined ? selectionSeed + 23 : undefined,
      conserveClaude: conserveClaudeOnEverydayGates,
      variantOverride: trustBoundaryRisk || difficulty === "D4" ? "high" : "medium",
    }),
    secReview,
    secReviewBoundary,
    qaGate: buildReviewMatrix("qa_gate", "mid_everyday", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT, {
      selectionSeed: selectionSeed !== undefined ? selectionSeed + 37 : undefined,
      conserveClaude: conserveClaudeOnEverydayGates,
      variantOverride: difficulty === "D1" && !trustBoundaryRisk ? "low" : "medium",
    }),
    topReview: buildTopTierSecurityOrTopMatrix(
      "top_reviewer",
      pools,
      fablePool,
      CROSS_PROVIDER_CRITICAL_RESERVE_PCT,
      availability.opencodeAvailable !== false,
      conserveClaude,
    ),
    domainReview: buildReviewMatrix("domain_reviewer", domainTier, pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT, {
      selectionSeed: selectionSeed !== undefined ? selectionSeed + 53 : undefined,
      conserveClaude: domainTier === "mid_everyday" ? conserveClaudeOnEverydayGates : conserveClaude,
      variantOverride: "medium",
    }),
  };
}
