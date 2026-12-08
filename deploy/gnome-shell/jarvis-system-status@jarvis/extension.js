import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

const POLL_INTERVAL_SECONDS = 2;
const CREDIT_POLL_INTERVAL_SECONDS = 60;
const REQUEST_TIMEOUT_SECONDS = 5;
const REPOSITORY_STATUS_TIMEOUT_SECONDS = 35;
const REPOSITORY_STATUS_CONCURRENCY = 2;
const QUICK_CHAT_TIMEOUT_SECONDS = 20;
const QUICK_MENU_LIMIT = 5;
const TILE_GAP = 6;
// VS Code's own minimum window size (WindowMinimumSize in vs/platform/window).
const TILE_MIN_WIDTH = 400;
const TILE_MIN_HEIGHT = 270;
const ACTIVE_TASK_STATES = ['starting', 'running', 'stopping'];
const DASHBOARD_URL = 'http://127.0.0.1:3210/';
const BOARD_URL = `${DASHBOARD_URL}board`;
const REPOSITORY_HEARTS = [
  '❤️', '🧡', '💛', '💚', '💙', '💜', '🤎', '🖤', '🤍', '🩷', '🩵', '🩶',
  '💖', '💗', '💓', '💞', '💕', '💘', '💝', '💟', '❤️‍🔥', '❤️‍🩹',
];
const WINDOW_BRIDGE_BUS = 'org.gnome.Shell.Extensions.JarvisSystemStatus';
const WINDOW_BRIDGE_PATH = '/org/gnome/Shell/Extensions/JarvisSystemStatus';
const WINDOW_BRIDGE_XML = `
<node>
  <interface name="org.gnome.Shell.Extensions.JarvisSystemStatus">
    <method name="RegisterWorker">
      <arg type="s" name="workerId" direction="in"/>
      <arg type="b" name="focused" direction="in"/>
    </method>
  </interface>
</node>`;

function percent(used, total) {
  return total > 0 ? Math.round((used / total) * 100) : 0;
}

function quickChatUrl(id) {
  return `${DASHBOARD_URL}quick/${encodeURIComponent(id)}`;
}

function quickChatState(chat) {
  return { pending: chat.pendingApprovals ?? 0, active: ACTIVE_TASK_STATES.includes(chat.task?.state) };
}

// Compares two polls; the first poll (no previous states) only records state.
function quickChatTransitions(previous, chats) {
  const states = new Map();
  const events = [];
  for (const chat of chats) {
    const state = quickChatState(chat);
    states.set(chat.id, state);
    if (!previous) continue;
    const before = previous.get(chat.id);
    if (state.pending > (before?.pending ?? 0)) events.push({ kind: 'needs-you', chat });
    else if (before?.active && !state.active) events.push({ kind: 'replied', chat });
  }
  return { states, events };
}

function shortAge(createdAt, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - new Date(createdAt).getTime()) / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

const JarvisIndicator = GObject.registerClass(
class JarvisIndicator extends PanelMenu.Button {
  _init() {
    super._init(0.0, 'Jarvis system status', false);
    this.add_style_class_name('jarvis-system-status-indicator');
  }
});

