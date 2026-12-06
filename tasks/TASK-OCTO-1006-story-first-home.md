# TASK-OCTO-1006 — Story First Home

<!-- continuity:task {"acceptance":["replace this with observable, task-specific acceptance checks"],"depends_on":[],"goal":"The signed-out home leads with Octo's story in obvious.com's look: hero, feature cards, projects built on Octo, events and sign-in","id":"OCTO-1006","issue_url":"https://github.com/pukujan-lab-2/octo-database/issues/102","next_action":"define scope and observable acceptance checks, then begin bounded work","owner":"Pukujan","priority":"P2","protocol_version":"0.1.0-draft","schema":"project-continuity.task.v1","status":"active","why":"The home led with API calls and infrastructure terms, so a newcomer could not tell in a minute what Octo gives a project"} -->

- Status: active
- Owner: Pukujan
- Priority: P2
- Depends on: none

## Goal

The signed-out home leads with Octo's story in obvious.com's look: hero, feature cards, projects built on Octo, events and sign-in

## Why

The home led with API calls and infrastructure terms, so a newcomer could not tell in a minute what Octo gives a project

## Allowed files

- define bounded paths before implementation.

## Human outcome

Describe what becomes easier, safer, clearer, or possible when this task is complete.

## Scope and boundaries

- In scope:
- Out of scope:
- Dependencies/uncertainty:

## Acceptance criteria

- [ ] state observable, task-specific outcomes.

## Evidence and sources

Link repository state at a revision and cite external factual claims directly. Record commands and results for claims that need verification.

## Reproduction details (only when needed)

Starting revision, material inputs/configuration, runtime, exact command or prompt, observed result, and limitations.

## Related records

- Required leaf owning issue, parent ancestry and dependencies (or explicitly none):
- Primary writer / branch / source issue revision / as-of status:
- Related PR/CI evidence and push receipt (request ID / SHA):

## Checkpoint log

No checkpoints yet.

### 2026-11-29 22:28:59 UTC — agent:claude-code/c239798d-9507-4860-a263-4d3b61da6496

<!-- continuity:checkpoint {"agent":"agent:claude-code/c239798d-9507-4860-a263-4d3b61da6496","blocked":[],"changed":["none"],"completed":["Home copy (content.ts) and the ten photos it uses are committed and pushed in 125144a"],"decisions":["Feature cards name what each part is built on instead of an unverified ship date; Maybe Home and Precedent are not claimed to run on Octo"],"evidence":["git log 125144a on feat/102-story-home"],"evidence_class":"observed","next_action":"Review the Haiku agent's home build against the brand sheet, run the checks and screenshots, then open the PR with Refs #102","protocol_version":"0.1.0-draft","schema":"project-continuity.checkpoint.v1","task_id":"OCTO-1006","timestamp":"2026-11-29T22:28:59Z"} -->
<!-- continuity:checkpoint-operation {"payload_sha256":"cccd7c56e1016cd4acb9c70e8bd79bf55f220710a21b1fb3998fda3e6b4b516d","request_id":"0da9c7293a5e4ad3a0e6a6cebe741063","schema":"project-continuity.checkpoint-operation.v1","task_id":"OCTO-1006"} -->

Completed:
- Home copy (content.ts) and the ten photos it uses are committed and pushed in 125144a

Evidence:
- git log 125144a on feat/102-story-home

Decisions:
- Feature cards name what each part is built on instead of an unverified ship date; Maybe Home and Precedent are not claimed to run on Octo

Changed:
- none

Blocked/uncertain:
- none

Next:
- Review the Haiku agent's home build against the brand sheet, run the checks and screenshots, then open the PR with Refs #102

### 2026-11-29 22:36:09 UTC — agent:claude-code/c239798d-9507-4860-a263-4d3b61da6496

<!-- continuity:checkpoint {"agent":"agent:claude-code/c239798d-9507-4860-a263-4d3b61da6496","blocked":[],"changed":["none"],"completed":["New signed-out home built, reviewed and pushed in 7b7f5de; PR #108 open with auto-merge armed; receipt posted on #102"],"decisions":["Refs #102, not Closes: feature pages, films and the cost section remain"],"evidence":["frontend typecheck, lint (0 errors), build, lint:imports, 892 unit tests pass; screenshots at 390 and 1440 px show no sideways scroll"],"evidence_class":"observed","next_action":"After #108 merges, build the onboarding deck and move the app to /app with an Open app button, in a new PR on #102","protocol_version":"0.1.0-draft","schema":"project-continuity.checkpoint.v1","task_id":"OCTO-1006","timestamp":"2026-11-29T22:36:09Z"} -->
<!-- continuity:checkpoint-operation {"payload_sha256":"a75390e42c099fb662acec985ec5857bff546e4ac03a288764131285591822dc","request_id":"cd05cde3b42a451abc6d31460114d9e7","schema":"project-continuity.checkpoint-operation.v1","task_id":"OCTO-1006"} -->

