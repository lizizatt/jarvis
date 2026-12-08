export type TaskStatus = 'ready' | 'queued' | 'starting' | 'running' | 'stopping' | 'completed' | 'failed' | 'stopped' | 'interrupted';

export interface TaskSummary {
  id: string;
  status: TaskStatus;
  origin: 'jarvis-pwa' | 'vscode-chat';
  title?: string;
  latestAction?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  nativeSessionId?: string;
  modelId: string;
  /** null when the backend does not route approvals through Jarvis. */
  allowAll?: boolean | null;
}

export interface ModelMetadata {
  id: string;
  name: string;
  vendor: string;
  family: string;
  version: string;
  maxInputTokens: number;
}

export interface RepositoryStatus {
  branch: string;
  dirty: boolean;
  clean: boolean;
  ahead: number;
  behind: number;
}

export interface Repository {
  id: string;
  name: string;
  path: string;
  defaultBranch?: string;
  previewUrl?: string;
  copilotActive?: boolean;
  status?: RepositoryStatus;
  activeTask?: TaskSummary;
}

export interface QuickChat {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  sizeBytes: number;
  pendingApprovals: number;
  task?: TaskSummary;
}

export interface TaskEvent {
  id?: string;
  sequence: number;
  kind?: string;
  type: string;
  timestamp: string;
  createdAt?: string;
  message?: string;
  summary?: string;
  stream?: 'stdout' | 'stderr';
  raw?: string;
  data?: Record<string, unknown>;
}

export interface PullRequest {
  number?: number;
  title?: string;
  state: string;
  url?: string;
  checks?: Array<{ name: string; state: string }>;
}

export interface HostMetricsSample {
  timestamp: string;
  cpuPercent: number;
  perCorePercent: number[];
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  loadAverage: [number, number, number];
}

export interface HostMetrics extends HostMetricsSample {
  cpuCount: number;
  history: HostMetricsSample[];
}

export interface DiffResult { mode: 'worktree' | 'staged'; diff: string }
export interface RepositoryStatusFile { status: string; path: string }
export interface PreviewFile { path: string; kind: 'readme' | 'html' }
export interface TerminalSession { id: string; name?: string; status?: 'new' | 'running' | 'exited'; columns?: number; rows?: number }
export interface CopilotUsage { creditsUsed: number; quotaResetDate: string; timestamp: string }
export interface PortForward { port: number; url: string }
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
  path: string;
  tool: string | null;
}
export type DeploymentAction = 'start' | 'stop' | 'restart';
export type DeploymentState = 'running' | 'stopped' | 'starting' | 'stopping' | 'failed' | 'unavailable';
export interface Deployment {
  id: string;
  name: string;
  kind: 'managed' | 'self';
  state: DeploymentState;
  enabled: boolean;
  healthy: boolean | null;
  actions: DeploymentAction[];
  homeUrl?: string;
  warning?: string;
  detail?: string;
}

export interface VoiceSourceStatus { name: string; ok: boolean; fetchedAt: string; error?: string }
export interface VoiceTurn { sessionId: string; reply: string; sources: VoiceSourceStatus[] }
