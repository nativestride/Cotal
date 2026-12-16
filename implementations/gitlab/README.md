# @cotal-ai/gitlab

Native GitLab integration for Cotal: verifies signed GitLab webhooks (`X-Gitlab-Token`), maps
Issue, Merge Request, Pipeline, and Note events onto Cotal workflow triggers, drives GitLab's
native Blocking Discussions and Merge Train Auto-Merge APIs (`merge_when_pipeline_succeeds`), and
adds the `cotal gitlab` operator command.

**Tier:** `implementations/`. Peer-depends [`@cotal-ai/core`](../../packages/core) and
[`@cotal-ai/workspace`](../../packages/workspace); self-registers on import without modifying core.
