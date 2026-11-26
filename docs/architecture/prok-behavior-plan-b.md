# OpenBot behavior layer design

Proposed for `feat/prok-behavior` at `125c05b`. Reference builds are Grok Bot Host
`b9bf358` and Linux client `1.2.3`.

Plan B uses OpenBot as the product host. OpenBot prepares agent instructions, supplies permitted
context and tools, and records work and results. Each execution provider controls its own turn.
The same host runs Codex App Server, the Claude SDK, Pi, and ACP agents such as Antigravity
through its current adapters. Foreground turns stay on those provider adapters, while background
Dream reviews and summaries decouple onto a lightweight direct-model text or JSON path when
configured. Both paths use the same OpenBot data and access rules.

OpenBot runs provider and ACP CLI child processes directly on the host computer (or a joined VPS)
under the host OS user rather than in per-agent Docker containers or VMs. Isolation relies on
per-agent workspaces, OS write confinement where supported (macOS Seatbelt `Workspace only`
restrictions in [process confinement](../../src/backend/process-confinement.ts) that protect
`.agents`, `.claude`, and provider configuration paths), and host MCP/tool authorization
boundaries.

The current branch already has three memory scopes, evidence-based private memory review,
versioned Skill learning, and quiet waits that resume the original chat. Treat these as the
starting point. The new work adds capability-gated prompt sections, CJK-aware lexical recall,
a clean-room behavior evaluation runner under `scripts/`, bounded multi-thread history retrieval
for Dream, a split Skill catalog with exact revision evidence, lightweight Outcomes tied to
task and routine settlement, and read-only progress summaries.
[Current behavior and verification](prok-behavior.md)

## Architecture

```mermaid
flowchart LR
    Client["Desktop, web or mobile"] --> Host["OpenBot host"]
    Host --> Behavior["Sectioned instructions, memory, Outcomes and Skill selection"]
    Behavior --> Turn["AgentService and AgentClient"]
    Turn --> Native["Codex App Server, Claude SDK or Pi"]
    Turn --> ACP["ACP agent (host OS child process)"]
    Native --> Events["OpenBot turn and delivery events"]
    ACP --> Events
    Events --> Host
    Host <--> Data["Host SQLite and workspace files"]
    Events --> Dream["Private DreamRunner"]
    Dream --> DirectModel["Direct HTTP text/JSON model (or safe toolless fallback)"]
    Dream --> Data
    Eval["Clean-room eval runner (scripts/)"] --> Turn
    Eval --> Dream
```

- **OpenBot** owns the agent, thread, stored provider session, permissions, queue, task, routine,
  Outcome, and delivery. SQLite remains the source of truth for product state. The existing Skill
  and attachment stores keep their files on the host. The account service and relay keep their
  current transport and account roles. [Architecture](../ARCHITECTURE.md) · [Team API](team-api.md)
- **Behavior** is a set of services above the existing provider adapters. It composes instructions
  from declarative, capability-gated sections and authorized turn context. It receives settled
  events and can propose changes to memory, Skills, or Outcomes. Each domain service validates and
  stores its own changes. Start in the current modules and add a new service where the data owner
  changes, such as the Outcome store. [Agent design](agents.md) · [Change rules](change-rules.md)
- **Execution and background generation** separate foreground turns from background review. Turns
  use the existing [AgentClient](../../src/backend/agent-client.ts) boundary, where the ACP adapter
  converts session updates to the same events as other providers. Dream and summary generation
  decouple onto a narrow direct-model text or JSON path (falling back only to providers that pass
  the host `toollessIsolation` gate). [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup) ·
  [ACP prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn) ·
  [OpenBot providers](providers.md)
- **Behavior evaluation** adds a clean-room runner under `scripts/` (modeled on the observable
  runner architecture of `sand-eval-runner.cjs`) so prompt sections, recall, Dream, Skill
  audits, and quiet delivery stay regression-tested across changes.

## Instructions, provider capabilities and scoped memory

Refactor [developer instructions](../../src/backend/agent/developer-instructions.ts) and
[turn context](../../src/backend/agent/turn-context.ts) into a declarative, capability-gated
**Section Pipeline**. Each section declares its stability (`session` or `turn`), priority order,
capability predicate, and byte budget instead of growing one large string-concatenation builder.
The stable part carries the agent's role, work rules, permission guidance, and delivery standards.
The turn part carries the current request, workspace instructions, permitted memory, and short
references to linked Outcomes and Skills. Treat stored memory, prior replies, artifact contents,
and tool results as data. Apply host permissions and current task constraints before considering
remembered preferences.

