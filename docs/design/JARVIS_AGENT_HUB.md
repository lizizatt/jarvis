# Jarvis Agent Hub

Status: proposal. Date: 2026-11-02. Builds on [COPILOT_CLI_BACKEND.md](COPILOT_CLI_BACKEND.md), which covers the ACP runtime, permissions, and the force-push rule.

## Goal

Jarvis becomes the management engine for AI work across every registered repository:

- The Jarvis host process owns one Copilot CLI process per repository, configured with the user's standard skills, instructions, and wiki.
- Every agent conversation about a repository on the host is held by Jarvis. Any client (host terminal, laptop, phone) can read and continue it.
- A message, approval, or reply added from one client appears on every other connected client without a refresh.
- The record of conversations per repository has strict, database-enforced rules, called invariants below. It survives crashes, reconnects, and concurrent clients without loss, duplication, or reordering.

Out of scope: VS Code Copilot Chat panel conversations. They are not CLI sessions, and Jarvis must not read VS Code's private chat storage. Host-side agent work moves to Jarvis clients instead.

## Terms

| Term | Meaning |
| --- | --- |
| Repository | One git working tree, identified by its real path. Worktrees of the same repository are separate repositories, grouped by `git_common_dir`. |
| Profile | A named agent configuration (skills, instruction directories, extra readable directories, tool rules, MCP servers, default model, policy). Each repository uses one profile. |
| Agent host | One lifetime of a `copilot --acp` process for one repository. |
| Conversation | One Copilot session (ACP `sessionId`), as Jarvis presents it. A repository has many conversations. |
| Turn | One user prompt and everything the agent does in response, up to the ACP `stopReason`. |
| Event | One immutable, numbered entry in a conversation's log. |
| Interaction | A pending request for the user: a permission request or a question. |
| Client | One connected UI instance (PWA tab, terminal client, ACP bridge, GNOME extension). |

## Sources of truth

| Data | Owner | Why |
| --- | --- | --- |
| What every client displays | Jarvis `events` table | One ordered log fanned out to all clients |
| Model context: history, compaction, tool results | Copilot CLI session store (`~/.copilot/session-state`) | Jarvis must not rebuild prompts |
| Link between the two | `conversations.copilot_session_id` | Set once from `session/new`. Changes only through a recorded `session_rebound` event. |

Jarvis never edits CLI session files. The CLI never sees Jarvis's database.

## Profiles: skills, instructions, wiki

A profile is stored as a validated JSON spec and turned into CLI arguments and environment variables when the host is spawned. Facts from the CLI 1.0.78 help text:

- Personal skills come from `~/.copilot/skills/` and `~/.agents/skills/`. `~/.claude/skills/` is not a personal skill location, so the profile must add it explicitly.
- `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` adds directories to search for instruction files.
- `--add-dir` allows file access outside the repository. The wiki lives under `~/.copilot/wikis/`, outside every repository, so without this flag every wiki read would trigger a permission prompt.
- `--additional-mcp-config`, `--allow-tool`, `--deny-tool`, `--model`, and `--agent` are available per process.
- The 2026-11-02 probe showed the CLI loading `~/.copilot/copilot-instructions.md` in a Jarvis-spawned session. That file points at the wiki instructions, so the wiki is wanted here, not leakage.

```ts
interface ProfileSpec {
  skillDirs: string[];           // beyond the CLI's own personal locations, e.g. ~/.claude/skills
  instructionDirs: string[];     // COPILOT_CUSTOM_INSTRUCTIONS_DIRS, e.g. ~/.copilot/instructions
  readableDirs: string[];        // --add-dir, e.g. ~/.copilot/wikis/work
  mcpConfig?: string;            // path passed as --additional-mcp-config @path
  allowTools: string[];          // read-only defaults
  denyTools: string[];           // force-push patterns are appended unconditionally
  defaultModel: string;
  policy: string;                // sent once per new Copilot session
  allowAllDefault: boolean;
  autoAssignRemotes: string[];   // lowercase owner/name, e.g. example-org/service
}
```

Rules:

- The spec is validated with the shared schema (see below). Every path is resolved to an absolute real path and must exist when the host is spawned.
- `spec_hash` is a SHA-256 of the canonical JSON. Each agent host records the hash it was spawned with. Each turn records its host, so every agent action can be traced to the exact configuration that produced it.
- Editing a profile does not restart running hosts. A host whose hash is stale is restarted once it is idle, and the conversation continues through `session/load`.
- Two starter profiles: `default` (personal skills plus `~/.claude/skills`) and `work` (`default` plus the wiki directories).
- **Automatic profile assignment.** When a repository is registered, its `origin` URL is normalized to lowercase `owner/name`, with `.git` stripped (GitHub owners and names are case-insensitive). If the result is in the `work` profile's `autoAssignRemotes`, that profile is assigned; otherwise `default` is. The initial list is the user's work repositories, taken from local checkouts. Every worktree and clone of those repositories gets the profile. Assigning a profile by hand overrides the automatic choice and is kept until changed by hand.

Not yet verified:

- How the CLI loads extra skill directories per process. `copilot skill add` changes global CLI config, so `--plugin-dir` or a generated plugin directory may be needed.
- Whether `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` honors `.instructions.md` front matter (`applyTo`, `description`).
- Whether one `copilot --acp` process can hold several sessions open at once.

## Concurrency rules

- **One live agent host per repository.** If Phase 0 shows that one process cannot hold several sessions, the host serves one conversation at a time. Switching conversations then uses `session/load`, which costs a replay but needs no restart.
- **One running turn per repository, across all its conversations.** Two agents editing one working tree at once would corrupt each other's work. Prompts for other conversations in the same repository wait as `queued` turns. Parallel work uses separate worktrees, each registered as its own repository. This is the user's existing practice. Jarvis does not create worktrees.
- **Subagents run inside a turn.** When the agent fans out subagents, they run in the same CLI process as part of the running turn, and the turn ends only when the CLI returns its `stopReason`. Several subagents can be working, and asking for permission, at the same time. So the schema allows several pending interactions per turn, and every client lists them all. Allow all, the force-push rule, cancel, and the 5-second SIGKILL escalation apply to the whole process group, subagents included.
- **Within a conversation, turns run strictly in order.** A message sent while a turn is running is queued; it does not interrupt.
- **Interactions: the first answer wins.** A conditional update resolves the interaction, and losers get `409`.

## Schema

SQLite with `STRICT` tables, `foreign_keys = ON` on every connection, and WAL. Each invariant is enforced by a constraint or trigger in the database, not only by application code. The tables replace `tasks` and `task_events`. Existing Jarvis chats are dropped (agreed 2026-11-02).

On 2026-11-02 both SQL blocks below were loaded into SQLite 3.49.2 through the repository's `better-sqlite3`. A throwaway script then attempted 34 invariant violations and legal transitions, and every one behaved as specified. Phase 1 turns those checks into Store tests.