Completed:
- New signed-out home built, reviewed and pushed in 7b7f5de; PR #108 open with auto-merge armed; receipt posted on #102

Evidence:
- frontend typecheck, lint (0 errors), build, lint:imports, 892 unit tests pass; screenshots at 390 and 1440 px show no sideways scroll

Decisions:
- Refs #102, not Closes: feature pages, films and the cost section remain

Changed:
- none

Blocked/uncertain:
- none

Next:
- After #108 merges, build the onboarding deck and move the app to /app with an Open app button, in a new PR on #102

### 2026-11-30 06:29:18 UTC — agent:claude-code/bf9c4415-3445-423c-a23e-a9c2ae721a3a

<!-- continuity:checkpoint {"agent":"agent:claude-code/bf9c4415-3445-423c-a23e-a9c2ae721a3a","blocked":[],"changed":["none"],"completed":["The Octo app now lives at /app; / stays the story home with Open app buttons; sign-in redirects land on /app; e2e opens /app"],"decisions":["Owner settled routes on 2026-11-30: Octo's marketing home moves to the command center at /, app at /app; Owlswift and Design Bakery pages live in their own repos"],"evidence":["typecheck, frontend lint (0 errors), lint:imports clean, 905 unit tests pass, build passes; checked / and /app in the browser and the /#token handoff to /app"],"next_action":"After this PR merges and the command center serves Octo's home at /, remove the home from octo-database so / sends self-hosters to /app","protocol_version":"0.1.0-draft","schema":"project-continuity.checkpoint.v1","task_id":"OCTO-1006","timestamp":"2026-11-30T06:29:18Z"} -->
<!-- continuity:checkpoint-operation {"payload_sha256":"78cfa505eca7ef444296c852e556409477459a6441e495fa098cbc5c4fb0712a","request_id":"2ef1ae812c184b3193b3b4a28611a426","schema":"project-continuity.checkpoint-operation.v1","task_id":"OCTO-1006"} -->

Completed:
- The Octo app now lives at /app; / stays the story home with Open app buttons; sign-in redirects land on /app; e2e opens /app

Evidence:
- typecheck, frontend lint (0 errors), lint:imports clean, 905 unit tests pass, build passes; checked / and /app in the browser and the /#token handoff to /app

Decisions:
- Owner settled routes on 2026-11-30: Octo's marketing home moves to the command center at /, app at /app; Owlswift and Design Bakery pages live in their own repos

Changed:
- none

Blocked/uncertain:
- none

Next:
- After this PR merges and the command center serves Octo's home at /, remove the home from octo-database so / sends self-hosters to /app

### 2026-11-30 11:11:30 UTC — agent:claude-code/bf9c4415-3445-423c-a23e-a9c2ae721a3a

<!-- continuity:checkpoint {"agent":"agent:claude-code/bf9c4415-3445-423c-a23e-a9c2ae721a3a","blocked":[],"changed":["none"],"completed":["work completed"],"decisions":["no new decisions"],"evidence":["no external evidence recorded"],"next_action":"After this PR merges and is promoted to production, a self-hoster's / opens /app. Octo's feature pages and motion are the command center's work.","protocol_version":"0.1.0-draft","schema":"project-continuity.checkpoint.v1","task_id":"OCTO-1006","timestamp":"2026-11-30T11:11:30Z"} -->
<!-- continuity:checkpoint-operation {"payload_sha256":"6bef89803e89f2abce9e144dd89a558d86c4db868275c74260773459deaa4503","request_id":"0953d0778a60499a8d7d3de119edce86","schema":"project-continuity.checkpoint-operation.v1","task_id":"OCTO-1006"} -->

Completed:
- work completed

Evidence:
- no external evidence recorded

Decisions:
- no new decisions

Changed:
- none

Blocked/uncertain:
- none

Next:
- After this PR merges and is promoted to production, a self-hoster's / opens /app. Octo's feature pages and motion are the command center's work.

## Handoff

Read PROJECT → CURRENT → this task → minimum relevant spec. Checkpoint before stopping.
