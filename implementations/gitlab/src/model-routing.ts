export type IssuePriority = "critical" | "high" | "normal" | "low";
export type ModelFamily = "claude" | "codex" | "kimi" | "grok" | "antigravity";
export type ImplementerKind = "dev" | "design" | "research" | "tech_writer";

export interface ModelSlotSpec {
  persona: string;
  family: ModelFamily;
  model: string;
  variant?: string;
}

export interface PlannedRoleModel {
  primary: ModelSlotSpec;
  fallback: ModelSlotSpec;
}

/**
 * Dynamic reviewer selection keyed by the actual `authorFamily` that executed `implement`:
 * - Prefers a DIFFERENT provider with healthy credits (`>= reservePct`).
 * - Automatically falls back to the SAME provider (recording `sameProviderReason` in the journal)
 *   whenever no other provider has sufficient credits, so the factory never stalls.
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
  kimiAvailable?: boolean;
  kimiHeadroomPct?: number;
  grokAvailable?: boolean;
  grokHeadroomPct?: number;
  antigravityAvailable?: boolean;
  antigravityHeadroomPct?: number;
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
  secReview: DynamicReviewMatrix | null;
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
  tier: "high" | "medium" | "low",
): ModelSlotSpec {
  switch (family) {
    case "claude": {
      const model =
        tier === "high"
          ? "claude-opus-5-5"
          : tier === "low"
            ? "claude-haiku-5-5"
            : "claude-sonnet-5-5";
      return { persona: baseRole, family: "claude", model };
    }
    case "codex": {
      const model =
        tier === "high"
          ? "gpt-6.3-astra"
          : tier === "low"
            ? "gpt-6.1-terra"
            : "gpt-6.2-sol";
      return { persona: `${baseRole}_codex`, family: "codex", model, variant: tier };
    }
    case "kimi":
      // 4D benchmark: Kimi scores 100% RFT on codex (10.1s T4, 18.5s T2, 87-91% cache) and 0% on agy via Featherless (65536 token cap).
      return {
        persona: `${baseRole}_gateway`,
        family: "kimi",
        model: "moonshotai/Kimi-K3.1-Pro",
        variant: tier,
      };
    case "grok":
      // 4D benchmark: Grok scores 100% RFT on agy (10.9s T4, 25.1s T2) and 0% on codex (105s responses-API timeout).
      return {
        persona: `${baseRole}_agy`,
        family: "grok",
        model: tier === "low" ? "grok-3-mini-fast" : "grok-4.7",
        variant: tier,
      };
    case "antigravity": {
      // 4D benchmark: antigravity_sub runs exclusively on agy/freehand (HTTP 429 on claude/codex/pi).
      const model =
        tier === "high"
          ? "gemini-4-hydrogen-tiered-xhigh"
          : tier === "low"
            ? "gemini-3-flash"
            : "claude-sonnet-5-5-medium";
      return {
        persona: `${baseRole}_agy`,
        family: "antigravity",
        model,
        variant: tier === "high" ? "xhigh" : tier,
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

function pickBestRoleModel(
  baseRole: string,
  tier: "high" | "medium" | "low",
  pools: Record<ModelFamily, ProviderPoolStatus>,
  reservePct: number,
): PlannedRoleModel {
  const healthy = rankUsableFamilies(pools, reservePct);
  const anyUsable = rankUsableFamilies(pools, EXHAUSTED_PROVIDER_FLOOR_PCT + 0.01);
  const candidates = healthy.length > 0 ? healthy : anyUsable;
  const primaryFam = candidates[0]!;
  const fallbackFam = candidates[1] ?? anyUsable.find((f) => f !== primaryFam) ?? primaryFam;
  return {
    primary: specForRoleAndFamily(baseRole, primaryFam, tier),
    fallback: specForRoleAndFamily(baseRole, fallbackFam, tier),
  };
}

function buildReviewMatrix(
  baseRole: string,
  tier: "high" | "medium" | "low",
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

/**
 * Dynamically build the complete multi-provider model plan across all 5 families
 * (`claude`, `codex`, `kimi`, `grok`, `antigravity`):
 * - Moves the majority of workload to Codex / Kimi / Antigravity / Grok automatically when Claude credits are low (< 20%).
 * - Prefers cross-provider review whenever another provider has credits (>= 20% routine / >= 10% critical),
 *   and gracefully permits same-provider review (recording `sameProviderReason` in the journal) when credits are scarce.
 */
export function selectIssueModelPlan(opts: {
  priority: IssuePriority;
  implementerKind?: ImplementerKind;
  securitySensitive: boolean;
  docsImpact?: boolean;
  topReviewRequested?: boolean;
  availability: AvailabilitySnapshot;
}): IssueModelPlan {
  const {
    priority,
    implementerKind = "dev",
    securitySensitive,
    docsImpact = implementerKind === "tech_writer",
    topReviewRequested = false,
    availability,
  } = opts;

  const pools = normalizePools(availability);
  const anyUsable = rankUsableFamilies(pools, EXHAUSTED_PROVIDER_FLOOR_PCT + 0.01);
  if (anyUsable.length === 0) {
    throw new Error(
      "No model provider has available capacity (Claude, Codex, Kimi, Grok, and Antigravity all unavailable or <= 5% headroom)",
    );
  }

  const highTier = priority === "critical" || priority === "high";
  const implTier: "high" | "medium" | "low" =
    implementerKind === "tech_writer" ? "low" : highTier ? "high" : "medium";

  return {
    priority,
    implementerKind,
    securitySensitive,
    docsImpact,
    topReviewRequested,
    implementer: pickBestRoleModel(implementerKind, implTier, pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT),
    ciFixer: pickBestRoleModel("ci_fixer", "low", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT),
    docsWriter: pickBestRoleModel("tech_writer_helper", "low", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT),
    reader: pickBestRoleModel("reader", "low", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT),
    codeReview: buildReviewMatrix(
      "code_reviewer",
      highTier ? "high" : "medium",
      pools,
      CROSS_PROVIDER_ROUTINE_RESERVE_PCT,
    ),
    docsReview: buildReviewMatrix("tech_writer_reviewer", "medium", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT),
    secReview: securitySensitive
      ? buildReviewMatrix("security_reviewer", "high", pools, CROSS_PROVIDER_CRITICAL_RESERVE_PCT)
      : null,
    qaGate: buildReviewMatrix("qa_gate", "medium", pools, CROSS_PROVIDER_ROUTINE_RESERVE_PCT),
    topReview: buildReviewMatrix("top_reviewer", "high", pools, CROSS_PROVIDER_CRITICAL_RESERVE_PCT),
  };
}