```sql
CREATE TABLE agent_profiles (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  spec        TEXT NOT NULL CHECK (json_valid(spec)),
  spec_hash   TEXT NOT NULL CHECK (length(spec_hash) = 64),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
) STRICT;

CREATE TABLE repositories (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  path            TEXT NOT NULL UNIQUE,            -- realpath of the working tree root
  git_common_dir  TEXT NOT NULL,                   -- groups worktrees
  default_branch  TEXT,
  origin_remote   TEXT,                            -- normalized lowercase owner/name; NULL without a GitHub origin
  profile_id      TEXT NOT NULL REFERENCES agent_profiles(id) ON DELETE RESTRICT,
  profile_source  TEXT NOT NULL CHECK (profile_source IN ('auto','manual')),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
) STRICT;

CREATE TABLE agent_hosts (
  id             TEXT PRIMARY KEY,
  repository_id  TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  state          TEXT NOT NULL CHECK (state IN ('starting','ready','stopping','exited','crashed')),
  pid            INTEGER,
  cli_version    TEXT NOT NULL,
  profile_hash   TEXT NOT NULL,
  started_at     TEXT NOT NULL,
  ended_at       TEXT,
  exit_code      INTEGER,
  exit_signal    TEXT,
  CHECK ((state IN ('exited','crashed')) = (ended_at IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX one_live_host_per_repository
  ON agent_hosts(repository_id) WHERE state IN ('starting','ready','stopping');

CREATE TABLE clients (
  id            TEXT PRIMARY KEY,                  -- generated by the client, persisted locally
  kind          TEXT NOT NULL CHECK (kind IN ('pwa','terminal','acp-bridge','gnome','system')),
  label         TEXT NOT NULL,                     -- "phone", "laptop", "host-terminal"; display only
  created_at    TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL
) STRICT;

CREATE TABLE conversations (
  id                  TEXT PRIMARY KEY,            -- Jarvis UUID; stable in URLs
  repository_id       TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  copilot_session_id  TEXT UNIQUE,                 -- NULL only until the first session/new succeeds
  origin              TEXT NOT NULL CHECK (origin IN ('jarvis','imported')),
  status              TEXT NOT NULL CHECK (status IN ('open','read_only','archived')),
  title               TEXT NOT NULL DEFAULT '',
  model_id            TEXT NOT NULL,
  allow_all           INTEGER NOT NULL CHECK (allow_all IN (0,1)),
  last_sequence       INTEGER NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  CHECK (origin = 'jarvis' OR copilot_session_id IS NOT NULL)
) STRICT;
CREATE INDEX conversations_by_repository ON conversations(repository_id, updated_at DESC);

CREATE TABLE turns (
  id                 TEXT PRIMARY KEY,
  conversation_id    TEXT NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
  repository_id      TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  ordinal            INTEGER NOT NULL CHECK (ordinal >= 1),
  state              TEXT NOT NULL CHECK (state IN
                       ('queued','running','cancelling','completed','failed','cancelled','interrupted')),
  prompt             TEXT NOT NULL CHECK (json_valid(prompt)),   -- ACP content blocks
  submitted_by       TEXT NOT NULL REFERENCES clients(id),
  client_request_id  TEXT NOT NULL,
  host_id            TEXT REFERENCES agent_hosts(id),
  stop_reason        TEXT,                         -- ACP stopReason or a Jarvis reason
  queued_at          TEXT NOT NULL,
  started_at         TEXT,
  ended_at           TEXT,
  usage              TEXT CHECK (usage IS NULL OR json_valid(usage)),
  UNIQUE (conversation_id, ordinal),
  UNIQUE (submitted_by, client_request_id),        -- idempotent submit
  CHECK (state <> 'queued' OR started_at IS NULL),
  CHECK (state NOT IN ('running','cancelling','completed','failed','interrupted') OR started_at IS NOT NULL),
  CHECK ((started_at IS NULL) = (host_id IS NULL)),
  CHECK ((state IN ('completed','failed','cancelled','interrupted')) = (ended_at IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX one_running_turn_per_repository
  ON turns(repository_id) WHERE state IN ('running','cancelling');
CREATE INDEX queued_turns ON turns(repository_id, queued_at) WHERE state = 'queued';

CREATE TABLE events (
  conversation_id    TEXT NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
  sequence           INTEGER NOT NULL CHECK (sequence >= 1),
  turn_id            TEXT REFERENCES turns(id),
  type               TEXT NOT NULL CHECK (type IN (
                       'conversation_created','conversation_renamed','settings_changed','session_rebound',
                       'user_message','assistant_message','assistant_thought','plan',
                       'tool_call','tool_update','permission_requested','permission_resolved',
                       'question_asked','question_answered','usage','policy_denial',
                       'turn_started','turn_ended','error')),
  schema_version     INTEGER NOT NULL CHECK (schema_version >= 1),
  payload            TEXT NOT NULL CHECK (json_valid(payload)),
  actor_client_id    TEXT REFERENCES clients(id),  -- NULL for agent- or system-originated events
  created_at         TEXT NOT NULL,
  PRIMARY KEY (conversation_id, sequence)
) STRICT, WITHOUT ROWID;

CREATE TABLE interactions (
  id                 TEXT PRIMARY KEY,
  conversation_id    TEXT NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
  turn_id            TEXT NOT NULL REFERENCES turns(id),
  kind               TEXT NOT NULL CHECK (kind IN ('permission','question')),
  acp_request_id     TEXT NOT NULL,
  tool_call_id       TEXT,
  options            TEXT NOT NULL CHECK (json_valid(options)),
  state              TEXT NOT NULL CHECK (state IN ('pending','answered','auto_answered','cancelled')),
  answer             TEXT CHECK (answer IS NULL OR json_valid(answer)),
  answered_by        TEXT REFERENCES clients(id),
  opened_sequence    INTEGER NOT NULL,
  resolved_sequence  INTEGER,
  created_at         TEXT NOT NULL,
  resolved_at        TEXT,
  CHECK ((state = 'pending') = (resolved_at IS NULL)),
  CHECK ((state = 'answered') = (answered_by IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX one_interaction_per_acp_request
  ON interactions(turn_id, acp_request_id);
CREATE INDEX pending_interactions
  ON interactions(conversation_id) WHERE state = 'pending';

CREATE TABLE acp_raw (                             -- debugging only; pruned after 14 days
  conversation_id  TEXT NOT NULL,
  received_at      TEXT NOT NULL,
  direction        TEXT NOT NULL CHECK (direction IN ('in','out')),
  message          TEXT NOT NULL CHECK (json_valid(message))
) STRICT;
```

