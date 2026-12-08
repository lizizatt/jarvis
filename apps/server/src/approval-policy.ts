import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';

export type ApprovalAction = 'allow' | 'ask' | 'reject';
export interface ApprovalDecision { action: ApprovalAction; reason: string }

export interface PermissionRequest {
  kind: string;
  title: string;
  command?: string;
  paths: string[];
  url?: string;
}

export interface ApprovalRule { kind: 'shell' | 'path'; access?: 'read' | 'write'; pattern: string }

export interface PolicyContext {
  mode: 'sandbox' | 'repository';
  root: string;
  shellCwd: string;
  userUrls: string[];
  rules: ApprovalRule[];
  /** Exact word prefixes of trusted read-only commands, such as `python3 /path/board.py jira`. */
  readOnlyCommands?: string[][];
  home?: string;
}

const SANDBOX_PROGRAMS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find', 'file', 'stat', 'du', 'mkdir',
  'touch', 'cp', 'mv', 'rm', 'ln', 'tar', 'curl', 'wget', 'echo', 'printf', 'pwd', 'sort', 'sha256sum']);
const NO_RULE_PROGRAMS = new Set(['sudo', 'doas', 'pkexec', 'su', 'bash', 'sh', 'zsh', 'env', 'xargs', 'eval', 'exec',
  'python', 'python3', 'node', 'npx', 'perl', 'ruby', 'rm', 'mv', 'cp', 'dd', 'chmod', 'chown', 'tee', 'ln', 'find',
  'git', 'curl', 'wget', 'ssh', 'scp', 'rsync', 'make']);
const WRITE_KINDS = new Set(['edit', 'delete', 'move']);
const READ_KINDS = new Set(['read', 'search']);
const READ_ONLY_PROGRAMS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'file', 'stat',
  'du', 'df', 'pwd', 'echo', 'printf', 'sort', 'uniq', 'cut', 'tr', 'nl', 'diff', 'cmp', 'comm', 'basename', 'dirname',
  'realpath', 'readlink', 'which', 'whoami', 'id', 'date', 'uname', 'hostname', 'tree', 'jq', 'sha256sum', 'md5sum', 'column',
  'ps', 'true', 'cd', 'git', 'gh']);
const RECURSIVE_PROGRAMS = new Set(['rg', 'find', 'tree', 'du']);
const SECRET_HOME_PATHS = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.netrc', '.git-credentials', '.pgpass',
  '.atlassian_token', '.password-store', '.local/share/keyrings', '.config/gh', '.config/gcloud', '.config/jarvis', '.mozilla',
  '.config/google-chrome', '.config/chromium', '.config/Code/User/workspaceStorage', '.config/Code/User/globalStorage',
  '.copilot/session-state', '.copilot/config.json'];
const SECRET_NAMES = /^(\.env(\..+)?|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx|keystore)|session-store\.db.*)$/;
const GIT_READ_SUBCOMMANDS = new Set(['status', 'log', 'show', 'diff', 'blame', 'rev-parse', 'ls-files', 'ls-tree', 'cat-file',
  'describe', 'shortlog', 'merge-base', 'rev-list', 'for-each-ref', 'show-ref', 'grep', 'whatchanged', 'count-objects']);
const GH_READ_SUBCOMMANDS: Record<string, string[] | '*'> = {
  pr: ['view', 'list', 'status', 'checks', 'diff'], issue: ['view', 'list', 'status'], repo: ['view', 'list'],
  run: ['view', 'list'], release: ['view', 'list'], workflow: ['view', 'list'], label: ['list'], auth: ['status'], search: '*',
};

