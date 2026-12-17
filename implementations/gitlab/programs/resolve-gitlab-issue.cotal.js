// Complete Native Stride Factory Workflow in Cotal Lang (`resolve-gitlab-issue.cotal.js`):
// Covers all factory personas, documentation authoring/review, CI repair, cross-family reviews,
// conditional G2 security gate, 3-trigger top_reviewer rule, CODEOWNERS acks, and GitLab Merge Train:
//
// 1. Implementer (`dev` | `design` | `research` | `tech_writer` chosen by ticket domain + live quota)
//    implements in `wt-<issue>` and reports `{ sha, mr, ciGreen, docsNeeded, docsTouched, securitySensitive, trustBoundaryChanged }`.
// 2. If `docsNeeded` on a code ticket (`implementerKind !== "tech_writer"`), `tech_writer` updates docs/ADRs
//    on the branch before exiting Draft.
// 3. If `ciGreen === false`, `reader` + `ci_fixer` repair CI/rebase surgically (up to 2 attempts).
// 4. Cross-family Draft Review (`fanOut` dynamically sized from actual `authorFamily`!):
//    - Prefers a different model family for `code_reviewer`; independent same-family fallback is recorded.
//    - Runs `tech_writer_reviewer` (`ns-docs-review`) when `docsTouched || docsNeeded || implementerKind === "tech_writer"`.
//    - Runs `security_reviewer` (G2) ONLY when `securitySensitive || trustBoundaryChanged`.
// 5. Up to 2 automatic fix rounds (`REVIEW_ROUNDS = 3`: initial pass 1 + fix pass 2 + fix pass 3).
// 6. Top Review (`top_reviewer`, preferring a different family) runs inside the review/fix cycle on the 3 canonical triggers:
//    (a) `trustBoundaryChanged`, (b) `repeatedSameBlocker` across 2 rounds, or (c) `topReviewRequested`.
// 7. Quality Gate (`qa_gate`, independent review + `CODEOWNERS` domain/revisores/docs verification) ensures Ready state
//    and delegates final squash merge to GitLab's native Merge Train (`ns-gitlab mr merge`).

const REVIEW_ROUNDS = 3
const CI_FIX_ATTEMPTS = 2

function oneLine(text) {
  let out = ""
  for (const ch of `${text}`) {
    if (ch < " " || ch > "~" || ch === "\"" || ch === "<" || ch === ">") {
      out += " "
    } else {
      out += ch
    }
  }
  return out.trim().slice(0, 128)
}

function blockerSignature(text) {
  let out = ""
  const raw = `${text}`.toLowerCase()
  for (const ch of raw) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "/" || ch === "_") {
      out += ch
    } else if (out.length > 0 && !out.endsWith(" ")) {
      out += " "
    }
  }
  return out.trim().slice(0, 48)
}

function hasRepeatedBlocker(prevList, nextList) {
  for (const p of prevList) {
    const ps = blockerSignature(p)
    if (ps === "") {
      continue
    }
    for (const n of nextList) {
      const ns = blockerSignature(n)
      if (ns !== "" && (ns === ps || ns.slice(0, 24) === ps.slice(0, 24))) {
        return true
      }
    }
  }
  return false
}

function dedupOwnerAccounts(rawList) {
  let out = []
  if (!rawList) {
    return out
  }
  for (const raw of rawList) {
    const clean = oneLine(raw)
    if (clean !== "") {
      let seen = false
      for (const existing of out) {
        if (existing === clean) {
          seen = true
        }
      }
      if (!seen) {
        out = concat(out, [clean])
      }
    }
  }
  return out
}

function ownerAccountBasePersona(account) {
  if (account === "ns2-app-lead-caderno") {
    return "domain_reviewer_caderno"
  }
  if (account === "ns2-data-architect") {
    return "domain_reviewer_data"
  }
  if (account === "ns2-product-design-lead") {
    return "domain_reviewer_design"
  }
  if (account === "ns2-research-lead") {
    return "domain_reviewer_research"
  }
  if (account === "ns2-tech-writer") {
    return "tech_writer_reviewer"
  }
  return "domain_reviewer_platform"
}

function remapDomainSlotPersona(basePersona, slot) {
  if (!slot || typeof slot !== "object") {
    return { persona: basePersona }
  }
  const rawP = typeof slot.persona === "string" ? slot.persona : ""
  let sfx = ""
  if (rawP.endsWith("_codex")) {
    sfx = "_codex"
  } else if (rawP.endsWith("_agy")) {
    sfx = "_agy"
  } else if (rawP.endsWith("_gateway")) {
    sfx = "_gateway"
  } else if (rawP.endsWith("_opencode")) {
    sfx = "_opencode"
  }
  return merge(slot, { persona: `${basePersona}${sfx}` })
}

function planDomainOwnerReviewer(account, authorFamily, modelPlan) {
  if (account === "ns2-revisor-codex") {
    const secMat = modelPlan && modelPlan.secReview ? modelPlan.secReview : null
    const codexSlot = { persona: "security_reviewer_codex", family: "codex", model: "gpt-6.2-sol", variant: "medium" }
    if (secMat && secMat.claude && secMat.claude.primary && secMat.claude.primary.persona.endsWith("_codex")) {
      return { basePersona: "security_reviewer_codex", plan: { primary: secMat.claude.primary, fallback: codexSlot, authorFamily } }
    }
    return { basePersona: "security_reviewer_codex", plan: { primary: codexSlot, fallback: codexSlot, authorFamily } }
  }
  if (account === "ns2-revisor-claude") {
    const claudeSlot = { persona: "code_reviewer_agy", family: "antigravity", model: "gemini-4-neon-medium", variant: "medium" }
    const fbSlot = { persona: "code_reviewer", family: "claude", model: "opus", variant: "medium" }
    return { basePersona: "code_reviewer", plan: { primary: claudeSlot, fallback: fbSlot, authorFamily } }
  }
  const baseP = ownerAccountBasePersona(account)
  const rawMatrix = account === "ns2-tech-writer" && modelPlan && modelPlan.docsReview
    ? modelPlan.docsReview
    : modelPlan && modelPlan.domainReview
      ? modelPlan.domainReview
      : null
  const picked = pickCrossFamilyPlan(rawMatrix, authorFamily, `${baseP}_codex`, baseP)
  return {
    basePersona: baseP,
    plan: {
      primary: remapDomainSlotPersona(baseP, picked.primary),
      fallback: remapDomainSlotPersona(baseP, picked.fallback),
      secondaryFallback: picked.secondaryFallback ? remapDomainSlotPersona(baseP, picked.secondaryFallback) : null,
      authorFamily,
    },
  }
}

