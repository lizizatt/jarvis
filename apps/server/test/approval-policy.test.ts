import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classify, extractUrls, isForcePush, parseShell, suggestRule, urlAllowed,
  type PermissionRequest, type PolicyContext } from '../src/approval-policy.js';

let base: string;
let home: string;
let sandbox: string;
let context: PolicyContext;

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'jarvis-policy-')));
  home = join(base, 'home');
  sandbox = join(home, '.jarvis/quick-chats/abc');
  await mkdir(join(sandbox, 'sub'), { recursive: true });
  await mkdir(join(home, 'outside'), { recursive: true });
  await mkdir(join(home, '.claude/skills'), { recursive: true });
  await writeFile(join(home, 'outside/secret.txt'), 'x');
  await symlink(join(home, 'outside'), join(sandbox, 'link'));
  await mkdir(join(sandbox, 'a/b/c'), { recursive: true });
  await symlink(join(sandbox, 'a/b/c'), join(sandbox, 'deep'));
  context = { mode: 'sandbox', root: sandbox, shellCwd: sandbox, userUrls: ['https://github.com/acme/anatomy'], rules: [], home };
});
afterAll(async () => { await rm(base, { recursive: true, force: true }); });

const shell = (command: string, overrides: Partial<PolicyContext> = {}) =>
  classify({ kind: 'execute', title: 'Run', command, paths: [] }, { ...context, ...overrides });
const file = (kind: string, ...paths: string[]) => classify({ kind, title: kind, paths }, context);

describe('approval policy: files', () => {
  it('allows writes inside the sandbox, including new nested files', () => {
    expect(file('edit', join(sandbox, 'notes.txt')).action).toBe('allow');
    expect(file('edit', join(sandbox, 'new/dir/file.txt')).action).toBe('allow');
    expect(file('delete', join(sandbox, 'sub')).action).toBe('allow');
  });

  it('asks for writes outside the sandbox and names the path', () => {
    const decision = file('edit', join(home, '.claude/skills/anatomy/SKILL.md'));
    expect(decision).toEqual({ action: 'ask', reason: 'Writes outside the sandbox: `~/.claude/skills/anatomy/SKILL.md`' });
  });

  it('treats symlinks and `..` that leave the sandbox as outside', () => {
    expect(file('edit', join(sandbox, 'link/new.txt')).action).toBe('ask');
    expect(file('edit', `${sandbox}/link/../escape.txt`).action).toBe('ask');
    expect(file('edit', `${sandbox}/sub/../../abc-sibling/x`).action).toBe('ask');
    expect(file('edit', join(sandbox, 'sub/../ok.txt')).action).toBe('allow');
    // Inside when the link is followed, outside when `..` is applied lexically.
    expect(file('edit', `${sandbox}/deep/../../x`).action).toBe('ask');
    expect(shell('cat deep/../../x').action).toBe('ask');
  });

  it('asks when any one of several paths is outside', () => {
    expect(file('move', join(sandbox, 'a'), join(home, 'outside/a')).action).toBe('ask');
  });

  it('asks for reads outside the sandbox and allows them under a read rule', () => {
    expect(file('read', join(home, 'outside/secret.txt')).action).toBe('ask');
    const rules = [{ kind: 'path' as const, access: 'read' as const, pattern: join(home, 'outside') }];
    expect(classify({ kind: 'read', title: 'Read', paths: [join(home, 'outside/secret.txt')] }, { ...context, rules }).action).toBe('allow');
    expect(classify({ kind: 'edit', title: 'Edit', paths: [join(home, 'outside/secret.txt')] }, { ...context, rules }).action).toBe('ask');
  });

  it('allows writes under a write rule', () => {
    const rules = [{ kind: 'path' as const, access: 'write' as const, pattern: join(home, '.claude/skills/anatomy') }];
    const request: PermissionRequest = { kind: 'edit', title: 'Create', paths: [join(home, '.claude/skills/anatomy/references/a.md')] };
    expect(classify(request, { ...context, rules })).toEqual({ action: 'allow', reason: 'rule' });
  });

  it('asks for repository-mode writes even inside the root', () => {
    expect(classify({ kind: 'edit', title: 'Edit', paths: [join(sandbox, 'a')] }, { ...context, mode: 'repository' }).action).toBe('ask');
  });

  it('asks for unknown tools', () => {
    expect(classify({ kind: 'other', title: 'github-mcp/create_issue', paths: [] }, context))
      .toEqual({ action: 'ask', reason: 'Uses github-mcp/create_issue' });
  });
});

