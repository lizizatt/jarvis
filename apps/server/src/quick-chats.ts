import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const SANDBOX_MARKER = '.jarvis-quick-chat';

export const SANDBOX_AGENTS_MD = `# Quick chat sandbox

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
`;

export class SandboxError extends Error {
  constructor(message: string, readonly statusCode = 500) { super(message); }
}

export async function createSandbox(root: string, id: string, claudeSkillsDir?: string): Promise<string> {
  if (!ID_PATTERN.test(id)) throw new SandboxError('Invalid quick chat id', 400);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(await realpath(root), id);
  await mkdir(path, { mode: 0o700 });
  await mkdir(join(path, '.tmp'), { mode: 0o700 });
  await writeFile(join(path, 'AGENTS.md'), SANDBOX_AGENTS_MD);
  await writeFile(join(path, SANDBOX_MARKER), `${id}\n`);
  await writeFile(join(path, '.gitignore'), '.tmp/\n');
  if (claudeSkillsDir && existsSync(claudeSkillsDir)) {
    await mkdir(join(path, '.claude'), { mode: 0o700 });
    await symlink(claudeSkillsDir, join(path, '.claude/skills'));
  }
  const git = (args: string[]) => execFileAsync('git', ['-C', path, ...args], { timeout: 15_000 });
  await git(['init', '-q', '--initial-branch=main']);
  await git(['add', '-A']);
  await git(['-c', 'user.name=Jarvis', '-c', 'user.email=jarvis@localhost', '-c', 'commit.gpgsign=false',
    'commit', '-q', '--no-verify', '-m', 'Quick chat sandbox']);
  return path;
}

// Refuses anything that is not exactly <root>/<id>, a real directory, carrying a marker for the same id.
export async function removeSandbox(root: string, id: string, path: string): Promise<void> {
  if (!ID_PATTERN.test(id)) throw new SandboxError('Refusing to delete: invalid quick chat id');
  let realRoot: string;
  try { realRoot = await realpath(root); } catch { throw new SandboxError('Refusing to delete: quick chat root is missing'); }
  const expected = join(realRoot, id);
  if (path !== expected) throw new SandboxError('Refusing to delete: sandbox path is not under the quick chat root');
  let stats;
  try { stats = await lstat(expected); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) throw new SandboxError('Refusing to delete: sandbox is not a directory');
  const marker = await readFile(join(expected, SANDBOX_MARKER), 'utf8').catch(() => '');
  if (marker.trim() !== id) throw new SandboxError('Refusing to delete: sandbox marker is missing or does not match');
  await rm(expected, { recursive: true, force: false });
}

export async function sandboxSize(path: string): Promise<number> {
  let total = 0;
  const walk = async (directory: string) => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const child = join(directory, entry.name);
      try {
        const stats = await lstat(child);
        total += stats.size;
        if (stats.isDirectory()) await walk(child);
      } catch { /* removed while walking */ }
    }
  };
  await walk(path);
  return total;
}

export async function listSandboxIds(root: string): Promise<string[]> {
  try {
    return (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && ID_PATTERN.test(entry.name)).map((entry) => entry.name);
  } catch { return []; }
}