function buildPersonaSpec(defaultPersona, spec) {
  if (!spec || typeof spec !== "object") {
    return defaultPersona
  }
  const p = typeof spec.persona === "string" && spec.persona !== "" ? spec.persona : defaultPersona
  const hasModel = typeof spec.model === "string" && spec.model !== ""
  const hasVariant = typeof spec.variant === "string" && spec.variant !== ""
  if (hasModel && hasVariant) {
    return { persona: p, model: spec.model, variant: spec.variant }
  }
  if (hasModel) {
    return { persona: p, model: spec.model }
  }
  if (hasVariant) {
    return { persona: p, variant: spec.variant }
  }
  return p
}

function specFamily(spec, fallbackFamily) {
  if (spec && typeof spec === "object" && typeof spec.model === "string") {
    if (spec.model.startsWith("claude-") || spec.model === "opus" || spec.model === "sonnet" || spec.model === "fable" || spec.model === "haiku" || spec.model.includes("/claude-")) {
      return "claude"
    }
  }
  if (
    spec &&
    typeof spec === "object" &&
    (spec.family === "claude" ||
      spec.family === "codex" ||
      spec.family === "kimi" ||
      spec.family === "grok" ||
      spec.family === "antigravity")
  ) {
    return spec.family
  }
  if (spec && typeof spec === "object" && typeof spec.persona === "string") {
    if (spec.persona.endsWith("_codex")) {
      return "codex"
    }
    if (spec.persona.endsWith("_agy")) {
      return "antigravity"
    }
    if (spec.persona.endsWith("_gateway")) {
      return "kimi"
    }
    if (spec.persona.endsWith("_opencode")) {
      return fallbackFamily
    }
  }
  return fallbackFamily
}

function describeSpec(defaultPersona, spec, defaultFamily) {
  if (!spec || typeof spec !== "object") {
    return `${defaultPersona}(${defaultFamily})`
  }
  const p = typeof spec.persona === "string" && spec.persona !== "" ? spec.persona : defaultPersona
  const f = specFamily(spec, defaultFamily)
  const m = typeof spec.model === "string" && spec.model !== "" ? `:${spec.model}` : ""
  const v = typeof spec.variant === "string" && spec.variant !== "" ? `@${spec.variant}` : ""
  return `${p}[${f}]${m}${v}`
}

async function spawnDynamic(defaultPersona, defaultFamily, rolePlan, stepName, worktree, permits, tried = [], startedAt = now(), usedTurns = 0) {
  const slots = rolePlan && typeof rolePlan === "object"
    ? [rolePlan.primary, rolePlan.fallback, rolePlan.secondaryFallback] : [null]
  const seen = tried.slice()
  let lastError = { code: "L4002", kind: "candidates-exhausted", message: "no untried candidate remains" }
  let attempt = seen.length
  for (const raw of slots) {
    if (attempt >= 3) { break }
    if (attempt > 0 && (!raw || typeof raw !== "object")) { continue }
    const family = specFamily(raw, defaultFamily)
    const chosen = describeSpec(defaultPersona, raw, family)
    if (seen.includes(chosen)) { continue }
    seen.push(chosen)
    const name = attempt === 0 ? stepName : `${stepName}-fb${attempt}`
    attempt += 1
    try {
      const remaining = duration(permits.wallClock) - (now() - startedAt)
      if (remaining <= 0 || usedTurns >= permits.turns) { throw { code: "L4001", kind: "permit-wall-clock", message: "candidate budget exhausted" } }
      const handle = await spawn(buildPersonaSpec(defaultPersona, raw), { name, worktree, permits: { turns: permits.turns - usedTurns, wallClock: `${remaining}ms` } })
      if (rolePlan && rolePlan.authorFamily === family) {
        log("same-family-review", { step: stepName, chosen, reason: "eligible cross-family alternatives unavailable or failed before execution", attempted: seen, independentSpawn: name, cleanContext: true })
      }
      return { handle, family, chosen, usedFallback: attempt > 1, recovery: { defaultPersona, defaultFamily, rolePlan, stepName, worktree, permits, tried: seen.slice(), startedAt, usedTurns } }
    } catch (e) {
      if (!e || !e.detail || e.detail.execution !== "not-started") { throw e }
      lastError = e
    }
  }
  throw { code: lastError.code, kind: lastError.kind, message: lastError.message || "eligible candidates refused before execution", detail: { execution: "not-started", tried: seen } }
}

async function turnCandidate(allocation, execute, notice) {
  let current = allocation
  while (true) {
    await notify([current.handle], notice)
    try {
      await execute(current.handle)
      const r = current.recovery
      return { handle: current.handle, family: current.family, chosen: current.chosen, usedFallback: current.usedFallback,
        recovery: { defaultPersona: r.defaultPersona, defaultFamily: r.defaultFamily, rolePlan: r.rolePlan, stepName: r.stepName, worktree: r.worktree, permits: r.permits, tried: r.tried, startedAt: r.startedAt, usedTurns: r.usedTurns + 1 } }

    } catch (e) {
      if (!e || !e.detail || e.detail.execution !== "not-started") { throw e }
      const r = current.recovery
      if (!r || r.tried.length >= 3) { throw e }
      current = await spawnDynamic(r.defaultPersona, r.defaultFamily, r.rolePlan, r.stepName, r.worktree, r.permits, r.tried, r.startedAt, r.usedTurns)
    }
  }
}