describe('approval policy: shell sandbox check', () => {
  it.each([
    'ls -la . | wc -l',
    'mkdir -p out && cp notes.txt out/',
    'tar xzf anatomy.tar.gz && ls anatomy',
    'curl -L -o anatomy.tar.gz https://github.com/acme/anatomy/archive/main.tar.gz',
    'wget -q -O page.html https://github.com/acme/anatomy',
    'grep -r invoice . 2>/dev/null',
    'echo hi > notes.txt',
    'find . -name "*.pdf"',
    'rm -rf sub',
    'ln -s notes.txt alias',
  ])('allows %s', (command) => {
    expect(shell(command)).toEqual({ action: 'allow', reason: 'sandbox' });
  });

  it.each([
    ['gio trash --empty', 'not on the sandbox list'],
    ['python3 script.py', 'not on the sandbox list'],
    ['git status', 'not on the sandbox list'],
    ['cat ~/.ssh/id_rsa', 'outside the sandbox'],
    ['cat /etc/passwd', 'outside the sandbox'],
    ['cat ../other/file', 'outside the sandbox'],
    ['cat link/secret.txt', 'outside the sandbox'],
    ['cat link/../escape', 'outside the sandbox'],
    ['echo hi > /tmp/x', 'outside the sandbox'],
    ['echo hi >> ~/.bashrc', 'outside the sandbox'],
    ['cp notes.txt --target-directory=/etc', 'outside the sandbox'],
    ['cp -t/etc notes.txt', 'path inside an option'],
    ['ls $HOME', 'shell expansion'],
    ['ls "$HOME"', 'shell expansion'],
    ['ls `pwd`', 'shell expansion'],
    ['cat $(echo x)', 'shell expansion'],
    ['ls; rm -rf ..', 'outside the sandbox'],
    ['sleep 1 &', 'background'],
    ['rm -rf .*', 'can match `..`'],
    ['ls [.][.]', '`[` glob'],
    ['cat <<EOF', 'here-document'],
    ['ls\nrm -rf ~', 'several lines'],
    ['find . -delete', 'runs or deletes'],
    ['find . -exec rm x \\;', 'runs or deletes'],
    ['rg --pre cat x', 'runs a program'],
    ['tar -I zstd -xf a.tar', 'not allowed'],
    ['tar xPf a.tar', 'not allowed'],
    ['tar --to-command=sh -xf a.tar', 'not allowed'],
    ['tar xf host:archive.tar', 'remote archive'],
    ['curl https://evil.example/x', 'link you did not give'],
    ['curl evil.example', 'not a link'],
    ['curl -d @notes.txt https://github.com/acme/anatomy', 'not on the sandbox list'],
    ['curl -T notes.txt https://github.com/acme/anatomy', 'not on the sandbox list'],
    ['wget -e robots=off https://github.com/acme/anatomy', 'not on the sandbox list'],
    ['sudo ls', 'not on the sandbox list'],
    ['FOO=bar ls', 'not on the sandbox list'],
    ['/bin/ls', 'not on the sandbox list'],
    ['"ls" .', 'not on the sandbox list'],
  ])('asks for %s', (command, reason) => {
    const decision = shell(command);
    expect(decision.action).toBe('ask');
    expect(decision.reason).toContain(reason);
  });

  it('auto-allows nothing while the shell is outside the sandbox', () => {
    expect(shell('ls', { shellCwd: home }).reason).toBe('The shell is not in the sandbox');
    expect(shell('ls', { shellCwd: join(sandbox, 'link') }).action).toBe('ask');
    expect(shell('ls', { shellCwd: join(sandbox, 'sub') }).action).toBe('allow');
  });

  it('asks for every command in repository mode', () => {
    expect(shell('ls', { mode: 'repository' }).action).toBe('ask');
  });

  it('allows commands that match a chat rule, alone or chained with sandbox-safe commands', () => {
    const rules = [{ kind: 'shell' as const, pattern: 'gio trash' }];
    expect(shell('gio trash --empty', { rules })).toEqual({ action: 'allow', reason: 'rule' });
    expect(shell('gio trash --list | wc -l', { rules })).toEqual({ action: 'allow', reason: 'rule' });
    expect(shell('gio open x', { rules }).action).toBe('ask');
    expect(shell('gio trash $(cat x)', { rules }).action).toBe('ask');
    expect(shell('gio trash --empty', { rules, mode: 'repository' }).action).toBe('allow');
  });
});