export default class JarvisSystemStatusExtension extends Extension {
  enable() {
    this._session = new Soup.Session();
    this._statusSession = new Soup.Session();
    this._statusQueue = [];
    this._activeStatusRequests = 0;
    this._indicator = new JarvisIndicator();
    this._box = new St.BoxLayout({ style_class: 'panel-status-menu-box' });
    this._dashboard = this._clickableLabel('🏳️‍⚧️', (event) => this._pressFlag(event),
      () => this._indicator?.menu.toggle());
    this._dashboard.jarvisTooltipText = 'Open Jarvis · right-click for a quick chat · Ctrl-click to tile Copilot windows (Ctrl-drag onto a display to tile there) · Alt-click for the work board';
    this._needsYouDot = new St.Label({ text: '●', y_align: Clutter.ActorAlign.CENTER, visible: false,
      style: 'color: #efbd49; font-size: 7pt; margin-left: -3px; margin-right: 3px;' });
    this._quickChats = null;
    this._quickChatStates = null;
    this._quickChatsRefreshInFlight = false;
    this._cpu = this._clickableLabel('CPU --%', () => this._launchHtop());
    this._memory = this._clickableLabel('RAM --%', () => this._launchHtop());
    this._creditText = 'CR --';
    this._credits = this._clickableLabel(this._creditText, () => this._openUrl(DASHBOARD_URL));
    this._workersBox = new St.BoxLayout();
    this._repositoryActors = new Map();
    this._workerWindows = new Map();
    this._workersRefreshInFlight = false;
    this._tooltip = new St.Label({ style_class: 'jarvis-tooltip', visible: false });
    Main.layoutManager.addTopChrome(this._tooltip, { affectsInputRegion: false });
    const bridge = Gio.DBusExportedObject.wrapJSObject(WINDOW_BRIDGE_XML, this);
    this._bridge = bridge;
    this._bridgeBusOwner = Gio.bus_own_name(
      Gio.BusType.SESSION,
      WINDOW_BRIDGE_BUS,
      Gio.BusNameOwnerFlags.NONE,
      connection => { if (this._bridge === bridge) bridge.export(connection, WINDOW_BRIDGE_PATH); },
      null,
      () => { if (this._bridge === bridge) bridge.unexport(); },
    );
    this._box.add_child(this._dashboard);
    this._box.add_child(this._needsYouDot);
    this._box.add_child(this._cpu);
    this._box.add_child(new St.Label({ text: '  ', y_align: Clutter.ActorAlign.CENTER }));
    this._box.add_child(this._memory);
    this._box.add_child(new St.Label({ text: '  ', y_align: Clutter.ActorAlign.CENTER }));
    this._box.add_child(this._credits);
    this._box.add_child(this._workersBox);
    this._indicator.add_child(this._box);
    this._buildQuickMenu();
    Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');
    this._refreshMetrics();
    this._refreshCredits();
    this._refreshWorkers();
    this._refreshQuickChats();
    this._metricsTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_INTERVAL_SECONDS, () => {
      this._refreshMetrics();
      return GLib.SOURCE_CONTINUE;
    });
    this._creditsTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, CREDIT_POLL_INTERVAL_SECONDS, () => {
      this._refreshCredits();
      return GLib.SOURCE_CONTINUE;
    });
    this._workersTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_INTERVAL_SECONDS, () => {
      this._refreshWorkers();
      this._refreshQuickChats();
      return GLib.SOURCE_CONTINUE;
    });
  }

  disable() {
    this._finishFlagDrag();
    if (this._metricsTimer) GLib.Source.remove(this._metricsTimer);
    if (this._creditsTimer) GLib.Source.remove(this._creditsTimer);
    if (this._workersTimer) GLib.Source.remove(this._workersTimer);
    this._metricsTimer = null;
    this._creditsTimer = null;
    this._workersTimer = null;
    this._session?.abort();
    this._session = null;
    const statusSession = this._statusSession;
    this._statusSession = null;
    for (const { actor } of this._statusQueue ?? []) actor.jarvisStatusPending = false;
    this._statusQueue = null;
    this._activeStatusRequests = 0;
    statusSession?.abort();
    this._tooltip?.destroy();
    this._tooltip = null;
    this._indicator?.destroy();
    this._indicator = null;
    this._box = null;
    this._dashboard = null;
    this._cpu = null;
    this._memory = null;
    this._credits = null;
    this._workersBox = null;
    this._repositoryActors = null;
    this._workerWindows = null;
    this._workersRefreshInFlight = false;
    this._needsYouDot = null;
    this._quickEntry = null;
    this._quickStatus = null;
    this._quickRecent = null;
    this._quickChats = null;
    this._quickChatStates = null;
    this._quickChatsRefreshInFlight = false;
    this._notificationSource?.destroy();
    this._notificationSource = null;
    this._tileState = null;
    const bridge = this._bridge;
    this._bridge = null;
    if (this._bridgeBusOwner) Gio.bus_unown_name(this._bridgeBusOwner);
    this._bridgeBusOwner = null;
    bridge?.unexport();
  }

  RegisterWorker(workerId, focused) {
    if (typeof workerId !== 'string' || !focused || !this._workerWindows) return;
    const window = global.display.get_focus_window();
    if (isCodeWindow(window)) this._workerWindows.set(workerId, window);
  }

  _pressFlag(event) {
    const modifiers = event.get_state();
    if (modifiers & Clutter.ModifierType.CONTROL_MASK) this._startFlagDrag(event.get_coords());
    else this._activateFlag(modifiers);
  }

  // Ctrl-press grabs the pointer: release without dragging toggles tiling across every display,
  // release after dragging tiles onto the display under the pointer.
  _startFlagDrag([x, y]) {
    const actor = this._dashboard;
    if (this._flagDrag || !actor) return;
    const drag = { actor, x, y, moved: false, ghost: null, grab: global.stage.grab(actor), handlers: [] };
    this._flagDrag = drag;
    drag.handlers.push(actor.connect('motion-event', (_actor, event) => {
      this._moveFlagDrag(event.get_coords());
      return Clutter.EVENT_STOP;
    }));
    drag.handlers.push(actor.connect('button-release-event', (_actor, event) => {
      if (event.get_button() !== Clutter.BUTTON_PRIMARY) return Clutter.EVENT_STOP;
      this._endFlagDrag(event.get_coords());
      return Clutter.EVENT_STOP;
    }));
    drag.handlers.push(actor.connect('key-press-event', (_actor, event) => {
      if (event.get_key_symbol() === Clutter.KEY_Escape) this._finishFlagDrag();
      return Clutter.EVENT_STOP;
    }));
  }

  _moveFlagDrag([x, y]) {
    const drag = this._flagDrag;
    if (!drag) return;
    const threshold = St.Settings.get().drag_threshold;
    if (!drag.moved && Math.abs(x - drag.x) <= threshold && Math.abs(y - drag.y) <= threshold) return;
    drag.moved = true;
    if (!drag.ghost) {
      this._tooltip?.hide();
      drag.ghost = new St.Label({ text: '🏳️‍⚧️', style_class: 'jarvis-flag-drag' });
      Main.uiGroup.add_child(drag.ghost);
    }
    drag.ghost.set_position(x + 8, y + 8);
  }

  _endFlagDrag([x, y]) {
    const drag = this._finishFlagDrag();
    if (!drag) return;
    if (!drag.moved) {
      this._toggleTiling();
      return;
    }
    const monitor = monitorAt(x, y, Main.layoutManager.monitors);
    if (monitor >= 0) this._tileCopilotWindows(monitor);
  }

  _finishFlagDrag() {
    const drag = this._flagDrag;
    this._flagDrag = null;
    if (!drag) return null;
    for (const id of drag.handlers) drag.actor.disconnect(id);
    drag.grab.dismiss();
    drag.ghost?.destroy();
    return drag;
  }

  _activateFlag(modifiers) {
    if (modifiers & Clutter.ModifierType.CONTROL_MASK) this._toggleTiling();
    else if (modifiers & Clutter.ModifierType.MOD1_MASK) this._openUrl(BOARD_URL);
    else this._openUrl(DASHBOARD_URL);
  }

  _clickableLabel(text, activate, secondary) {
    const label = new St.Label({ text, y_align: Clutter.ActorAlign.CENTER, reactive: true, track_hover: true });
    label.add_style_class_name('jarvis-status-item');
    label.connect('notify::hover', () => this._syncTooltip(label));
    label.connect('button-press-event', (_actor, event) => {
      if (secondary && event.get_button() === Clutter.BUTTON_SECONDARY) {
        secondary();
        return Clutter.EVENT_STOP;
      }
      if (event.get_button() !== Clutter.BUTTON_PRIMARY) return Clutter.EVENT_PROPAGATE;
      activate(event);
      return Clutter.EVENT_STOP;
    });
    return label;
  }

  _buildQuickMenu() {
    const menu = this._indicator.menu;
    const entryItem = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
    this._quickEntry = new St.Entry({ hint_text: 'Ask Jarvis…', can_focus: true, x_expand: true, style: 'min-width: 300px;' });
    this._quickEntry.clutter_text.connect('activate', () => { void this._dispatchQuickChat(); });
    entryItem.add_child(this._quickEntry);
    menu.addMenuItem(entryItem);
    this._quickStatus = new PopupMenu.PopupMenuItem('Jarvis is not running', { reactive: false, can_focus: false });
    menu.addMenuItem(this._quickStatus);
    menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
    this._quickRecent = new PopupMenu.PopupMenuSection();
    menu.addMenuItem(this._quickRecent);
    menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
    const open = new PopupMenu.PopupMenuItem('Open Jarvis');
    open.connect('activate', () => this._openUrl(DASHBOARD_URL));
    menu.addMenuItem(open);
    menu.connect('open-state-changed', (_menu, isOpen) => {
      if (!isOpen) return;
      this._renderQuickMenu();
      if (this._quickEntry?.reactive) this._quickEntry.grab_key_focus();
    });
    this._renderQuickMenu();
  }

  _renderQuickMenu() {
    if (!this._quickRecent) return;
    const online = Array.isArray(this._quickChats);
    this._quickEntry.reactive = online;
    this._quickEntry.clutter_text.editable = online;
    this._quickStatus.visible = !online;
    this._quickRecent.removeAll();
    const chats = online ? this._quickChats.slice(0, QUICK_MENU_LIMIT) : [];
    if (online && chats.length === 0) {
      this._quickRecent.addMenuItem(new PopupMenu.PopupMenuItem('No quick chats yet', { reactive: false, can_focus: false }));
    }
    for (const chat of chats) {
      const state = quickChatState(chat);
      const item = new PopupMenu.PopupMenuItem(chat.name);
      const color = state.pending ? '#efbd49' : state.active ? '#48cf80' : '#888888';
      item.insert_child_at_index(new St.Label({ text: state.pending || state.active ? '●' : '○', y_align: Clutter.ActorAlign.CENTER,
        style: `color: ${color}; margin-right: 8px;` }), 1);
      item.add_child(new St.Label({ text: shortAge(chat.createdAt), x_expand: true, x_align: Clutter.ActorAlign.END,
        y_align: Clutter.ActorAlign.CENTER, style: 'color: #999999; margin-left: 12px;' }));
      item.connect('activate', () => this._openUrl(quickChatUrl(chat.id)));
      this._quickRecent.addMenuItem(item);
    }
  }

  async _dispatchQuickChat() {
    const prompt = this._quickEntry?.get_text().trim();
    if (!prompt) return;
    this._quickEntry.set_text('');
    this._indicator?.menu.close();
    const chat = await this._fetch('quick-chats', 'POST', QUICK_CHAT_TIMEOUT_SECONDS, this._session, { prompt });
    if (!this._indicator) return;
    if (chat?.id) this._notify('Quick chat started', chat.name, quickChatUrl(chat.id));
    else this._notify('Quick chat failed', 'Jarvis did not start the chat. Open Jarvis to retry.', DASHBOARD_URL);
    this._refreshQuickChats();
  }

  async _refreshQuickChats() {
    if (this._quickChatsRefreshInFlight) return;
    const session = this._session;
    this._quickChatsRefreshInFlight = true;
    try {
      const chats = await this._fetch('quick-chats');
      if (!this._indicator || this._session !== session) return;
      this._quickChats = Array.isArray(chats) ? chats : null;
      if (this._quickChats) {
        const { states, events } = quickChatTransitions(this._quickChatStates, this._quickChats);
        this._quickChatStates = states;
        for (const { kind, chat } of events) {
          if (kind === 'needs-you') this._notify(`Needs you: ${chat.name}`, chat.task?.latestAction ?? 'An approval is waiting', quickChatUrl(chat.id));
          else this._notify(`Replied: ${chat.name}`, chat.task?.latestAction ?? 'The agent finished its turn', quickChatUrl(chat.id), true);
        }
      }
      if (this._needsYouDot) this._needsYouDot.visible = Boolean(this._quickChats?.some((chat) => quickChatState(chat).pending > 0));
      if (this._indicator.menu?.isOpen) this._renderQuickMenu();
    } finally {
      if (this._session === session) this._quickChatsRefreshInFlight = false;
    }
  }

  // GNOME banners never take keyboard focus; clicking one opens the chat.
  _notify(title, body, url, quiet = false) {
    if (!this._notificationSource) {
      this._notificationSource = new MessageTray.Source({ title: 'Jarvis', iconName: 'dialog-information-symbolic' });
      this._notificationSource.connect('destroy', () => { this._notificationSource = null; });
      Main.messageTray.add(this._notificationSource);
    }
    const notification = new MessageTray.Notification({ source: this._notificationSource, title, body,
      urgency: quiet ? MessageTray.Urgency.LOW : MessageTray.Urgency.NORMAL });
    notification.connect('activated', () => this._openUrl(url));
    this._notificationSource.addNotification(notification);
  }

  _syncTooltip(actor) {
    if (!this._tooltip) return;
    if (!actor.hover || !actor.jarvisTooltipText) {
      this._tooltip.hide();
      return;
    }
    this._tooltip.text = actor.jarvisTooltipText;
    this._tooltip.show();
    const [stageX, stageY] = actor.get_transformed_position();
    const [, actorHeight] = actor.get_transformed_size();
    const tooltipWidth = this._tooltip.get_width();
    const tooltipHeight = this._tooltip.get_height();
    const x = Math.clamp(stageX + (actor.width - tooltipWidth) / 2, 0, global.stage.width - tooltipWidth);
    const y = Math.min(stageY + actorHeight + 6, global.stage.height - tooltipHeight);
    this._tooltip.set_position(Math.floor(x), Math.floor(y));
  }

  _launchHtop() {
    try {
      Gio.Subprocess.new(['gnome-terminal', '--', 'htop'], Gio.SubprocessFlags.NONE);
    } catch (error) {
      console.error(`Jarvis system status: unable to launch htop: ${error.message}`);
    }
  }

  _openUrl(url) {
    try {
      Gio.AppInfo.launch_default_for_uri(url, null);
    } catch (error) {
      console.error(`Jarvis system status: unable to open ${url}: ${error.message}`);
    }
  }

  async _fetch(path, method = 'GET', timeoutSeconds = REQUEST_TIMEOUT_SECONDS, session = this._session, body = undefined) {
    if (!session) return null;
    const message = Soup.Message.new('GET', `${DASHBOARD_URL}api/${path}`);
    message.set_method(method);
    if (body !== undefined) {
      message.set_request_body_from_bytes('application/json', new GLib.Bytes(new TextEncoder().encode(JSON.stringify(body))));
    }
    const cancellable = Gio.Cancellable.new();
    let timeout = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeoutSeconds, () => {
      cancellable.cancel();
      timeout = 0;
      return GLib.SOURCE_REMOVE;
    });
    try {
      const bytes = await session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable);
      if (message.get_status() < 200 || message.get_status() >= 300) throw new Error(`HTTP ${message.get_status()}`);
      return JSON.parse(new TextDecoder().decode(bytes.get_data()));
    } catch (error) {
      console.debug(`Jarvis system status: ${error.message}`);
      return null;
    } finally {
      if (timeout) {
        GLib.Source.remove(timeout);
        timeout = 0;
      }
    }
  }

  async _refreshMetrics() {
    const metrics = await this._fetch('metrics');
    if (!this._indicator) return;
    this._box.remove_style_class_name('jarvis-system-status-offline');
    if (!metrics) {
      this._box.add_style_class_name('jarvis-system-status-offline');
      return;
    }
    this._cpu.text = `CPU ${Math.round(metrics.cpuPercent)}%`;
    this._memory.text = `RAM ${percent(metrics.memoryUsedBytes, metrics.memoryTotalBytes)}%`;
  }

  async _refreshCredits() {
    const credits = await this._fetch('copilot-usage');
    if (!this._credits) return;
    if (!credits || typeof credits.creditsUsed !== 'number' || !Number.isFinite(credits.creditsUsed)) return;
    this._creditText = `CR ${credits.creditsUsed.toLocaleString()}`;
    this._credits.text = this._creditText;
  }

  async _refreshWorkers() {
    if (this._workersRefreshInFlight) return;
    const session = this._session;
    this._workersRefreshInFlight = true;
    try {
      const [repositories, workers] = await Promise.all([
        this._fetch('repositories'),
        this._fetch('workers'),
      ]);
      if (!repositories || !workers || !this._workersBox || this._session !== session) return;
      const currentWorkerIds = new Set(workers.map((worker) => worker.workerId));
      for (const workerId of this._workerWindows.keys()) {
        if (!currentWorkerIds.has(workerId)) this._workerWindows.delete(workerId);
      }
      const currentRepositoryIds = new Set(repositories.map((repository) => repository.id));
      for (const [repositoryId, actor] of this._repositoryActors) {
        if (!currentRepositoryIds.has(repositoryId)) {
          if (actor.hover) this._tooltip?.hide();
          actor.destroy();
          this._repositoryActors.delete(repositoryId);
        }
      }
      repositories.forEach((repository, index) => {
        const worker = workers.find((candidate) => candidate.workspaceRoots?.includes(repository.path));
        const activity = worker?.activity ?? (worker?.activeTaskIds?.length ? 'thinking' : 'idle');
        const text = REPOSITORY_HEARTS[index % REPOSITORY_HEARTS.length];
        let actor = this._repositoryActors.get(repository.id);
        if (!actor) {
          actor = this._clickableLabel(text, () => this._activateRepository(actor.jarvisRepository, actor.jarvisWorker));
          actor.add_style_class_name('jarvis-worker-status');
          actor.jarvisStatusPending = false;
          actor.jarvisStatusFailed = false;
          this._repositoryActors.set(repository.id, actor);
          this._workersBox.add_child(actor);
        }
        actor.text = text;
        actor.jarvisRepository = repository;
        actor.jarvisWorker = worker;
        actor.remove_style_class_name('jarvis-worker-focused');
        actor.remove_style_class_name('jarvis-worker-active');
        actor.remove_style_class_name('jarvis-worker-background');
        actor.remove_style_class_name('jarvis-worker-closed');
        actor.remove_effect_by_name('jarvis-worker-closed');
        actor.add_style_class_name(worker?.presence?.focused
          ? 'jarvis-worker-focused'
          : worker?.presence?.active ? 'jarvis-worker-active' : 'jarvis-worker-background');
        if (!worker) {
          actor.add_style_class_name('jarvis-worker-closed');
          actor.add_effect_with_name('jarvis-worker-closed', new Clutter.DesaturateEffect({ factor: 1.0 }));
        }
        this._workersBox.set_child_at_index(actor, index);
        this._updateRepositoryTooltip(actor, activity);
        this._refreshRepositoryStatus(actor);
      });
    } finally {
      if (this._session === session) this._workersRefreshInFlight = false;
    }
  }

  _refreshRepositoryStatus(actor) {
    if (actor.jarvisStatusPending) return;
    const statusSession = this._statusSession;
    const statusQueue = this._statusQueue;
    if (!statusSession || !statusQueue) return;
    const repositoryId = actor.jarvisRepository.id;
    actor.jarvisStatusPending = true;
    statusQueue.push({ actor, repositoryId });
    this._drainRepositoryStatusQueue(statusSession, statusQueue);
  }

  _drainRepositoryStatusQueue(statusSession, statusQueue) {
    if (this._statusSession !== statusSession || this._statusQueue !== statusQueue) return;
    while (this._activeStatusRequests < REPOSITORY_STATUS_CONCURRENCY && statusQueue.length > 0) {
      const request = statusQueue.shift();
      if (this._repositoryActors?.get(request.repositoryId) !== request.actor) {
        request.actor.jarvisStatusPending = false;
        continue;
      }
      this._activeStatusRequests++;
      void this._readRepositoryStatus(request, statusSession, statusQueue);
    }
  }

  async _readRepositoryStatus({ actor, repositoryId }, statusSession, statusQueue) {
    let status = null;
    try {
      status = await this._fetch(
        `repositories/${encodeURIComponent(repositoryId)}/status`,
        'GET',
        REPOSITORY_STATUS_TIMEOUT_SECONDS,
        statusSession,
      );
      if (!this._workersBox
        || this._statusSession !== statusSession
        || this._statusQueue !== statusQueue
        || this._repositoryActors?.get(repositoryId) !== actor) return;
      if (status) {
        actor.jarvisRepositoryStatus = status;
        actor.jarvisStatusFailed = false;
      } else {
        actor.jarvisStatusFailed = true;
      }
      this._updateRepositoryTooltip(actor);
    } finally {
      actor.jarvisStatusPending = false;
      if (this._statusSession === statusSession && this._statusQueue === statusQueue) {
        this._activeStatusRequests--;
        this._drainRepositoryStatusQueue(statusSession, statusQueue);
      }
    }
  }

  _updateRepositoryTooltip(actor, activity = actor.jarvisWorker?.activity
    ?? (actor.jarvisWorker?.activeTaskIds?.length ? 'thinking' : 'idle')) {
    const repository = actor.jarvisRepository;
    const worker = actor.jarvisWorker;
    const status = actor.jarvisRepositoryStatus;
    const stale = actor.jarvisStatusFailed && status ? ' (last known)' : '';
    const branch = status?.branch === '(detached)' ? 'detached HEAD' : status?.branch ?? 'unknown';
    const gitState = typeof status?.dirty !== 'boolean' ? 'unavailable'
      : status.dirty ? 'dirty' : status.clean === false ? 'clean (untracked files)' : 'clean';
    const repositoryContext = `${repository.name}\nBranch: ${branch}${stale}\nGit: ${gitState}${stale}`;
    actor.jarvisTooltipText = worker
      ? `${repositoryContext}\nWindow: ${this._presenceText(worker.presence)}\nJarvis: ${this._activityText(activity)}`
      : `${repositoryContext}\nWindow: closed`;
    if (actor.hover) this._syncTooltip(actor);
  }

  _presenceText(presence) {
    return presence?.focused ? 'focused' : presence?.active ? 'recently active' : 'background';
  }

  _activityText(activity) {
    return activity === 'needs-input' ? 'needs input' : activity === 'thinking' ? 'thinking' : 'idle';
  }

  _activateRepository(repository, worker) {
    if (worker && this._focusWorker(worker)) return;
    try {
      Gio.Subprocess.new(['code', repository.path], Gio.SubprocessFlags.NONE);
    } catch (error) {
      console.error(`Jarvis system status: unable to open Copilot for ${repository.name}: ${error.message}`);
    }
  }

  _focusWorker(worker) {
    const registeredWindow = this._workerWindows.get(worker.workerId);
    if (registeredWindow?.get_compositor_private()) {
      Main.activateWindow(registeredWindow);
      return true;
    }
    this._workerWindows.delete(worker.workerId);
    const names = [worker.windowName, ...(worker.workspaceRoots ?? []).map((root) => root.split('/').pop())]
      .filter((value) => typeof value === 'string' && value.trim())
      .map((value) => value.trim().toLocaleLowerCase());
    const candidates = global.get_window_actors()
      .map((actor) => actor.meta_window)
      .filter((candidate) => candidate?.get_wm_class()?.toLocaleLowerCase().includes('code'));
    const titleMatches = candidates.filter((candidate) => windowTitleMatches(candidate.get_title(), names));
    const pidMatches = worker.windowPid
      ? candidates.filter((candidate) => candidate.get_pid() === worker.windowPid)
      : [];
    const window = titleMatches.length === 1
      ? titleMatches[0]
      : pidMatches.length === 1 ? pidMatches[0] : null;
    if (window) {
      Main.activateWindow(window);
      return true;
    }
    if (titleMatches.length > 1) {
      console.warn(`Jarvis system status: multiple VS Code windows match ${worker.windowName}`);
      return false;
    }
    console.warn(`Jarvis system status: no unambiguous window found for ${worker.windowName}`);
    return false;
  }

  _toggleTiling() {
    if (this._tileState) this._restoreTiling();
    else this._tileCopilotWindows();
  }

  // Every normal VS Code window counts; registered repositories come first, in heart order.
  _copilotWindows() {
    const windows = global.display.list_all_windows()
      .filter((window) => isCodeWindow(window) && window.get_window_type() === Meta.WindowType.NORMAL && !window.is_skip_taskbar());
    const ordered = [];
    for (const actor of this._repositoryActors?.values() ?? []) {
      const worker = actor.jarvisWorker;
      if (!worker) continue;
      const registered = this._workerWindows?.get(worker.workerId);
      const names = [worker.windowName, ...(worker.workspaceRoots ?? []).map((root) => root.split('/').pop())]
        .filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim().toLocaleLowerCase());
      const match = windows.includes(registered) && !ordered.includes(registered) ? registered
        : windows.find((window) => !ordered.includes(window) && windowTitleMatches(window.get_title(), names));
      if (match) ordered.push(match);
    }
    const rest = windows.filter((window) => !ordered.includes(window))
      .sort((left, right) => (left.get_title() ?? '').localeCompare(right.get_title() ?? ''));
    return [...ordered, ...rest];
  }

  // Tiles onto one monitor index, or across every monitor when omitted.
  _tileCopilotWindows(only) {
    const windows = this._copilotWindows();
    if (windows.length === 0) {
      this._notify('No Copilot windows to tile', 'Open a VS Code window first.', DASHBOARD_URL, true);
      return;
    }
    const monitors = only === undefined ? Main.layoutManager.monitors.map((_monitor, index) => index) : [only];
    const areas = monitors.map((monitor) => {
      const { x, y, width, height } = Main.layoutManager.getWorkAreaForMonitor(monitor);
      return { x, y, width, height, monitor };
    });
    const rects = tileLayout(windows.length, areas);
    const workspace = global.workspace_manager.get_active_workspace();
    const focused = global.display.get_focus_window();
    // Re-tiling an already tiled set keeps each window's original placement for restore.
    const saved = new Map((this._tileState ?? []).map((entry) => [entry.window, entry]));
    this._tileState = windows.map((window) => saved.get(window) ?? { window, rect: window.get_frame_rect(),
      maximized: window.get_maximized(), fullscreen: window.is_fullscreen(), minimized: window.minimized,
      workspace: window.get_workspace() });
    for (const window of windows) {
      if (window.minimized) window.unminimize();
      if (window.is_fullscreen()) window.unmake_fullscreen();
      if (window.get_maximized()) window.unmaximize(Meta.MaximizeFlags.BOTH);
      if (!window.is_on_all_workspaces() && window.get_workspace() !== workspace) window.change_workspace(workspace);
    }
    // Mutter applies unmaximize asynchronously; move once it has settled.
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      const time = global.get_current_time();
      windows.forEach((window, index) => {
        const rect = rects[index];
        if (!window.get_compositor_private()) return;
        window.move_to_monitor(rect.monitor);
        window.move_resize_frame(false, rect.x, rect.y, rect.width, rect.height);
        window.activate(time);
      });
      // Re-focusing a non-Code window would raise it back over the tiles.
      if (windows.includes(focused) && focused.get_compositor_private()) focused.activate(time);
      return GLib.SOURCE_REMOVE;
    });
    this._notify(`Tiled ${windows.length} Copilot window${windows.length === 1 ? '' : 's'}`,
      `${only === undefined ? `Across ${areas.length} display${areas.length === 1 ? '' : 's'}` : `On display ${only + 1}`}. Ctrl-click the flag again to restore.`,
      DASHBOARD_URL, true);
  }

  _restoreTiling() {
    const state = this._tileState ?? [];
    this._tileState = null;
    for (const { window, rect, maximized, fullscreen, minimized, workspace } of state) {
      if (!window.get_compositor_private()) continue;
      if (workspace && !window.is_on_all_workspaces() && window.get_workspace() !== workspace) window.change_workspace(workspace);
      window.move_resize_frame(false, rect.x, rect.y, rect.width, rect.height);
      if (maximized) window.maximize(maximized);
      if (fullscreen) window.make_fullscreen();
      if (minimized) window.minimize();
    }
  }

}

