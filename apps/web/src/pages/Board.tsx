import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, RefreshCw, X } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useLoad, useVisiblePolling } from '../hooks';
import { AmbientSigil } from '../components/Sigil';
import type { Board as BoardData } from '../types';

const MENU_WIDTH = 340;
const DISMISSIBLE = 'Waiting on Liz';

interface CardTarget { card: string; section: string; column: string; group?: string; x: number; y: number }

export function cardChatPrompt(request: string, target: Pick<CardTarget, 'card' | 'section' | 'column' | 'group'>, board: BoardData): string {
  const tool = board.tool ? `python3 ${board.tool}` : null;
  return [
    request,
    '',
    'Context: this is about a card on my work board.',
    `- Board file: ${board.path}`,
    `- Location: ${[target.section, target.column, target.group].filter(Boolean).join(' › ')}`,
    `- Card: ${target.card}`,
    ...(board.repo ? [`- GitHub repository: ${board.repo}`] : []),
    '',
    'To move or edit a card, edit the board file in place, keep its card format, and move cards rather than copying them.',
    tool ? `Run \`${tool} touch\` after editing agent work. Never hand-edit the generated pull request block; run \`${tool} refresh\` instead.`
      : 'Never hand-edit the generated pull request block.',
  ].join('\n');
}

export function resyncPrompt(board: BoardData, refresh: string): string {
  const tool = board.tool ? `python3 ${board.tool}` : null;
  return [
    'Resync my work board. Walk through every open card, check it against my latest logged work, and propose updates.',
    '',
    `- Board file: ${board.path}`,
    ...(board.repo ? [`- GitHub repository: ${board.repo}`] : []),
    `- ${refresh}`,
    '',
    'Gather evidence first. Reads are pre-approved, so run these freely:',
    ...(board.wiki ? [`- Wiki: read ${board.wiki}/index.md and the recent entries of its log, then the pages that match each card.`] : []),
    ...(tool && board.jira ? [`- Jira (${board.jira}): \`${tool} jira\` lists my open issues, \`${tool} jira KEY ...\` shows issues with recent comments, and \`${tool} jira --jql '...'\` searches.`] : []),
    ...(board.repo ? [`- GitHub: \`gh pr view N -R ${board.repo}\` and \`gh pr list -R ${board.repo} --author @me\`.`] : []),
    '',
    'Then report:',
    '1. Each open card, skipping merged pull requests: current, or what is out of date (wrong column, stale next step, finished or abandoned work, missing PR or Jira link).',
    '2. Work in the wiki log or Jira that has no card, as proposed new cards in the board\'s card format.',
    '3. One numbered list of the proposed board edits.',
    '',
    'Do not edit anything until I approve. Then edit the board file in place, keep its card format, move cards rather than copying them, and never hand-edit the generated pull request block.'
      + (tool ? ` Run \`${tool} touch\` after editing agent work.` : ''),
  ].join('\n');
}

