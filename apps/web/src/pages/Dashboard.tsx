import { useState } from 'react';
import { ArrowDown, ArrowUp, Download, GitBranch, Mic, MonitorUp, Sparkles, Square, SquareKanban } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { elapsed, useLoad, useVisiblePolling } from '../hooks';
import { TaskStatusBadge } from '../components/Status';
import { PwaControls } from '../components/PwaControls';
import { SystemWidget } from '../components/SystemWidget';
import { AmbientSigil } from '../components/Sigil';
import { QuickChatComposer, QuickChatRow } from '../components/QuickChats';
import type { Repository } from '../types';

function repositoriesEqual(current: Repository[], next: Repository[]) {
  return !current.some((repository) => repository.activeTask)
    && !next.some((repository) => repository.activeTask)
    && JSON.stringify(current) === JSON.stringify(next);
}

export function Dashboard() {
  const { data: repositories = [], setData, error, loading, reload } = useLoad(api.repositories, [], repositoriesEqual);
  const quickChats = useLoad(api.quickChats, []);
  const [spaceView, setSpaceView] = useState(false);
  const [pullingRepositoryId, setPullingRepositoryId] = useState<string>();
  const [startingCopilotRepositoryId, setStartingCopilotRepositoryId] = useState<string>();
  const [pullFeedback, setPullFeedback] = useState<{ repositoryId: string; message: string; error: boolean }>();

  useVisiblePolling(() => { void reload(false); void quickChats.reload(false); }, 2_000);

  async function pull(repositoryId: string) {
    setPullingRepositoryId(repositoryId);
    setPullFeedback(undefined);
    try {
      const result = await api.pull(repositoryId);
      setPullFeedback({ repositoryId, message: `Pulled ${result.branch} from origin`, error: false });
      await reload(false);
    } catch (reason) {
      setPullFeedback({ repositoryId, message: reason instanceof Error ? reason.message : 'Pull failed', error: true });
    } finally { setPullingRepositoryId(undefined); }
  }

  async function startCopilot(repositoryId: string) {
    setStartingCopilotRepositoryId(repositoryId);
    setPullFeedback(undefined);
    try {
      await api.startCopilot(repositoryId);
      setPullFeedback({ repositoryId, message: 'Opening Copilot in VS Code', error: false });
      await reload(false);
    } catch (reason) {
      setPullFeedback({ repositoryId, message: reason instanceof Error ? reason.message : 'Copilot startup failed', error: true });
    } finally { setStartingCopilotRepositoryId(undefined); }
  }

  return <main className="page dashboard" data-testid="dashboard">
    <AmbientSigil />
    <header className="page-heading"><h1 className="sr-only">Repositories</h1><SystemWidget /><div className="heading-actions"><Link to="/board" className="icon-button" aria-label="Work board" title="Work board"><SquareKanban /></Link><Link to="/voice" className="icon-button" aria-label="Voice" title="Voice"><Mic /></Link><PwaControls /><button className="icon-button" aria-label="Space view" aria-pressed={spaceView} onClick={() => setSpaceView((current) => !current)}><Sparkles /></button></div></header>
    {!spaceView && <>
    <QuickChatComposer />
    {(quickChats.data?.length ?? 0) > 0 && <>
      <h2 className="section-label">Quick chats <span>{quickChats.data!.length}</span></h2>
      <section className="repo-list" aria-label="Quick chats">
        {quickChats.data!.map((chat) => <QuickChatRow key={chat.id} chat={chat}
          onDeleted={(id) => quickChats.setData((quickChats.data ?? []).filter((item) => item.id !== id))} />)}
      </section>
      <h2 className="section-label">Repositories</h2>
    </>}
    {error && <div className="notice error" role="alert">{error}</div>}
    {loading && <div className="empty">Loading repositories…</div>}
    {!loading && repositories.length === 0 && <div className="empty"><GitBranch size={28} /><h2>No checkouts configured</h2><p>Register repositories from the Jarvis server.</p></div>}
    <section className="repo-list" aria-label="Registered repositories">
      {repositories.map((repo) => <article className="repo-row" key={repo.id} data-testid={`repository-${repo.id}`}>
        <Link className="repo-main" to={`/repositories/${repo.id}`}>
          <div className="repo-title"><h2>{repo.name}</h2>{repo.status?.dirty && <span className="dirty">Modified</span>}</div>
          <div className="git-facts"><span><GitBranch size={15} />{repo.status?.branch ?? repo.defaultBranch ?? 'unknown'}</span><span><ArrowUp size={14} />{repo.status?.ahead ?? 0}</span><span><ArrowDown size={14} />{repo.status?.behind ?? 0}</span></div>
          {repo.activeTask && <div className="activity"><TaskStatusBadge status={repo.activeTask.status} /><strong>{repo.activeTask.latestAction ?? repo.activeTask.title ?? 'Agent is working'}</strong><time>{elapsed(repo.activeTask.startedAt ?? repo.activeTask.createdAt)}</time></div>}
        </Link>
        {!repo.activeTask && !repo.copilotActive && <button className="button secondary compact copilot" disabled={startingCopilotRepositoryId === repo.id} onClick={() => void startCopilot(repo.id)}><MonitorUp size={14} />{startingCopilotRepositoryId === repo.id ? 'Starting…' : 'Start Copilot'}</button>}
        {repo.copilotActive && repo.status?.clean && !repo.activeTask && <button className="button secondary compact pull" disabled={pullingRepositoryId === repo.id} onClick={() => void pull(repo.id)}><Download size={14} />{pullingRepositoryId === repo.id ? 'Pulling…' : 'Pull'}</button>}
        {repo.activeTask && ['queued', 'starting', 'running', 'stopping'].includes(repo.activeTask.status) && <button className="button stop compact" aria-label={`Stop task in ${repo.name}`} disabled={repo.activeTask.status === 'stopping'} onClick={() => { if (confirm(`Stop the active task in ${repo.name}?`)) { setData(repositories.map((item) => item.id === repo.id && item.activeTask ? { ...item, activeTask: { ...item.activeTask, status: 'stopping' } } : item)); void api.stop(repo.activeTask!.id).catch(() => reload()); } }}><Square size={14} />{repo.activeTask.status === 'stopping' ? 'Stopping' : 'Stop'}</button>}
        {pullFeedback?.repositoryId === repo.id && <span className={`pull-feedback${pullFeedback.error ? ' error' : ''}`} role="status">{pullFeedback.message}</span>}
      </article>)}
    </section>
    </>}
  </main>;
}