Add explicit capability fields to [AgentProviderDescriptor](../../packages/contracts/src/agent-providers.ts)
and [AgentClient](../../src/backend/agent-client.ts) so the host adapts placement and safety per
provider:

- `instructionChannel`: `"developer" | "system" | "prompt-prefix"`. Codex App Server uses
  `developer` instructions and turn context. ACP adapters deliver instructions through
  `prompt-prefix` content, which has lower authority after compaction or long turns; re-anchor
  critical permission, workspace, and safety constraints after compaction, handoff, or resume.
- `toollessIsolation`: explicit gate that tells whether a provider safely enforces no-tool
  background generation. [Profile generation](../../src/backend/agent/profile-generation.ts)
  currently uses Codex-specific `NO_TOOL_FEATURES` flags and must not be treated as safe toolless
  isolation for arbitrary ACP adapters.
- `skillDiscoveryMode`: aligns with `homeSkills` (`"native" | "plugin" | "instructions"`) so Skill
  discovery and prompt injection do not conflict.

Keep the agent and visible thread identities through reconnect, provider switch, and interruption.
[Codex adapter](../../src/backend/app-server-client.ts) ·
[ACP adapter](../../src/backend/acp-client.ts) · [Prompt budget and refresh](providers.md)

Reuse `tool_search`, `tool_describe`, and `tool_call` for OpenBot-owned tools. The local MCP bridge
resolves the calling session and turn and dispatches to the existing router. Treat any permission
claim or actor ID in model output as data. For a new Outcome or Skill operation, the host checks
the bound actor, current thread, agent access, object ownership, and any required approval. Keep
provider-native tools under their own provider and sandbox policies. Advertise search services only
when an actual configured adapter supplies them. The Host's X Search schema is evidence of its
interface. Live search service access remains unverified.
[Tool catalog](../../src/backend/agent/tool-catalog.ts) ·
[Local MCP bridge](../../src/backend/local-mcp-bridge.ts)

Keep private, server shared, and linked-folder project memory. Each writer can edit its own
shared entries. Project recall checks current folder membership and access restrictions. An
explicit user request and manage access are required for a shared tool write. Memory Off suppresses
injection and tool access as it does in the baseline. Reuse the scoped-memory route and migration
70.

Fix the current CJK lexical search gap before building Dream retrieval and Skill search on top of
it. [Scoped memory recall](../../src/backend/agent/scoped-memory-recall.ts) currently tokenizes
queries with `/[\p{L}\p{N}\p{M}]+/gu`, which keeps continuous Han characters as one undivided
token and misses partial Chinese queries. Replace that tokenizer with shared CJK-aware matching
(CJK 2-gram / substring segmentation or SQLite FTS5 `trigram` indexing) and reuse that shared
search helper across scoped memory recall, Dream history retrieval, and Skill metadata search.
Add comparisons for excluded folders, role changes during a turn, partial Chinese queries, and
reconnection after an edit.
[Scoped memory store](../../src/backend/agent/scoped-memory-store.ts) ·
[Migration 70](../../src/backend/migrations/0070-scoped-memory-and-dreams.ts)

If the UI adds selective sharing, let the user select facts and see the destination before they
copy them. Send each item through the existing shared write and membership checks. Treat types
such as Profile, Journal, and Workstream as possible recall filters. Type and access scope are
separate properties. Validate their value for recall before adding storage fields.

## Dream review and summaries

Extend [MemoryDreams](../../src/backend/agent/memory-dreams.ts). It already records up to 12
settled direct exchanges per agent, starts after a 15-second quiet period, and can recheck dated
private facts. It validates evidence IDs, uses a fresh review session for nonempty proposals, and
applies an accepted batch with a revision check. User-selected facts and deletion markers protect
the result. This transaction remains the single commit gate for all automatic private memory
changes.

Tighten the Dream prompt and verification budgets before adding retrieved history:

- **Top-K memory selection**: Do not send up to 512 private memories unconditionally in every
  review. Send the Top-K private memories relevant to the batch plus recently updated entries and
  potential conflict candidates under a bounded byte budget.
