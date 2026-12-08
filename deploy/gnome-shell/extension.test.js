import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

// Exercise the real polling logic without a running GNOME Shell or its GI imports.
const source = await readFile(new URL('./jarvis-system-status@jarvis/extension.js', import.meta.url), 'utf8');
let nextTimeoutId = 1;
const pendingTimeouts = new Map();
const GLib = {
  PRIORITY_DEFAULT: 0,
  SOURCE_CONTINUE: true,
  SOURCE_REMOVE: false,
  timeout_add_seconds(_priority, seconds, callback) {
    const id = nextTimeoutId++;
    pendingTimeouts.set(id, { seconds, callback });
    return id;
  },
  Source: { remove: (id) => pendingTimeouts.delete(id) },
};
const Soup = {
  Session: class {},
  Message: {
    new(_method, url) {
      return {
        url,
        status: 200,
        set_method(method) { this.method = method; },
        get_status() { return this.status; },
      };
    },
  },
};
const Gio = {
  Cancellable: {
    new: () => ({ cancel() { this.cancelled = true; } }),
  },
};
const Extension = runInNewContext(
  source.replace(/^import .*;\n/gm, '').replace('export default class', 'class') + '\nJarvisSystemStatusExtension;',
  {
    Extension: class {},
    GObject: { registerClass: (value) => value },
    PanelMenu: { Button: class {} },
    Clutter: { DesaturateEffect: class {}, ModifierType: { CONTROL_MASK: 4, MOD1_MASK: 8 } },
    Gio,
    GLib,
    Soup,
    TextDecoder,
    console,
  },
);

const repository = { id: 'repo', name: 'Project', path: '/tmp/project', defaultBranch: 'main' };
const worker = { workerId: 'worker', workspaceRoots: [repository.path], presence: { focused: true }, activity: 'thinking' };

function deferred() {
  let resolve;
  const promise = new Promise((complete) => { resolve = complete; });
  return { promise, resolve };
}

class FakeSession {
  constructor(respond) {
    this._respond = respond;
    this.requests = [];
    this.aborted = false;
  }

