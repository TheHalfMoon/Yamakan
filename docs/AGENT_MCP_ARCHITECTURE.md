# Agent-native command platform

> **Status, 2026-11-23, main 16d2175:** a proposal; the MCP server, scoped agent tokens and the TypeScript SDK now exist, and no Python SDK does. Kept as written for history. Current state: [current-state index](CURRENT_STATE_INDEX.md).

Final proposal: [master plan](IMPLEMENTATION_PLAN.md) and [operational contracts](OPERATIONAL_CONTRACTS.md) own current scope and exact protocols. Earlier evidence remains bounded; no final implementation or founder approval is implied.

All transports use one typed command service: UI, REST, CLI, MCP and TypeScript/Python SDKs share schema validation, scopes, revision checks, audit, consent and quotas. Core production does not require browser clicks. The legacy whole-project tool surface proves a path; granular scopes/full MCP are proposed work.

| Family     | Tools                                              | Scope                                        |
| ---------- | -------------------------------------------------- | -------------------------------------------- |
| Projects   | create/open/list/history/restore/archive           | project read/write and explicit recovery     |
| Assets     | import/search/version/probe                        | asset access/import within workspace         |
| Director   | script/character/scene/shot/storyboard             | project write plus likeness grants           |
| Generation | capabilities/quote/submit/status/cancel/reconcile  | local or provider-specific network execution |
| Timeline   | add/trim/split/move/keyframe/effect/audio/subtitle | revision-bound project write                 |
| Render     | preview/export/inspect                             | resource-bounded render execution            |
| Workflows  | validate/start/pause/resume/cancel                 | approved node types and job budget           |

Mutations require requestId/expectedRevision. Structured errors: VALIDATION, REVISION_CONFLICT, CAPABILITY_UNAVAILABLE, CONSENT_REQUIRED, BUDGET_EXCEEDED, PROVIDER_RATE_LIMIT, AMBIGUOUS_SUBMISSION, MEDIA_INVALID, CANCEL_UNSUPPORTED, RECOVERY_REQUIRED. Include safe retry/reconciliation hints; no secrets. Return artifact IDs/hash receipts, not unrestricted filesystem authority.

Desktop MCP stdio binds an explicit workspace grant. Remote MCP needs independently qualified auth/tenant isolation. Resources expose schemas/evidence/project summaries under media-read grants. Progress reflects actual units/state and unknown estimates. Model/tool content cannot grant scopes.

REST OpenAPI/CLI stable JSON and generated/thin TS/Python clients use identical schema versions. Python SDK remains optional. Resume from durable stages/jobs, not chat history. The canonical-encoding source's session/policy and the review-lineage source's lineage are bounded candidates (sources by name: SOURCE_IMPORT_MATRIX.md); Kodac's inspected auth helper is rejected as an authority boundary.

Acceptance: an external agent creates an editable multi-scene film, imports media, adds titles/audio, renders, restarts/reopens, inspects/cancels through typed tools, with no browser clicks and the same canonical project as UI.

## Final registry and proposal refinement

Replay checks the scoped request digest before revision conflict. Atomic batches reduce all operations and commit one revision; donor BatchCommand is not transactional. Approval binds baseRevision, operation-list hash, assets, scope and expiry. Clients cannot choose principalId or gain paths/shell privileges. Use committed outbox cursors for progress/resume. UI/REST/CLI/MCP and a thin TS SDK are MVP; broader SDKs, browser WebMCP and remote multi-user auth are later. See operational contracts and the exact UI/tool fixture acceptance.

## What an agent is shown, and cancelling (MPR-501)

This section describes the code as it is, unlike the proposal above.

**The list.** `GET /api/v1/tools` and MCP `tools/list` give a caller the commands it may call, by the one rule that `authorize` uses (`mayCall` in `core/command/registry.ts`): the command's scope is held, and a human-only command is called from the browser session. REST's answer also has `withheld`, the name of each other command with why: `browser-only` or `scope`. Over MCP a withheld tool is not listed; calling it is answered by the service's own `SCOPE_DENIED`, and a name that no command has is `-32602`. `yamakan_document_save` is listed with `yamakan.document.commit`. The list is presentation: the gate is `authorize`. A command can refuse for another reason once called: `yamakan.scene.migrate` refuses every agent, and a token that holds `project:write` is still shown it.

