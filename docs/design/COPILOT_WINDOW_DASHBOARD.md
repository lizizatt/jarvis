# Copilot Window Dashboard

Status: implemented 2026-11-04 on branch `quick-chat-approvals` (see [Implementation](#implementation)); the study below is unchanged.

## Implementation

- Every normal VS Code window is tiled (not dialogs or skip-taskbar windows), so tiling does not depend on window identity. Identity only orders the tiles: windows matched to registered repositories (focus-time capture, then title) come first in heart order, the rest follow by title. The `window.title` marker is not needed.
- Windows are split across all monitors in proportion to work-area size, filled left to right, in a grid per monitor with a 6 px gap and VS Code's 400×270 minimum.
- Moves happen in an idle callback after unmaximize, then each window is raised and the previously focused window is raised again; nothing is activated.
- Ctrl-click again restores frame rect, workspace, maximize, fullscreen and minimize state. The saved layout is dropped on disable.

## Goal

Ctrl-click on the Jarvis flag in the GNOME top bar tiles every VS Code window that hosts a Copilot session across the active displays, so the host shows all sessions at once. Ctrl-click again restores the previous layout.

## Current identification

VS Code windows are matched to workers in [extension.js](../../deploy/gnome-shell/jarvis-system-status@jarvis/extension.js):

1. **Focus-time capture.** The worker calls the extension's D-Bus method `RegisterWorker(workerId, focused)` ([worker.ts](../../apps/vscode-worker/src/worker.ts#L334)). When `focused` is true, the extension stores `global.display.get_focus_window()` if it looks like a Code window.
2. **Fallback.** When the stored window is gone, the extension compares window titles split on ` - ` with the worker's `windowName` and the repository folder name, and compares `get_pid()` with the worker's `windowPid`.

Why this is unreliable:

- `windowPid` is `process.ppid` of the extension host ([worker.ts](../../apps/vscode-worker/src/worker.ts#L334)). Every VS Code window shares one main process, so the PID cannot tell windows apart.
- Default titles start with the active editor and contain only the folder's basename. Two worktrees named `app` produce identical titles.
- Focus-time capture only works for windows that are focused after the worker starts, and can record the wrong window if focus changes before the D-Bus call lands.

## Environment

Verified on this host, 2026-11-04:

| Fact | Value |
| --- | --- |
| Session | Wayland |
| GNOME Shell | 46.0 |
| VS Code | 1.142.0 |
| VS Code processes | `--ozone-platform=wayland` and `--ozone-platform=x` both appear among Code processes, so some windows may be XWayland. Not confirmed per window. |
| Connected monitors at check time | `eDP-1` only (`org.gnome.Mutter.DisplayConfig.GetCurrentState`) |

A GNOME Shell extension runs inside the compositor, so it can move and resize both native Wayland and XWayland windows. Wayland only stops clients from positioning themselves.

## Options for window identity

| Option | How | Verdict |
| --- | --- | --- |
| A. Focus-time capture (today) | `RegisterWorker` stores the focused window | Keep as a fallback. Misses unfocused windows and can race. |
| B. Full path in the title | User setting `window.title` includes `${rootPath}`, e.g. `${dirty}${activeEditorShort}${separator}${rootName} ⟨${rootPath}⟩`. The extension parses the path between the markers from `MetaWindow.get_title()` and matches it to the worker's `workspaceRoots`. | **Recommended.** One user-level setting, survives editor switches, distinguishes worktrees, works on Wayland and X11. Costs a longer title. |
| C. Per-workspace marker in `window.title` | Worker writes a workspace-scoped `window.title` with a Jarvis id | Rejected. For folder workspaces this writes `.vscode/settings.json` into the checkout. |
| D. Worker-driven tagging | Worker calls a new `TagWindow` on every focus change | Same race as A, more D-Bus traffic. |
| E. Per-window PID | Map renderer PIDs to windows | Not available. Mutter reports the main process for every Code window. |
| F. X11 window property | Custom atom per window | X11 only; this host is Wayland. |

Matching rule for B: a window is a Copilot window when its title marker equals a `workspaceRoots` entry of a connected worker. If a title has no marker (setting missing), fall back to A, and show a one-time notification explaining the setting.

`MetaWindow` details to confirm in phase 1: whether `get_title()` updates immediately when VS Code changes the title, and whether VS Code ever truncates long titles.

## Tiling design

- **Ctrl-click.** In `_clickableLabel`, check `event.get_state() & Clutter.ModifierType.CONTROL_MASK` for the flag only. Plain left click and right click keep their current behavior.
- **Windows.** Enumerate with `global.display.list_all_windows()`; keep Code windows whose title marker matches a connected worker. Windows on other workspaces move to the active workspace with `change_workspace()`. Minimized windows are unminimized.
- **Monitors.** `Main.layoutManager.monitors` and `Main.layoutManager.getWorkAreaForMonitor(i)`, which excludes the top bar and docks.
- **Layout.** Split N windows across M monitors in proportion to work-area size. Each monitor gets a grid of `ceil(sqrt(k))` columns. Tiles stay at least VS Code's minimum window size; VS Code source sets roughly 400×270 (`WindowMinimumSize`; to verify). If tiles would be smaller, extra windows overlap in a cascade on the largest monitor rather than shrinking below the minimum.
- **Moving.** `unmaximize(Meta.MaximizeFlags.BOTH)` for maximized windows, skip or unfullscreen fullscreen ones, then `move_resize_frame(false, x, y, w, h)`. Raise each with `raise()` and keep focus where it was; activating every window in turn would steal focus.
- **Restore.** Before tiling, store each window's frame rect, maximize state, minimized state and workspace. Ctrl-click again restores them. The saved layout is dropped if any window closes or the extension reloads.
- **Feedback.** A notification such as "Tiled 5 Copilot windows on 2 displays", or "No Copilot windows found" when there are none.

## Which windows count

A window with a connected Jarvis Copilot Worker whose root is a registered repository. That list already comes from `/api/workers`, which the extension polls every 2 seconds.

Jarvis cannot see VS Code Copilot Chat state directly (see [VSCODE_CHAT_STATE_OBSERVABILITY.md](VSCODE_CHAT_STATE_OBSERVABILITY.md)), so "has a Copilot session" means "has a connected worker". A narrower option is windows whose worker activity is not `idle`.

Quick chats from [QUICK_CHAT.md](QUICK_CHAT.md) have no VS Code window and are not tiled.

## Recommended approach

1. Identity through the `window.title` marker (option B), with focus-time capture as a fallback.
2. Ctrl-click tiling that does not steal focus, and Ctrl-click restore.
3. Pure layout code (windows, monitors → rectangles) in its own module so `extension.test.js` can test it without GNOME Shell.

## Phases

| Phase | Deliverable | Exit check |
| --- | --- | --- |
| 1. Identity | Title marker parsing, matching to `workspaceRoots`, fallback, setup notification | Manual: two worktrees with the same folder name open; each heartbeat click focuses the right window. Unit tests for parsing. |
| 2. Layout | Pure layout function | Unit tests: 1–12 windows on 1–3 monitors of mixed sizes, minimum-size cascade, work-area offsets |
| 3. Tiling | Ctrl-click handler, move/resize, restore | Manual on the host: maximized, minimized, fullscreen and other-workspace windows; focus unchanged after tiling; restore returns every window exactly |

## Risks and open questions

- **Title length.** Long `rootPath` values make titles long in the Activities overview and Alt-Tab. A shorter marker (a hash of the root) would need the worker to publish the same hash.
- **Same folder twice.** VS Code normally focuses the existing window when a folder is reopened. Multi-root workspaces show the workspace file in `${rootPath}`; the worker would need to publish that too.
- **Other tiling extensions** may override `move_resize_frame` results.
- **Which monitors.** "Active displays" is read as every connected monitor. Should the dashboard instead use only monitors other than the one with the focused window?
- **Idle windows.** Should idle workers be included, or only windows with an active turn?
