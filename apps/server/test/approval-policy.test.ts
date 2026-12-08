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
    expect(shell('rm deep/../../x').action).toBe('ask');
  });

  it('asks when any one of several paths is outside', () => {
    expect(file('move', join(sandbox, 'a'), join(home, 'outside/a')).action).toBe('ask');
  });

  it('allows reads anywhere except likely secrets', () => {
    expect(file('read', join(home, 'outside/secret.txt'))).toEqual({ action: 'allow', reason: 'read-only' });
    expect(file('search', '/etc')).toEqual({ action: 'allow', reason: 'read-only' });
    expect(file('search')).toEqual({ action: 'allow', reason: 'read-only' });
    expect(file('read', join(home, '.ssh/id_ed25519'))).toEqual({ action: 'ask', reason: 'Reads `~/.ssh/id_ed25519`, which may hold secrets' });
    expect(file('read', join(home, 'project/.env')).action).toBe('ask');
    expect(file('read', join(home, '.atlassian_token')).action).toBe('ask');
    expect(file('read', join(home, 'outside/secret.txt'), join(home, '.config/gh/hosts.yml')).action).toBe('ask');
  });

  it('allows secret reads under a read rule but never writes under it', () => {
    const rules = [{ kind: 'path' as const, access: 'read' as const, pattern: join(home, '.ssh') }];
    expect(classify({ kind: 'read', title: 'Read', paths: [join(home, '.ssh/config')] }, { ...context, rules }).action).toBe('allow');
    expect(classify({ kind: 'edit', title: 'Edit', paths: [join(home, '.ssh/config')] }, { ...context, rules }).action).toBe('ask');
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
    ['gio trash --empty', 'may change something'],
    ['python3 script.py', 'may change something'],
    ['cat ~/.ssh/id_rsa', 'outside the sandbox'],
    ['echo hi > /tmp/x', 'outside the sandbox'],
    ['echo hi >> ~/.bashrc', 'outside the sandbox'],
    ['cp notes.txt --target-directory=/etc', 'outside the sandbox'],
    ['cp -t/etc notes.txt', 'path inside an option'],
    ['ls $HOME', 'shell expansion'],
    ['ls "$HOME"', 'shell expansion'],
    ['ls `pwd`', 'shell expansion'],
    ['cat $(echo x)', 'shell expansion'],
    ['ls; rm -rf ..', 'outside the sandbox'],
    ['rm link/secret.txt', 'outside the sandbox'],
    ['sleep 1 &', 'background'],
    ['rm -rf .*', 'can match `..`'],
    ['ls [.][.]', '`[` glob'],
    ['cat <<EOF', 'here-document'],
    ['ls\nrm -rf ~', 'outside the sandbox'],
    ['ls\r\nrm -rf ~', 'carriage return'],
    ['ls \\', 'backslash'],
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
    ['sudo ls', 'may change something'],
    ['FOO=bar ls', 'may change something'],
    ['/bin/ls', 'may change something'],
    ['"ls" .', 'not on the sandbox list'],
  ])('asks for %s', (command, reason) => {
    const decision = shell(command);
    expect(decision.action).toBe('ask');
    expect(decision.reason).toContain(reason);
  });

  it('allows read-only commands but nothing else while the shell is outside the sandbox', () => {
    expect(shell('ls', { shellCwd: home })).toEqual({ action: 'allow', reason: 'read-only' });
    expect(shell('mkdir x', { shellCwd: home }).action).toBe('ask');
    expect(shell('mkdir x', { shellCwd: join(sandbox, 'link') }).action).toBe('ask');
    expect(shell('mkdir x', { shellCwd: join(sandbox, 'sub') }).action).toBe('allow');
  });

  it('allows read-only commands in repository mode and asks for the rest', () => {
    expect(shell('ls', { mode: 'repository' })).toEqual({ action: 'allow', reason: 'read-only' });
    expect(shell('mkdir x', { mode: 'repository' }).action).toBe('ask');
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

describe('approval policy: read-only commands anywhere', () => {
  const repo = { mode: 'repository' as const };

  it.each([
    'cat /etc/passwd',
    'cat ../other/file',
    'cat link/secret.txt',
    'head -n 20 ~/outside/secret.txt',
    'grep -rn TODO ~/outside',
    'rg -n board ~/outside',
    'find ~/outside -name "*.md"',
    'ls -la ~/outside | sort | uniq -c',
    'sort -u ~/outside/secret.txt',
    'jq .title ~/outside/a.json 2>/dev/null',
    'git status',
    'git -C ~/outside log --oneline -20',
    'git --no-pager diff main...HEAD -- src',
    'git branch -a',
    'git branch --list "feat/*"',
    'git tag -l',
    'git remote -v',
    'git stash list',
    'git worktree list',
    'git config --get user.email',
    'gh pr view 12 -R owner/name --json title,state',
    'gh pr list --author @me',
    'gh pr checks 12',
    'gh pr view 12 -R owner/name --json reviews --jq \'.reviews[]? | {state}\' 2>&1\necho "---"\ngh pr checks 12 -R owner/name 2>&1 | head -20\n',
    'gh pr view 12 \\\n  --json title',
    'gh issue list',
    'gh search prs --author @me',
    'gh api repos/owner/name/pulls/12',
    'gh api -X GET repos/owner/name/pulls',
    'cd ~/outside && cat secret.txt',
  ])('allows %s', (command) => {
    expect(shell(command, repo)).toEqual({ action: 'allow', reason: 'read-only' });
  });

  it.each([
    ['cat ~/.ssh/id_rsa', 'may hold secrets'],
    ['cat ~/.atlassian_token', 'may hold secrets'],
    ['cat project/.env', 'may hold secrets'],
    ['grep -f/home/x/.ssh/id_rsa x', 'may hold secrets'],
    ['cd ~/.ssh && cat id_rsa', 'may hold secrets'],
    ['cd ~/.ssh', 'may hold secrets'],
    ['cat ~/.s*/id_rsa', 'glob in a path'],
    ['grep -r token ~', 'Searches all of `~`'],
    ['rg token', 'Searches all of `~`'],
    ['find / -name x', 'Searches all of `/`'],
    ['ls -R', 'Searches all of `~`'],
    ['cat x > out.txt', 'Writes to `out.txt`'],
    ['sort -o out.txt x', 'writes a file'],
    ['uniq in.txt out.txt', 'output file'],
    ['date -s 2020-01-01', 'changes the clock'],
    ['git push', 'git push'],
    ['git commit -m x', 'git commit'],
    ['git checkout main', 'git checkout'],
    ['git branch -D x', 'git branch'],
    ['git branch new-branch', 'git branch'],
    ['git tag v1', 'git tag'],
    ['git stash', 'git stash'],
    ['git config user.email x', 'git config'],
    ['git -c core.pager=sh log', 'may run other programs'],
    ['git log --output=/tmp/x', 'writes or runs'],
    ['git diff --ext-diff', 'writes or runs'],
    ['gh pr merge 12', 'gh pr merge'],
    ['gh pr view 12\ngh pr merge 12', 'gh pr merge'],
    ['gh pr comment 12 -b hi', 'gh pr comment'],
    ['gh pr view 12 --web', 'opens a browser'],
    ['gh api -X POST repos/o/n/issues', 'method POST'],
    ['gh api --method=PATCH repos/o/n/pulls/1', 'method PATCH'],
    ['gh api repos/o/n/issues -f title=x', 'may write'],
    ['gh api graphql -F query=@q.graphql', 'may write'],
    ['cat x | sh', 'Runs `sh`'],
    ['cat x | xargs rm', 'Runs `xargs`'],
    ['python3 /repo/tools/board.py refresh', 'Runs `python3`'],
  ])('asks for %s', (command, reason) => {
    const decision = shell(command, { ...repo, shellCwd: home, home });
    expect(decision.action).toBe('ask');
    expect(decision.reason).toContain(reason);
  });

  it('follows `cd` before checking the next command in the sandbox', () => {
    expect(shell('cd .. && rm -rf abc').action).toBe('ask');
    expect(shell('cd sub && rm -rf x')).toEqual({ action: 'allow', reason: 'read-only' });
  });

  it('allows trusted read-only commands by exact prefix', () => {
    const readOnlyCommands = [['python3', '/repo/tools/board.py', 'jira']];
    expect(shell('python3 /repo/tools/board.py jira SD-12', { ...repo, readOnlyCommands })).toEqual({ action: 'allow', reason: 'read-only' });
    expect(shell('python3 /repo/tools/board.py touch', { ...repo, readOnlyCommands }).action).toBe('ask');
    expect(shell('python3 /repo/tools/board.py jira > x', { ...repo, readOnlyCommands }).action).toBe('ask');
    expect(shell('python3 "/repo/tools/board.py" jira', { ...repo, readOnlyCommands }).action).toBe('ask');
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