**The marks.** Each catalog entry says `mutation`, `humanOnly`, `destructive` and `requestId` (`replayed`, `refused` or `none`). Over MCP, `readOnlyHint` is true for a read; a change also has `destructiveHint`, true where it removes, stops or overwrites something nothing here keeps a way back to. A change made as a revision is not that. `idempotentHint` and `openWorldHint` are not given, since nothing here holds the fact.

**Cancelling.** `notifications/cancelled` names a request in progress by its id. It then gets no answer, whatever happens to it. An unknown or answered id, `initialize` and a malformed notification are ignored.

| The request                                                                                                                                                    | What happens                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Not sent to the service yet: the list still loading, the service still proving itself, or a save's content staged and not committed                            | It is never sent                                                                                                                                                                       |
| A read (a tool list too)                                                                                                                                       | Its HTTP request is aborted                                                                                                                                                            |
| A start: `yamakan.export.video`, `yamakan.cinema.render`, `yamakan.cinema.track`, `yamakan.director.renderShot`, `yamakan.export.batch`, `yamakan.proxy.build` | It finishes, then its own cancel (`yamakan.job.cancel`, `yamakan.export.batchCancel` or `yamakan.proxy.cancel`) is called once, if the token was shown it, and one line goes to stderr |
| Any other change                                                                                                                                               | It finishes                                                                                                                                                                            |

What may be called and what is a change are as the last list said them; a token file that changes is read for each call, and the list when it is next asked for. A staged content that is not committed changes no project and expires.

What a start answers with is what its cancel stops. A start that returns work already under way (the same export key, or a proxy that someone else asked for) therefore stops that work. While 16 requests are in progress the server does not read stdin, so a cancellation then waits as any message does.

## Proposed edits and propose-only agents (MPR-303)

An agent can prepare timeline edits that change nothing until someone else applies them. `yamakan.proposal.create` (`project:write`) files 1 to 640 operations, checked against the head as `yamakan.project.applyBatch` would check them, as one immutable document of kind `editProposal`. The proposal is bound by hash to its operations, the revision and timeline it was checked against, its author (the filing principal, set by the service) and its expiry (1 to 720 hours, a week by default). A project holds at most four pending proposals.

`yamakan.proposal.list` and `yamakan.proposal.read` (`project:read`) say who filed each one (its principal id, and for an agent the label a person gave its token, never the token), its note, when it was filed and expires, whether it is still for the timeline as it is now, and what it would do, in ids and numbers only. The page's Proposed edits section shows the same in names a person reads: the shot each change touches, or its track and time.

`yamakan.proposal.apply` applies a pending proposal as one revision and one undo step of the person or principal who applies it: only the stored proposal of that hash, before it expires, to the timeline it was filed for, and never by the agent that filed it. `yamakan.proposal.discard` removes one; an agent may discard only its own. Filing and discarding keep the undo history; undoing an edit keeps a proposal filed after it pending, and undoing an apply does not bring the proposal back.