Triggers:

```sql
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

CREATE TRIGGER events_gap_free BEFORE INSERT ON events
WHEN NEW.sequence <> (SELECT last_sequence + 1 FROM conversations WHERE id = NEW.conversation_id)
BEGIN SELECT RAISE(ABORT, 'event sequence must be last_sequence + 1'); END;
CREATE TRIGGER events_advance_sequence AFTER INSERT ON events
BEGIN UPDATE conversations SET last_sequence = NEW.sequence, updated_at = NEW.created_at
      WHERE id = NEW.conversation_id; END;

CREATE TRIGGER turn_repository_matches BEFORE INSERT ON turns
WHEN NEW.repository_id <> (SELECT repository_id FROM conversations WHERE id = NEW.conversation_id)
BEGIN SELECT RAISE(ABORT, 'turn repository must match conversation'); END;
CREATE TRIGGER turn_ordinal_contiguous BEFORE INSERT ON turns
WHEN NEW.ordinal <> 1 + (SELECT COALESCE(MAX(ordinal), 0) FROM turns WHERE conversation_id = NEW.conversation_id)
BEGIN SELECT RAISE(ABORT, 'turn ordinal must be contiguous'); END;
CREATE TRIGGER turn_requires_open_conversation BEFORE INSERT ON turns
WHEN (SELECT status FROM conversations WHERE id = NEW.conversation_id) <> 'open'
BEGIN SELECT RAISE(ABORT, 'conversation is not open'); END;
CREATE TRIGGER turn_state_transitions BEFORE UPDATE OF state ON turns
WHEN NEW.state <> OLD.state AND NOT (
     (OLD.state = 'queued'     AND NEW.state IN ('running','cancelled'))
  OR (OLD.state = 'running'    AND NEW.state IN ('cancelling','completed','failed','interrupted'))
  OR (OLD.state = 'cancelling' AND NEW.state IN ('cancelled','completed','failed','interrupted')))
BEGIN SELECT RAISE(ABORT, 'illegal turn state transition'); END;
CREATE TRIGGER turn_identity_immutable BEFORE UPDATE OF conversation_id, repository_id, ordinal, prompt,
  submitted_by, client_request_id ON turns
BEGIN SELECT RAISE(ABORT, 'turn identity is immutable'); END;

CREATE TRIGGER interaction_resolves_once BEFORE UPDATE ON interactions
WHEN OLD.state <> 'pending'
BEGIN SELECT RAISE(ABORT, 'interaction already resolved'); END;
```

- Conversations are archived, never deleted. A maintenance purge command is the only exception: it drops and recreates the two `events_no_*` triggers inside one transaction.
- First-answer-wins is `UPDATE interactions SET state = 'answered', ... WHERE id = ? AND state = 'pending'`. Exactly one caller sees `changes = 1`, and the others get `409`.

### Event payloads

`packages/shared` (new workspace) defines every event payload as a zod schema, keyed by `type` and `schema_version`. It exports TypeScript types and generated JSON Schema for non-TypeScript clients.

- The server validates on write with `.strict()` (unknown keys rejected). A failed validation is a bug: the raw ACP message goes to `acp_raw`, and an `error` event records the failure, so nothing is silently dropped.
- Clients validate on read. An unknown `type` or newer `schema_version` renders as a generic "unsupported event" row, not a crash.
- Raising a payload's version adds a schema next to the old one. Old rows are never rewritten.

Main payloads (v1):

