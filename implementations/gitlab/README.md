# @cotal-ai/gitlab

Native GitLab integration for Cotal: verifies signed GitLab webhooks (`X-Gitlab-Token`), maps
Issue, Merge Request, Pipeline, and Note events onto Cotal workflow triggers, drives GitLab's
native Blocking Discussions and Merge Train Auto-Merge APIs (`merge_when_pipeline_succeeds`), and
adds the `cotal gitlab` operator command.

**Tier:** `implementations/`. Peer-depends [`@cotal-ai/core`](../../packages/core) and
[`@cotal-ai/workspace`](../../packages/workspace); self-registers on import without modifying core.

### Model recovery

The issue workflow tries up to three distinct eligible candidates per role. CI repair and documentation writing use low effort. A replacement keeps the role's original elapsed-time budget and spent turn count, including when a changed author family causes an independent reviewer to be selected again. Same-family reviews remain available and record why another family could not be used.

A runtime refusal with `detail.execution: "not-started"` permits recovery. A timeout, lost acceptance, generic `L4002`, or worktree ownership conflict propagates without repeating the action. An alive or unknown prior worktree holder therefore requires reconciliation before an implementation replacement can proceed. Review replacements use a separate run-owned worktree claim and the runtime's existing seat cleanup.

QA has three hours from its initial allocation, including owner review waits. The initial gate, concurrent owner review, and repeated gate reserve 150 minutes; elapsed overhead consumes the remainder. Exhausting either the time or turn budget stops recovery.

When a connector supplies a model catalogue, an explicit model must be listed even if no effort variant is requested. Connectors without catalogues retain legacy bare-model launches; their model mapping remains unvalidated.