  send_and_read_async(message) {
    const path = new URL(message.url).pathname.replace(/^\/api\//, '');
    this.requests.push(path);
    return Promise.resolve(this._respond(path)).then((value) => {
      const data = new TextEncoder().encode(JSON.stringify(value));
      return { get_data: () => data };
    });
  }

  abort() {
    this.aborted = true;
  }
}

async function flushAsyncWork() {
  await new Promise((resolve) => setImmediate(resolve));
}

function fixture() {
  const extension = new Extension();
  const responses = new Map([
    ['repositories', [repository]],
    ['workers', [worker]],
    ['repositories/repo/status', { branch: 'feature/current', dirty: true, clean: false }],
  ]);
  const requests = [];
  const requestTimeouts = new Map();
  const tooltips = [];
  extension._session = {};
  extension._statusSession = {};
  extension._statusQueue = [];
  extension._activeStatusRequests = 0;
  extension._repositoryActors = new Map();
  extension._workerWindows = new Map();
  extension._workersBox = { add_child() {}, set_child_at_index() {} };
  extension._fetch = async (path, _method, timeoutSeconds) => {
    requests.push(path);
    requestTimeouts.set(path, timeoutSeconds);
    return responses.get(path) ?? null;
  };
  extension._clickableLabel = () => ({
    hover: false,
    add_style_class_name() {},
    remove_style_class_name() {},
    remove_effect_by_name() {},
    add_effect_with_name() {},
    destroy() { this.destroyed = true; },
  });
  extension._syncTooltip = (actor) => tooltips.push(actor.jarvisTooltipText);
  return { extension, responses, requests, requestTimeouts, tooltips };
}

function transportFixture(repositoryCount = 3) {
  pendingTimeouts.clear();
  const repositories = Array.from({ length: repositoryCount }, (_value, index) => ({
    id: `repo-${index + 1}`,
    name: `Project ${index + 1}`,
    path: `/tmp/project-${index + 1}`,
  }));
  const statusRequests = [];
  const respond = (path) => {
    if (path.endsWith('/status')) {
      const request = deferred();
      request.path = path;
      statusRequests.push(request);
      return request.promise;
    }
    if (path === 'repositories') return repositories;
    if (path === 'workers') return [];
    if (path === 'metrics') return { cpuPercent: 25, memoryUsedBytes: 1, memoryTotalBytes: 4 };
    throw new Error(`Unexpected request: ${path}`);
  };
  const generalSession = new FakeSession(respond);
  const statusSession = new FakeSession(respond);
  const extension = new Extension();
  extension._session = generalSession;
  extension._statusSession = statusSession;
  extension._statusQueue = [];
  extension._activeStatusRequests = 0;
  extension._repositoryActors = new Map();
  extension._workerWindows = new Map();
  extension._workersBox = { add_child() {}, set_child_at_index() {} };
  extension._clickableLabel = () => ({
    hover: false,
    add_style_class_name() {},
    remove_style_class_name() {},
    remove_effect_by_name() {},
    add_effect_with_name() {},
    destroy() { this.destroyed = true; },
  });
  extension._syncTooltip = () => {};
  return { extension, generalSession, repositories, statusRequests, statusSession };
}

test('shows the checked-out branch and dirty state alongside window context', async () => {
  const { extension, requests, requestTimeouts } = fixture();
  await extension._refreshWorkers();
  await flushAsyncWork();
  assert.equal(extension._repositoryActors.get('repo').jarvisTooltipText,
    'Project\nBranch: feature/current\nGit: dirty\nWindow: focused\nJarvis: thinking');
  assert.ok(requests.includes('repositories/repo/status'));
  assert.equal(requestTimeouts.get('repositories/repo/status'), 35);
});

test('retains branch after worker closes and follows checkout changes without a worker', async () => {
  const { extension, responses, tooltips } = fixture();
  await extension._refreshWorkers();
  await flushAsyncWork();
  const actor = extension._repositoryActors.get('repo');
  actor.hover = true;
  responses.set('workers', []);
  await extension._refreshWorkers();
  await flushAsyncWork();
  assert.equal(actor.jarvisTooltipText, 'Project\nBranch: feature/current\nGit: dirty\nWindow: closed');

  responses.set('repositories/repo/status', { branch: 'another-branch', dirty: false, clean: true });
  await extension._refreshWorkers();
  await flushAsyncWork();
  assert.equal(actor.jarvisTooltipText, 'Project\nBranch: another-branch\nGit: clean\nWindow: closed');
  assert.equal(tooltips.at(-1), actor.jarvisTooltipText);
  assert.equal(actor.jarvisWorker, undefined);
});

test('reads status on a fresh extension with no Copilot sessions', async () => {
  const { extension, responses } = fixture();
  responses.set('workers', []);
  await extension._refreshWorkers();
  await flushAsyncWork();
  assert.equal(extension._repositoryActors.get('repo').jarvisTooltipText,
    'Project\nBranch: feature/current\nGit: dirty\nWindow: closed');
});

test('marks failed reads as last known and clears the marker after recovery', async () => {
  const { extension, responses } = fixture();
  await extension._refreshWorkers();
  await flushAsyncWork();
  const actor = extension._repositoryActors.get('repo');
  responses.set('repositories/repo/status', null);
  responses.set('workers', []);
  await extension._refreshWorkers();
  await flushAsyncWork();
  assert.equal(actor.jarvisTooltipText,
    'Project\nBranch: feature/current (last known)\nGit: dirty (last known)\nWindow: closed');
  responses.set('repositories/repo/status', { branch: 'main', dirty: false, clean: true });
  await extension._refreshWorkers();
  await flushAsyncWork();
  assert.equal(actor.jarvisTooltipText, 'Project\nBranch: main\nGit: clean\nWindow: closed');
});

test('does not substitute the default branch or clean state for an unavailable checkout', async () => {
  const { extension, responses } = fixture();
  responses.set('repositories/repo/status', null);
  await extension._refreshWorkers();
  await flushAsyncWork();
  assert.equal(extension._repositoryActors.get('repo').jarvisTooltipText,
    'Project\nBranch: unknown\nGit: unavailable\nWindow: focused\nJarvis: thinking');
});

test('distinguishes detached HEAD and untracked-only changes', async () => {
  const { extension, responses } = fixture();
  responses.set('repositories/repo/status', { branch: '(detached)', dirty: false, clean: false });
  await extension._refreshWorkers();
  await flushAsyncWork();
  assert.equal(extension._repositoryActors.get('repo').jarvisTooltipText,
    'Project\nBranch: detached HEAD\nGit: clean (untracked files)\nWindow: focused\nJarvis: thinking');
});

test('a failed status request does not prevent other repositories from updating', async () => {
  const { extension, responses } = fixture();
  responses.set('repositories', [repository, { id: 'other', name: 'Other', path: '/tmp/other' }]);
  responses.set('repositories/repo/status', null);
  responses.set('repositories/other/status', { branch: 'develop', dirty: false, clean: true });
  await extension._refreshWorkers();
  await flushAsyncWork();
  assert.equal(extension._repositoryActors.get('other').jarvisTooltipText,
    'Other\nBranch: develop\nGit: clean\nWindow: closed');
});

test('reconciles worker and repository lists while one status remains pending', async () => {
  const { extension, responses } = fixture();
  const healthy = { id: 'healthy', name: 'Healthy', path: '/tmp/healthy' };
  const removed = { id: 'removed', name: 'Removed', path: '/tmp/removed' };
  const added = { id: 'added', name: 'Added', path: '/tmp/added' };
  responses.set('repositories', [repository, healthy, removed]);
  responses.set('repositories/healthy/status', { branch: 'stable', dirty: false, clean: true });
  responses.set('repositories/removed/status', { branch: 'main', dirty: false, clean: true });
  const pendingStatus = deferred();
  const fetch = extension._fetch;
  let pendingStatusRequests = 0;
  extension._fetch = (path, ...args) => {
    if (path === 'repositories/repo/status') {
      pendingStatusRequests++;
      return pendingStatus.promise;
    }
    return fetch(path, ...args);
  };

  const firstRefresh = extension._refreshWorkers();
  await flushAsyncWork();
  const actor = extension._repositoryActors.get('repo');
  assert.ok(actor);
  assert.equal(actor.jarvisStatusPending, true);
  assert.equal(actor.jarvisTooltipText,
    'Project\nBranch: unknown\nGit: unavailable\nWindow: focused\nJarvis: thinking');
  assert.equal(extension._repositoryActors.get('healthy').jarvisTooltipText,
    'Healthy\nBranch: stable\nGit: clean\nWindow: closed');
  const removedActor = extension._repositoryActors.get('removed');

  responses.set('repositories', [repository, healthy, added]);
  responses.set('workers', []);
  responses.set('repositories/healthy/status', { branch: 'feature/healthy', dirty: true, clean: false });
  responses.set('repositories/added/status', { branch: 'develop', dirty: false, clean: true });
  const secondRefresh = extension._refreshWorkers();
  await flushAsyncWork();

  assert.equal(pendingStatusRequests, 1);
  assert.equal(extension._repositoryActors.get('repo'), actor);
  assert.equal(actor.jarvisTooltipText, 'Project\nBranch: unknown\nGit: unavailable\nWindow: closed');
  assert.equal(extension._repositoryActors.get('healthy').jarvisTooltipText,
    'Healthy\nBranch: feature/healthy\nGit: dirty\nWindow: closed');
  assert.equal(extension._repositoryActors.get('added').jarvisTooltipText,
    'Added\nBranch: develop\nGit: clean\nWindow: closed');
  assert.equal(extension._repositoryActors.has('removed'), false);
  assert.equal(removedActor.destroyed, true);

  pendingStatus.resolve({ branch: 'slow-ready', dirty: false, clean: false });
  await Promise.all([firstRefresh, secondRefresh]);
  await flushAsyncWork();
  assert.equal(actor.jarvisStatusPending, false);
  assert.equal(actor.jarvisTooltipText,
    'Project\nBranch: slow-ready\nGit: clean (untracked files)\nWindow: closed');
});

test('removes deleted repositories and hides their hovered tooltip', async () => {
  const { extension, responses } = fixture();
  await extension._refreshWorkers();
  const actor = extension._repositoryActors.get('repo');
  actor.hover = true;
  let hidden = false;
  extension._tooltip = { hide() { hidden = true; } };
  responses.set('repositories', []);
  await extension._refreshWorkers();
  assert.equal(extension._repositoryActors.size, 0);
  assert.equal(actor.destroyed, true);
  assert.equal(hidden, true);
});

test('does not apply a pending status after removing and re-adding the same repository id', async () => {
  const { extension, responses } = fixture();
  const staleStatus = deferred();
  const fetch = extension._fetch;
  let statusRequests = 0;
  extension._fetch = (path, ...args) => {
    if (path === 'repositories/repo/status') {
      statusRequests++;
      if (statusRequests === 1) return staleStatus.promise;
      return Promise.resolve({ branch: 'fresh', dirty: false, clean: true });
    }
    return fetch(path, ...args);
  };

  const firstRefresh = extension._refreshWorkers();
  await flushAsyncWork();
  const removedActor = extension._repositoryActors.get('repo');
  assert.ok(removedActor);
  responses.set('repositories', []);
  await extension._refreshWorkers();
  responses.set('repositories', [repository]);
  await extension._refreshWorkers();
  await flushAsyncWork();
  const replacementActor = extension._repositoryActors.get('repo');
  assert.notEqual(replacementActor, removedActor);
  assert.equal(replacementActor.jarvisTooltipText,
    'Project\nBranch: fresh\nGit: clean\nWindow: focused\nJarvis: thinking');

  staleStatus.resolve({ branch: 'stale', dirty: true, clean: false });
  await firstRefresh;
  await flushAsyncWork();
  assert.equal(extension._repositoryActors.get('repo'), replacementActor);
  assert.equal(replacementActor.jarvisTooltipText,
    'Project\nBranch: fresh\nGit: clean\nWindow: focused\nJarvis: thinking');
});

test('does not apply a pending status after disable and re-enable', async () => {
  const { extension } = fixture();
  const fetch = extension._fetch;
  const staleStatus = deferred();
  let statusRequests = 0;
  extension._fetch = (path, ...args) => {
    if (path === 'repositories/repo/status') {
      statusRequests++;
      if (statusRequests === 1) return staleStatus.promise;
      return Promise.resolve({ branch: 'fresh', dirty: false, clean: true });
    }
    return fetch(path, ...args);
  };

  const staleRefresh = extension._refreshWorkers();
  await flushAsyncWork();
  extension._session = {};
  extension._statusSession = {};
  extension._statusQueue = [];
  extension._activeStatusRequests = 0;
  extension._repositoryActors = new Map();
  extension._workersRefreshInFlight = false;
  await extension._refreshWorkers();
  await flushAsyncWork();
  const currentActor = extension._repositoryActors.get('repo');
  assert.equal(currentActor.jarvisTooltipText,
    'Project\nBranch: fresh\nGit: clean\nWindow: focused\nJarvis: thinking');

  staleStatus.resolve({ branch: 'stale', dirty: true, clean: false });
  await staleRefresh;
  await flushAsyncWork();
  assert.equal(extension._repositoryActors.get('repo'), currentActor);
  assert.equal(currentActor.jarvisTooltipText,
    'Project\nBranch: fresh\nGit: clean\nWindow: focused\nJarvis: thinking');
});

test('does not overlap list polls or clear a new session list guard', async () => {
  const { extension } = fixture();
  const fetch = extension._fetch;
  const pendingRepositories = deferred();
  let repositoryRequests = 0;
  let workerRequests = 0;
  extension._fetch = (path, ...args) => {
    if (path === 'repositories') {
      repositoryRequests++;
      return pendingRepositories.promise;
    }
    if (path === 'workers') workerRequests++;
    return fetch(path, ...args);
  };

  const refresh = extension._refreshWorkers();
  await Promise.resolve();
  await extension._refreshWorkers();
  assert.equal(repositoryRequests, 1);
  assert.equal(workerRequests, 1);
  extension._session = {};
  extension._workersRefreshInFlight = true;
  pendingRepositories.resolve([repository]);
  await refresh;
  assert.equal(extension._repositoryActors.size, 0);
  assert.equal(extension._workersRefreshInFlight, true);
});

test('isolates status transport and dispatches at most two FIFO without duplicate enqueues', async () => {
  const { extension, generalSession, repositories, statusRequests, statusSession } = transportFixture();
  await extension._refreshWorkers();
  await flushAsyncWork();

  assert.deepEqual(generalSession.requests, ['repositories', 'workers']);
  assert.deepEqual(statusSession.requests, [
    'repositories/repo-1/status',
    'repositories/repo-2/status',
  ]);
  assert.deepEqual([...pendingTimeouts.values()].map(({ seconds }) => seconds), [35, 35]);
  assert.ok(repositories.every(({ id }) => extension._repositoryActors.get(id).jarvisStatusPending));

  const metrics = await extension._fetch('metrics');
  assert.equal(metrics.cpuPercent, 25);
  assert.equal(generalSession.requests.at(-1), 'metrics');

  await extension._refreshWorkers();
  await flushAsyncWork();
  assert.equal(statusSession.requests.length, 2);
  assert.equal(statusRequests.length, 2);

  statusRequests[0].resolve({ branch: 'first', dirty: false, clean: true });
  await flushAsyncWork();
  assert.deepEqual(statusSession.requests, [
    'repositories/repo-1/status',
    'repositories/repo-2/status',
    'repositories/repo-3/status',
  ]);
  assert.equal(extension._activeStatusRequests, 2);
  assert.equal(pendingTimeouts.size, 2);

  statusRequests[1].resolve({ branch: 'second', dirty: false, clean: true });
  statusRequests[2].resolve({ branch: 'third', dirty: false, clean: true });
  await flushAsyncWork();
  assert.equal(extension._activeStatusRequests, 0);
  assert.equal(pendingTimeouts.size, 0);
});

test('skips a queued status when its repository actor is removed', async () => {
  const { extension, repositories, statusRequests, statusSession } = transportFixture();
  await extension._refreshWorkers();
  await flushAsyncWork();
  const queuedActor = extension._repositoryActors.get(repositories[2].id);
  extension._repositoryActors.delete(repositories[2].id);
  queuedActor.destroy();

  statusRequests[0].resolve({ branch: 'first', dirty: false, clean: true });
  await flushAsyncWork();
  assert.equal(statusSession.requests.length, 2);
  assert.equal(queuedActor.jarvisStatusPending, false);

  statusRequests[1].resolve({ branch: 'second', dirty: false, clean: true });
  await flushAsyncWork();
});

test('disable discards queued statuses and old completions cannot corrupt a new dispatcher', async () => {
  const { extension, repositories, statusRequests, statusSession } = transportFixture();
  await extension._refreshWorkers();
  await flushAsyncWork();
  const queuedActor = extension._repositoryActors.get(repositories[2].id);

  extension.disable();
  assert.equal(statusSession.aborted, true);
  assert.equal(queuedActor.jarvisStatusPending, false);

  const currentStatus = deferred();
  const currentGeneralSession = new FakeSession(() => null);
  const currentStatusSession = new FakeSession(() => currentStatus.promise);
  const currentRepository = { id: 'current', name: 'Current', path: '/tmp/current' };
  const currentActor = extension._clickableLabel();
  currentActor.jarvisRepository = currentRepository;
  currentActor.jarvisStatusPending = false;
  currentActor.jarvisStatusFailed = false;
  extension._session = currentGeneralSession;
  extension._statusSession = currentStatusSession;
  extension._statusQueue = [];
  extension._activeStatusRequests = 0;
  extension._repositoryActors = new Map([[currentRepository.id, currentActor]]);
  extension._workersBox = {};
  extension._workersRefreshInFlight = false;
  extension._refreshRepositoryStatus(currentActor);
  await flushAsyncWork();
  assert.equal(currentStatusSession.requests.length, 1);
  assert.equal(extension._activeStatusRequests, 1);

  statusRequests[0].resolve({ branch: 'stale', dirty: true, clean: false });
  await flushAsyncWork();
  assert.equal(extension._activeStatusRequests, 1);
  assert.equal(currentStatusSession.requests.length, 1);

  currentStatus.resolve({ branch: 'fresh', dirty: false, clean: true });
  await flushAsyncWork();
  assert.equal(extension._activeStatusRequests, 0);
  assert.equal(currentActor.jarvisRepositoryStatus.branch, 'fresh');
});

const quickChatTransitions = runInNewContext(
  `${source.replace(/^import .*;\n/gm, '').replace('export default class', 'class')}\nquickChatTransitions;`,
  { Extension: class {}, GObject: { registerClass: (value) => value }, PanelMenu: { Button: class {} } },
);
const quickChat = (id, state, pendingApprovals = 0) => ({ id, name: `Chat ${id}`, createdAt: new Date().toISOString(),
  pendingApprovals, task: { state, latestAction: `action ${id}` } });
// Values created inside the vm context have a different Object prototype.
const plain = (value) => JSON.parse(JSON.stringify(value));

test('quick chat transitions stay silent on the first poll and report new approvals and finished turns', () => {
  const first = quickChatTransitions(null, [quickChat('a', 'running', 1)]);
  assert.equal(first.events.length, 0);
  const second = quickChatTransitions(first.states, [quickChat('a', 'running', 2), quickChat('b', 'running')]);
  assert.deepEqual(plain(second.events.map(({ kind, chat }) => [kind, chat.id])), [['needs-you', 'a']]);
  const third = quickChatTransitions(second.states, [quickChat('a', 'running', 0), quickChat('b', 'completed')]);
  assert.deepEqual(plain(third.events.map(({ kind, chat }) => [kind, chat.id])), [['replied', 'b']]);
});

function quickFixture() {
  const { extension, responses } = fixture();
  const notifications = [];
  const opened = [];
  const fetches = [];
  extension._indicator = { menu: { isOpen: false, close() { this.closed = true; } } };
  extension._needsYouDot = { visible: false };
  extension._notify = (title, body, url, quiet = false) => notifications.push({ title, body, url, quiet });
  extension._openUrl = (url) => opened.push(url);
  extension._fetch = async (path, method = 'GET', _timeout, _session, body) => {
    fetches.push({ path, method, body });
    return responses.get(method === 'POST' ? `POST ${path}` : path) ?? null;
  };
  return { extension, responses, notifications, opened, fetches };
}

test('flag click opens Jarvis, Alt-click opens the work board, and Ctrl-click tiles', () => {
  const { extension, opened } = quickFixture();
  let tiled = 0;
  extension._toggleTiling = () => { tiled++; };
  extension._activateFlag(0);
  extension._activateFlag(8);
  extension._activateFlag(4 | 8);
  assert.deepEqual(opened, ['http://127.0.0.1:3210/', 'http://127.0.0.1:3210/board']);
  assert.equal(tiled, 1);
});

test('polls quick chats, shows the needs-you dot, and notifies only on changes', async () => {
  const { extension, responses, notifications } = quickFixture();
  responses.set('quick-chats', [quickChat('a', 'running', 1)]);
  await extension._refreshQuickChats();
  assert.equal(extension._needsYouDot.visible, true);
  assert.equal(notifications.length, 0);

  responses.set('quick-chats', [quickChat('a', 'completed', 0)]);
  await extension._refreshQuickChats();
  assert.equal(extension._needsYouDot.visible, false);
  assert.deepEqual(notifications, [{ title: 'Replied: Chat a', body: 'action a', url: 'http://127.0.0.1:3210/quick/a', quiet: true }]);

  responses.delete('quick-chats');
  await extension._refreshQuickChats();
  assert.equal(extension._quickChats, null);
  assert.equal(extension._needsYouDot.visible, false);
});

test('dispatches a quick chat from the menu without opening a window', async () => {
  const { extension, responses, notifications, opened, fetches } = quickFixture();
  let text = '  Empty my trash  ';
  extension._quickEntry = { get_text: () => text, set_text: (value) => { text = value; } };
  responses.set('POST quick-chats', { id: 'new', name: 'Empty my trash' });
  responses.set('quick-chats', []);
  await extension._dispatchQuickChat();
  assert.deepEqual(plain(fetches[0]), { path: 'quick-chats', method: 'POST', body: { prompt: 'Empty my trash' } });
  assert.equal(text, '');
  assert.equal(extension._indicator.menu.closed, true);
  assert.deepEqual(notifications, [{ title: 'Quick chat started', body: 'Empty my trash', url: 'http://127.0.0.1:3210/quick/new', quiet: false }]);
  assert.deepEqual(opened, []);
});

test('reports a failed dispatch and ignores an empty prompt', async () => {
  const { extension, notifications, fetches } = quickFixture();
  extension._quickEntry = { get_text: () => '   ', set_text() {} };
  await extension._dispatchQuickChat();
  assert.equal(fetches.length, 0);
  extension._quickEntry = { get_text: () => 'Do it', set_text() {} };
  await extension._dispatchQuickChat();
  assert.equal(notifications[0].title, 'Quick chat failed');
});

const idleCallbacks = [];
const activations = [];
const fakeShell = {
  monitors: [], workAreas: [], windows: [], focused: null, workspace: { id: 'active' },
};
const ghosts = [];
const grabs = [];
const tiling = runInNewContext(
  `${source.replace(/^import .*;\n/gm, '').replace('export default class', 'class')}\n({ JarvisSystemStatusExtension, tileLayout, allocateWindows, monitorAt });`,
  {
    Extension: class {}, GObject: { registerClass: (value) => value }, PanelMenu: { Button: class {} },
    Clutter: { ModifierType: { CONTROL_MASK: 4, MOD1_MASK: 8 }, BUTTON_PRIMARY: 1, EVENT_STOP: true, KEY_Escape: 0xff1b },
    St: {
      Settings: { get: () => ({ drag_threshold: 8 }) },
      Label: class { constructor(props) { Object.assign(this, props); ghosts.push(this); }
        set_position(x, y) { this.position = [x, y]; } destroy() { this.destroyed = true; } },
    },
    Meta: { WindowType: { NORMAL: 0, DIALOG: 3 }, MaximizeFlags: { BOTH: 3 } },
    GLib: { PRIORITY_DEFAULT_IDLE: 200, SOURCE_REMOVE: false, idle_add: (_priority, callback) => idleCallbacks.push(callback) },
    Main: {
      uiGroup: { add_child(child) { child.added = true; } },
      layoutManager: { get monitors() { return fakeShell.monitors; }, getWorkAreaForMonitor: (index) => fakeShell.workAreas[index] },
    },
    global: {
      get_current_time: () => 42,
      stage: { grab(actor) { const grab = { actor, dismiss() { this.dismissed = true; } }; grabs.push(grab); return grab; } },
      display: { list_all_windows: () => fakeShell.windows, get_focus_window: () => fakeShell.focused },
      workspace_manager: { get_active_workspace: () => fakeShell.workspace },
    },
  },
);

function fakeWindow(title, overrides = {}) {
  const window = {
    title, wmClass: 'Code', type: 0, skipTaskbar: false, rect: { x: 10, y: 10, width: 800, height: 600 }, maximized: 0,
    fullscreen: false, minimized: false, workspace: { id: 'other' }, alive: true, monitor: null, ...overrides,
    get_title() { return this.title; }, get_wm_class() { return this.wmClass; }, get_window_type() { return this.type; },
    is_skip_taskbar() { return this.skipTaskbar; }, get_frame_rect() { return { ...this.rect }; }, get_maximized() { return this.maximized; },
    is_fullscreen() { return this.fullscreen; }, get_workspace() { return this.workspace; }, is_on_all_workspaces() { return false; },
    get_compositor_private() { return this.alive ? {} : null; }, unminimize() { this.minimized = false; }, minimize() { this.minimized = true; },
    unmake_fullscreen() { this.fullscreen = false; }, make_fullscreen() { this.fullscreen = true; },
    unmaximize() { this.maximized = 0; }, maximize(flags) { this.maximized = flags; },
    change_workspace(workspace) { this.workspace = workspace; }, move_to_monitor(index) { this.monitor = index; },
    move_resize_frame(_user, x, y, width, height) { this.rect = { x, y, width, height }; },
    activate(time) { activations.push([this.title, time]); },
  };
  return window;
}

test('tile layout splits windows across every display in proportion to its size, left to right', () => {
  const big = { x: 1920, y: 0, width: 3840, height: 2100 };
  const small = { x: 0, y: 0, width: 1920, height: 1050 };
  assert.deepEqual(plain(tiling.allocateWindows(5, [small, big])), [1, 4]);
  const rects = plain(tiling.tileLayout(5, [big, small]));
  assert.deepEqual(rects.map((rect) => rect.monitor), [1, 0, 0, 0, 0]);
  assert.deepEqual(rects[0], { x: 6, y: 6, width: 1908, height: 1038, monitor: 1 });
  assert.deepEqual(rects.slice(1).map(({ x, y }) => [x, y]), [[1926, 6], [3843, 6], [1926, 1053], [3843, 1053]]);
  assert.ok(rects.every((rect) => rect.width >= 400 && rect.height >= 270));
  assert.deepEqual(plain(tiling.tileLayout(1, [small, big])).map((rect) => rect.monitor), [1]);
});

test('ctrl-click tiles every VS Code window onto the active workspace, brings each to the front, and restores', () => {
  fakeShell.monitors = [{}, {}];
  fakeShell.workAreas = [{ x: 0, y: 32, width: 1920, height: 1048 }, { x: 1920, y: 0, width: 1920, height: 1080 }];
  const planner = fakeWindow('main.cpp - planner - Visual Studio Code', { maximized: 3 });
  const jarvis = fakeWindow('tasks.ts - jarvis - Visual Studio Code', { minimized: true });
  const loose = fakeWindow('Untitled-1 - Visual Studio Code', { fullscreen: true });
  const dialog = fakeWindow('Open Folder', { type: 3 });
  const terminal = fakeWindow('bash', { wmClass: 'gnome-terminal' });
  fakeShell.windows = [loose, dialog, terminal, jarvis, planner];
  fakeShell.focused = terminal;
  const extension = new tiling.JarvisSystemStatusExtension();
  const notices = [];
  extension._notify = (title) => notices.push(title);
  extension._workerWindows = new Map();
  extension._repositoryActors = new Map([
    ['planner', { jarvisWorker: { workerId: 'w1', windowName: 'planner', workspaceRoots: ['/src/planner'] } }],
    ['jarvis', { jarvisWorker: { workerId: 'w2', windowName: 'jarvis', workspaceRoots: ['/src/jarvis'] } }],
  ]);

  extension._toggleTiling();
  assert.equal(planner.maximized, 0);
  assert.equal(jarvis.minimized, false);
  assert.equal(loose.fullscreen, false);
  assert.ok([planner, jarvis, loose].every((window) => window.workspace === fakeShell.workspace));
  activations.length = 0;
  idleCallbacks.splice(0).forEach((callback) => callback());
  assert.deepEqual([planner, jarvis, loose].map((window) => window.monitor), [0, 1, 1]);
  assert.deepEqual(plain(planner.rect), { x: 6, y: 38, width: 1908, height: 1036 });
  assert.equal(dialog.monitor, null);
  assert.equal(terminal.monitor, null);
  assert.deepEqual(plain(activations), [[planner.title, 42], [jarvis.title, 42], [loose.title, 42]]);
  assert.equal(notices[0], 'Tiled 3 Copilot windows');

  extension._toggleTiling();
  assert.deepEqual(plain(planner.rect), { x: 10, y: 10, width: 800, height: 600 });
  assert.equal(planner.maximized, 3);
  assert.equal(jarvis.minimized, true);
  assert.equal(loose.fullscreen, true);
  assert.equal(planner.workspace.id, 'other');
});

test('tiling returns focus to a focused VS Code window and skips closed ones', () => {
  fakeShell.monitors = [{}];
  fakeShell.workAreas = [{ x: 0, y: 0, width: 1920, height: 1080 }];
  const first = fakeWindow('a - one - Visual Studio Code');
  const closed = fakeWindow('b - two - Visual Studio Code');
  const focused = fakeWindow('c - three - Visual Studio Code');
  fakeShell.windows = [first, closed, focused];
  fakeShell.focused = focused;
  const extension = new tiling.JarvisSystemStatusExtension();
  extension._notify = () => {};
  extension._repositoryActors = new Map();
  extension._tileCopilotWindows();
  closed.alive = false;
  activations.length = 0;
  idleCallbacks.splice(0).forEach((callback) => callback());
  assert.deepEqual(plain(activations.map(([title]) => title)), [first.title, focused.title, focused.title]);
});

function fakeFlag() {
  const handlers = new Map();
  let nextId = 1;
  return {
    handlers,
    connect(signal, callback) { const id = nextId++; handlers.set(id, { signal, callback }); return id; },
    disconnect(id) { handlers.delete(id); },
    emit(signal, event) { for (const { signal: name, callback } of [...handlers.values()]) if (name === signal) callback(this, event); },
  };
}
const pointerEvent = (x, y, extra = {}) => ({ get_coords: () => [x, y], get_state: () => 4, get_button: () => 1, ...extra });

test('monitorAt finds the display under a point', () => {
  const monitors = [{ x: 0, y: 0, width: 1920, height: 1080 }, { x: 1920, y: 0, width: 3840, height: 2160 }];
  assert.equal(tiling.monitorAt(10, 10, monitors), 0);
  assert.equal(tiling.monitorAt(1920, 2000, monitors), 1);
  assert.equal(tiling.monitorAt(100, 1500, monitors), -1);
});

test('ctrl-drag onto a display tiles only there; re-tiling keeps the original placement; plain ctrl-click restores', () => {
  fakeShell.monitors = [{ x: 0, y: 0, width: 1920, height: 1080 }, { x: 1920, y: 0, width: 1920, height: 1080 }];
  fakeShell.workAreas = [{ x: 0, y: 32, width: 1920, height: 1048 }, { x: 1920, y: 0, width: 1920, height: 1080 }];
  const one = fakeWindow('a - one - Visual Studio Code');
  const two = fakeWindow('b - two - Visual Studio Code', { maximized: 3 });
  fakeShell.windows = [one, two];
  fakeShell.focused = null;
  const extension = new tiling.JarvisSystemStatusExtension();
  const notices = [];
  extension._notify = (title, body) => notices.push(body);
  extension._repositoryActors = new Map();
  const flag = fakeFlag();
  extension._dashboard = flag;
  const drag = (x, y) => {
    extension._pressFlag(pointerEvent(1800, 10));
    flag.emit('motion-event', pointerEvent(x, y));
    flag.emit('button-release-event', pointerEvent(x, y));
    idleCallbacks.splice(0).forEach((callback) => callback());
  };

  ghosts.length = 0;
  drag(2500, 600);
  assert.deepEqual([one.monitor, two.monitor], [1, 1]);
  assert.ok([one, two].every((window) => window.rect.x >= 1920));
  assert.match(notices.at(-1), /^On display 2\./);
  assert.equal(ghosts.length, 1);
  assert.equal(ghosts[0].destroyed, true);
  assert.equal(grabs.at(-1).dismissed, true);
  assert.equal(flag.handlers.size, 0);

  drag(400, 600);
  assert.deepEqual([one.monitor, two.monitor], [0, 0]);
  assert.ok([one, two].every((window) => window.rect.x < 1920));

  extension._pressFlag(pointerEvent(1800, 10));
  flag.emit('motion-event', pointerEvent(1803, 12));
  flag.emit('button-release-event', pointerEvent(1803, 12));
  assert.deepEqual(plain(one.rect), { x: 10, y: 10, width: 800, height: 600 });
  assert.equal(two.maximized, 3);
  assert.equal(extension._tileState, null);
  assert.equal(ghosts.length, 2);
});

test('escape cancels a ctrl-drag without tiling', () => {
  fakeShell.windows = [fakeWindow('a - one - Visual Studio Code')];
  const extension = new tiling.JarvisSystemStatusExtension();
  extension._notify = () => {};
  extension._repositoryActors = new Map();
  const flag = fakeFlag();
  extension._dashboard = flag;
  extension._pressFlag(pointerEvent(1800, 10));
  flag.emit('motion-event', pointerEvent(2500, 600));
  flag.emit('key-press-event', { get_key_symbol: () => 0xff1b });
  assert.equal(flag.handlers.size, 0);
  assert.equal(grabs.at(-1).dismissed, true);
  assert.equal(ghosts.at(-1).destroyed, true);
  assert.equal(extension._tileState, undefined);
});