async function replanReviewer(previous, defaultPersona, defaultFamily, plan, stepName, worktree, permits, authorFamily) {
  if (!previous) { return await spawnDynamic(defaultPersona, defaultFamily, plan, stepName, worktree, permits) }
  let r = previous.recovery
  if (previous.family === authorFamily) {
    const candidates = [plan.primary, plan.fallback, plan.secondaryFallback]
    let alternate = false
    for (const candidate of candidates) {
      if (candidate && specFamily(candidate, defaultFamily) !== authorFamily && !r.tried.includes(describeSpec(defaultPersona, candidate, defaultFamily))) { alternate = true }
    }
    if (alternate && r.tried.length < 3 && r.usedTurns < r.permits.turns && now() - r.startedAt < duration(r.permits.wallClock)) {
      try {
        return await spawnDynamic(defaultPersona, defaultFamily, plan, r.stepName, `${r.worktree}-review-${r.tried.length}`, r.permits, r.tried, r.startedAt, r.usedTurns)
      } catch (e) {
        if (!e || !e.detail || e.detail.execution !== "not-started" || !e.detail.tried) { throw e }
        r = { defaultPersona: r.defaultPersona, defaultFamily: r.defaultFamily, rolePlan: plan, stepName: r.stepName, worktree: r.worktree, permits: r.permits, tried: e.detail.tried, startedAt: r.startedAt, usedTurns: r.usedTurns }
      }
    }
    log("same-family-review", { step: r.stepName, chosen: previous.chosen, reason: "no eligible untried cross-family candidate within remaining lane budget", attempted: r.tried, independentSpawn: r.stepName, cleanContext: true })
  }
  return { handle: previous.handle, family: previous.family, chosen: previous.chosen, usedFallback: previous.usedFallback,
    recovery: { defaultPersona: r.defaultPersona, defaultFamily: r.defaultFamily, rolePlan: plan, stepName: r.stepName, worktree: r.worktree, permits: r.permits, tried: r.tried, startedAt: r.startedAt, usedTurns: r.usedTurns } }
}

function reviewPlan(plan, authorFamily) {
  return { primary: plan.primary, fallback: plan.fallback, secondaryFallback: plan.secondaryFallback || null, authorFamily }
}

function pickCrossFamilyPlan(matrixOrPair, authorFamily, defaultCodexPersona, defaultClaudePersona) {
  if (matrixOrPair && typeof matrixOrPair === "object") {
    if (matrixOrPair[authorFamily]) {
      return reviewPlan(matrixOrPair[authorFamily], authorFamily)
    }
    if (authorFamily === "claude" && matrixOrPair.whenAuthorClaude) {
      return reviewPlan(matrixOrPair.whenAuthorClaude, authorFamily)
    }
    if (authorFamily === "codex" && matrixOrPair.whenAuthorCodex) {
      return reviewPlan(matrixOrPair.whenAuthorCodex, authorFamily)
    }
  }
  if (authorFamily === "claude") {
    return {
      primary: { persona: defaultCodexPersona, family: "codex" },
      fallback: { persona: defaultClaudePersona, family: "claude" },
    }
  }
  return {
    primary: { persona: defaultClaudePersona, family: "claude" },
    fallback: { persona: defaultCodexPersona, family: "codex" },
  }
}

function laneRecord(issue, outcome, fields) {
  return merge(
    {
      project: "ns-platform2/ns-platform",
      issue,
      outcome,
      cloud: "local",
      sha: null,
      mr: null,
      priority: "normal",
      implementerKind: "dev",
      authorFamily: null,
      docsReviewed: false,
      securityReviewed: false,
      topReviewed: false,
      crossFamilyPreferred: true,
      crossFamilyVerified: false,
      sameProviderReason: null,
      mergeTrainEnqueued: false,
      rounds: 0,
      modelsUsed: {},
      blockers: [],
    },
    fields
  )
}

function judge(key, verdict, sha) {
  if (verdict.sha !== sha) {
    return { key, approved: false, blockers: [`${key}: verdict names ${verdict.sha}, expected ${sha}`] }
  }
  const v = verdict.verdict
  const okWord =
    v === "APPROVE" ||
    v === "approve" ||
    v === "APPROVED" ||
    v === "approved" ||
    v === "APROVADO" ||
    v === "aprovado" ||
    v === "APPROVE_WITH_NOTES" ||
    v === "approve_with_notes" ||
    v === "PASS" ||
    v === "pass"
  if (!okWord || verdict.blockers.length > 0) {
    const named = verdict.blockers.length === 0 ? [`blocked (verdict=${v}) without a named finding`] : verdict.blockers
    return { key, approved: false, blockers: map(named, (b) => `${key}: ${b}`) }
  }
  return { key, approved: true, blockers: [] }
}

async function gradeAxis(project, cloud, issue, reviewer, key, mr, sha, pass) {
  const notice = {
    decision: pass === 1 ? "review" : "regrade",
    outcome: "grade",
    detail: {
      project: oneLine(project),
      issue,
      mr,
      sha: oneLine(sha),
      axis: key,
      pass,
      cloud: oneLine(cloud),
      "require-gitlab-approve": true,
    },
  }
  const schema = { verdict: "string", sha: "string", blockers: "array" }
  let verdict = null
  if (key === "code" && pass === 1) {
    reviewer = await turnCandidate(reviewer, async (handle) => await turn(handle, { name: "grade-code", deadline: "1h" }), notice)
    verdict = await ask(reviewer.handle, { name: "verdict-code", schema, deadline: "15m", attempts: 2 })
  } else if (key === "docs" && pass === 1) {
    reviewer = await turnCandidate(reviewer, async (handle) => await turn(handle, { name: "grade-docs", deadline: "45m" }), notice)
    verdict = await ask(reviewer.handle, { name: "verdict-docs", schema, deadline: "15m", attempts: 2 })
  } else if (key === "sec" && pass === 1) {
    reviewer = await turnCandidate(reviewer, async (handle) => await turn(handle, { name: "grade-sec", deadline: "1h" }), notice)
    verdict = await ask(reviewer.handle, { name: "verdict-sec", schema, deadline: "15m", attempts: 2 })
  } else if (key === "code" && pass === 2) {
    reviewer = await turnCandidate(reviewer, async (handle) => await turn(handle, { name: "regrade-code", deadline: "45m" }), notice)
    verdict = await ask(reviewer.handle, { name: "reverdict-code", schema, deadline: "15m", attempts: 2 })
  } else if (key === "docs" && pass === 2) {
    reviewer = await turnCandidate(reviewer, async (handle) => await turn(handle, { name: "regrade-docs", deadline: "30m" }), notice)
    verdict = await ask(reviewer.handle, { name: "reverdict-docs", schema, deadline: "15m", attempts: 2 })
  } else if (key === "sec" && pass === 2) {
    reviewer = await turnCandidate(reviewer, async (handle) => await turn(handle, { name: "regrade-sec", deadline: "45m" }), notice)
    verdict = await ask(reviewer.handle, { name: "reverdict-sec", schema, deadline: "15m", attempts: 2 })
  } else if (key === "code" && pass === 3) {
    reviewer = await turnCandidate(reviewer, async (handle) => await turn(handle, { name: "regrade-code-2", deadline: "45m" }), notice)
    verdict = await ask(reviewer.handle, { name: "reverdict-code-2", schema, deadline: "15m", attempts: 2 })
  } else if (key === "docs" && pass === 3) {
    reviewer = await turnCandidate(reviewer, async (handle) => await turn(handle, { name: "regrade-docs-2", deadline: "30m" }), notice)
    verdict = await ask(reviewer.handle, { name: "reverdict-docs-2", schema, deadline: "15m", attempts: 2 })
  } else if (key === "sec" && pass === 3) {
    reviewer = await turnCandidate(reviewer, async (handle) => await turn(handle, { name: "regrade-sec-2", deadline: "45m" }), notice)
    verdict = await ask(reviewer.handle, { name: "reverdict-sec-2", schema, deadline: "15m", attempts: 2 })
  } else if (key === "code") {
    reviewer = await turnCandidate(reviewer, async (handle) => await turn(handle, { name: "regrade-code-3", deadline: "45m" }), notice)
    verdict = await ask(reviewer.handle, { name: "reverdict-code-3", schema, deadline: "15m", attempts: 2 })
  } else if (key === "docs") {
    reviewer = await turnCandidate(reviewer, async (handle) => await turn(handle, { name: "regrade-docs-3", deadline: "30m" }), notice)
    verdict = await ask(reviewer.handle, { name: "reverdict-docs-3", schema, deadline: "15m", attempts: 2 })
  } else {
    reviewer = await turnCandidate(reviewer, async (handle) => await turn(handle, { name: "regrade-sec-3", deadline: "45m" }), notice)
    verdict = await ask(reviewer.handle, { name: "reverdict-sec-3", schema, deadline: "15m", attempts: 2 })
  }
  const result = judge(key, verdict, sha)
  return { key: result.key, approved: result.approved, blockers: result.blockers, allocation: reviewer }
}

