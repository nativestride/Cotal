// Resolve one GitLab queue::ready issue as a durable Cotal workflow lane:
// 1. `dev` implements with TDD in an isolated worktree and opens a Draft MR (`sha`, `mr`).
// 2. Two independent cross-family reviewers (`code_reviewer` + `security_reviewer`) grade that exact `sha` in parallel.
// 3. Up to 2 automatic fix rounds address any blocking findings and regrade at the new `sha`.
// 4. `qa_gate` promotes Draft -> Ready and delegates final queue + squash merge to GitLab's native Merge Train (`auto_merge`).

const REVIEW_ROUNDS = 2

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

function laneRecord(issue, outcome, fields) {
  return merge({ issue, outcome, sha: null, mr: null, mergeTrainEnqueued: false, rounds: 0, blockers: [] }, fields)
}

function judge(key, verdict, sha) {
  if (verdict.sha !== sha) {
    return { key, approved: false, blockers: [`${key}: verdict names ${verdict.sha}, expected ${sha}`] }
  }
  if (verdict.verdict !== "APPROVE") {
    const named = verdict.blockers.length === 0 ? ["blocked without a named finding"] : verdict.blockers
    return { key, approved: false, blockers: map(named, (b) => `${key}: ${b}`) }
  }
  return { key, approved: true, blockers: [] }
}

async function grade(issue, reviewer, key, mr, sha, pass) {
  await notify([reviewer], {
    decision: pass === 1 ? "review" : "regrade",
    outcome: "grade",
    detail: { issue, mr, sha: oneLine(sha), pass },
  })
  const schema = { verdict: "string", sha: "string", blockers: "array" }
  let verdict = null
  if (key === "code" && pass === 1) {
    await turn(reviewer, { name: "grade-code", deadline: "1h" })
    verdict = await ask(reviewer, { name: "verdict-code", schema, deadline: "15m", attempts: 2 })
  } else if (key === "sec" && pass === 1) {
    await turn(reviewer, { name: "grade-sec", deadline: "1h" })
    verdict = await ask(reviewer, { name: "verdict-sec", schema, deadline: "15m", attempts: 2 })
  } else if (key === "code") {
    await turn(reviewer, { name: "regrade-code", deadline: "45m" })
    verdict = await ask(reviewer, { name: "reverdict-code", schema, deadline: "15m", attempts: 2 })
  } else {
    await turn(reviewer, { name: "regrade-sec", deadline: "45m" })
    verdict = await ask(reviewer, { name: "reverdict-sec", schema, deadline: "15m", attempts: 2 })
  }
  return judge(key, verdict, sha)
}

async function resolveGitlabLane(issue) {
  const lane = `wt-${issue}`
  try {
    const dev = await spawn("dev", { name: "dev", worktree: lane, permits: { turns: 6, wallClock: "1d" } })
    await notify([dev], { decision: "assign", outcome: "implement", detail: { issue, worktree: lane } })
    await turn(dev, { name: "implement", deadline: "3h" })
    const opened = await ask(dev, { name: "mr-opened", schema: { sha: "string", mr: "number" }, deadline: "20m", attempts: 2 })
    let sha = opened.sha
    let mr = opened.mr

    const seats = await fanOut(["code", "sec"], async (key) => {
      const role = key === "code" ? "code_reviewer" : "security_reviewer"
      return await spawn(role, { name: "reviewer", worktree: `review-${issue}-${key}`, permits: { turns: 4, wallClock: "1d" } })
    }, { name: "reviewers", key: (key) => key })
    const reviewers = { code: seats[0], sec: seats[1] }

    let pass = 1
    let results = await fanOut(["code", "sec"], (key) => grade(issue, reviewers[key], key, mr, sha, 1), { name: "review", key: (key) => key })
    let blockers = concat(results[0].blockers, results[1].blockers)
    while (blockers.length > 0 && pass < REVIEW_ROUNDS) {
      pass += 1
      await notify([dev], { decision: "review", outcome: "blocked", detail: { issue, mr, sha: oneLine(sha), first: oneLine(blockers[0]), count: blockers.length } })
      await turn(dev, { name: "address-findings", deadline: "2h" })
      const revised = await ask(dev, { name: "mr-revised", schema: { sha: "string", mr: "number" }, deadline: "20m", attempts: 2 })
      sha = revised.sha
      mr = revised.mr
      results = await fanOut(["code", "sec"], (key) => grade(issue, reviewers[key], key, mr, sha, pass), { name: "regrade", key: (key) => key })
      blockers = concat(results[0].blockers, results[1].blockers)
    }
    if (blockers.length > 0) {
      await notify([dev], { decision: "review", outcome: "capped", detail: { issue, mr, sha: oneLine(sha), rounds: pass } })
      return laneRecord(issue, "blocked", { sha, mr, rounds: pass, blockers })
    }

    const qa = await spawn("qa_gate", { name: "qa", worktree: `qa-${issue}`, permits: { turns: 2, wallClock: "2h" } })
    await notify([qa], { decision: "merge-train", outcome: "enqueue", detail: { issue, mr, sha: oneLine(sha) } })
    await turn(qa, { name: "enqueue-merge-train", deadline: "45m" })
    const train = await ask(qa, { name: "train-enqueued", schema: { enqueued: "boolean" }, deadline: "15m", attempts: 2 })
    if (!train.enqueued) {
      return laneRecord(issue, "merge-train-refused", { sha, mr, rounds: pass, blockers: ["qa_gate refused auto_merge enqueue"] })
    }
    return laneRecord(issue, "enqueued_merge_train", { sha, mr, mergeTrainEnqueued: true, rounds: pass })
  } catch (e) {
    return laneRecord(issue, "failed", { blockers: [`${e.code ?? "error"} ${e.kind ?? ""}: ${oneLine(e.message ?? "")}`] })
  }
}

const picked = await checkpoint("issue", "Which GitLab queue::ready issue IID should this lane resolve? Answer {\"issue\": <iid>}.", { timeout: "1d" })
const issue = picked.value?.issue
assert(typeof issue === "number" && issue > 0, "answer the issue checkpoint with {\"issue\": <positive number>}")
log("lane", await resolveGitlabLane(issue))