- **Dynamic exchange budget**: Replace the fixed 8,000-character-per-side exchange cap with a
  dynamic budget across the batch so long turns do not crowd out memories or retrieved history.
- **Slim verification payload**: Send only the cited evidence items, target memories, and
  protected conflict candidates to the verification call rather than duplicating the entire
  proposal context.
- **Read-only scoped deduplication context**: Pass visible `user` (shared) and `project`
  memories into Dream as read-only reference facts so Dream does not write duplicate facts into
  private memory.

Add bounded, authorized history retrieval before or during the proposal. Start from the current
exchanges and candidate facts, and search eligible recent direct threads and user-originated side
threads ([Agent Tasks](../../src/backend/agent-tasks/agent-tasks.ts)) for the same agent and
audience within active history bounds. Recheck thread ownership and folder/audience permissions,
redact excerpts, and assign batch-local evidence IDs. Cap static supplemental excerpts (at most
four) under the total prompt budget so both proposal and verification see a consistent evidence
snapshot. Before a commit, check that cited records still exist in eligible history and that the
memory revision still matches. A date can change the tense of a dated fact; a confirmed event or
user correction is required to change what happened.

Promote the lightweight direct HTTP text/JSON model adapter into P1 instead of deferring it.
Launching CLI or ACP subprocesses twice per quiet period adds cold-start latency, competes for
client slots, and relies on provider-specific `toollessIsolation`. Introduce a `DreamRunner`
abstraction:

- **Default mode**: Two-step toolless proposal and verification over the budgeted snapshot and
  static supplemental excerpts, running on the direct model adapter when configured or on a
  provider that satisfies `toollessIsolation`.
- **Direct-model bounded retrieval mode**: When a direct model API is configured, allow up to
  2–3 bounded read-only tool steps (`search_history`, `read_history`, `recall_memory`) within the
  same permission and redaction fence before producing the proposal, still verified and committed
  only through `validDreamOperations` and `applyDream`.
  [Current generation path](../../src/backend/agent/profile-generation.ts)

Daily, weekly, and monthly updates can summarize authorized Outcome results and routine runs in P4.
Compute each period in the user's configured timezone and keep the recorded event time for
evidence. Summaries are a read-only view of settled records and have no authority to alter memory,
create a routine, or complete an Outcome.

## Skill discovery and activation

Clarify per-agent vs host-shared Skill isolation on the host OS. OpenBot installs and manages
per-agent Skills by copying files into `<workspace>/.agents/skills/` and `.claude/skills/`,
write-protected under macOS `Workspace only` confinement, while `~/.agents/skills/` is shared on
the host across agents under the same OS user. Keep per-agent Skills in workspace directories so
agents remain isolated from one another.
[Local Skill library](../../src/main/local-skill-library.ts) ·
[Installation and Skills](skills-and-plugins.md)

Split Skill discovery by the provider's `skillDiscoveryMode` so OpenBot does not create dual-track
conflicts or leak duplicate Skill lists into the prompt:

- **`native` and `plugin` providers**: These CLIs already scan `.agents/skills` or `.claude/skills`
  (or receive the generated plugin links). Do not expose a redundant parallel `skill_search` MCP
  tool to them. Instead, write `skillId` and `revision` metadata alongside installed and managed
  Skills (reusing `.openbot/skills-lock.json` or managed Skill markers) so observed native file
  reads resolve to exact `skillId` and `revision` values instead of `unknown`.
- **`instructions` ACP providers**: Providers such as Antigravity, Muse, and custom ACP agents do
  not scan skill folders. Replace injecting up to 100 Skills into developer instructions with
  permission-checked OpenBot MCP `skill_search` and `skill_read` tools over authorized workspace,
  managed, and visible home Skills. Rank exact names first, use the shared CJK-aware search helper,
  return short candidates with reasons, and load the authorized exact revision only when called.

Record observable activation per agent, stored provider session, turn, Skill, and revision where
known. Keep **match** (discovery returned a candidate), **load** (successful `skill_read` or
observed native file read), and **verified result** (separate settled run evidence) distinct in the
UI and logs. Reuse [existing Skill load observations](../../src/backend/agent/skill-loads.ts) for
native reads and key audit rows to stable event identities so replay does not double-count. Keep
Skill creation and revisions with the current learning settings, Browser Teach, and chat
demonstrations. Show Skill history on a joined client only when its host provides the capability
and the member can read the Skill.

