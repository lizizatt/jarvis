# Copilot CLI Backend

Status: proposal. Date: 2026-11-02. [JARVIS_AGENT_HUB.md](JARVIS_AGENT_HUB.md) replaces this document's task-based data model, shared-conversation behavior, and profile handling. Where the two disagree, the hub document wins.

## Summary

Run every Jarvis task through the official GitHub Copilot CLI in Agent Client Protocol mode (`copilot --acp`), owned by the Jarvis server. Remove agent execution from the VS Code worker extension, and drop the one-shot `copilot -p --allow-all` path.

The CLI already provides an agent loop, file and shell tools, session persistence, model selection, and per-tool permission requests. Jarvis rebuilds each of these in the worker ([agent.ts](../../apps/vscode-worker/src/agent.ts), [tools.ts](../../apps/vscode-worker/src/tools.ts), [command.ts](../../apps/vscode-worker/src/command.ts)) and in the server's history replay (`modelHistory()` in [workers.ts](../../apps/server/src/workers.ts)).

## Current workarounds

| Workaround | Where | Cost |
| --- | --- | --- |
| Hand-written agent loop over `vscode.lm` with six custom tools | `apps/vscode-worker/src/agent.ts`, `tools.ts`, `command.ts` | We own tool safety, path validation, process-group cancellation, and the system prompt. Tools are weaker than Copilot's built-in tools. |
| A VS Code window must stay open for each repository | `WorkerManager.dispatch()` requires an exact `workspaceRoots` match | No window means no task. Every extension update means reloading every window, which interrupts turns. |
| History rebuilt as plain user/assistant text every turn | `modelHistory()` in `apps/server/src/workers.ts` | Tool results and file context from earlier turns are lost. The prompt grows each turn. |
| `ask_user` ends the turn; the answer starts a new turn | `ask_user` in `tools.ts` | The model loses its in-flight state. Approvals do not gate any real action. |
| CLI fallback runs with `--allow-all` | `launch()` in [tasks.ts](../../apps/server/src/tasks.ts#L122-L128) | No approvals. Raw JSONL is stored without normalization. |
| Chat metadata round-trip to link the `@jarvis` participant to tasks | `apps/vscode-worker/src/worker.ts` | Depends on `ChatContext.metadata` behavior. See [VSCODE_CHAT_STATE_OBSERVABILITY.md](VSCODE_CHAT_STATE_OBSERVABILITY.md). |
| Model list comes from whichever worker is connected | `assertModelAvailable()` in `tasks.ts` | The model picker is empty without a window. |

## Verified CLI behavior

Checked on 2026-11-02 with Copilot CLI 1.0.78 against a disposable repository in `/tmp`, using a JSON-RPC client over stdio:

- Inference is now allowed by organization policy. The previous denial no longer applies.
- `initialize` reports `loadSession: true`, `sessionCapabilities: { close, list }`, image and embedded-context prompts, and HTTP/SSE MCP servers. `authMethods` names `copilot login`.
- `session/new { cwd }` returns `sessionId` and `models.availableModels`. Each model includes `_meta.copilotUsage` (for example `0.33x`, `1x`, `15x`) and `copilotEnablement`.
- `session/prompt` streams `session/update` notifications: `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `usage_update` (context used and size), `config_option_update` (mode and model), and `available_commands_update`. It resolves with `stopReason` and token usage.
- Without allow flags, a file write sends `session/request_permission` to the client. The request carries the tool call, a unified diff, and the options `allow_once`, `allow_always`, and `reject_once`. Choosing `reject_once` produced `tool_call_update { status: "failed", rawOutput.code: "rejected" }`, and the file was not written.
- `tool_call` for edits includes `kind: "edit"`, `locations`, and `content: [{ type: "diff", path, oldText, newText }]`.
- The CLI loaded the user's personal `~/.copilot` instructions inside the Jarvis-spawned session.
- `session/list` returns every CLI session on the host as `{ sessionId, cwd, title, updatedAt }`. It accepts an optional `cwd` filter. VS Code Copilot Chat panel conversations do not appear in it.
- `session/load` in a new process, after the original process had exited, replayed the full history as `session/update` notifications: `user_message_chunk`, `agent_message_chunk`, `tool_call` with diffs, and `tool_call_update` results. Thought chunks were not replayed. The response also included the model list.

Not yet verified (Phase 0):

- `session/cancel` latency and the resulting `stopReason`.
- Whether `session/load` is safe while another CLI process, such as an interactive terminal session, still has the same session open.
- How the CLI `ask_user` tool surfaces over ACP. It might appear as a permission request, as an elicitation, or not at all.
- Changing the model mid-session: `session/set_config_option` versus a `--model` flag at spawn time.
- Whether one process can host sessions for several repositories (`cwd` is per session), and its memory footprint.
- Whether personal instructions can be isolated without `--no-custom-instructions`, which also disables repository `AGENTS.md`.
- Whether `plan` updates appear in agent mode.
- Whether the CLI sends `session/request_permission` for every shell command, including `git push`, once read-only tools are pre-allowed.
- How broadly `allow_always` applies: to one exact command, to a command prefix such as `shell(git push)`, or to the whole tool.
- Whether `--deny-tool` overrides `allow_always`, and how it matches `shell(git push --force)` patterns.

## Proposed architecture

```mermaid
flowchart LR
  PWA[React PWA] -- REST / WS --> Server[Fastify server]
  GNOME[GNOME extension] -- /api/agents --> Server
  Server -- spawn, stdio JSON-RPC --> CLI1["copilot --acp<br/>(repo A)"]
  Server -- spawn, stdio JSON-RPC --> CLI2["copilot --acp<br/>(repo B)"]
  Server --> DB[(SQLite)]
```

### Runtime boundary

Add an `AgentRuntime` interface inside `apps/server`. `TaskManager` keeps ownership of lifecycle, states, the follow-up queue, stop, and push notifications. The runtime owns only the agent process.

```ts
interface AgentRuntime {
  models(repository: Repository): Promise<ModelMetadata[]>;
  startTurn(task: Task, repository: Repository, prompt: string, sink: TurnSink): RunningAgentTurn;
}
interface RunningAgentTurn {
  cancel(): void;                       // graceful; TaskManager escalates after timeout
  answer(questionId: string, response: string): boolean;
  readonly done: Promise<'completed' | 'failed' | 'stopped' | 'interrupted'>;
}
```

`AcpCopilotRuntime` is the production implementation. A `FakeAcpAgent` fixture speaking the same JSON-RPC replaces [agent.mjs](../../apps/server/test/fixtures/agent.mjs) for server tests, e2e, and `tools/sandbox-smoke.mjs`.

### Process model

- Run one `copilot --acp` process per repository with an active or waiting task. Spawn it with `cwd = repository.path`, `detached: true` (for process-group kill, as today), `--no-auto-update`, `--no-remote-export`, and `--no-color`. Do not pass `--allow-all`.
- Stop the process after a configurable idle period (default 10 minutes) once no turn is active and no permission is pending.
- Keep the existing one-active-task-per-repository constraint, so one process serves at most one prompt at a time.
- At server startup, run `copilot --version` and the `initialize` handshake once. Report the CLI version, auth state, and capabilities in `/api/health`. Refuse the backend with a clear diagnostic if `loadSession` is missing or `protocolVersion` changes.

### Sessions and follow-ups

- On a conversation's first turn, call `session/new` and store the returned ID in `conversations.copilot_session_id` (see the hub schema).
- Send follow-ups as `session/prompt` on the live process. If the process has exited, respawn it and call `session/load(nativeSessionId)` first.
- Delete `modelHistory()`. The CLI owns conversation history and compaction.
- A follow-up sent during an active turn is queued, not used to cancel the turn. See Shared conversations.

### Policy and instructions

- Send `JARVIS_POLICY` once, as a leading text block of the first prompt in each session, rather than prefixing every turn.
- Repository `AGENTS.md` files keep loading through the CLI's normal custom-instruction support.
- Personal instructions, skills, and the wiki are intentional. Each repository's profile configures them; see Profiles in the hub document.

### Permissions and approvals

The main behavior change is that approvals become real gates.

1. The CLI sends `session/request_permission`. The runtime keeps the JSON-RPC request open, stores it as a pending approval keyed by `questionId = toolCall.toolCallId`, and emits a normalized `question` event: `requiresApproval: true`, `choices` taken from `options[].name`, plus the title, kind, and diff or command.
2. Worker activity becomes `needs-input`, and the existing "Agent needs input" push notification fires.
3. `POST /api/tasks/:id/messages { kind: 'approval', questionId }` resolves the open request with the matching `optionId`. The turn continues in the same model state.
4. Stop, cancel, or server shutdown answers pending requests with `{ outcome: "cancelled" }`.
5. Pending approvals do not survive a server restart. The task becomes `interrupted` and can be resumed with `session/load`.

Default mode: auto-allow read-only tools (`--allow-tool`), and prompt for everything else.

#### Allow all

The PWA has an **Allow all** toggle on each task. It also has a per-repository default for new tasks. When the toggle is on, every request is approved, including `git push`. Branch protection on the remote is what guards protected branches.

Force pushes are never allowed, in any mode. Do not implement this toggle with the CLI's `--allow-all`, because that flag stops permission requests from reaching Jarvis. Instead, the CLI keeps running in prompt mode, and the Jarvis runtime answers each `session/request_permission` itself:

- **Force push:** answer `reject_once` and emit a `policy_denial` event. Force push means `--force`, `-f`, `--force-with-lease`, `--force-if-includes`, `--mirror`, `--delete` / `-d`, `:branch` deletion refspecs, `+` refspecs, and `--no-verify`. Check the raw command, including commands inside `bash -c`, `sh -c`, and `env` wrappers.
- **Anything else:** answer `allow_once`, record the approval as an `approval` event with `auto: true`, and send no push notification.

Turning the toggle on resolves any pending requests the same way. Turning it off affects the next request. The CLI process does not need to restart.

Text matching cannot catch every force push. A script file, an alias, or another git client could still issue one. Two more layers sit underneath:

1. **Git hook.** Spawn the CLI with `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n` so that `core.hooksPath` points to a Jarvis-owned directory. That directory holds a `pre-push` hook that rejects ref deletions and non-fast-forward updates (`git merge-base --is-ancestor <remote> <local>` fails). The hook then runs the repository's original hooks. This works no matter how the shell builds the push, but `--no-verify` skips it, which is why the runtime filter rejects that flag.
2. **Remote ruleset.** The only guarantee an agent cannot get around is a GitHub ruleset that blocks force pushes on all branches (`~ALL`). Branch protection on `main` alone does not cover feature branches. Recommend this ruleset for every repository registered with Jarvis, and show a warning in the repository view when `gh api` reports that it is missing.

Also pass `--deny-tool` for the force-push patterns in every mode. Phase 0 must confirm that `--deny-tool` overrides other approvals.

When the user chooses `allow_always` on an approval card, Jarvis passes it to the CLI. The CLI may then approve matching later requests itself, without asking Jarvis, for the rest of that CLI session. The force-push filter does not see those later commands. In that case, only `--deny-tool`, the `pre-push` hook, and the remote ruleset block force pushes.

If Phase 0 shows that `--deny-tool` does not override `allow_always` for force-push patterns, Jarvis must handle this itself. For `allow_always` on any shell command containing `git`, Jarvis sends `allow_once` to the CLI and remembers the approval. Later matching requests are then still checked by the force-push filter first.

### Event normalization

Normalize ACP updates on the server into a versioned Jarvis event schema, and store the raw update alongside for debugging. The server normalizes, rather than the web app, because the PWA, GNOME extension, and push notifications all need the same meaning. Today `requiresUserInput()` regex-matches raw event types.

| ACP | Jarvis event |
| --- | --- |
| `agent_message_chunk` | `message` (assistant). Coalesce chunks per message for storage; stream deltas over WS. |
| `agent_thought_chunk` | `thinking` (new, collapsed by default) |
| `tool_call` / `tool_call_update` (`kind: edit`) | `tool` + `file_change` with diff |
| `tool_call` / `tool_call_update` (`kind: execute`) | `command` (started, output, finished) |
| other `tool_call` kinds | `tool` |
| `plan` | `plan` (new) |
| `session/request_permission` | `question` with `requiresApproval` |
| `usage_update`, prompt `usage` | `usage` (new; context bar and token totals) |
| `available_commands_update`, `config_option_update` | not persisted; cached for the model and mode pickers |

Coalescing matters: in the probe, each `agent_thought_chunk` carried only a few tokens. Storing one SQLite row per chunk would multiply event volume compared with the worker today.

### Models

- `GET /api/models?repositoryId=` returns `availableModels` from the runtime, including the `copilotUsage` multiplier so the picker can show cost.
- Cache models per server, and refresh on `config_option_update` or after an hour.
- `assertModelAvailable()` checks against this list instead of worker metadata.

### Activity and presence

- Replace the worker-centric `/api/workers` with `/api/agents`. It lists per-repository runtime state: `{ repositoryId, pid, cliVersion, activity: idle | thinking | needs-input, nativeSessionId }`.
- The GNOME extension switches its activity source to this list. It keys on repository instead of worker.
- Window presence (focused or active VS Code window) is the only feature that still needs code inside VS Code. See decision 1.

### Shared conversations

See [JARVIS_AGENT_HUB.md](JARVIS_AGENT_HUB.md). Two alternatives were ruled out:

- The CLI's `--remote` option: organization policy reports that remote sessions are not enabled (checked 2026-11-02).
- Forking Copilot: the CLI is a proprietary package. Forking the VS Code Copilot Chat extension would not share sessions with the CLI.

## VS Code extension decisions

1. **Presence companion.** Option A: delete the extension and keep GNOME activity without window highlighting. Option B (recommended if window highlighting is still valued): shrink it to a presence-only extension with no `vscode.lm` use, no tools, and no turns. It sends only `{ windowPid, workspaceRoots, presence }`.
2. **`@jarvis` chat participant.** Recommend removing it. A chat participant can only reply to requests typed in its own VS Code window, so it cannot show messages or approvals that come from other clients. The terminal client and the PWA replace it. This also removes the `ChatContext.metadata` workaround.
3. **`JARVIS_AGENT_BACKEND`.** Values become `acp` (default) and `fake` (tests). Drop `worker`, `cli`, and `auto` after Phase 4.

## Phases

| Phase | Deliverable | Exit check |
| --- | --- | --- |
| 0. Spike | Extend the `/tmp` probe to resolve every "Not yet verified" item. Record the answers in this document. | Each open item has an observed answer. |
| 1. Runtime | `AgentRuntime`, `AcpCopilotRuntime`, `FakeAcpAgent`, event normalizer, Allow-all auto-approver, force-push filter, `pre-push` hook, behind `JARVIS_AGENT_BACKEND=acp` | `npm test --workspace @jarvis/server`: lifecycle, cancel escalation, follow-up queue, permission approve/deny/cancel, Allow all approving `git push` and rejecting each force-push form, hook rejecting a non-fast-forward push to a local bare remote in `/tmp`, process crash, `session/load` resume, oversized-line handling |
| 2. PWA | Approval card with diff and allow once/always/deny, Allow all toggle (per task, plus per-repository default), missing force-push ruleset warning, thinking and plan rendering, usage display, model picker with cost, queued follow-ups, first-answer-wins approvals, sender labels | `npm test --workspace @jarvis/web`, Playwright e2e on the fake agent, including two browser contexts on one task |
| 3. Default switch | `acp` becomes the default. `/api/agents` added. GNOME extension reads it. `sandbox-smoke` uses the fake ACP agent. | Full validation suite. One live, opt-in contract test (`JARVIS_LIVE_COPILOT=1`) in a `/tmp` repository. |
| 4. Removal | Delete worker agent code, protocol v2 turn/cancel/event messages, `modelHistory()`, the `-p` launch path, and `JsonLineParser` (if unused). Apply decisions 1 and 2. Update README, CONFIGURATION, DEPLOYMENT, GETTING_STARTED. | Lint, typecheck, test, build. No `vscode.lm` references remain. |
| 5. Terminal client | `apps/cli` with `jarvis chat`, a read-only host-session viewer in the PWA, and optionally `jarvis acp` | Tests against the fake agent: a terminal client and a browser share one task, and an approval answered in one resolves in the other |

Each phase is a separate PR. Existing Jarvis tasks are not migrated. Phase 3 drops the old `tasks` and `task_events` rows with a schema version bump, and Phase 4 deletes the web normalizer for old `agent_event` shapes.

## Risks

- **CLI and ACP drift.** ACP and the CLI's `_meta` fields are still changing. Pin the CLI version in deployment docs, keep `--no-auto-update`, check capabilities at startup, and keep the contract test.
- **Auth and policy.** Login expiry or a policy reversal shows up as a CLI error, not a missing worker. Surface `authMethods` and the CLI's error in `/api/health` and in the task, and extend `diagnosePolicy()` to cover ACP errors.
- **Cost.** Models differ by up to 45x (0.33x to 15x). Show the multiplier and default to a mid-cost model.
- **Wider default tool surface.** The CLI includes a GitHub MCP server and URL fetch by default. Consider `--disable-builtin-mcps` and a URL allowlist as defaults, enabled explicitly per repository.
- **Process lifetime.** A CLI process that hangs on cancel still needs the existing 5-second escalation to SIGKILL of the process group.
- **Exposure.** Approvals reduce, but do not remove, the shell-exposure risk already noted in AGENTS.md. With Allow all on, anyone who can reach the PWA can push. Jarvis must still bind only to localhost or a private network.
- **Force-push bypass.** The local layers stop accidental and ordinary force pushes, not a determined agent. For example, an agent could write a script that calls `git push --no-verify -f`. Only the remote ruleset is absolute.
