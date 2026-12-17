---
"@cotal-ai/connector-opencode": patch
---

OpenCode plugin-readiness tests preserve the model pinned to each test session.

The fake session-creation response returns the model received in the request, matching the connector's existing session contract. Missing models and unsettled plugins remain refusals.