async function ensureCiGreen(project, cloud, issue, mr, initialSha, initialGreen, modelPlan, phaseTag) {
  let sha = initialSha
  let green = initialGreen
  let attempt = 0
  let ciModel = null
  let readerModel = null
  if (green) {
    return { ok: true, sha, ciModel, readerModel }
  }
  const tag = typeof phaseTag === "string" && phaseTag !== "" ? phaseTag : "r0"
  let rdr = await spawnDynamic("reader", "claude", modelPlan.reader, `reader-${tag}`, `reader-ci-${issue}-${tag}`, { turns: 2, wallClock: "30m" })
  rdr = await turnCandidate(rdr, async (handle) => await turn(handle, { name: "inspect-ci-log", deadline: "15m" }), { decision: "diagnose-ci", outcome: "inspect", detail: { project: oneLine(project), issue, mr, sha: oneLine(sha) } })
  readerModel = rdr.chosen
  const ciDiag = await ask(rdr.handle, { name: "ci-failure-summary", schema: { summary: "string" }, deadline: "10m", attempts: 2 })

  let fixer = await spawnDynamic("ci_fixer", "claude", modelPlan.ciFixer, `ci-fixer-${tag}`, `ci-${issue}-${tag}`, { turns: 4, wallClock: "2h" })
  while (!green && attempt < CI_FIX_ATTEMPTS) {
    attempt += 1
    const ciNotice = {
      decision: "fix-ci",
      outcome: "repair",
      detail: { project: oneLine(project), issue, mr, sha: oneLine(sha), attempt, summary: oneLine(ciDiag.summary), cloud: oneLine(cloud) },
    }
    if (attempt === 1) {
      fixer = await turnCandidate(fixer, async (handle) => await turn(handle, { name: "repair-ci-1", deadline: "45m" }), ciNotice)
      ciModel = fixer.chosen
      const fixed1 = await ask(fixer.handle, { name: "ci-repaired-1", schema: { sha: "string", ciGreen: "boolean" }, deadline: "15m", attempts: 2 })
      sha = fixed1.sha
      green = fixed1.ciGreen === true
    } else {
      fixer = await turnCandidate(fixer, async (handle) => await turn(handle, { name: "repair-ci-2", deadline: "45m" }), ciNotice)
      ciModel = fixer.chosen
      const fixed2 = await ask(fixer.handle, { name: "ci-repaired-2", schema: { sha: "string", ciGreen: "boolean" }, deadline: "15m", attempts: 2 })
      sha = fixed2.sha
      green = fixed2.ciGreen === true
    }
  }
  return { ok: green, sha, ciModel, readerModel }
}

