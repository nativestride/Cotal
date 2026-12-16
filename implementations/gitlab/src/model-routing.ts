export type IssuePriority = "critical" | "high" | "normal" | "low";
export type ModelFamily = "claude" | "codex";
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

export interface CrossFamilyPair {
  /** Used when the actual implementer ran on Claude (so reviewer MUST prefer Codex). */
  whenAuthorClaude: PlannedRoleModel;
  /** Used when the actual implementer ran on Codex (so reviewer MUST prefer Claude). */
  whenAuthorCodex: PlannedRoleModel;
}

export interface AvailabilitySnapshot {
  claudeAvailable: boolean;
  claudeHeadroomPct: number;
  codexAvailable: boolean;
  codexHeadroomPct: number;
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
  codeReview: CrossFamilyPair;
  docsReview: CrossFamilyPair;
  secReview: CrossFamilyPair | null;
  qaGate: CrossFamilyPair;
  topReview: CrossFamilyPair;
}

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

function makeCrossFamilyPair(
  claudeSpec: ModelSlotSpec,
  codexSpec: ModelSlotSpec,
  claudeUsable: boolean,
  codexUsable: boolean,
): CrossFamilyPair {
  return {
    // Author was Claude -> Reviewer primary MUST be Codex (if usable), falling back to Claude only if Codex is down
    whenAuthorClaude: codexUsable
      ? { primary: codexSpec, fallback: claudeUsable ? claudeSpec : codexSpec }
      : { primary: claudeSpec, fallback: claudeSpec },
    // Author was Codex -> Reviewer primary MUST be Claude (if usable), falling back to Codex only if Claude is down
    whenAuthorCodex: claudeUsable
      ? { primary: claudeSpec, fallback: codexUsable ? codexSpec : claudeSpec }
      : { primary: codexSpec, fallback: codexSpec },
  };
}

/**
 * Dynamically build the complete multi-persona model plan for an issue:
 * - Covers all 10 ephemeral helper personas (`dev`, `design`, `research`, `tech_writer`, `reader`,
 *   `ci_fixer`, `code_reviewer`, `security_reviewer`, `qa_gate`, `top_reviewer`).
 * - Enforces runtime cross-family review (`whenAuthorClaude` vs `whenAuthorCodex`) even if the
 *   implementer itself failed over to its fallback family at spawn time.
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

  const claudeUsable = availability.claudeAvailable && availability.claudeHeadroomPct > 5;
  const codexUsable = availability.codexAvailable && availability.codexHeadroomPct > 5;
  if (!claudeUsable && !codexUsable) {
    throw new Error("No model provider has available capacity (both Claude and Codex unavailable or <= 5% headroom)");
  }

  const highTier = priority === "critical" || priority === "high";
  const preferClaudePrimary =
    claudeUsable && (!codexUsable || availability.claudeHeadroomPct >= availability.codexHeadroomPct);

  const claudeImpl: ModelSlotSpec = {
    persona: implementerKind,
    family: "claude",
    model: implementerKind === "tech_writer" ? "claude-sonnet-4-6" : (highTier ? "claude-opus-4-6" : "claude-sonnet-4-6"),
  };
  const codexImpl: ModelSlotSpec = {
    persona: `${implementerKind}_codex`,
    family: "codex",
    model: "gpt-5.4",
    variant: implementerKind === "tech_writer" ? "low" : (highTier ? "high" : "medium"),
  };
  const implementer: PlannedRoleModel = preferClaudePrimary
    ? { primary: claudeImpl, fallback: codexUsable ? codexImpl : claudeImpl }
    : { primary: codexImpl, fallback: claudeUsable ? claudeImpl : codexImpl };

  const claudeCi: ModelSlotSpec = { persona: "ci_fixer", family: "claude", model: "claude-sonnet-4-6" };
  const codexCi: ModelSlotSpec = { persona: "ci_fixer_codex", family: "codex", model: "gpt-5.4", variant: "low" };
  const ciFixer: PlannedRoleModel = preferClaudePrimary
    ? { primary: claudeCi, fallback: codexUsable ? codexCi : claudeCi }
    : { primary: codexCi, fallback: claudeUsable ? claudeCi : codexCi };

  const claudeDocsW: ModelSlotSpec = { persona: "tech_writer", family: "claude", model: "claude-sonnet-4-6" };
  const codexDocsW: ModelSlotSpec = { persona: "tech_writer_codex", family: "codex", model: "gpt-5.4", variant: "low" };
  const docsWriter: PlannedRoleModel = preferClaudePrimary
    ? { primary: claudeDocsW, fallback: codexUsable ? codexDocsW : claudeDocsW }
    : { primary: codexDocsW, fallback: claudeUsable ? claudeDocsW : codexDocsW };

  const claudeReader: ModelSlotSpec = { persona: "reader", family: "claude", model: "claude-haiku-4-5" };
  const codexReader: ModelSlotSpec = { persona: "reader_codex", family: "codex", model: "gpt-5.4", variant: "low" };
  const reader: PlannedRoleModel = preferClaudePrimary
    ? { primary: claudeReader, fallback: codexUsable ? codexReader : claudeReader }
    : { primary: codexReader, fallback: claudeUsable ? claudeReader : codexReader };

  const codeReview = makeCrossFamilyPair(
    { persona: "code_reviewer", family: "claude", model: highTier ? "claude-opus-4-6" : "claude-sonnet-4-6" },
    { persona: "code_reviewer_codex", family: "codex", model: "gpt-5.4", variant: highTier ? "high" : "medium" },
    claudeUsable,
    codexUsable,
  );

  const docsReview = makeCrossFamilyPair(
    { persona: "tech_writer_reviewer", family: "claude", model: "claude-sonnet-4-6" },
    { persona: "tech_writer_reviewer_codex", family: "codex", model: "gpt-5.4", variant: "medium" },
    claudeUsable,
    codexUsable,
  );

  const secReview = securitySensitive
    ? makeCrossFamilyPair(
        { persona: "security_reviewer", family: "claude", model: "claude-opus-4-6" },
        { persona: "security_reviewer_codex", family: "codex", model: "gpt-5.4", variant: "high" },
        claudeUsable,
        codexUsable,
      )
    : null;

  const qaGate = makeCrossFamilyPair(
    { persona: "qa_gate", family: "claude", model: "claude-sonnet-4-6" },
    { persona: "qa_gate_codex", family: "codex", model: "gpt-5.4", variant: "medium" },
    claudeUsable,
    codexUsable,
  );

  const topReview = makeCrossFamilyPair(
    { persona: "top_reviewer", family: "claude", model: "claude-opus-4-6" },
    { persona: "top_reviewer_codex", family: "codex", model: "gpt-5.4", variant: "high" },
    claudeUsable,
    codexUsable,
  );

  return {
    priority,
    implementerKind,
    securitySensitive,
    docsImpact,
    topReviewRequested,
    implementer,
    ciFixer,
    docsWriter,
    reader,
    codeReview,
    docsReview,
    secReview,
    qaGate,
    topReview,
  };
}