## Task progress, delivery and lightweight Outcomes

Keep the current turn state, queue, permission, continuation, and recovery paths. The adapter maps
provider messages, plan and tool updates, permission requests, and terminal reasons at ingestion.
Use the stored provider session and turn binding to correlate each update. Gate live steer,
reconnect, and native resume on adapter support. On an unsupported steer, queue the user's
correction for the same thread. On an unknown side-effect result, reconcile with the existing
action record before a retry. Cancellation targets the addressed turn and prevents late results
from starting work for a stopped Outcome.
[Turn lifecycle](../../src/backend/agent/turn-lifecycle.ts) ·
[Boot recovery](../../src/backend/agent/boot-recovery.ts)

Use a bounded delegation brief with the user's aim, allowed context and tools, success criteria,
and return address. Reuse an active task for a correction to the same assignment. Keep unrelated
private chat and other projects out of the brief. Store a wait with its origin and correlation ID.
On a matching completion, resume the original authorized thread with the result and next step.
Record the delivery once. A result report is complete when its visible message or attachment is
recorded in the intended thread. An accepted request, a running task, and a settled provider turn
are distinct from that report. Show routine progress in the task view. Send a chat message when
the user expects a result, when their input is required, or when a failure changes what they can
do. A routine with no new result can finish quietly.
[Agent waits](../../src/backend/agent-waits/agent-waits.ts) ·
[Agent Tasks](../../src/backend/agent-tasks/agent-tasks.ts) ·
[Existing Agent Task contract](../../packages/contracts/src/ipc-agent-tasks.ts)

An **Outcome** is a lightweight, bounded goal that connects conversations, tasks, and routines
without forcing users to maintain a heavy manual tracker:

- **Bounded cardinality and records**: Cap active Outcomes per agent (for example, 12). Store a
  stable ID, owner agent ID, title, aim, optional linked project, state (`active`, `needs_user`,
  `paused`, `completed`, `archived`), expected revision, and timestamps in host SQLite. Store a
  bounded recent list of structured evidence references (for example, the newest 20 entries with
  `sourceType`, `sourceId`, and stable `eventId` for deduplication) rather than a separate
  paginated result-history subsystem; full details link directly to the underlying Task, Routine
  run, or Message.
- **Derived waiting state**: Synchronize or derive `needs_user` from existing pending approvals,
  `ask_user` prompts, and open `AgentWait` records instead of maintaining a separate drifting
  waiting state. Clear the block when the linked request resolves. Permit completion when the user
  confirms it or recorded settled evidence satisfies the aim and the result is delivered; keep
  Outcome completion independent from a single provider turn ending.
- **Semi-automatic discovery with explicit controls**: Pair explicit creation, linking, pause, and
  archive actions with semi-automatic discovery from day one (one-click acceptance of grouped
  active Routines/Tasks or Dream-suggested goals) so Outcomes stay current with minimal manual
  work. A goal link by itself starts no run, and project membership alone grants no Outcome access.
- **Coordinated Team API and multi-client delivery**: Freeze the optional Team API capability for
  Outcome reads, mutations, and change events alongside task/routine settlement in P3, after the
  settled delivery model is proven. Gate client actions on host capability and current permissions,
  and keep released Task and Routine route meanings within the 60-day host/client support window.
  [Agent side panel](side-panel.md) · [Team API compatibility](team-api.md)

## Client views and A2UI

Ship Outcome, task, memory, approval, and Skill views through existing OpenBot native components
(shared SolidJS UI for desktop and web `/app`, and React Native views for `apps/mobile`) and Team
API paths. Use `ask_ui` and the `ui-blocks-v1` contract for structured input, and trusted host
approval cards for permissions. A `needs_user` Outcome opens or focuses the linked authorized
draft or pending prompt so the user can respond directly.

**A2UI is moved out of Plan B** into a separate future RFC. Evaluate a versioned A2UI surface
adapter only after the native OpenBot views and `ui-blocks-v1` stabilize across desktop, web, and
mobile. [OpenBot UI and approvals](side-panel.md)

## Clean-room behavior evaluation harness

Build an OpenBot-owned behavior evaluation runner under `scripts/` (recreating the observable
runner patterns of `sand-eval-runner.cjs` with clean-room OpenBot code) to catch regressions in
prompt placement, CJK recall, Dream proposals, Skill activation, and quiet delivery:

1. **Simulated scenario clock**: Inject deterministic `scenarioTime` into turns, Dream passes, and
   routines to test dated facts, expirations, and quiet-period debouncing.
2. **Deterministic fixtures and isolated workspaces**: Run turns in isolated temporary agent
   workspaces with deterministic web/tool fixtures while keeping real host SQLite transactions and
   local workspace file operations intact.
3. **Preloaded continuation state**: Seed multi-turn history, private/shared/project memories,
   installed Skill revisions, and open waits before running assertions.
4. **Structured evidence reports**: Write repeatable JSON artifacts under `.openbot-build/`
   capturing delivered user messages, tool calls, memory diffs, Skill match/load/revision audit
   entries, and pass/fail checks. Support deterministic providers for CI/local runs and optional
   live-model sampling (`INCEPTION_API_KEY` or locally signed-in providers).

## Source evidence and limits

The two supplied archives and their extracted files are local reference material under the
Git-ignored `.openbot/prok-reference/2026-11-26/` directory. The design uses their observable
behavior. Implementation uses OpenBot-owned code and assets.

- **Host** `b9bf358-complete-source.tar.gz`, SHA-256
  `65d98462f7eae89d4f7e72af3a9dbf1ef58372251a998ecc850efc6b62d4dd98`.
  Recomputed 1,058 release member hashes, including the members reconstructed from 10,253
  fragments. In `fragments/host-main.cjs/`, `host/extensions/transcript/04184-send-pipeline.ts.js.part:14`
  rejects the old local prompt entry. `src/shared/02890-server-agent-action-core.ts.js.part:926`
  calls the server send API. The eval runner has its own entry into the Harness.
- **Behavior** under `fragments/host-main.cjs/packages/grok-bot-harness/`.
  `04474-system-prompt-sections.ts.js.part:2` defines capability-specific sections.
  `04446-dream.ts.js.part:2` and `04485-dream-agent.ts.js.part:12` define a restricted Dream
  subagent with transcript search and read, memory recall and update. The local 15-second review
  with a second verdict comes from the earlier `d0a4baa` reference. The current archive adds
  memory types and file and audience targets (`04465-memory-types.ts.js.part:2` and
  `04479-memory.ts.js.part:2`).
  `04483-dream-outcomes.ts.js.part:19` describes a full goal snapshot with stable IDs,
  `on_track` and `needs_you` states, and proof from tasks and routines.
  `04484-dream-updates.ts.js.part:3` gives the summary limits.
  `04898-skill-search.ts.js.part:2` ranks Skill metadata. The query tokenizer in
  `04476-rank.ts.js.part:50` matches ASCII terms. The eval runner has a fuller activation
  audit under `fragments/sand-eval-runner.cjs/packages/grok-bot-harness/03565-skill-activation-audit.ts.js.part:2`.
  `sand-eval-runner.cjs` provides the evaluation runner harness (`src/sand-eval-runner/main.ts`,
  `run.ts`, mocks, continuation, and transcript evidence) without bundled scenario datasets, so
  OpenBot builds its own clean-room runner and regression fixtures.
  OpenBot uses per-goal updates and keeps its validated memory commit path.
- **Client** `grok-bot-1.2.3-linux-source.tar.gz`, SHA-256
  `9166f440ee27f80dd6cf259059c7a2c7af757f50506c0b9fb614cebf89aca375`.
  Recomputed 910 original member hashes and 689 readable file hashes. Under `readable/dist/`,
  `electron-main/main-app.cjs:54930` reads goals from the server, and `:56304` sends chat through
  `sendGrokBotUserMessage`. `renderer/assets/chunk-bot-manage-screen-D6cHvDi5.js:1689`
  shows goals, linked work, and a response draft action.
  `renderer/assets/index.eager-app-B6gpFfGB.js:9733` shows private and shared facts,
  `:75407` shows Skill changes and revision conflicts, `:90693` shows the Teach flow, and
  `:97700` distinguishes send acceptance from transcript receipt.