async function resolveGitlabLane(project, cloud, issue, priority, implementerKind, initialSec, initialDocs, topRequested, models, existingMr, reviewCloud) {
  const effReviewCloud = typeof reviewCloud === "string" && reviewCloud !== "" ? reviewCloud : cloud
  const lane = `wt-${issue}`
  const modelPlan = models && typeof models === "object" ? models : {}
  try {
    // 1. Implementer (`dev` | `dev_data` | `design` | `research` | `tech_writer_helper`) — skipped upfront when adopting an open MR!
    const baseImplPersona =
      implementerKind === "dev_data"
        ? "dev"
        : implementerKind === "tech_writer"
          ? "tech_writer_helper"
          : implementerKind
    const adopted =
      existingMr &&
      typeof existingMr === "object" &&
      typeof existingMr.mr === "number" &&
      existingMr.mr > 0 &&
      typeof existingMr.sha === "string" &&
      existingMr.sha !== ""
    let author = null
    let authorAllocation = null
    let authorFamily = specFamily(modelPlan.implementer ? modelPlan.implementer.primary : null, "codex")
    let implChosen = "adopted-mr"
    let opened = null
    if (adopted) {
      if (typeof existingMr.authorFamily === "string" && existingMr.authorFamily !== "") {
        authorFamily = existingMr.authorFamily
      }
      if (typeof existingMr.authorModel === "string" && existingMr.authorModel !== "") {
        implChosen = existingMr.authorModel
      }
      opened = {
        sha: existingMr.sha,
        mr: existingMr.mr,
        ciGreen: existingMr.ciGreen === true,
        docsNeeded: existingMr.docsNeeded === true,
        docsTouched: existingMr.docsTouched === true,
        securitySensitive: existingMr.securitySensitive === true,
        trustBoundaryChanged: existingMr.trustBoundaryChanged === true,
      }
    } else {
      let implAlloc = await spawnDynamic(baseImplPersona, "claude", modelPlan.implementer, "implementer", lane, { turns: 8, wallClock: "1d" })
      implAlloc = await turnCandidate(implAlloc, async (handle) => await turn(handle, { name: "implement", deadline: "3h" }), {
        decision: "assign", outcome: "implement",
        detail: { project: oneLine(project), issue, priority, kind: implementerKind, worktree: lane, cloud: oneLine(cloud) },
      })
      authorAllocation = implAlloc
      author = implAlloc.handle
      authorFamily = implAlloc.family
      implChosen = implAlloc.chosen
      opened = await ask(author, {
        name: "mr-opened",
        schema: {
          sha: "string",
          mr: "number",
          ciGreen: "boolean",
          docsNeeded: "boolean",
          docsTouched: "boolean",
          securitySensitive: "boolean",
          trustBoundaryChanged: "boolean",
        },
        deadline: "20m",
        attempts: 2,
      })
    }
    let sha = opened.sha
    let mr = opened.mr
    let ciGreen = opened.ciGreen === true

    // 2. Documentation authoring by `tech_writer_helper` when a code/design ticket changed behavior/CLI/SDK/config (`docsNeeded`)
    let docsWriterChosen = null
    let docsTouched = opened.docsTouched === true || implementerKind === "tech_writer"
    if (opened.docsNeeded === true && implementerKind !== "tech_writer") {
      let twAlloc = await spawnDynamic("tech_writer_helper", "claude", modelPlan.docsWriter, "docs-writer", `docs-write-${issue}`, { turns: 3, wallClock: "2h" })
      twAlloc = await turnCandidate(twAlloc, async (handle) => await turn(handle, { name: "write-docs", deadline: "45m" }), { decision: "author-docs", outcome: "write", detail: { project: oneLine(project), issue, mr, sha: oneLine(sha) } })
      docsWriterChosen = twAlloc.chosen
      const docsUpd = await ask(twAlloc.handle, { name: "docs-updated", schema: { sha: "string", ciGreen: "boolean" }, deadline: "15m", attempts: 2 })
      sha = docsUpd.sha
      ciGreen = docsUpd.ciGreen === true
      docsTouched = true
    }

    // 3. Surgical CI repair (`reader` + `ci_fixer`) if pipeline failed
    const ciRes = await ensureCiGreen(project, cloud, issue, mr, sha, ciGreen, modelPlan, "r0")
    sha = ciRes.sha
    if (!ciRes.ok) {
      return laneRecord(issue, "ci-failed", {
        project,
        cloud,
        sha,
        mr,
        priority,
        implementerKind,
        authorFamily,
        modelsUsed: { implementer: implChosen, docsWriter: docsWriterChosen, reader: ciRes.readerModel, ciFixer: ciRes.ciModel },
        blockers: ["CI remained red after 2 surgical ci_fixer attempts"],
      })
    }

    // 4. Determine active review axes and enforce cross-family selection against actual `authorFamily`
    const needsDocsReview = initialDocs || docsTouched
    const needsSecReview = initialSec || opened.securitySensitive === true || opened.trustBoundaryChanged === true

    let axes = ["code"]
    if (needsDocsReview && needsSecReview) {
      axes = ["code", "docs", "sec"]
    } else if (needsDocsReview) {
      axes = ["code", "docs"]
    } else if (needsSecReview) {
      axes = ["code", "sec"]
    }

    async function allocateReviewers(reviewPass, previousCode = null, previousDocs = null, previousSec = null) {
      return await fanOut(axes, async (axis) => {
      if (axis === "code") {
        const plan = pickCrossFamilyPlan(modelPlan.codeReview, authorFamily, "code_reviewer_codex", "code_reviewer")
        const oppositeFam = authorFamily === "claude" ? "codex" : "claude"
        return await replanReviewer(previousCode, "code_reviewer", oppositeFam, plan, `rev-code-${reviewPass}`, `review-${issue}-code`, { turns: 6, wallClock: "1d" }, authorFamily)
      }
      if (axis === "docs") {
        const plan = pickCrossFamilyPlan(modelPlan.docsReview, authorFamily, "tech_writer_reviewer_codex", "tech_writer_reviewer")
        const oppositeFam = authorFamily === "claude" ? "codex" : "claude"
        return await replanReviewer(previousDocs, "tech_writer_reviewer", oppositeFam, plan, `rev-docs-${reviewPass}`, `review-${issue}-docs`, { turns: 6, wallClock: "1d" }, authorFamily)
      }
      const secMatrix =
        opened.trustBoundaryChanged === true && modelPlan.secReviewBoundary
          ? modelPlan.secReviewBoundary
          : modelPlan.secReview
      const plan = pickCrossFamilyPlan(secMatrix, authorFamily, "security_reviewer_codex", "security_reviewer")
      const oppositeFam = authorFamily === "claude" ? "codex" : "claude"
      return await replanReviewer(previousSec, "security_reviewer", oppositeFam, plan, `rev-sec-${reviewPass}`, `review-${issue}-sec`, { turns: 6, wallClock: "1d" }, authorFamily)
    }, { name: "reviewers", key: (axis) => axis })
    }
    let revAllocs = await allocateReviewers(1)

    let codeRev = revAllocs[0]
    const secondRev = axes.length >= 2 ? revAllocs[1] : null
    const thirdRev = axes.length >= 3 ? revAllocs[2] : null
    let docsRev = needsDocsReview ? secondRev : null
    let secRev = needsSecReview ? (needsDocsReview ? thirdRev : secondRev) : null

    let pass = 1
    let results = await fanOut(axes, (axis) => {
      const target = axis === "code" ? codeRev : (axis === "docs" ? docsRev : secRev)
      return gradeAxis(project, effReviewCloud, issue, target, axis, mr, sha, 1)
    }, { name: "review", key: (axis) => axis })

    codeRev = results[0].allocation
    if (needsDocsReview) { docsRev = results[1].allocation }
    if (needsSecReview) { secRev = results[needsDocsReview ? 2 : 1].allocation }
    let blockers = results[0].blockers
    if (axes.length >= 2) {
      blockers = concat(blockers, results[1].blockers)
    }
    if (axes.length >= 3) {
      blockers = concat(blockers, results[2].blockers)
    }
    let prevRoundBlockers = blockers
    let repeatedSameBlocker = false
    let topAlloc = null
    let topChosen = null
    let topCalls = 0
    let allowTopDebutFixBonus = false

    // 5. 3-Trigger Top Review Rule (`top_reviewer`, strict opposite family) runs INSIDE the review/fix cycle
    //    so any `top_reviewer` finding enters `address-findings` + regrade instead of orphaning the MR!
    if (blockers.length === 0 && (opened.trustBoundaryChanged === true || topRequested)) {
      const topPlan = pickCrossFamilyPlan(modelPlan.topReview, authorFamily, "top_reviewer_codex", "top_reviewer")
      const oppositeFam = authorFamily === "claude" ? "codex" : "claude"
      topAlloc = await spawnDynamic("top_reviewer", oppositeFam, topPlan, "top-reviewer", `top-${issue}`, { turns: 4, wallClock: "4h" })
      topChosen = topAlloc.chosen
      topCalls += 1
      const topNotice = {
        decision: "top-review",
        outcome: "grade",
        detail: { project: oneLine(project), issue, mr, sha: oneLine(sha), pass: 1, cloud: oneLine(effReviewCloud), "require-gitlab-approve": true },
      }
      topAlloc = await turnCandidate(topAlloc, async (handle) => await turn(handle, { name: "grade-top", deadline: "1h" }), topNotice)
      topChosen = topAlloc.chosen
      const topVerdict1 = await ask(topAlloc.handle, {
        name: "verdict-top",
        schema: { verdict: "string", sha: "string", blockers: "array" },
        deadline: "15m",
        attempts: 2,
      })
      blockers = concat(blockers, judge("top", topVerdict1, sha).blockers)
      if (blockers.length > 0 && prevRoundBlockers.length === 0) {
        prevRoundBlockers = blockers
      }
    }

    while (blockers.length > 0 && (pass < REVIEW_ROUNDS || allowTopDebutFixBonus)) {
      allowTopDebutFixBonus = false
      pass += 1
      if (author === null) {
        const lazyImpl = await spawnDynamic(baseImplPersona, "claude", modelPlan.implementer, "implementer-fix", `wt-fix-${issue}`, { turns: 8, wallClock: "1d" })
        authorAllocation = lazyImpl
        author = lazyImpl.handle
        implChosen = lazyImpl.chosen
      }
      const authorNotice = {
        decision: "review",
        outcome: "blocked",
        detail: { project: oneLine(project), issue, mr, sha: oneLine(sha), pass, first: oneLine(blockers[0]), count: blockers.length, cloud: oneLine(cloud) },
      }
      const previousAuthorFamily = authorFamily
      let revised = null
      if (pass === 2) {
        authorAllocation = await turnCandidate(authorAllocation, async (handle) => await turn(handle, { name: "address-findings", deadline: "2h" }), authorNotice)
        author = authorAllocation.handle
        authorFamily = authorAllocation.family
        implChosen = authorAllocation.chosen
        revised = await ask(author, { name: "mr-revised", schema: { sha: "string", mr: "number", ciGreen: "boolean" }, deadline: "20m", attempts: 2 })
      } else if (pass === 3) {
        authorAllocation = await turnCandidate(authorAllocation, async (handle) => await turn(handle, { name: "address-findings-2", deadline: "2h" }), authorNotice)
        author = authorAllocation.handle
        authorFamily = authorAllocation.family
        implChosen = authorAllocation.chosen
        revised = await ask(author, { name: "mr-revised-2", schema: { sha: "string", mr: "number", ciGreen: "boolean" }, deadline: "20m", attempts: 2 })
      } else {
        authorAllocation = await turnCandidate(authorAllocation, async (handle) => await turn(handle, { name: "address-findings-top", deadline: "2h" }), authorNotice)
        author = authorAllocation.handle
        authorFamily = authorAllocation.family
        implChosen = authorAllocation.chosen
        revised = await ask(author, { name: "mr-revised-top", schema: { sha: "string", mr: "number", ciGreen: "boolean" }, deadline: "20m", attempts: 2 })
      }
      sha = revised.sha
      mr = revised.mr
      const ciAfterFix = await ensureCiGreen(project, cloud, issue, mr, sha, revised.ciGreen === true, modelPlan, `r${pass}`)
      sha = ciAfterFix.sha
      if (!ciAfterFix.ok) {
        return laneRecord(issue, "ci-failed", { project, cloud, sha, mr, priority, implementerKind, authorFamily, rounds: pass, blockers: ["CI failed after review fix round"] })
      }
      if (previousAuthorFamily !== authorFamily) {
        revAllocs = await allocateReviewers(pass, codeRev, docsRev, secRev)
        codeRev = revAllocs[0]
        if (needsDocsReview) { docsRev = revAllocs[1] }
        if (needsSecReview) { secRev = revAllocs[needsDocsReview ? 2 : 1] }
        if (topAlloc) {
          const topPlan = pickCrossFamilyPlan(modelPlan.topReview, authorFamily, "top_reviewer_codex", "top_reviewer")
          topAlloc = await replanReviewer(topAlloc, "top_reviewer", authorFamily === "claude" ? "codex" : "claude", topPlan, "top-reviewer", `top-${issue}`, { turns: 4, wallClock: "4h" }, authorFamily)
          topChosen = topAlloc.chosen
        }
      }
      if (pass === 2) {
        results = await fanOut(axes, (axis) => {
          const target = axis === "code" ? codeRev : (axis === "docs" ? docsRev : secRev)
          return gradeAxis(project, effReviewCloud, issue, target, axis, mr, sha, pass)
        }, { name: "regrade", key: (axis) => axis })
      } else if (pass === 3) {
        results = await fanOut(axes, (axis) => {
          const target = axis === "code" ? codeRev : (axis === "docs" ? docsRev : secRev)
          return gradeAxis(project, effReviewCloud, issue, target, axis, mr, sha, pass)
        }, { name: "regrade-2", key: (axis) => axis })
      } else {
        results = await fanOut(axes, (axis) => {
          const target = axis === "code" ? codeRev : (axis === "docs" ? docsRev : secRev)
          return gradeAxis(project, effReviewCloud, issue, target, axis, mr, sha, pass)
        }, { name: "regrade-top-fix", key: (axis) => axis })
      }
      codeRev = results[0].allocation
    if (needsDocsReview) { docsRev = results[1].allocation }
    if (needsSecReview) { secRev = results[needsDocsReview ? 2 : 1].allocation }
    blockers = results[0].blockers
      if (axes.length >= 2) {
        blockers = concat(blockers, results[1].blockers)
      }
      if (axes.length >= 3) {
        blockers = concat(blockers, results[2].blockers)
      }
      if (blockers.length > 0 && hasRepeatedBlocker(prevRoundBlockers, blockers)) {
        repeatedSameBlocker = true
      }
      prevRoundBlockers = blockers

      const needsTopReview = opened.trustBoundaryChanged === true || topRequested || repeatedSameBlocker
      if (needsTopReview && (blockers.length === 0 || (repeatedSameBlocker && topCalls === 0))) {
        if (topAlloc === null) {
          const topPlan = pickCrossFamilyPlan(modelPlan.topReview, authorFamily, "top_reviewer_codex", "top_reviewer")
          const oppositeFam = authorFamily === "claude" ? "codex" : "claude"
          topAlloc = await spawnDynamic("top_reviewer", oppositeFam, topPlan, "top-reviewer", `top-${issue}`, { turns: 4, wallClock: "4h" })
          topChosen = topAlloc.chosen
        }
        topCalls += 1
        const topNotice = {
          decision: topCalls === 1 ? "top-review" : "top-regrade",
          outcome: "grade",
          detail: { project: oneLine(project), issue, mr, sha: oneLine(sha), pass, cloud: oneLine(effReviewCloud), "require-gitlab-approve": true },
        }
        let topVerdict = null
        if (topCalls === 1) {
          topAlloc = await turnCandidate(topAlloc, async (handle) => await turn(handle, { name: "grade-top", deadline: "1h" }), topNotice)
      topChosen = topAlloc.chosen
          topVerdict = await ask(topAlloc.handle, {
            name: "verdict-top",
            schema: { verdict: "string", sha: "string", blockers: "array" },
            deadline: "15m",
            attempts: 2,
          })
        } else if (topCalls === 2) {
          topAlloc = await turnCandidate(topAlloc, async (handle) => await turn(handle, { name: "regrade-top", deadline: "45m" }), topNotice)
      topChosen = topAlloc.chosen
          topVerdict = await ask(topAlloc.handle, {
            name: "reverdict-top",
            schema: { verdict: "string", sha: "string", blockers: "array" },
            deadline: "15m",
            attempts: 2,
          })
        } else {
          topAlloc = await turnCandidate(topAlloc, async (handle) => await turn(handle, { name: "regrade-top-2", deadline: "45m" }), topNotice)
      topChosen = topAlloc.chosen
          topVerdict = await ask(topAlloc.handle, {
            name: "reverdict-top-2",
            schema: { verdict: "string", sha: "string", blockers: "array" },
            deadline: "15m",
            attempts: 2,
          })
        }
        const topJudged = judge("top", topVerdict, sha)
        blockers = concat(blockers, topJudged.blockers)
        if (topCalls === 1 && topJudged.blockers.length > 0 && pass === REVIEW_ROUNDS) {
          // Guarantee 1 real fix attempt when top_reviewer debuts for the first time on pass === REVIEW_ROUNDS (M2):
          allowTopDebutFixBonus = true
        }
        if (blockers.length > 0) {
          prevRoundBlockers = blockers
        }
      }
    }

    if (blockers.length > 0) {
      if (author !== null) {
        await notify([author], { decision: "review", outcome: "capped", detail: { project: oneLine(project), issue, mr, sha: oneLine(sha), rounds: pass } })
      }
      return laneRecord(issue, "blocked", {
        project,
        cloud,
        sha,
        mr,
        priority,
        implementerKind,
        authorFamily,
        docsReviewed: needsDocsReview,
        securityReviewed: needsSecReview,
        topReviewed: topChosen !== null,
        crossFamilyVerified: codeRev.family !== authorFamily,
        rounds: pass,
        modelsUsed: {
          implementer: implChosen,
          docsWriter: docsWriterChosen,
          reader: ciRes.readerModel,
          ciFixer: ciRes.ciModel,
          codeReviewer: codeRev.chosen,
          docsReviewer: docsRev ? docsRev.chosen : null,
          secReviewer: secRev ? secRev.chosen : null,
          topReviewer: topChosen,
          qaGate: null,
        },
        blockers,
      })
    }

    // 6. Cross-family Quality Gate (`qa_gate`) + CODEOWNERS check + Native GitLab Auto-Merge Train
    const qaPlan = pickCrossFamilyPlan(modelPlan.qaGate, authorFamily, "qa_gate_codex", "qa_gate")
    const qaOppositeFam = authorFamily === "claude" ? "codex" : "claude"
    let qaAlloc = await spawnDynamic("qa_gate", qaOppositeFam, qaPlan, "qa", `qa-${issue}`, { turns: 8, wallClock: "3h" })
    qaAlloc = await turnCandidate(qaAlloc, async (handle) => await turn(handle, { name: "enqueue-merge-train", deadline: "45m" }), {
      decision: "merge-train",
      outcome: "enqueue",
      detail: {
        project: oneLine(project),
        issue,
        mr,
        sha: oneLine(sha),
        "author-family": authorFamily,
        "docs-reviewed": needsDocsReview,
        "security-reviewed": needsSecReview,
        cloud: oneLine(effReviewCloud),
      },
    })
    let qa = qaAlloc.handle
    let train = await ask(qa, {
      name: "train-enqueued",
      schema: { enqueued: "boolean", codeownersOk: "boolean", owners: "array" },
      deadline: "15m",
      attempts: 2,
    })

    // Segregated multi-persona CODEOWNERS resolution (A1): `qa_gate` NEVER impersonates other accounts.
    // When `codeownersOk === false`, `train.owners` lists pending eligible owner accounts in a single `ask`
    // (avoiding back-to-back unprompted `ask` timeouts) and spawns a distinct read-only reviewer session per owner.
    if (!train.codeownersOk) {
      const ownerAccounts = dedupOwnerAccounts(train && train.owners ? train.owners : [])
      if (ownerAccounts.length > 0) {
        const ownerVerdicts = await fanOut(ownerAccounts, async (ownerAcc) => {
          const accName = oneLine(ownerAcc)
          const domSpec = planDomainOwnerReviewer(accName, authorFamily, modelPlan)
          const domOpposite = authorFamily === "claude" ? "codex" : "claude"
          let domAlloc = await spawnDynamic(
            domSpec.basePersona,
            domOpposite,
            domSpec.plan,
            `dom-${accName}`,
            `dom-${issue}-${accName}`,
            { turns: 2, wallClock: "1h" },
          )
          domAlloc = await turnCandidate(domAlloc, async (handle) => await turn(handle, { name: "grade-domain", deadline: "30m" }), {
            decision: "codeowners-review",
            outcome: "grade",
            detail: {
              project: oneLine(project),
              issue,
              mr,
              sha: oneLine(sha),
              owner: accName,
              cloud: oneLine(effReviewCloud),
              "require-gitlab-approve": true,
            },
          })
          const domHandle = domAlloc.handle
          const domV = await ask(domHandle, {
            name: "verdict-domain",
            schema: { verdict: "string", sha: "string", blockers: "array" },
            deadline: "15m",
            attempts: 2,
          })
          return judge(accName, domV, sha)
        }, { name: "domain-owners", key: (ownerAcc) => oneLine(ownerAcc) })

        let domBlockers = []
        for (const ov of ownerVerdicts) {
          domBlockers = concat(domBlockers, ov.blockers)
        }
        if (domBlockers.length > 0) {
          return laneRecord(issue, "blocked", {
            project,
            cloud,
            sha,
            mr,
            priority,
            implementerKind,
            authorFamily,
            docsReviewed: needsDocsReview,
            securityReviewed: needsSecReview,
            topReviewed: topChosen !== null,
            crossFamilyVerified: codeRev.family !== authorFamily,
            rounds: pass,
            blockers: domBlockers,
          })
        }

        qaAlloc = await turnCandidate(qaAlloc, async (handle) => await turn(handle, { name: "enqueue-merge-train-after-owners", deadline: "30m" }), {
          decision: "merge-train-retry",
          outcome: "enqueue",
          detail: { project: oneLine(project), issue, mr, sha: oneLine(sha) },
        })
        qa = qaAlloc.handle
        train = await ask(qa, {
          name: "train-enqueued-after-owners",
          schema: { enqueued: "boolean", codeownersOk: "boolean" },
          deadline: "15m",
          attempts: 2,
        })
      }
    }
    const crossVerified = codeRev.family !== authorFamily && qaAlloc.family !== authorFamily
    const sameReason = crossVerified
      ? null
      : `same-provider review permitted due to low/exhausted alternate provider credits (author=${authorFamily}, code=${codeRev.family}, qa=${qaAlloc.family})`
    const used = {
      implementer: implChosen,
      docsWriter: docsWriterChosen,
      reader: ciRes.readerModel,
      ciFixer: ciRes.ciModel,
      codeReviewer: codeRev.chosen,
      docsReviewer: docsRev ? docsRev.chosen : null,
      secReviewer: secRev ? secRev.chosen : null,
      topReviewer: topChosen,
      qaGate: qaAlloc.chosen,
    }
    if (!train.codeownersOk) {
      return laneRecord(issue, "awaiting-codeowners", {
        project,
        cloud,
        sha,
        mr,
        priority,
        implementerKind,
        authorFamily,
        docsReviewed: needsDocsReview,
        securityReviewed: needsSecReview,
        topReviewed: topChosen !== null,
        crossFamilyVerified: crossVerified,
        sameProviderReason: sameReason,
        rounds: pass,
        modelsUsed: used,
        blockers: ["awaiting CODEOWNERS nominal approval (e.g. role:docs tech_writer or cross-team lead)"],
      })
    }
    if (!train.enqueued) {
      return laneRecord(issue, "merge-train-refused", {
        project,
        cloud,
        sha,
        mr,
        priority,
        implementerKind,
        authorFamily,
        docsReviewed: needsDocsReview,
        securityReviewed: needsSecReview,
        topReviewed: topChosen !== null,
        crossFamilyVerified: crossVerified,
        sameProviderReason: sameReason,
        rounds: pass,
        modelsUsed: used,
        blockers: ["qa_gate refused auto_merge enqueue"],
      })
    }
    return laneRecord(issue, "enqueued_merge_train", {
      project,
      cloud,
      sha,
      mr,
      priority,
      implementerKind,
      authorFamily,
      docsReviewed: needsDocsReview,
      securityReviewed: needsSecReview,
      topReviewed: topChosen !== null,
      crossFamilyVerified: crossVerified,
      sameProviderReason: sameReason,
      mergeTrainEnqueued: true,
      rounds: pass,
      modelsUsed: used,
    })
  } catch (e) {
    log(
      "lane-error",
      laneRecord(issue, "failed", {
        project,
        cloud,
        priority,
        implementerKind,
        securityReviewed: initialSec,
        blockers: [`${e.code ?? "error"} ${e.kind ?? ""}: ${oneLine(e.message ?? "")}`],
      })
    )
    throw e
  }
}