| Type | Payload |
| --- | --- |
| `user_message` | `{ content: AcpContentBlock[] }` |
| `assistant_message` | `{ segmentId, text }` (one row per closed segment; see streaming) |
| `assistant_thought` | `{ segmentId, text }` |
| `tool_call` | `{ toolCallId, parentToolCallId?, agentName?, kind, title, locations[], rawInput, diff?: { path, oldText, newText }[] }` |
| `tool_update` | `{ toolCallId, status: 'in_progress' \| 'completed' \| 'failed', output?, rejected?: boolean }` |
| `permission_requested` | `{ interactionId, toolCallId, title, kind, options: { optionId, kind, name }[], command?, diff? }` |
| `permission_resolved` | `{ interactionId, optionId, outcome: 'answered' \| 'auto_answered' \| 'cancelled', reason? }` |
| `turn_started` / `turn_ended` | `{ ordinal, hostId }` / `{ ordinal, state, stopReason, usage? }` |
| `settings_changed` | `{ modelId?, allowAll? }` |
| `session_rebound` | `{ previousSessionId, sessionId, reason }` |

## Sync protocol

### Writes (REST, all idempotent)

| Endpoint | Body | Result |
| --- | --- | --- |
| `POST /api/repositories/:id/conversations` | `{ clientRequestId, prompt, modelId?, allowAll? }` | `201 { conversationId, turnId }` |
| `POST /api/conversations/:id/turns` | `{ clientRequestId, prompt }` | `202 { turnId, state }`. Repeating a `(clientId, clientRequestId)` pair returns the original turn. |
| `DELETE /api/turns/:id` | none | Cancels a queued turn, or `409` if it already started |
| `POST /api/turns/:id/cancel` | none | `running → cancelling`. Sends `session/cancel`, then escalates to SIGKILL after 5 s. |
| `POST /api/interactions/:id/answer` | `{ optionId }` | `200`, or `409 { answeredBy, answer }` if another client answered first |
| `PATCH /api/conversations/:id` | `{ title?, modelId?, allowAll?, status? }` | Appends `settings_changed` or `conversation_renamed` |

Every request carries an `X-Jarvis-Client` header, which is the client ID. It is a label for attribution only, not authentication. Jarvis must still be reachable only from localhost or a private network.

### Reads (WebSocket)

`GET /ws/conversations/:id?after=<sequence>`:

1. The server sends `event` frames for every row with `sequence > after`, in order.
2. If a turn is running, the server sends one `segment_snapshot` frame per open segment: `{ turnId, segmentId, kind, text }`.
3. Live frames follow:
   - `event`: persisted, with `sequence`.
   - `delta`: `{ segmentId, offset, text }`. Ephemeral and not persisted. `offset` is the byte position in the segment, so a client can drop deltas it already has.
   - `presence`: `{ clients: { id, label, kind }[] }`.
   - `turns`: the current queued and running turns.

The client keeps `lastSequence`. If an `event` frame arrives with `sequence !== lastSequence + 1`, the client reconnects with `after=lastSequence`. Persisted events are never missed or applied twice.

`GET /ws/repositories/:id` sends the conversation list, turn queue, and agent host state for the repository dashboard. `GET /ws/hub` sends the same data across all repositories, for the GNOME extension.

### Streaming and persistence

ACP sends text in very small chunks. The runtime keeps one open segment per assistant message or thought stream:

- Each chunk is broadcast immediately as a `delta`.
- The segment is persisted as one `assistant_message` or `assistant_thought` event, and a new segment begins, when:
  - a tool call starts,
  - the turn ends, or
  - 5 seconds have passed since the segment was last persisted (a crash-safety checkpoint).
- Clients join consecutive segments of the same kind within a turn when rendering. A crash therefore loses at most 5 seconds of streamed text from the Jarvis log. The CLI session still has the full text for model context.

## Lifecycles

### Turn

```mermaid
stateDiagram-v2
  [*] --> queued: submit
  queued --> running: repository idle, host ready
  queued --> cancelled: DELETE
  running --> cancelling: cancel
  running --> completed: stopReason end_turn
  running --> failed: error
  running --> interrupted: host crash or server restart
  cancelling --> cancelled: stopReason cancelled
  cancelling --> interrupted: SIGKILL escalation
```

