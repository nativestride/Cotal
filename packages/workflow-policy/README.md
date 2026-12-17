# Workflow policy

`@cotal-ai/workflow-policy` validates a versioned workflow, resolves eligible execution profiles, and compiles JSON into the existing cotal-lang runtime. It does not launch providers or create another executor. `compileWorkflow(input).source` is the input to the normal runtime; `resolveWorkflowPolicy(input)` produces the selection preview.

Start a configured workflow on the mesh's manager through the installed Cotal CLI:

```sh
cotal run start --workflow workflow.json
```

The JSON file contains the policy, connector catalogues and availability observations described below. The command compiles it into cotal-lang and starts the existing run host. Use either `--workflow` or a source file. Resume uses the recorded source and profile selections. See [CLI workflow runs](../../docs/cli-runs.mdx#start-from-a-workflow-configuration) for the command contract.

An input contains `policy`, `catalogs` keyed by connector, and `availability` keyed by profile. Policies have `schemaVersion: 1`, an `id`, `floorPct`, profiles, and tasks. A profile identifies a connector, model, optional variant, family and required capabilities. A connector identifies a harness integration, never a separate adapter per model. The same model can occur in several profiles using different connectors. A task declares dependencies, ordered profile IDs, reserve percentage, required capabilities and turn/wall-clock/deadline budgets. `preferDifferentFamilyFrom` names a direct dependency.

Missing quota, missing catalogue, an unlisted model or variant, and unsupported capabilities make a profile ineligible. Invalid configuration throws; no implicit default is substituted. Catalogue and quota inputs are supplied observations, not live verification by this pure package. Callers must acquire current trustworthy observations before compiling. Profile capabilities must also appear in connector catalogue evidence. Profile configuration cannot grant capabilities. Unknown profile fields, including credentials, account and harness aliases, are rejected.

Resolution uses policy rank and reserve thresholds. A different family is preferred; a healthy profile from the author's family remains eligible. At most three distinct profiles are attempted, and recovery requires an explicit `execution: "not-started"` error. An ambiguous timeout never permits replay. A completed turn is never retried because its output query failed. All attempts share the task's original wall-clock window. Output queries consume the spawned agent's permits too; the schema requires at least two turns for a turn plus its output query.

Version 1 executes tasks serially (`concurrency: 1`). Tasks follow topological dependency order. Each completed task records its actual profile and family, so a reviewer preference follows an author's effective fallback. Dependency results reach the next task as JSON data appended to its inline prompt. The total resulting prompt is bounded to 65,536 characters; excess input fails before spawn without truncation. The output query requests a `summary` string. Existing bounded `notify` facts carry completion metadata only; they never carry output prose.

The returned policy carries a canonical SHA-256 and a complete immutable snapshot; formatting and object-key order do not change its hash. The compiled source embeds that snapshot and the eligible observation-derived profiles for replay. Costs remain explicitly unknown: version 1 applies configured rank, not an automatically learned economic optimum. Future measurements must distinguish connector, model, variant and configuration version.

Dispatch is a separate pure policy API. Sandbox selection belongs to the existing external sandbox router. The runtime's existing placement and credential preflight remain authoritative. An optional profile `managerPlacement: { endpoint, instanceId }` targets an already registered manager. Both fields are required; the compiler emits literal placement objects so hosted authorization preflight can inspect every possible target before credential minting. Without it, the runtime default applies. The compiler does not provision a sandbox or automatically apply the placement selector.

Run local checks with `node --import tsx smoke/policy.smoke.ts` and `node --import tsx smoke/dispatch-policy.smoke.ts`.

Seat names contain the runtime run ID, task index and attempt, so independent runs and fallback attempts do not reuse a seat identity. The existing run driver releases owned seats on completion and failure, using its journalled ownership and idempotent release machinery. The compiler does not introduce a second cleanup mechanism.

This package does not provision, renew, cancel or delete compute resources, and it does not persist run-to-resource leases. That lifecycle belongs to the existing sandbox router; releasing runtime seats is a separate operation.
