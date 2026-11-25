# Prok behavior in OpenBot

OpenBot owns agents, sessions, routines, events, skills, and memory storage. Each agent continues
to use its selected CLI or model provider. The recovered Prok Host provides the behavior reference
for this change.

## Use

- Open Agent settings > Memories. Use Private for facts for this agent and Shared user for facts
  for all agents on the server. Link a folder in Agent settings to add or find its Project facts.
  Other writers' shared entries are read-only.
- Open Server settings > Memory. Set Memory review to Off to stop background reviews. When it is
  on, the private memory review follows a short pause after a completed turn. The turn count is
  the Skill review cadence. Use Skill Learning to choose Automatic, Ask first, or Off.
- In a browser chat, select **Teach a task** from the composer's add menu and save the recorded
  steps, or describe a demonstrated procedure in chat. OpenBot sends a Skill request with the
  steps. An installed Skill keeps version history. Project names and paths belong in each invocation.

## Reference and verification

The supplied source set revision is `d0a4baa`. Its archive SHA-256 is
`61c4609ad4b65d9ca2a53c0069b2f42c07e9182714a03628bb74386cdf7e73ea`.
Source paths in the table are relative to the archive's `sources/seed` directory.

| Behavior | Recovered source | OpenBot verification |
| --- | --- | --- |
| Private and shared recall, project membership, and writer ownership | `host-library.cjs/0062.js.part:5320`, `host-library.cjs/0063.js.part:1230`, and `host-library.cjs/0063.js.part:1496` | `bun scripts/agent-access-e2e.ts` checks the scopes on the real Team API, including paging, conflicts, writer permissions and legacy clients. |
| Recent settled exchanges, evidence IDs, the proposal, and the second verdict | `host-library.cjs/0063.js.part:298`, `host-library.cjs/0063.js.part:462`, `host-library.cjs/0063.js.part:559`, and `host-library.cjs/0072.js.part:1546` | `bun run test:memory-review` exercises two no-tool sessions through the real AgentService with a deterministic provider. |
| Stale snapshots, protected facts, duplicate handling, and deleted facts | `host-library.cjs/0063.js.part:1034` | The same review test changes the snapshot during review, restarts the service, and checks the DB after rejected and accepted batches. |
| Detect a reusable method and save or revise the Skill | `host-library.cjs/0061.js.part:4258` | `bun run test:skill-revision` checks explicit and automatic saves and revisions through the native library. |
| Open a wait, continue the original request, and deliver a useful result | `recovered-core/stable/host-session-completion-revivals.mjs/entry.mjs:18` and `recovered-core/stable/prompt-tools-system-prompt.mjs/entry.mjs:139` | `bun run test:agent-waits-side-thread` and `bun run test:routine-report-failure` check original-chat delivery, quiet pending runs and completion replay. |

`bun scripts/scoped-memory-codex-smoke.ts` uses an existing Codex login and synthetic data.
It checks shared and project recall in separate agents, an explicit scoped tool write, and a
background correction through the live provider. It writes a report under
`.openbot-build/scoped-memory-codex-smoke/`.

OpenBot uses linked folders for project membership and SQLite transactions for validated memory
writes. It retains its private-memory budget and existing CLI tool loops. Its conversation events
deliver messages and results. The Skill flow uses OpenBot's browser recording and chat evidence.
The recovered Prok desktop Teach recorder calls a separate managed recipe. The supplied set
contains its loader and trigger.
