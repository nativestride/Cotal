# Snapshot dispatch evaluation

> Reference · Workflow policy

The workflow policy module accepts normalized tasks with `{namespace, taskId}` identity, explicit `ready`, `humanRequired`, `blocked`, `active`, priority rank, acceptance and zones. It imports no GitLab or machine-local tools. GitLab adapters translate project IDs and issue IIDs into canonical namespace/task strings, derive readiness and human requirements from labels, and extract zones/acceptance from descriptions. Other adapters can use their own task sources.

`examples/native-stride-factory/dispatch-policy.json` preserves the factory's sequential SQL migration strategy, one-hour cooldown and priority/transitive-unblocking/task ordering. Collision strategy can instead be `none` or `exclusive-paths`. SQL directory names and suffixes are configurable. Squash choices have a default and namespace overrides and are resolved without applying mutations. The v1 parser rejects unsupported versions, algorithms and unknown policy fields.

`evaluateFrontier(snapshot, policy)` takes an explicit clock and a complete normalized snapshot. `openBlockers` contains confirmed open prerequisites, including references outside the snapshot. Cycles receive an explicit reason and remain blocked. Adapters must remove closed dependencies and fail collection when issue/dependency data is incomplete.

For integrations with merge requests, `mrPaths` absent means no linked MR, `[]` means a confirmed empty diff, and `null` means a failed/unknown diff. Known MR diffs override broad task zones. Unknown diffs block new starts in that namespace. Unlinked MRs are supplied separately. Adapters select relevant open diffs against their configured admission branch. Code, UI and documentation do not collide under the SQL strategy; configured migration roots serialize. Distinct namespaces do not collide by path alone.

Results include a canonical policy SHA-256, reasons for every task, ordered eligible frontier and a non-colliding batch. Ordering is priority, descending transitive dependents, numeric-aware task ID and namespace for ties. There is no fixed capacity limit. This snapshot recommendation is not an atomic reservation: callers refresh admission predicates and acquire authoritative locks before starts. It does not launch tasks, enforce physical capacity or change merge settings.