- **Evidence limits** The archives contain recovered release JavaScript. Original development
  projects, the official cloud dispatcher and scheduler, and the hosted Teach recipe body remain
  unverified. Checked both source indexes, the Host send and eval paths, and the client's server
  and preload adapters. Host experiment configuration
  `fragments/host-main.cjs/src/shared/01620-experiment-config.gen.ts.js.part:4864`
  gates the nightly goal and update write, and sets the profile-tabs flag to false by default.
  The production flag state and cloud write transaction are outside the supplied code. The
  client scan of recovered JS, JSON, and HTML found Electron IPC and native views. Deployed
  A2UI support remains unverified. A2UI is deferred to a separate future RFC.
  These are static observations. Runtime parity for the new design will use the checks below.

REA static evidence covers eight Host fragments
(`ev_468cf1b355396dffb05430d2e1c4b0ca73e4dfecbcb2048b18ace69ef9cd0696`) and three client bundles
(`ev_926d696ef4178bb542fa32e8f377ea02bb7e1ccd467f6cff0f3f7c6d19fa7dd1`).

## Implementation order and acceptance

Use existing Effect runtimes for new host services, additive SQLite migrations, and optional
Team API routes. Keep one provider entry point per turn and one owner per state change. Run the
focused E2E tests and clean-room behavior evals for each phase through service or app entry
points. Save repeatable reports to `.openbot-build/` and record provider-specific results. Use
fresh and released schema fixtures for each migration. Start live provider checks with synthetic
conversations and any required local provider sign-in. [Development checks](../development-checks.md)

| Phase | Change and code entry point | Required result |
| --- | --- | --- |
| P0 | Refactor `developer-instructions.ts` and `turn-context.ts` into a declarative capability-gated Section Pipeline. Add `instructionChannel`, `toollessIsolation`, and `skillDiscoveryMode` capability metadata. Fix CJK tokenization in `scoped-memory-recall.ts` (shared 2-gram or SQLite FTS5 `trigram`). Add the initial clean-room behavior eval runner under `scripts/`. | Verify section budgeting, prompt placement, and post-compaction re-anchoring across Codex App Server and an ACP adapter. Verify partial Chinese recall queries, excluded folders, memory Off, and legacy peers. Run `test:acp-instructions-once`, `agent-access-e2e.ts`, `scoped-memory-codex-smoke.ts`, and the new P0 behavior eval baseline. |
| P1 | Upgrade `MemoryDreams` and add `DreamRunner`: Top-K memory selection, dynamic exchange budget, slim verification context, read-only scoped memory deduplication context, and authorized multi-thread history retrieval (direct and user-originated side threads). Ship the direct HTTP text/JSON model adapter for background reviews with `toollessIsolation` fallback and optional 2–3 bounded read-only retrieval steps. | Verify cross-thread recall, scoped deduplication, stale and deleted evidence, invalid citations, rejection, restart, and disabled review. Confirm non-Codex providers without `toollessIsolation` never execute unsafe background tool turns. Extend `test:memory-review` and the behavior eval suite. |
| P2 | Split Skill discovery and versioned activation audit by `skillDiscoveryMode`: write `skillId`/`revision` metadata into workspace Skills for `native`/`plugin` providers, and expose permission-checked MCP `skill_search` + `skill_read` for `instructions` ACP providers using the shared CJK search helper. Key load audits to stable event IDs. | Verify exact names, Chinese queries, workspace vs host-shared isolation, and distinct match, load, and verified-result observations. Confirm native file reads resolve exact revisions instead of `unknown`, and replay records one observed load. Cover update, rollback, removed access, browser Teach, and `test:skill-revision`. |
| P3 | Link task and routine progress to settlement events, harden waits and delivery via existing queues, and ship lightweight Outcomes (capped active goals, bounded recent evidence links, `needs_user` synced with approvals/`ask_user`/`AgentWait`, semi-automatic suggestions + explicit controls, Team API capability, and Desktop/Web/Mobile native views). | On Codex App Server and an ACP adapter, verify live task correction, stopped task with late result, restart with pending wait, and replayed completion delivering once in the original chat. Verify Outcome persistence, authorization, stale-revision rejection, `needs_user` action drafts, and 60-day fallback on the real Team API across desktop, joined client, web, and mobile. Use `test:agent-waits-side-thread` and `test:routine-report-failure`. |
| P4 | Add read-only daily, weekly, and monthly progress summaries over settled Outcome and Routine records in the user's configured timezone. (A2UI remains deferred to a separate RFC outside Plan B.) | Verify timezone boundary calculations, audience/redaction rules, and zero write authority over memories, routines, or Outcomes across desktop, joined client, web, and mobile. |