function windowTitleMatches(title, names) {
  if (typeof title !== 'string' || !Array.isArray(names)) return false;
  const parts = title.split(' - ').map((part) => part.trim().toLocaleLowerCase());
  return names.some((name) => parts.includes(name));
}

// Splits windows across monitors in proportion to work-area size (largest remainder).
function allocateWindows(count, areas) {
  const sizes = areas.map((area) => Math.max(1, area.width * area.height));
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const exact = sizes.map((size) => (count * size) / total);
  const counts = exact.map(Math.floor);
  const order = exact.map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((left, right) => right.remainder - left.remainder || sizes[right.index] - sizes[left.index]);
  for (let missing = count - counts.reduce((sum, value) => sum + value, 0), next = 0; missing > 0; missing--, next++) {
    counts[order[next % order.length].index]++;
  }
  return counts;
}

function gridRects(count, area, gap = TILE_GAP) {
  if (count <= 0) return [];
  let columns = Math.ceil(Math.sqrt(count));
  let rows = Math.ceil(count / columns);
  if (area.height > area.width && columns > rows) [columns, rows] = [rows, columns];
  const rects = [];
  const height = Math.max(TILE_MIN_HEIGHT, Math.floor((area.height - gap * (rows + 1)) / rows));
  for (let row = 0; row < rows; row++) {
    const inRow = Math.min(columns, count - row * columns);
    const width = Math.max(TILE_MIN_WIDTH, Math.floor((area.width - gap * (inRow + 1)) / inRow));
    for (let column = 0; column < inRow; column++) {
      rects.push({ x: area.x + gap + column * (width + gap), y: area.y + gap + row * (height + gap), width, height });
    }
  }
  return rects;
}

function monitorAt(x, y, monitors) {
  return monitors.findIndex((monitor) => x >= monitor.x && x < monitor.x + monitor.width
    && y >= monitor.y && y < monitor.y + monitor.height);
}

// Returns one rectangle per window, filling monitors left to right.
// An area's `monitor` defaults to its array index.
function tileLayout(count, areas, gap = TILE_GAP) {
  const ordered = areas.map((area, monitor) => ({ monitor, ...area }))
    .sort((left, right) => left.x - right.x || left.y - right.y);
  const counts = allocateWindows(count, ordered);
  return ordered.flatMap((area, index) => gridRects(counts[index], area, gap).map((rect) => ({ ...rect, monitor: area.monitor })));
}

function isCodeWindow(window) {
  return window?.get_wm_class()?.toLocaleLowerCase().includes('code');
}
