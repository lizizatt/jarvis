import type { SpeechEngine } from './speech.js';
import type { VoiceProfile, VoiceSource } from './voice.js';

export type TaskState = 'starting' | 'running' | 'stopping' | 'completed' | 'failed' | 'stopped' | 'interrupted';

export type RepositoryKind = 'checkout' | 'quick';

export interface Repository {
  id: string;
  name: string;
  path: string;
  defaultBranch: string | null;
  kind?: RepositoryKind;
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
  allowAll?: boolean;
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
  quickChatReadableDirs?: string[];
  quickChatInstructionDirs?: string[];
  quickChatClaudeSkillsDir?: string;
  boardFile?: string;
  boardScript?: string;
  pythonExecutable?: string;
  voiceSources?: VoiceSource[];
  voiceProfiles?: Record<string, VoiceProfile>;
  voiceModel?: string;
  voiceTtsVoice?: string;
  voiceConversionDir?: string;
  voiceTimeoutMs?: number;
  voiceSpeech?: SpeechEngine;
}

export const ACTIVE_TASK_STATES: TaskState[] = ['starting', 'running', 'stopping'];