The scheduler is one loop per repository. When the running turn ends, it starts the oldest queued turn for that repository: it ensures a ready host, calls `session/load` if the host does not already hold the conversation's session, appends `user_message` and `turn_started`, then calls `session/prompt`. `user_message` is appended when the turn starts, not when it is queued, so the log reads in the order the agent saw the messages. Queued prompts appear in the `turns` frame until then.

### Server restart recovery

All of this runs in one transaction before the HTTP listener opens:

1. Live `agent_hosts` rows are marked `crashed`. Leftover process groups found by PID are killed.
2. `running` and `cancelling` turns become `interrupted`, with a `turn_ended { stopReason: 'server_restart' }` event.
3. Pending interactions become `cancelled`, with a `permission_resolved { outcome: 'cancelled', reason: 'server_restart' }` event.
4. Open segments are already persisted up to the last checkpoint.

Queued turns survive and run once the scheduler starts.

### Lost Copilot sessions

If `session/load` fails because the CLI no longer has the session, the conversation stays readable. The next turn starts a new Copilot session, seeded with a summary of the Jarvis log, and appends `session_rebound`. The UI marks the boundary, so the user knows earlier tool context is gone.

## Host conversations started outside Jarvis

Conversations started in a plain host terminal with `copilot` are imported, not shared live:

- A periodic `session/list` finds Copilot sessions whose `cwd` is inside a registered repository and that have no matching `copilot_session_id`. Each is recorded as a conversation with `origin = 'imported'` and `status = 'read_only'`, and its events are backfilled from a `session/load` replay.
- **Adopt** changes the status to `open` once no other `copilot` process has the session open, so Jarvis becomes its only writer.
- To make every host conversation shareable from the start, start it from a Jarvis client (`jarvis chat`) rather than plain `copilot`.

## Clients

| Client | Scope |
| --- | --- |
| PWA | Phone, laptop, and host browsers. Repository list, conversations per repository, turn queue, approvals, live streaming. |
| `jarvis chat [repo] [--conversation id]` | Terminal client in a new `apps/cli` workspace. Attaches to the most recent open conversation or starts one. Shows streaming text, diffs, and approval prompts inline. |
| `jarvis acp` | Optional ACP agent bridge on stdio, so ACP-capable editors can join a conversation. |
| GNOME extension | Reads `/ws/hub` for per-repository activity. |

## Phases

| Phase | Deliverable | Exit check |
| --- | --- | --- |
| 0. Spike | Verify: several sessions in one process; per-process skill directories; `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` handling of `.instructions.md`; `session/cancel` behavior; `session/load` while another process holds the session. Also verify subagent fan-out over ACP: how subagent tool calls appear (any parent link or agent name in `_meta`), whether permission requests arrive concurrently, and whether `session/cancel` stops running subagents. Plus the open items in [COPILOT_CLI_BACKEND.md](COPILOT_CLI_BACKEND.md). | Each item has an observed answer recorded here. `parentToolCallId` and `agentName` stay optional until the spike shows where they come from. |
| 1. Schema | `packages/shared` payload schemas, new migration, `Store` methods, all triggers | Store tests try every invariant violation and expect a database error: gaps, duplicate submits, illegal transitions, two running turns in one repository, double answers, duplicate ACP request IDs, updates to events. A positive test covers several pending interactions in one turn. |
| 2. Hub | Profiles, agent host manager, per-repository scheduler, ACP runtime, restart recovery, REST and WebSocket APIs | Server tests on the fake ACP agent: two clients on one conversation, queue order, first-answer-wins, reconnect with `after`, crash mid-segment, restart recovery, lost session rebound |
| 3. PWA | Conversation list per repository, live view, queue, approvals, presence, profile editor | Web tests, Playwright with two browser contexts on one conversation |
| 4. Terminal client | `jarvis chat` | Terminal and browser on one conversation; an approval answered in one resolves in the other |
| 5. Import and cleanup | Host session import and adopt, removal of `tasks`, `task_events`, and the VS Code worker agent path | Full validation suite |

## Decisions

Recorded 2026-11-02:

1. **Parallel work.** One running turn per working tree. Jarvis does not create worktrees; separate worktrees are already the user's practice. Subagent fan-out within a turn must work. See Concurrency rules.
2. **Profiles.** Split into `default` and `work`. `work` is assigned automatically to the user's work repositories by origin remote.
3. **Retention.** Conversations are archived and removed only by a manual purge.