export function classify(request: PermissionRequest, context: PolicyContext): ApprovalDecision {
  if (request.command && isForcePush(request.command)) return { action: 'reject', reason: 'Force pushes are never allowed' };
  const home = context.home ?? homedir();
  const root = realOrSelf(context.root);

  if (request.kind === 'execute' && request.command !== undefined) {
    const parsed = parseShell(request.command);
    if (typeof parsed === 'string') return { action: 'ask', reason: parsed };
    let cwd = resolveReal(context.shellCwd, home);
    let usedRule = false;
    let usedReadOnly = false;
    for (const segment of parsed) {
      if (cwd === null) return { action: 'ask', reason: 'The shell folder is unknown' };
      if (context.rules.some((rule) => rule.kind === 'shell' && shellRuleMatches(rule, segment))) { usedRule = true; continue; }
      const cwdInside = context.mode === 'sandbox' && isInside(cwd, root);
      const sandboxFailure = cwdInside ? sandboxSegmentFailure(segment, root, cwd, context.userUrls, home) : 'outside';
      if (!sandboxFailure) continue;
      const readOnlyFailure = readOnlySegmentFailure(segment, cwd, home, context.readOnlyCommands ?? []);
      if (readOnlyFailure) {
        return { action: 'ask', reason: cwdInside && SANDBOX_PROGRAMS.has(segment.words[0]) ? sandboxFailure : readOnlyFailure };
      }
      usedReadOnly = true;
      if (segment.words[0] === 'cd') cwd = changeDirectory(segment, cwd, home);
    }
    return { action: 'allow', reason: usedRule ? 'rule' : usedReadOnly ? 'read-only' : 'sandbox' };
  }

  if (request.url && (request.kind === 'fetch' || request.paths.length === 0)) {
    if (urlAllowed(request.url, context.userUrls)) return { action: 'allow', reason: 'your link' };
    return { action: 'ask', reason: `Fetches ${request.url}, which is not a link you gave` };
  }

  if ((WRITE_KINDS.has(request.kind) || READ_KINDS.has(request.kind)) && request.paths.length > 0) {
    const write = WRITE_KINDS.has(request.kind);
    const resolved = request.paths.map((path) => resolveReal(path, home));
    if (context.mode === 'sandbox' && request.paths.every((path) => insideBoth(path, root, home))) {
      return { action: 'allow', reason: 'sandbox' };
    }
    if (resolved.every((path) => path !== null && context.rules.some((rule) => pathRuleMatches(rule, path, write)))) {
      return { action: 'allow', reason: 'rule' };
    }
    if (!write) {
      const secret = request.paths.find((path) => looksSecret(path, home));
      if (!secret) return { action: 'allow', reason: 'read-only' };
      return { action: 'ask', reason: `Reads \`${displayPath(secret, home)}\`, which may hold secrets` };
    }
    const outside = request.paths.find((_path, index) => resolved[index] === null || !isInside(resolved[index]!, root)) ?? request.paths[0];
    return { action: 'ask', reason: `${write ? 'Writes' : 'Reads'} outside the ${context.mode === 'sandbox' ? 'sandbox' : 'repository'}: \`${displayPath(outside, home)}\`` };
  }

  if (READ_KINDS.has(request.kind) && request.paths.length === 0) return { action: 'allow', reason: 'read-only' };

  return { action: 'ask', reason: `Uses ${request.title || request.kind}` };
}

export function suggestRule(request: PermissionRequest, context: Pick<PolicyContext, 'home'>): ApprovalRule | undefined {
  const home = context.home ?? homedir();
  if (request.kind === 'execute' && request.command !== undefined) {
    if (isForcePush(request.command)) return undefined;
    const parsed = parseShell(request.command);
    if (typeof parsed === 'string' || parsed.length !== 1) return undefined;
    const [program, subcommand] = parsed[0].words;
    if (!program || !subcommand || NO_RULE_PROGRAMS.has(program) || !/^[a-z][a-z0-9-]*$/i.test(program)
      || !/^[a-z][a-z0-9-]*$/i.test(subcommand)) return undefined;
    return { kind: 'shell', pattern: `${program} ${subcommand}` };
  }
  if ((WRITE_KINDS.has(request.kind) || READ_KINDS.has(request.kind)) && request.paths.length > 0) {
    const resolved = request.paths.map((path) => resolveReal(path, home));
    if (resolved.some((path) => path === null)) return undefined;
    const directory = commonDirectory(resolved as string[]);
    const realHome = realOrSelf(home);
    if (directory === sep || !isInside(directory, realHome) || directory === realHome) return undefined;
    return { kind: 'path', access: WRITE_KINDS.has(request.kind) ? 'write' : 'read', pattern: directory };
  }
  return undefined;
}

export function describeRule(rule: ApprovalRule, home = homedir()): string {
  return rule.kind === 'shell' ? `Allow ${rule.pattern} here` : `Allow ${displayPath(rule.pattern, realOrSelf(home))}/ here`;
}

