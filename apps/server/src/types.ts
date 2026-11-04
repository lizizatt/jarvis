export type TaskState = 'starting' | 'running' | 'stopping' | 'completed' | 'failed' | 'stopped' | 'interrupted';

export interface Repository {
  id: string;
  name: string;
  path: string;
  defaultBranch: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TaskOrigin = 'jarvis-pwa' | 'vscode-chat';

export interface Task {
  id: string;
  repositoryId: string;
  sessionId: string;
  origin: TaskOrigin;
  clientConversationId: string | null;
  state: TaskState;
  createdAt: string;
  updatedAt: string;
  stoppedBy: string | null;
  stoppedAt: string | null;
  exitCode: number | null;
  modelId: string;
  agentSessionId?: string | null;
}

export interface TaskEvent {
  id: number;
  taskId: string;
  sequence: number;
  kind: string;
  payload: unknown;
  createdAt: string;
}

export interface ServerConfig {
  dataDir: string;
  host: string;
  port: number;
  agentExecutable: string;
  editorExecutable: string;
  agentBackend: 'auto' | 'worker' | 'cli' | 'acp';
  policy: string;
  webRoot?: string;
  terminalHostScript?: string;
  terminalHostExternal?: boolean;
  tailscaleExecutable?: string;
  deploymentRegistryFile?: string;
  systemctlExecutable?: string;
  systemdRunExecutable?: string;
  maxJsonLineBytes: number;
  maxStderrChunkBytes: number;
}

export const ACTIVE_TASK_STATES: TaskState[] = ['starting', 'running', 'stopping'];