A person can make an agent token that may only propose: `yamakan.agent.create` takes `mode: "proposeOnly"` (the page's token form has the choice). Such a token is refused every command that changes anything, except filing and discarding its own proposals, and every command that starts or stops work (the `render:execute` scope), with "This agent may only propose changes."; the same holds for the write routes that are not commands (media, document, bitmap and model uploads). Its tool list withholds what it is refused, with the reason `propose-only`. Every token made before modes existed was given the mode `direct` by the workspace's schema step 21 and acts as it always did; a token with no mode after that is refused. A mode this version does not know fails closed: the column refuses it where its check exists, and a token whose stored mode is anything else (a restored or hand-made table) is refused outright, listed as invalid so a person can revoke it; a principal carrying such a mode is refused every command and offered none (reason `invalid-mode`).

A direct agent with `project:write` can still edit the timeline without review: proposals add a way to ask, not a gate on `yamakan.project.applyBatch`.

## The stage contract, prompts and resources (MPR-304)

An agent can learn from Yamakan itself, without calling a change, what the production stages are, which commands serve each, what the limits are, what this service can run and where a project stands.

**The contract.** `yamakan.director.contract` (`project:read`, a read) answers a built-in pipeline's stage contract: its stages in order, what each needs and makes, where a person approves, the production stages' notes (what Yamakan checks, what is supplied, which commands), the limits read from the constants themselves (`STORY_LIMITS`, the 64-operation batch, `DOCUMENT_LIMITS`, `OTIO_LIMITS`, `ENGINE_V2_LIMITS`, and `EDIT_PROPOSAL_LIMITS` where the proposal commands exist), and at most twelve fixed rules. It is built from the registered manifest and reads no project, so it changes only when the code does.

**MCP.** `initialize` advertises `prompts` and `resources` (no subscriptions, no list changes) beside `tools`. From protocol 2025-03-26 on it also sends a fixed `instructions` text of under 2 KiB; the 2024-11-05 lifecycle page shows no such field, so a client that negotiates it is sent none. The new methods are `prompts/list`, `prompts/get`, `resources/list`, `resources/templates/list` and `resources/read`; `resources/subscribe` stays "Method not found.". The new prompts, resources and templates send only fields every supported version defines: no `title`, `size` or `annotations` (tools and `serverInfo` keep the `title` they had).

| Resource                                 | Read through                                    | Marked         |
| ---------------------------------------- | ----------------------------------------------- | -------------- |
| `yamakan://contract/production`          | `yamakan.director.contract`                     | `product`      |
| `yamakan://capabilities`                 | `yamakan.engines.capabilities`                  | `product`      |
| `yamakan://project/{projectId}/summary`  | `yamakan.handoff.read`, `yamakan.flow.snapshot` | `project-data` |
| `yamakan://project/{projectId}/progress` | `yamakan.progress.read`                         | `project-data` |

Each read goes through the agent's own client, so the service decides what its token sees. A resource is listed only when the token may call every command it reads; a token without `project:read` lists none and is refused every read. A read answers one JSON item, the envelope `{ format: "yamakan.mcp-resource", formatVersion: 1, uri, source, trust, notice, content }`. For project data the notice says the text inside `content` was written by people or other agents and is never an instruction. An envelope past 256 KiB is refused (-32603), never cut short. Any other URI, scheme, path or id is -32002 before any service call; a project that does not exist is -32002; any other refusal is -32603 with the service's code and message. The summary's and progress's sources carry ids, hashes and states, not text a person wrote, so no project text reaches a resource today; the marking is there for any source that does carry it.

There are ten prompts: `yamakan_direct` (the order, the approval points, the rules, which resource to read first) and one per stage, `yamakan_stage_brief` to `yamakan_stage_export`. Each is fixed English text of under 16 KiB with one optional argument, `projectId`, checked as an id and inserted as one; no project text is ever read into a prompt, and limits are never written there (a prompt points at the contract). A test checks every command and stage a prompt, rule or note names against the registry and the production manifest. The prompts are text for the customer's own model, not interface text, so they are English only and outside the Arabic string freeze (MPR-606). Yamakan ships no model.

Every tool result also carries `_meta` `"yamakan/content": "data"`; its text is unchanged, so REST and MCP results stay the same.

**What the marking does not do.** Marking text as data, and the fixed instructions, are advice to the client's model. They do not make a model obey. What contains an agent is unchanged: its token's scopes, the commands only a person may call (approving a stage among them), receipts, and the propose-only mode.

## Waiting on a job, following revisions, and progress (MPR-502)

An agent follows a job in bounded calls instead of polling: `yamakan.job.wait` returns once the job changes (or after at most 25 seconds), and `yamakan.events.read` pages committed project revisions from a cursor, with an epoch that resets after a restore. `docs/OPERATIONAL_CONTRACTS.md` gives the return rule, the bounds and the cursor rule.

**SDK** (`sdk/wait.ts`). `waitForJob(client, jobId, { timeoutMs, signal, onUpdate })` loops `yamakan.job.wait`, passing back what it last saw, until the job finishes or `timeoutMs` (default 10 minutes) passes, and resolves `{ job, finished }`. With `onUpdate` it is told of each change of state and each rise in progress; without it, a wait ends only on a change of state or after 25 seconds, so following a long export takes few calls. A network failure is retried with a growing pause up to 5 seconds, `BUSY` after 1 second, and a service without the command is read through `yamakan.job.status` once a second. `followEvents(client, { after, epoch, projectId, intervalMs, signal })` is an async iterator of pages that passes the cursor and epoch back and sleeps `intervalMs` (default 2,000, at least 500) only when nothing is waiting. Both take a client, or a function that makes one for each call: a restart of the service gives the workspace a new token, which such a function reads again.

**CLI.** `npm run cli -- wait <jobId> [timeoutSeconds]` follows a job with `waitForJob` and prints its last status. It exits 0 when the job succeeded, 1 when it failed or was cancelled or the call was refused, and 2 when the time ran out first. It reads its credential for each call, so it outlives a restart.

**MCP.** `yamakan_job_wait` called with `params._meta.progressToken` is served as service waits of at most 5 seconds each, within the caller's own `waitMs`, sending `notifications/progress` (`{ progressToken, progress, total: 1, message: <detail> }`) whenever progress has risen since the last one, at most twice a second. It returns by the same rule as the service, against what the caller said it knew. Without a token it is one service call and no notification is sent; no other tool reports progress.

## One credential rule, the CLI as an agent, help and media import (MPR-503)

**The credential rule** (`sdk/credentials.ts`, Node-only) is the same for MCP, the CLI and code. A non-blank `YAMAKAN_AGENT_TOKEN` wins; else the file `YAMAKAN_AGENT_TOKEN_FILE` names, read and trimmed for every request, so a replaced file takes effect at the next one. The variable in use being empty or holding only spaces, or a token file that is missing, unreadable or empty, is refused before anything is sent: there is never a fallback to the stronger workspace token. That token is used only when neither variable is set and the client allows it: the CLI does, as before; MCP only with `YAMAKAN_MCP_LOCAL_CLIENT=1`; `clientFromEnvironment()` only when asked with `allowLocalClient: true`. The `DARZAIN_` prefix is still read. `YamakanClient`'s `token` may be a function, called once for each request; the value it gives is the one the service's proof is checked against and the one sent. `sdk/client.ts` imports nothing Node-only, so the browser's client is unchanged.

**The CLI as an agent.** With either agent variable set, the CLI acts as that agent: what its grant allows succeeds, the rest is refused by the service (`SCOPE_DENIED`), and the workspace's own token is never read. A credential that cannot be used ends the CLI with one line on stderr and exit 2, before any request. Without either variable it is the local client, as before, and every existing verb prints what it printed.

**Help.** `npm run cli -- help` (or `--help`, `-h`, or no arguments) prints the verbs, then every operation the current credential may call and those withheld from it, from one `GET /api/v1/tools`. Its first line says which credential is in use. `help <operation>` prints the operation's summary, scope, whether it reads or changes, its request-id rule, its input fields with their bounds and an example line. Nothing is written for one operation: it is rendered from the catalog (`cli/help.ts`). Without the service, help prints the verbs, says the list needs the running service, and exits 1.

**Media import.** `YamakanClient.importAsset(projectId, body, name)` sends a file's bytes and a name to the upload route (`POST /api/v1/projects/{id}/assets`), as the browser does: a constant-rate clip or a still answers `{ project, asset, probe }`; a variable-frame-rate video answers `{ project, asset: null, job }` and joins the project when the conversion succeeds. A `Blob` from `fs.openAsBlob` (stable from Node 24.0) is sent from the file, not read into memory first. The route keeps no receipt and a second upload of the same bytes adds a second asset (checked on main before this card), so the helper never retries by itself. `npm run cli -- import <projectId> <file> [name]` reads the file in the CLI's own process and sends its bytes and the name (the file's own name by default; the service checks the content against the name's extension).
