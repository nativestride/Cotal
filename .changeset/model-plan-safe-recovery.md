---
"@cotal-ai/gitlab": patch
"@cotal-ai/runtime": patch
"@cotal-ai/manager": patch
"@cotal-ai/core": patch
---

GitLab workflows recover from proven pre-execution failures without resetting their model budgets.

Execute up to three distinct eligible candidates, keep CI and documentation writing at low effort, and include owner review waits in the QA budget. Runtime refusals identify when execution has not started; ambiguous failures never authorize replacement. Independent review instances prefer another model family and record same-family fallbacks.

Connectors with model catalogues validate explicit model choices even without a variant. Connectors without catalogues retain legacy bare-model launches; those choices remain unvalidated.
