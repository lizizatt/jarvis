# Quick Chat

Status: proposal, revision 2. Date: 2026-11-04. Mock: [quick-chat-mock.html](quick-chat-mock.html).

This initiative also delivers approvals: the ACP runtime and approval cards planned in [COPILOT_CLI_BACKEND.md](COPILOT_CLI_BACKEND.md#permissions-and-approvals). Quick chats are the first user of that runtime.

## Goal

Start a one-off agent chat without choosing a repository. Typical requests:

- "Install this skill: <link>"
- "Empty my trash"
- "Convert these PDFs to text and tell me which mention invoices"

Each quick chat gets a fresh sandbox folder as its working directory, loads the user's skills, instructions and wiki, and lasts until the user deletes it. Deleting the chat deletes the sandbox.

Inside the sandbox the agent acts freely. Anything that reads or changes the machine outside the sandbox waits for the user's approval in the Jarvis web UI.

Entry points:

1. A **Quick chat** composer at the top of the Jarvis home screen.
2. A right-click menu on the trans flag in the GNOME top bar. It dispatches the prompt without opening or focusing any window. Approvals, questions and follow-ups happen in the web UI.

## Terms

| Term | Meaning |
| --- | --- |
| Quick chat | One sandbox plus one task. Shown in its own list, not among repositories. |
| Sandbox | `~/.jarvis/quick-chats/<id>/`. A fresh git repository owned by exactly one quick chat. |
| Checkout | An existing registered repository. Unchanged by this proposal. |

## Behavior

### Create

1. The user types a prompt and submits it. No sandbox exists before submission, so abandoned drafts leave nothing behind.
2. The server creates `~/.jarvis/quick-chats/<uuid>/` with mode `0700`, runs `git init`, writes `AGENTS.md` and `.jarvis-quick-chat` (contains the id), and commits them.
3. The server inserts a repository row with `kind = 'quick'` and a name taken from the first line of the prompt (trimmed to 60 characters).
4. The server starts a task in that repository with the prompt.
5. The PWA navigates to `/quick/<id>`. The GNOME menu opens nothing; see [GNOME extension](#gnome-extension).

The sandbox is a git repository so that the existing status, diff and file views work unchanged and show exactly what the agent left in the sandbox.

### Skills and instructions

Quick chats run on the ACP runtime (`copilot --acp`), one process per quick chat, with `cwd` set to the sandbox. They never use the VS Code worker, which needs an open VS Code window on the repository path.

Quick chats use the `work` profile from [JARVIS_AGENT_HUB.md](JARVIS_AGENT_HUB.md#profiles-skills-instructions-wiki):

| Source | How it loads |
| --- | --- |
| `~/.copilot/skills/`, `~/.agents/skills/` | CLI personal skill locations |
| `~/.claude/skills/` | Not a CLI personal location. The sandbox gets a `.claude/skills` symlink to it, which the CLI loads as project skills (verified, see [Phase 0 results](#phase-0-results)). |
| `~/.copilot/copilot-instructions.md`, `~/.copilot/instructions/` | CLI default, plus `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` |
| Work wiki and the three skill directories | Passed with `--add-dir`. The CLI then reads them without a request but still asks before writing (verified). |
| Sandbox `AGENTS.md` | CLI repository instructions |

The process also gets `--disallow-temp-dir` and `TMPDIR=<sandbox>/.tmp`. Without `TMPDIR`, the CLI read `/tmp` files without asking even with `--disallow-temp-dir` (verified).

Seeded `AGENTS.md`:

```markdown
# Quick chat sandbox

This folder is a disposable Jarvis sandbox. It is deleted when the user deletes this chat.

- Use this folder for downloads, scratch files and intermediate output.
- The request may target the rest of the machine, for example installing a skill
  into ~/.copilot/skills or emptying the trash. Do that work in place.
- Never leave anything the user wants to keep only in this folder. Say where you put it.
- If the request is ambiguous, stop and ask. The user replies in this chat.
- Reading is pre-approved almost everywhere: files, searches, read-only shell commands
  such as cat, grep, rg, git log/diff/show and gh pr view/list. Look things up freely.
- Writing outside this folder, running other programs and fetching links the user did
  not give need the user's approval. Prefer one clear command over a chain, and say
  why you need it, so the approval card is easy to judge.
- If the user denies a request, say what you were trying to do and ask how to proceed.
```

### Questions

The CLI's `ask_user` tool is not available over ACP (verified), so questions cannot block a turn. The agent ends its turn with the question and the reply is a normal follow-up in the same session, sent from the web UI.

## Approvals

This replaces the one-shot `copilot -p --allow-all` launch with the ACP runtime from [COPILOT_CLI_BACKEND.md](COPILOT_CLI_BACKEND.md#permissions-and-approvals). The CLI runs without allow flags. It reads the sandbox and `--add-dir` directories on its own, and sends `session/request_permission` for every write, every shell command (even `ls` in the sandbox), and every read elsewhere. Jarvis answers each request itself, either automatically from a policy or by asking the user.

### Policy

Each request is classified once, in order. The first matching rule wins.

| # | Request | Quick chat | Repository (default) |
| --- | --- | --- | --- |
| 1 | Force push, in any form listed in the CLI backend doc | Reject, `policy_denial` event | Reject |
| 2 | File edit, create or delete where every path resolves inside the sandbox | Allow, logged as `auto: sandbox` | Ask |
| 3 | File read or search anywhere, unless a path looks like a secret (see the read-only check) | Allow, logged as `auto: read-only` | Same |
| 4 | Shell command that passes the sandbox check below | Allow, logged as `auto: sandbox` | Ask |
| 4a | Shell command that passes the read-only check below | Allow, logged as `auto: read-only` | Same |
| 5 | URL fetch of a URL that appears verbatim in a user message | Allow, logged | Ask |
| 6 | Matches an "Allow for this chat" rule the user granted | Allow, logged as `auto: rule` | Same |
| 7 | Anything else: writes outside the sandbox, other shell commands, other URLs, secret reads, MCP tools | Ask | Ask, or allow if the task's Allow all is on |

Quick chats have no Allow all toggle. Reads run freely; every write outside the sandbox is checked.

Paths are resolved one component at a time with `realpath` (new files keep their nonexistent tail), so symlinks out of the sandbox count as outside. A tool might instead apply `..` lexically, so a path must be inside under both readings.

### Sandbox check for shell commands

A shell command cannot be proven to stay inside a folder. The check is deliberately narrow and asks whenever it is unsure. It auto-allows a command only if all of these hold:

- The working directory is the sandbox. Shell requests carry no `cwd`; the CLI reports it only in each finished command's `rawOutput.contents[].cwd`. Jarvis tracks the last reported `cwd` and auto-allows no shell command while it is outside the sandbox, since a user-approved `cd` could carry over.
- It parses as simple commands joined by `&&`, `||`, `;` or `|`. Command substitution, backticks, `$`, braces, parentheses, `[` globs, globs that can match `..` (`.*`), here-docs, background `&`, and multi-line commands all fail the check.
- Every program is on a fixed list: `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `rg` (without `--pre`), `find` (without `-exec`, `-ok`, `-delete`, `-fprint*`, `-fls`), `file`, `stat`, `du`, `mkdir`, `touch`, `cp`, `mv`, `rm`, `ln`, `tar` (without `-P`, `-I`, `-F`, `--to-command`, compress-program or script options, or remote `host:` archives), `sort` (without `--compress-program`), `sha256sum`, `echo`, `printf`, `pwd`, and `curl`/`wget` with only output and quiet options, fetching a URL under one the user gave.
- `git` is not on the list: the agent can write `.git/config` and hooks inside the sandbox, so any `git` command could run arbitrary programs. `unzip` is not on the list because of archive symlink escapes; GNU `tar` defers symlinks it extracts.
- Every non-option argument, every `--option=value` value, and every redirection target resolves inside the sandbox. `2>/dev/null` is allowed. A short option with a path glued on (`-t/etc`) fails.
- No `sudo`, `pkexec` or `doas`.

Interpreters (`python3`, `node`, `bash script.sh`, `make`) always ask, because the check cannot see what they do. The approval card says so.

The check is a convenience filter. It is not a security boundary: an auto-allowed command can only be one of the listed programs acting on sandbox paths.

### Read-only check for shell commands

A segment that fails the sandbox check is auto-allowed anywhere, in quick chats and repository tasks, if it only reads:

- The program is `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `rg`, `find`, `file`, `stat`, `du`, `df`, `pwd`, `echo`, `printf`, `sort` (without `-o`), `uniq` (without an output file), `cut`, `tr`, `nl`, `diff`, `cmp`, `comm`, `basename`, `dirname`, `realpath`, `readlink`, `which`, `whoami`, `id`, `date` (without `--set`), `uname`, `hostname` (without an argument), `tree` (without `-o`), `jq`, `sha256sum`, `md5sum`, `column`, `ps`, `true` or `cd`; the `find`, `rg` and `sort` limits of the sandbox check still apply.
- `git` runs only a read subcommand (`status`, `log`, `show`, `diff`, `blame`, `rev-parse`, `ls-files`, `grep` and similar; `branch`, `tag`, `remote`, `stash`, `worktree`, `reflog` and `config` only in their listing forms). Global options other than `-C`, `--no-pager`, `--git-dir=` and `--work-tree=` ask, because `-c` can run programs. `--output` and `--ext-diff` ask.
- `gh` runs `pr view|list|status|checks|diff`, `issue view|list|status`, `repo|run|release|workflow view|list`, `label list`, `auth status`, `search`, or `gh api` with GET and no fields. `--web` asks.
- Or it starts with a trusted read-only prefix: `python3 <board tool> age|path|jira`.
- No redirection except to `/dev/null`.
- No argument, glued option value or the working directory looks like a secret: `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gh`, `~/.config/jarvis`, `~/.atlassian_token`, `~/.netrc`, `~/.git-credentials`, browser profiles, keyrings, VS Code and Copilot session storage, `.env*`, `id_rsa`-style keys and `*.pem|key|p12|pfx`. An unquoted glob in a path asks, since it could expand into one of these.
- A recursive search (`rg`, `find`, `tree`, `du`, `grep -r`, `ls -R`) rooted at `~` or one of its ancestors asks.

A `cd` updates the working directory for the rest of the chain, for both checks. URL fetches are not part of this: an arbitrary fetch could carry what was read to another host, so fetches still need a link the user gave.

### Approval card

The card shows:

- what is asked: the command, or the file paths with a diff;
- why it was not auto-allowed, in one line ("Writes outside the sandbox: `~/.copilot/skills/anatomy/`", "Runs `gio`, which is not on the sandbox list");
- three buttons: **Allow once**, **Allow for this chat**, **Deny**.

**Allow for this chat** stores a rule on the conversation: for shell, the program and a plain subcommand (`gio trash`); for files, the folder shown, read or write. It is offered only when such a rule is narrow: never for a lone program, for interpreters, `sudo`, `rm`, `git`, `curl` and similar, or for `$HOME` itself or folders outside it. A chained command can mix rule-matched and sandbox-safe parts. Jarvis sends `allow_once` to the CLI and applies the rule itself, so later requests still pass rule 1 first. It never sends the CLI's `allow_always`.

Deny sends `reject_once`. The CLI marks the tool call `failed` with `code: "rejected"` and the turn ends normally (`end_turn`). In the spike the model sometimes said nothing afterwards, so the chat always shows the denial itself. The user can then type a reply.

Auto-allowed actions appear in the chat as a single muted line each ("auto · in sandbox"), so the record is complete but the approvals stand out.

### Notifications

A pending approval sets the chat to **Needs you**. That fires the existing push notification, a GNOME notification, and a gold dot on the top-bar flag. When a turn ends, the chat becomes **Replied**, which fires a quieter notification and no dot. A question is just a reply that ends in a question. All of them link to the chat in the web UI.

### List and retention

- Quick chats never expire. The home screen lists them newest first with state (Running, Needs you, Replied), age and sandbox size.
- `GET /api/repositories` excludes `kind = 'quick'`, so repository lists and GNOME heartbeats are unchanged.
- Quick chats run in parallel. Each has its own sandbox, so the one-active-task-per-repository rule is not a constraint.

### Delete

1. If the task is active, the confirmation says so and deletion stops it first. Pending approvals are answered `cancelled`.
2. The server resolves the sandbox real path and refuses unless all hold:
   - its parent is the real path of `~/.jarvis/quick-chats/`;
   - its basename is the quick chat's UUID;
   - it is a directory, not a symlink;
   - `.jarvis-quick-chat` exists and contains the same id.
3. The server removes the sandbox recursively, then deletes the repository row. Tasks and events cascade. Recursive removal deletes symlinks such as `.claude/skills` without following them; a test pins this.
4. If removal fails, the row stays and the chat shows the error. Delete can be retried.

On startup, the server removes sandbox directories that carry a valid marker but have no row, and deletes `quick` rows whose sandbox is missing.

Deletion does not undo work done outside the sandbox. An installed skill stays installed. The confirmation says this.

Copilot's own session files under `~/.copilot/session-state/` are not touched. The hub design forbids Jarvis from editing them.

## API

| Method | Path | Body / result |
| --- | --- | --- |
| `POST` | `/api/quick-chats` | `{ prompt, modelId? }` → `201 { repository, task }` |
| `GET` | `/api/quick-chats` | `[{ id, name, path, createdAt, sizeBytes, activeTask, latestTask }]` |
| `DELETE` | `/api/quick-chats/:id` | `?stop=true` stops an active task first. `204`, `409` if active without `stop`, `500` with reason if removal fails. |
| `POST` | `/api/tasks/:id/messages` | Existing route. `{ kind: 'approval', questionId, choice: 'once' \| 'chat' \| 'deny' }` answers an approval. First answer wins; later ones get `409`. |

Follow-ups, events, stop, status, diff and files reuse the existing `/api/tasks/*` and `/api/repositories/:id/*` routes.

Schema changes:

- `repositories.kind TEXT NOT NULL DEFAULT 'checkout' CHECK (kind IN ('checkout', 'quick'))`.
- `approval_rules (task_id, kind, pattern, created_at)` for "Allow for this chat".
- New event kinds: `approval_request`, `approval` (with `auto` reason or the user's choice), `policy_denial`.

## PWA

- **Home.** A composer strip above the repository list: one text field, a send button. Below it, a **Quick chats** section, then repositories. Quick chat rows use the repository row style with a dashed left rule, so they read as temporary.
- **Chat view.** `/quick/:id` reuses the repository detail page with two tabs, Chat and Files. Pull, PR, preview and the VS Code button are hidden. The header shows the sandbox path and a Delete button in place of the history button.
- **Approval cards.** Rendered in the chat stream and pinned above the composer while pending, so a long turn does not scroll them away. The same card is used in repository tasks.
- **Deep link.** `/quick/:id#pending` scrolls to the first pending card. Notifications use it.

## GNOME extension

Left click on the flag is unchanged (opens Jarvis). Right click opens a menu anchored to the flag:

1. A text entry, "Ask Jarvis…". Enter posts to `/api/quick-chats` and closes the menu. No browser window opens and focus returns to the window that had it.
2. Up to five recent quick chats with state and age. Clicking one opens it in the browser. This is the only menu action that opens a window, because the user asked for it.
3. **Open Jarvis**.

After dispatch, a GNOME notification ("Quick chat started: Install anatomy skill") appears in the message tray. GNOME banners do not take keyboard focus. Clicking it opens the chat. A later approval shows a second notification and puts a gold dot on the flag until it is answered. A finished turn shows a notification without the dot.

The menu has no reply, approve or delete actions. Those happen in the web UI.

If the server is unreachable, the entry is disabled and the menu shows "Jarvis is not running".

The extension already polls every 2 s. It adds `GET /api/quick-chats` to that poll to drive the dot and the notifications.

## Relationship to the agent hub

This builds on the current `tasks` model with the ACP runtime underneath, which is phases 1 and 2 of the CLI backend plan. The hub plan later replaces `tasks` with conversations. A quick chat then becomes a repository with `kind = 'quick'` and one conversation. The sandbox, approval policy, delete rules and API shape carry over.

Repository tasks get the same approval cards. They keep their current backend until the CLI backend plan's default switch; `JARVIS_AGENT_BACKEND=acp` opts in earlier.

## Phase 0 results

Checked 2026-11-04 with Copilot CLI 1.0.78 over ACP, model `claude-haiku-4.5`, in a disposable git repository under `/tmp`. Each item used a fresh process and session.

| Question | Observed |
| --- | --- |
| Does every shell command ask? | Yes, including `ls -la . \| wc -l` in `cwd`. `kind: "execute"`, `rawInput: { command, commands: [...] }`. No `cwd` in the request; the finished call reports it in `rawOutput.contents[].cwd`. |
| Do reads outside `cwd` ask? | Yes for `~/jarvis/package.json`: title "Access paths outside trusted directories", `kind: "read"`, `locations`. A `/tmp` read did not ask, even with `--disallow-temp-dir`. With `TMPDIR` set inside the sandbox, the `/tmp` read asked. |
| Writes outside `cwd` | Ask, with `kind: "edit"`, `locations` and a unified diff in `rawInput.diff`. Rejected: file not written. |
| `--add-dir` | Reads in the added directory did not ask. Writes there still asked, and rejecting kept the file from being written. |
| `ask_user` over ACP | Not available. The model replied "I don't have an ask_user tool" and asked in plain text. |
| After a denial | Tool call `failed` with `rawOutput.code: "rejected"`, then `stopReason: "end_turn"`. Twice the model sent no text after the denial. |
| `~/.claude/skills` | A `.claude/skills` symlink in the sandbox made `anatomy` appear under "Project skills" in `copilot skill list`, and the model reported the skill available. |

Not checked: several sessions in one process (quick chats use one process each), and `session/cancel` latency.

## Phases

| Phase | Deliverable | Exit check |
| --- | --- | --- |
| 0. Spike | Done 2026-11-04. See [Phase 0 results](#phase-0-results). | — |
| 1. Runtime and policy | Done 2026-11-04 on branch `quick-chat-approvals`, behind `JARVIS_AGENT_BACKEND=acp`. Each turn runs a fresh `copilot --acp` process; follow-ups `session/load` the stored session. | `approval-policy.test.ts`, `acp.test.ts` on a fake ACP agent, and one live run against Copilot CLI 1.0.78 in `/tmp` (shell request asked, allowed once, turn completed) |
| 2. Quick chat server | Done 2026-11-04. Quick chats always use ACP, whatever `JARVIS_AGENT_BACKEND` says. Defaults come from `JARVIS_QUICK_CHAT_READABLE_DIRS`, `JARVIS_QUICK_CHAT_INSTRUCTION_DIRS` and `JARVIS_QUICK_CHAT_CLAUDE_SKILLS_DIR`. | `quick-chats.test.ts`, and one live run: `ls -a` and a sandbox write were auto-allowed, a read of `~/jarvis/package.json` asked, delete removed the sandbox |
| 3. PWA | Done 2026-11-04. Home composer and list, `/quick/:id` with Chat and Files tabs, pinned approval cards, tool activity folded with its approval ("Ran ls -a · auto · sandbox"). Delete uses a browser confirm, not the mocked sheet. | `QuickChat.test.tsx`; screenshots at 390 px and 1280 px against the fake ACP agent |
| 4. GNOME | Done 2026-11-04 in code; not yet installed. Right-click menu with entry, recent list and offline state; dispatch posts without opening a window; notifications for started, needs-you and replied (low urgency); gold dot next to the flag. Right-clicking anywhere on the indicator opens the same menu. | `extension.test.js` cases with mocks. Manual check on the host after reinstalling the extension: dispatch does not change the focused window, banners do not take focus, the dot clears after approving |

## Decisions

Recorded 2026-11-04:

1. **Approvals ship with quick chats.** In the sandbox the agent acts freely; everything outside needs a check. No Allow all for quick chats.
2. **GNOME dispatch.** The top-bar entry dispatches without opening or focusing a window. Follow-ups, questions and approvals happen in the web UI.
3. **Skills.** "The usual shared skills" includes `~/.claude/skills`.
4. **Wiki.** Quick chats can read the work wiki.
5. **Reads outside the sandbox ask.** Superseded 2026-11-09: reads run freely everywhere except likely secrets, in quick chats and repository tasks; writes still ask. See the read-only check.
6. **Shell list.** The program list in the sandbox check stands as written.