function CardChatMenu({ target, board, onClose }: { target: CardTarget; board: BoardData; onClose: () => void }) {
  const navigate = useNavigate();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function start(request: string) {
    if (!request.trim()) return;
    setSending(true);
    setError('');
    try {
      const chat = await api.createQuickChat(cardChatPrompt(request.trim(), target, board));
      navigate(`/quick/${chat.id}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to start a quick chat');
      setSending(false);
    }
  }

  const left = Math.max(8, Math.min(target.x, window.innerWidth - MENU_WIDTH - 8));
  const top = Math.max(8, Math.min(target.y, window.innerHeight - 220));
  return <>
    <div className="card-menu-backdrop" onClick={onClose} onContextMenu={(event) => { event.preventDefault(); onClose(); }} />
    <form className="card-menu" role="dialog" aria-label="Quick chat about this card" style={{ left, top, width: MENU_WIDTH }}
      onSubmit={(event) => { event.preventDefault(); void start(new FormData(event.currentTarget).get('request')?.toString() ?? ''); }}>
      <p className="card-menu-card">{target.card}</p>
      <div className="quick-composer-row">
        <label htmlFor="card-chat-request" className="sr-only">Ask about or act on this card</label>
        <input id="card-chat-request" name="request" autoFocus autoComplete="off" placeholder="Ask or move it…" disabled={sending} />
        <button className="button primary compact" type="submit" disabled={sending}><ArrowRight size={15} />{sending ? 'Starting…' : 'Go'}</button>
      </div>
      <button className="button compact" type="button" disabled={sending}
        onClick={() => void start('Tell me more about this: current status, what it is waiting on, and the next step.')}>Tell me more</button>
      {error && <p className="form-error" role="alert">{error}</p>}
    </form>
  </>;
}

const INLINE = /(\*\*.+?\*\*|`[^`]+`|(?<![\w&])#\d+\b)/;

function age(stamp: string | null, now = Date.now()): string {
  const time = stamp ? Date.parse(stamp) : Number.NaN;
  if (Number.isNaN(time)) return 'never';
  const minutes = Math.max(0, Math.floor((now - time) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

function inline(text: string, repo: string | null): ReactNode[] {
  return text.split(INLINE).filter(Boolean).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={index}>{inline(part.slice(2, -2), repo)}</strong>;
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={index}>{part.slice(1, -1)}</code>;
    if (/^#\d+$/.test(part) && repo) {
      return <a key={index} href={`https://github.com/${repo}/pull/${part.slice(1)}`} target="_blank" rel="noreferrer">{part}</a>;
    }
    return part;
  });
}

function ciClass(card: string): string {
  if (card.includes('CI failing')) return ' ci-failing';
  if (card.includes('CI pending')) return ' ci-pending';
  return '';
}

export function Board() {
  const board = useLoad(api.board, []);
  const navigate = useNavigate();
  const [resyncing, setResyncing] = useState(false);
  const [resyncError, setResyncError] = useState('');
  const [menu, setMenu] = useState<CardTarget | null>(null);
  const [dismissing, setDismissing] = useState<string | null>(null);
  const [dismissError, setDismissError] = useState('');
  useVisiblePolling(() => void board.reload(false), 30_000);

  async function dismiss(section: string, column: string, card: string, group?: string) {
    setDismissing(card);
    setDismissError('');
    try { board.setData(await api.deleteBoardCard(section, column, card, group)); }
    catch (reason) { setDismissError(reason instanceof Error ? reason.message : 'Unable to dismiss the card'); }
    finally { setDismissing(null); }
  }

  async function resync() {
    if (!board.data) return;
    setResyncing(true);
    setResyncError('');
    let latest = board.data;
    let refresh: string;
    try {
      latest = await api.refreshBoard();
      board.setData(latest);
      refresh = `Pull requests were just refreshed from GitHub (${latest.prsRefreshed ?? 'unknown time'}).`;
    } catch (reason) {
      refresh = `Refreshing pull requests from GitHub failed (${reason instanceof Error ? reason.message : 'unknown error'}), so the PR block may be stale.`;
    }
    try {
      const chat = await api.createQuickChat(resyncPrompt(latest, refresh));
      navigate(`/quick/${chat.id}`);
    } catch (reason) {
      setResyncError(reason instanceof Error ? reason.message : 'Unable to start the resync chat');
      setResyncing(false);
    }
  }

  const data = board.data;
  const cardList = (cards: string[], section: string, column: string, group?: string) => cards.length === 0
    ? <p className="board-none">none</p>
    : <ul>{cards.map((card, index) => <li key={index} className={`board-card${ciClass(card)}`} tabIndex={0}
      title="Right-click to chat about this card"
      onContextMenu={(event) => {
        event.preventDefault();
        const keyboard = event.clientX === 0 && event.clientY === 0;
        const rect = event.currentTarget.getBoundingClientRect();
        setMenu({ card, section, column, group,
          x: keyboard ? rect.left : event.clientX, y: keyboard ? rect.bottom : event.clientY });
      }}>{inline(card, data?.repo ?? null)}
      {column === DISMISSIBLE && <button type="button" className="board-card-dismiss" aria-label="Dismiss card" title="Dismiss: delete this card from the board"
        disabled={dismissing !== null} onClick={() => void dismiss(section, column, card, group)}><X size={13} /></button>}
    </li>)}</ul>;
  return <main className="detail-page board-page" data-testid="board">
    <AmbientSigil />
    <header className="detail-header">
      <Link to="/" className="icon-button" aria-label="Back to repositories"><ArrowLeft /></Link>
      <div>
        <h1>{data?.title ?? 'Work board'}</h1>
        {data && <p className="board-stamps">
          <span className={data.stale.prs ? 'stale' : ''}>PRs {age(data.prsRefreshed)}{data.stale.prs && ' · stale'}</span>
          <span className={data.stale.work ? 'stale' : ''}>Agent work {age(data.workUpdated)}{data.stale.work && ' · stale'}</span>
        </p>}
      </div>
      <button className="icon-button" aria-label="Resync board"
        title="Resync: refresh pull requests, then check every card against the wiki and Jira in a quick chat"
        disabled={resyncing || !data} onClick={() => void resync()}><RefreshCw className={resyncing ? 'spin' : ''} /></button>
    </header>
    <div className="detail-content board-content">
      {board.loading && !data && <div className="empty">Loading board…</div>}
      {board.error && <div className="notice error" role="alert">{board.error}</div>}
      {resyncError && <div className="notice error" role="alert">{resyncError}</div>}
      {dismissError && <div className="notice error" role="alert">{dismissError}</div>}
      {data?.sections.map((section) => <section key={section.title} className="board-section" aria-label={section.title}>
        <h2>{section.title}</h2>
        <div className="board-columns">{section.columns.map((column) =>
          <section key={column.title} className="board-column" aria-label={column.title}>
            <h3>{column.title}<span>{column.cards.length + (column.groups ?? []).reduce((sum, group) => sum + group.cards.length, 0)}</span></h3>
            {cardList(column.cards, section.title, column.title)}
            {column.groups?.map((group) => <section key={group.title} className="board-group" aria-label={group.title}>
              <h4>{group.title}<span>{group.cards.length}</span></h4>
              {cardList(group.cards, section.title, column.title, group.title)}
            </section>)}
          </section>)}
        </div>
      </section>)}
    </div>
    {menu && data && <CardChatMenu target={menu} board={data} onClose={() => setMenu(null)} />}
  </main>;
}
