import { execFile } from 'node:child_process';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PRS_STALE_MS = 24 * 60 * 60 * 1000;
const WORK_STALE_MS = 3 * 24 * 60 * 60 * 1000;

export interface BoardGroup { title: string; cards: string[] }
export interface BoardColumn { title: string; cards: string[]; groups?: BoardGroup[] }
export interface BoardSection { title: string; columns: BoardColumn[] }
export interface Board {
  title: string;
  repo: string | null;
  jira: string | null;
  wiki: string | null;
  prsRefreshed: string | null;
  workUpdated: string | null;
  stale: { prs: boolean; work: boolean };
  sections: BoardSection[];
}

export function parseBoard(text: string, now = Date.now()): Board {
  const lines = text.split(/\r?\n/);
  const meta = new Map<string, string>();
  let index = 0;
  if (lines[0] === '---') {
    for (index = 1; index < lines.length && lines[index] !== '---'; index++) {
      const match = /^([\w-]+):\s*(.*)$/.exec(lines[index]!);
      if (match) meta.set(match[1]!, match[2]!.trim());
    }
    index++;
  }
  let title = 'Work board';
  const sections: BoardSection[] = [];
  let section: BoardSection | undefined;
  let column: BoardColumn | undefined;
  let cards: string[] | undefined;
  for (const line of lines.slice(index)) {
    if (line.startsWith('# ')) title = line.slice(2).trim();
    else if (line.startsWith('## ')) {
      section = { title: line.slice(3).trim(), columns: [] };
      sections.push(section);
      column = cards = undefined;
    } else if (line.startsWith('### ') && section) {
      column = { title: headingTitle(line), cards: [] };
      section.columns.push(column);
      cards = column.cards;
    } else if (line.startsWith('#### ') && column) {
      const group: BoardGroup = { title: headingTitle(line), cards: [] };
      (column.groups ??= []).push(group);
      cards = group.cards;
    } else if (line.startsWith('- ') && cards && line.slice(2).trim() !== 'none') cards.push(line.slice(2).trim());
  }
  const prsRefreshed = meta.get('prs_refreshed') ?? null;
  const workUpdated = meta.get('work_updated') ?? null;
  return {
    title,
    repo: meta.get('repo') ?? null,
    jira: meta.get('jira') ?? null,
    wiki: meta.get('wiki') ?? null,
    prsRefreshed,
    workUpdated,
    stale: { prs: isStale(prsRefreshed, PRS_STALE_MS, now), work: isStale(workUpdated, WORK_STALE_MS, now) },
    sections: sections.filter((candidate) => candidate.columns.length > 0),
  };
}

function headingTitle(line: string): string {
  return line.replace(/^#+ /, '').replace(/\s*\(\d+\)\s*$/, '').trim();
}

function isStale(stamp: string | null, limitMs: number, now: number): boolean {
  const time = stamp ? Date.parse(stamp) : Number.NaN;
  return Number.isNaN(time) || now - time > limitMs;
}

export async function readBoard(path: string): Promise<Board | null> {
  try { return parseBoard(await readFile(path, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export interface CardLocation { section: string; column: string; group?: string; card: string }

/** Removes the first matching hand-edited card and stamps `work_updated`; returns null when no card matches. */
export function removeCard(text: string, target: CardLocation, now = new Date()): string | null {
  const lines = text.split('\n');
  let section = '';
  let column = '';
  let group = '';
  let generated = false;
  let found = -1;
  const siblings: number[] = [];
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('<!-- BEGIN PRS')) generated = true;
    else if (line.startsWith('<!-- END PRS')) generated = false;
    else if (line.startsWith('## ')) { section = line.slice(3).trim(); column = group = ''; }
    else if (line.startsWith('### ')) { column = headingTitle(line); group = ''; }
    else if (line.startsWith('#### ')) group = headingTitle(line);
    else if (line.startsWith('- ') && !generated && section === target.section && column === target.column && group === (target.group ?? '')) {
      if (found < 0 && line.slice(2).trim() === target.card) found = index;
      else siblings.push(index);
    }
  }
  if (found < 0) return null;
  lines.splice(found, 1, ...(siblings.length === 0 ? ['- none'] : []));
  const stamp = localIso(now);
  return lines.join('\n')
    .replace(/^work_updated: .*$/m, `work_updated: ${stamp}`)
    .replace(/^updated: .*$/m, `updated: ${stamp.slice(0, 10)}`);
}

function localIso(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const pad = (value: number) => String(Math.trunc(Math.abs(value))).padStart(2, '0');
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19);
  return `${local}${offset < 0 ? '-' : '+'}${pad(offset / 60)}:${pad(offset % 60)}`;
}

export async function deleteBoardCard(path: string, target: CardLocation): Promise<boolean> {
  const next = removeCard(await readFile(path, 'utf8'), target);
  if (next === null) return false;
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, next);
  await rename(temporary, path);
  return true;
}

export class BoardRefresher {
  private running: Promise<void> | undefined;

  constructor(private readonly path: string, private readonly script: string, private readonly python = 'python3') {}

  refresh(): Promise<void> {
    this.running ??= execFileAsync(this.python, [this.script, 'refresh'], {
      env: { ...process.env, JARVIS_BOARD_FILE: this.path }, timeout: 60_000,
    }).then(() => undefined).finally(() => { this.running = undefined; });
    return this.running;
  }
}