export function isForcePush(command: string): boolean {
  for (const clause of command.split(/&&|\|\||[;&|\n]/)) {
    const words = clause.trim().split(/\s+/).map((word) => word.replace(/^['"]+|['"]+$/g, ''));
    const gitIndex = words.findIndex((word) => word === 'git' || word.endsWith('/git'));
    if (gitIndex < 0) continue;
    const pushIndex = words.indexOf('push', gitIndex + 1);
    if (pushIndex < 0) continue;
    for (const word of words.slice(pushIndex + 1)) {
      if (/^--(force|force-with-lease|force-if-includes|mirror|delete|no-verify|prune)(=|$)/.test(word)) return true;
      if (/^-[a-zA-Z]+$/.test(word) && /[fd]/.test(word)) return true;
      if (word.startsWith('+') || /^:[^\s]/.test(word)) return true;
    }
  }
  return false;
}

export function extractUrls(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s<>"'`)\]]+/g)].map((match) => match[0].replace(/[.,;:!?]+$/, ''));
}

export function urlAllowed(candidate: string, userUrls: string[]): boolean {
  let url: URL;
  try { url = new URL(candidate); } catch { return false; }
  return userUrls.some((given) => {
    try {
      const allowed = new URL(given);
      const base = allowed.pathname.replace(/\/+$/, '');
      return url.protocol === allowed.protocol && url.host === allowed.host
        && (url.pathname === base || url.pathname.startsWith(`${base}/`) || base === '');
    } catch { return false; }
  });
}

export interface ShellSegment { words: string[]; redirects: string[]; quoted: boolean[]; tilde: boolean[] }

export function parseShell(command: string): ShellSegment[] | string {
  const segments: ShellSegment[] = [];
  let segment: ShellSegment = { words: [], redirects: [], quoted: [], tilde: [] };
  let word = '';
  let inWord = false;
  let wordQuoted = false;
  let wordTilde = false;
  let unquotedGlobDot = false;
  let pendingRedirect = false;
  let index = 0;

  const finishWord = (): string | undefined => {
    if (!inWord) return undefined;
    if (unquotedGlobDot) return 'Uses a glob that can match `..`';
    if (pendingRedirect) { segment.redirects.push(word); pendingRedirect = false; }
    else { segment.words.push(word); segment.quoted.push(wordQuoted); segment.tilde.push(wordTilde); }
    word = ''; inWord = false; wordQuoted = false; wordTilde = false; unquotedGlobDot = false;
    return undefined;
  };
  const finishSegment = (): string | undefined => {
    const error = finishWord();
    if (error) return error;
    if (pendingRedirect) return 'Redirection without a target';
    if (segment.words.length === 0) return 'Empty command';
    segments.push(segment);
    segment = { words: [], redirects: [], quoted: [], tilde: [] };
    return undefined;
  };

  while (index < command.length) {
    const char = command[index];
    const next = command[index + 1];
    if (char === '\n') {
      if (!inWord && !pendingRedirect && segment.words.length === 0 && segment.redirects.length === 0) { index += 1; continue; }
      const error = finishSegment(); if (error) return error; index += 1; continue;
    }
    if (char === '\r') return 'Uses a carriage return';
    if (char === ' ' || char === '\t') { const error = finishWord(); if (error) return error; index += 1; continue; }
    if (char === '\'') {
      const end = command.indexOf('\'', index + 1);
      if (end < 0) return 'Unbalanced quote';
      word += command.slice(index + 1, end); inWord = true; wordQuoted = true; index = end + 1; continue;
    }
    if (char === '"') {
      let cursor = index + 1;
      while (cursor < command.length && command[cursor] !== '"') {
        const inner = command[cursor];
        if (inner === '$' || inner === '`') return 'Uses shell expansion';
        if (inner === '\\') {
          const escaped = command[cursor + 1];
          if (escaped !== '"' && escaped !== '\\') return 'Uses shell expansion';
          word += escaped; cursor += 2; continue;
        }
        word += inner; cursor += 1;
      }
      if (cursor >= command.length) return 'Unbalanced quote';
      inWord = true; wordQuoted = true; index = cursor + 1; continue;
    }
    if (char === '\\') {
      if (next === undefined) return 'Ends with a backslash';
      if (next === '\n') { index += 2; continue; }
      word += next; inWord = true; wordQuoted = true; index += 2; continue;
    }
    if (char === '$' || char === '`') return 'Uses shell expansion';
    if ('(){}!#'.includes(char) && !inWord) return `Uses \`${char}\``;
    if ('(){}'.includes(char)) return `Uses \`${char}\``;
    if ((char === '&' && next === '&') || (char === '|' && next === '|')) {
      const error = finishSegment(); if (error) return error; index += 2; continue;
    }
    if (char === ';' || char === '|') {
      if (char === '|' && next === '&') return 'Uses `|&`';
      const error = finishSegment(); if (error) return error; index += 1; continue;
    }
    if (char === '&') {
      if (next === '>') {
        const error = finishWord(); if (error) return error;
        pendingRedirect = true; index += command[index + 2] === '>' ? 3 : 2; continue;
      }
      return 'Runs in the background';
    }
    if (char === '>' || char === '<') {
      if (char === '<' && (next === '<' || next === '(')) return 'Uses a here-document or process substitution';
      if (char === '>' && next === '(') return 'Uses process substitution';
      if (inWord && !/^\d+$/.test(word)) { const error = finishWord(); if (error) return error; }
      if (inWord) { word = ''; inWord = false; wordQuoted = false; }
      let cursor = index + 1;
      if (command[cursor] === '>') cursor += 1;
      if (command[cursor] === '&') {
        const fd = /^\d+/.exec(command.slice(cursor + 1));
        if (!fd) return 'Uses an unsupported redirection';
        index = cursor + 1 + fd[0].length; continue;
      }
      if (pendingRedirect) return 'Redirection without a target';
      pendingRedirect = true; index = cursor; continue;
    }
    if (char === '[') return 'Uses a `[` glob';
    if ((char === '*' || char === '?') && /(^|\/)\.$/.test(word)) unquotedGlobDot = true;
    if (char === '~' && !inWord) wordTilde = true;
    word += char; inWord = true; index += 1;
  }
  if (inWord || pendingRedirect || segment.words.length > 0 || segment.redirects.length > 0 || segments.length === 0) {
    const error = finishSegment();
    if (error) return error;
  }
  return segments;
}

function sandboxSegmentFailure(segment: ShellSegment, root: string, cwd: string, userUrls: string[], home: string): string | undefined {
  const [program, ...args] = segment.words;
  if (!SANDBOX_PROGRAMS.has(program) || segment.quoted[0] || segment.tilde[0]) {
    return `Runs \`${program}\`, which is not on the sandbox list`;
  }
  const programFailure = programArgumentFailure(program, args);
  if (programFailure) return programFailure;

  const pathArguments: { value: string; tilde: boolean }[] = [];
  let urls = 0;
  args.forEach((arg, offset) => {
    const tilde = segment.tilde[offset + 1];
    if (/^https?:\/\//.test(arg)) { urls += 1; if (!urlAllowed(arg, userUrls)) pathArguments.push({ value: '\0url', tilde }); return; }
    if (arg.startsWith('-')) {
      const equals = arg.indexOf('=');
      if (arg.startsWith('--') && equals > 0) pathArguments.push({ value: arg.slice(equals + 1), tilde: arg[equals + 1] === '~' });
      else if (/[/~]/.test(arg)) pathArguments.push({ value: '\0flag', tilde });
      return;
    }
    pathArguments.push({ value: arg, tilde });
  });
  if ((program === 'curl' || program === 'wget') && urls === 0) return `Runs \`${program}\` without a link you gave`;
  for (const target of segment.redirects) {
    if (target === '/dev/null') continue;
    pathArguments.push({ value: target, tilde: target.startsWith('~') });
  }
  for (const { value, tilde } of pathArguments) {
    if (value === '\0url') return 'Fetches a link you did not give';
    if (value === '\0flag') return 'Passes a path inside an option';
    const expanded = tilde ? expandTilde(value, home) : value;
    if (expanded === null) return `Uses \`${value}\``;
    if (!insideBoth(isAbsolute(expanded) ? expanded : `${cwd}${sep}${expanded}`, root, home)) {
      return `Touches \`${displayPath(value, home)}\`, outside the sandbox`;
    }
  }
  return undefined;
}

function programArgumentFailure(program: string, args: string[]): string | undefined {
  if (program === 'find' && args.some((arg) => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(arg))) {
    return '`find` with an action that runs or deletes';
  }
  if (program === 'rg' && args.some((arg) => arg.startsWith('--pre'))) return '`rg --pre` runs a program';
  if (program === 'sort' && args.some((arg) => arg.startsWith('--compress-program'))) return '`sort --compress-program` runs a program';
  if (program === 'tar') {
    for (const [index, arg] of args.entries()) {
      if (/^--(to-command|use-compress-program|info-script|new-volume-script|checkpoint-action|rsh-command|absolute-names)/.test(arg)) {
        return `\`tar ${arg}\` is not allowed in the sandbox`;
      }
      const cluster = arg.startsWith('-') && !arg.startsWith('--') ? arg.slice(1) : index === 0 && /^[a-zA-Z]+$/.test(arg) ? arg : '';
      if (/[PIF]/.test(cluster)) return `\`tar ${arg}\` is not allowed in the sandbox`;
      if (arg.includes(':')) return '`tar` with a remote archive';
    }
  }
  if (program === 'curl' || program === 'wget') {
    const curl = program === 'curl';
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (!arg.startsWith('-') || arg === '-') {
        if (!/^https?:\/\//.test(arg)) return `\`${program}\` with \`${arg}\`, which is not a link`;
        continue;
      }
      const allowed = curl
        ? /^-[LOsSf]*o?$/.test(arg) || /^--(location|output|remote-name|silent|show-error|fail|fail-with-body)(=.*)?$/.test(arg)
        : /^-(q|O|P|nv)$/.test(arg) || /^--(quiet|no-verbose|output-document|directory-prefix)(=.*)?$/.test(arg);
      if (!allowed) return `\`${program} ${arg}\` is not on the sandbox list`;
      const takesValue = curl ? (/^-[LOsSf]*o$/.test(arg) || arg === '--output')
        : ['-O', '-P', '--output-document', '--directory-prefix'].includes(arg);
      if (takesValue) {
        if (args[index + 1] === undefined) return `\`${program} ${arg}\` without a file`;
        index += 1;
      }
    }
  }
  return undefined;
}

// Runs anywhere without approval: programs that only read, never reading likely secrets.
function readOnlySegmentFailure(segment: ShellSegment, cwd: string, home: string, trusted: string[][]): string | undefined {
  const [program, ...args] = segment.words;
  const target = segment.redirects.find((redirect) => redirect !== '/dev/null');
  if (target !== undefined) return `Writes to \`${displayPath(target, home)}\``;
  const isTrusted = trusted.some((prefix) => prefix.length > 0
    && prefix.every((word, index) => segment.words[index] === word && !segment.quoted[index] && !segment.tilde[index]));
  if (!isTrusted) {
    if (!READ_ONLY_PROGRAMS.has(program) || segment.quoted[0] || segment.tilde[0]) return `Runs \`${program}\`, which may change something`;
    const failure = programArgumentFailure(program, args) ?? readOnlyArgumentFailure(program, args);
    if (failure) return failure;
  }

  const candidates: string[] = [];
  for (const [offset, arg] of args.entries()) {
    const quoted = segment.quoted[offset + 1];
    const tilde = segment.tilde[offset + 1];
    let value = arg;
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('=');
      if (equals < 0) continue;
      value = arg.slice(equals + 1);
    } else if (arg.startsWith('-') && arg.length > 2) {
      if (!/[/~]/.test(arg)) continue;
      value = arg.slice(2);
    } else if (arg.startsWith('-')) continue;
    if (!quoted && /[*?]/.test(value) && /[/~]/.test(value)) return 'Uses a glob in a path';
    const expanded = tilde || value.startsWith('~') ? expandTilde(value, home) : value;
    if (expanded === null) continue;
    candidates.push(isAbsolute(expanded) ? expanded : join(cwd, expanded));
  }
  const secret = [cwd, ...candidates].find((path) => looksSecret(path, home));
  if (secret) return `Reads \`${displayPath(secret, home)}\`, which may hold secrets`;

  const recursive = RECURSIVE_PROGRAMS.has(program)
    || (['grep', 'egrep', 'fgrep'].includes(program) && args.some((arg) => arg === '--recursive' || /^-[a-zA-Z]*[rR]/.test(arg)))
    || (program === 'ls' && args.some((arg) => arg === '--recursive' || /^-[a-zA-Z]*R/.test(arg)));
  if (recursive) {
    const existing = candidates.filter((path) => existsSync(path));
    const realHome = realOrSelf(home);
    const broad = (existing.length ? existing : [cwd]).find((path) => { const real = resolveReal(path, home); return real !== null && isInside(realHome, real); });
    if (broad) return `Searches all of \`${displayPath(broad, home)}\`, which holds secrets`;
  }
  return undefined;
}

function readOnlyArgumentFailure(program: string, args: string[]): string | undefined {
  const flags = args.filter((arg) => arg.startsWith('-'));
  const operands = args.filter((arg) => !arg.startsWith('-'));
  const shortFlag = (letters: RegExp) => flags.some((arg) => !arg.startsWith('--') && letters.test(arg.slice(1)));
  if (program === 'sort' && (shortFlag(/o/) || flags.some((arg) => arg.startsWith('--output')))) return '`sort -o` writes a file';
  if (program === 'uniq' && operands.length > 1) return '`uniq` with an output file';
  if (program === 'tree' && shortFlag(/^o/)) return '`tree -o` writes a file';
  if (program === 'date' && (shortFlag(/s/) || flags.some((arg) => arg.startsWith('--set')))) return '`date --set` changes the clock';
  if (program === 'hostname' && operands.length > 0) return '`hostname` with an argument changes it';
  if (program === 'cd' && (operands.length > 1 || operands[0] === '-' || flags.length > 0)) return '`cd` with unusual arguments';
  if (program === 'git') return gitFailure(args);
  if (program === 'gh') return ghFailure(args);
  return undefined;
}

function gitFailure(args: string[]): string | undefined {
  let index = 0;
  while (index < args.length && args[index].startsWith('-')) {
    const arg = args[index];
    if (arg === '-C') index += 2;
    else if (['--no-pager', '-P', '--no-optional-locks', '--bare'].includes(arg) || /^--(git-dir|work-tree)=/.test(arg)) index += 1;
    else return `\`git ${arg}\` may run other programs`;
  }
  const [subcommand, ...rest] = args.slice(index);
  if (!subcommand) return undefined;
  if (rest.some((arg) => /^--(output|ext-diff|exec|upload-pack)(=|$)/.test(arg))) return `\`git ${subcommand}\` with an option that writes or runs`;
  const operands = rest.filter((arg) => !arg.startsWith('-'));
  const has = (...names: string[]) => rest.some((arg) => names.includes(arg.split('=')[0]));
  const allowed = GIT_READ_SUBCOMMANDS.has(subcommand)
    || (subcommand === 'branch' && !rest.some((arg) => /^-[a-zA-Z]*[dDmMcCfut]/.test(arg)
      || /^--(delete|move|copy|force|set-upstream-to|unset-upstream|edit-description|track|no-track|create-reflog)(=|$)/.test(arg))
      && (operands.length === 0 || has('-l', '--list', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at')))
    || (subcommand === 'tag' && !has('-a', '-s', '-u', '-f', '-d', '-m', '-F', '-e', '--delete', '--force', '--annotate', '--sign', '--message', '--file')
      && (operands.length === 0 || has('-l', '--list')))
    || (subcommand === 'remote' && (rest.length === 0 || (rest.length === 1 && rest[0] === '-v') || ['get-url', 'show'].includes(rest[0])))
    || (subcommand === 'stash' && ['list', 'show'].includes(rest[0]))
    || (subcommand === 'worktree' && rest[0] === 'list')
    || (subcommand === 'reflog' && (rest.length === 0 || rest[0] === 'show' || rest[0].startsWith('-')))
    || (subcommand === 'config' && has('--get', '--get-all', '--get-regexp', '--list', '-l')
      && !has('--add', '--unset', '--unset-all', '--replace-all', '--edit', '-e', '--rename-section', '--remove-section'));
  return allowed ? undefined : `Runs \`git ${subcommand}\`, which may change something`;
}

function ghFailure(args: string[]): string | undefined {
  const [group, subcommand, ...rest] = args;
  if (group === 'api') {
    const all = args.slice(1);
    for (const [index, arg] of all.entries()) {
      const method = arg === '-X' || arg === '--method' ? all[index + 1] : /^(-X|--method=)(.+)$/.exec(arg)?.[2];
      if (method !== undefined && method.toUpperCase() !== 'GET') return `\`gh api\` with method ${method}`;
      if (/^(-[fF]|--field|--raw-field|--input)/.test(arg)) return '`gh api` with fields sends a request that may write';
    }
    return undefined;
  }
  const allowed = GH_READ_SUBCOMMANDS[group ?? ''];
  if (allowed === '*' || (allowed && subcommand !== undefined && allowed.includes(subcommand))) {
    if (rest.some((arg) => arg === '--web' || arg === '-w')) return '`gh --web` opens a browser';
    return undefined;
  }
  return `Runs \`gh ${[group, subcommand].filter(Boolean).join(' ')}\`, which may change something`;
}

function changeDirectory(segment: ShellSegment, cwd: string, home: string): string | null {
  const target = segment.words[1];
  if (target === undefined) return realOrSelf(home);
  const expanded = segment.tilde[1] ? expandTilde(target, home) : target;
  if (expanded === null) return null;
  return resolveReal(isAbsolute(expanded) ? expanded : join(cwd, expanded), home);
}

function looksSecret(path: string, home: string): boolean {
  const realHome = realOrSelf(home);
  const readings = [resolveReal(path, home), path.startsWith('~') ? expandTilde(path, home) : normalize(path)];
  return readings.some((reading) => reading !== null && isAbsolute(reading)
    && (SECRET_HOME_PATHS.some((secret) => isInside(reading, join(realHome, secret)) || isInside(reading, join(home, secret)))
      || SECRET_NAMES.test(basename(reading))));
}

function shellRuleMatches(rule: ApprovalRule, segment: ShellSegment): boolean {
  const pattern = rule.pattern.split(' ');
  return pattern.every((word, index) => segment.words[index] === word && !segment.quoted[index] && !segment.tilde[index]);
}

function pathRuleMatches(rule: ApprovalRule, path: string, write: boolean): boolean {
  if (rule.kind !== 'path') return false;
  if (write && rule.access !== 'write') return false;
  return isInside(path, rule.pattern);
}

export function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

// A tool may resolve `..` lexically or through symlinks, so both readings must stay inside.
function insideBoth(path: string, root: string, home: string): boolean {
  const kernel = resolveReal(path, home);
  const expanded = path.startsWith('~') ? expandTilde(path, home) : path;
  const lexical = expanded === null || !isAbsolute(expanded) ? null : resolveReal(normalize(expanded), home);
  return kernel !== null && lexical !== null && isInside(kernel, root) && isInside(lexical, root);
}

function expandTilde(value: string, home: string): string | null {
  if (value === '~') return home;
  if (value.startsWith('~/')) return join(home, value.slice(2));
  return null;
}

// Resolves symlinks one component at a time so `link/..` follows the link like the kernel does.
export function resolveReal(path: string, home = homedir()): string | null {
  const expanded = path.startsWith('~') ? expandTilde(path, home) : path;
  if (expanded === null || !isAbsolute(expanded)) return null;
  let current: string = sep;
  for (const component of expanded.split(sep)) {
    if (component === '' || component === '.') continue;
    if (component === '..') { current = dirname(current); continue; }
    const next = join(current, component);
    let exists = false;
    try { lstatSync(next); exists = true; } catch { exists = false; }
    if (exists) {
      try { current = realpathSync(next); } catch { return null; }
    } else current = next;
  }
  return current;
}

function realOrSelf(path: string): string {
  try { return existsSync(path) ? realpathSync(path) : path; } catch { return path; }
}

function commonDirectory(paths: string[]): string {
  const parts = paths.map((path) => dirname(path).split(sep));
  const shared: string[] = [];
  for (let index = 0; index < parts[0].length; index += 1) {
    const part = parts[0][index];
    if (parts.every((candidate) => candidate[index] === part)) shared.push(part);
    else break;
  }
  return shared.join(sep) || sep;
}

function displayPath(path: string, home: string): string {
  return path === home ? '~' : path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}