const picked = await checkpoint(
  "issue",
  "Which GitLab queue::ready issue should this lane resolve? Answer {\"project\": \"ns-platform2/ns-platform\", \"cloud\": \"local|fly-sprites|vercel-sandbox\", \"issue\": <iid>, \"priority\": \"normal|high|critical|low\", \"implementerKind\": \"dev|dev_data|design|research|tech_writer\", \"securitySensitive\": <boolean>, \"docsImpact\": <boolean>, \"topReviewRequested\": <boolean>, \"models\": {...}}.",
  { timeout: "1d" }
)
const project = typeof picked.value?.project === "string" && picked.value.project !== "" ? picked.value.project : "ns-platform2/ns-platform"
const cloud = typeof picked.value?.cloud === "string" && picked.value.cloud !== "" ? picked.value.cloud : "local"
const issue = picked.value?.issue
const priority = typeof picked.value?.priority === "string" ? picked.value.priority : "normal"
const implementerKind = typeof picked.value?.implementerKind === "string" ? picked.value.implementerKind : "dev"
const securitySensitive = picked.value?.securitySensitive === true
const docsImpact = picked.value?.docsImpact === true
const topReviewRequested = picked.value?.topReviewRequested === true
const models = picked.value?.models
const existingMr = picked.value?.existingMr
const reviewCloud = typeof picked.value?.reviewCloud === "string" && picked.value.reviewCloud !== "" ? picked.value.reviewCloud : cloud
assert(typeof issue === "number" && issue > 0, "answer the issue checkpoint with {\"issue\": <positive number>}")
log("lane", await resolveGitlabLane(project, cloud, issue, priority, implementerKind, securitySensitive, docsImpact, topReviewRequested, models, existingMr, reviewCloud))