describe('approval policy: force push', () => {
  it.each([
    'git push --force', 'git push -f origin main', 'git push -fu origin x', 'git push --force-with-lease',
    'git push --force-if-includes', 'git push --mirror', 'git push --delete origin x', 'git push -d origin x',
    'git push origin :branch', 'git push origin +main', 'git push --no-verify', 'git push --prune',
    'bash -c "git push --force"', 'cd x && git push -f', 'git -C repo push --force', 'env A=1 git push -f',
  ])('rejects %s in every mode, even with a matching rule', (command) => {
    expect(isForcePush(command)).toBe(true);
    const rules = [{ kind: 'shell' as const, pattern: 'git push' }];
    expect(shell(command, { rules }).action).toBe('reject');
    expect(shell(command, { mode: 'repository' }).action).toBe('reject');
  });

  it.each(['git push', 'git push origin main', 'git push -u origin feature', 'git status --force'])('does not flag %s', (command) => {
    expect(isForcePush(command)).toBe(false);
  });
});

describe('approval policy: URLs and rules', () => {
  it('extracts links from user messages without trailing punctuation', () => {
    expect(extractUrls('Install https://github.com/acme/anatomy. Then (https://x.test/a)')).toEqual(['https://github.com/acme/anatomy', 'https://x.test/a']);
  });

  it('matches only the same origin and a path under the given link', () => {
    const given = ['https://github.com/acme/anatomy'];
    expect(urlAllowed('https://github.com/acme/anatomy/archive/main.tar.gz', given)).toBe(true);
    expect(urlAllowed('https://github.com/acme/anatomy-evil', given)).toBe(false);
    expect(urlAllowed('http://github.com/acme/anatomy', given)).toBe(false);
    expect(urlAllowed('https://codeload.github.com/acme/anatomy', given)).toBe(false);
    expect(classify({ kind: 'fetch', title: 'Fetch', paths: [], url: 'https://github.com/acme/anatomy' }, context).action).toBe('allow');
    expect(classify({ kind: 'fetch', title: 'Fetch', paths: [], url: 'https://evil.test/' }, context).action).toBe('ask');
  });

  it('suggests a program-and-subcommand rule only for plain subcommands', () => {
    const suggest = (command: string) => suggestRule({ kind: 'execute', title: 'Run', command, paths: [] }, { home });
    expect(suggest('gio trash --empty')).toEqual({ kind: 'shell', pattern: 'gio trash' });
    expect(suggest('rm -rf x')).toBeUndefined();
    expect(suggest('sudo apt install x')).toBeUndefined();
    expect(suggest('gio --version')).toBeUndefined();
    expect(suggest('gio trash && ls')).toBeUndefined();
    expect(suggest('git push --force')).toBeUndefined();
  });

  it('suggests a folder rule below home, never home itself or outside it', () => {
    const suggest = (kind: string, ...paths: string[]) => suggestRule({ kind, title: kind, paths }, { home });
    expect(suggest('edit', join(home, '.claude/skills/anatomy/SKILL.md'), join(home, '.claude/skills/anatomy/references/a.md')))
      .toEqual({ kind: 'path', access: 'write', pattern: join(home, '.claude/skills/anatomy') });
    expect(suggest('read', join(home, 'outside/secret.txt'))).toEqual({ kind: 'path', access: 'read', pattern: join(home, 'outside') });
    expect(suggest('edit', join(home, '.bashrc'))).toBeUndefined();
    expect(suggest('edit', '/etc/hosts')).toBeUndefined();
  });

  it('records quoting and tildes per word', () => {
    expect(parseShell("cat '~/x' ~/y")).toEqual([{ words: ['cat', '~/x', '~/y'], redirects: [], quoted: [false, true, false], tilde: [false, false, true] }]);
  });
});
