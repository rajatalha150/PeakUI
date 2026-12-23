"use client";

import React from 'react';
import { createPortal } from 'react-dom';
import CoderBrowser, { coderBrowserRequest } from './CoderBrowser';
import CoderModelPicker, { type CoderModelOption } from './CoderModelPicker';
import { AlertCircle, Bot, Camera, CheckCircle2, ChevronDown, ChevronRight, Circle, ClipboardCopy, Download, FileText, Folder, GitBranch, Globe, Grip, History, Loader2, Maximize2, MessageSquare, Minimize2, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Pencil, Plus, RefreshCw, RotateCcw, Save, Search, Send, ShieldAlert, Square, Terminal, Trash2, Wrench, X } from 'lucide-react';
import { buildPermissionVoteBody } from '@/lib/coder-permission-vote';
import { buildConversation, fetchFullTranscript, mergeTranscriptTail, serializeConversation, trailingBackgroundNotification, type CoderTranscriptEvent } from '@/lib/coder-transcript';
import { streamSessionEvents } from '@/lib/coder-sse';
import { PREVIEW_VIEWPORTS, type PreviewDevice } from '@/lib/coder-preview';
import { parseRewindResult, parseRewindSnapshots, type RewindResult, type RewindSnapshot } from '@/lib/coder-rewind';
import { parseFileContent, parseFileList, parseFileWriteResult, reconcileFileSave, type FileEntry } from '@/lib/coder-files';
import { buildDefaultTasks, detectPackageManager, parseShellResult, type PackageManager, type Task } from '@/lib/coder-tasks';
import { absoluteWorkspacePath, parseGlobResult, searchLines, type SearchHit } from '@/lib/coder-search';
import { siblingWorkspacePath } from '@/lib/coder-new-session';
import { attachmentPrompt, imagePromptPart } from '@/lib/coder-attachments';
import { buildVerificationRecord, isMutatingTool, isVerificationStale, type VerificationRecord } from '@/lib/coder-verification';
import { activityDisplayStatus, mergeActivity, previewCheckpointOf, restoreVerifications, type PreviewCheckpoint } from '@/lib/coder-activity';
import { syncCoderSubagent, toDaemonModelSelector } from '@/lib/coder-orchestration';
import { formatCoderContextUsage, shouldCaptureCoderHandoff, type CoderContextUsage } from '@/lib/coder-context';
import { copyToClipboard } from '@/lib/clipboard';
import { useStickyScroll } from '@/lib/use-sticky-scroll';
import AssistantContent from './AssistantContent';
import { ThinkingBlock } from './ChatMessageContent';
import dynamic from 'next/dynamic';

// Monaco is a large, browser-only dependency; load it lazily on the client so it
// never enters the server bundle or the SSR pass.
const CodeEditor = dynamic(() => import('./CodeEditor'), {
  ssr: false,
  loading: () => (
    <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.7rem', color: 'rgba(209,213,219,0.5)', fontFamily: 'ui-monospace, monospace' }}>
      loading editor…
    </div>
  ),
});
const CoderTerminal = dynamic(() => import('./CoderTerminal'), { ssr: false });
const MemoAssistantContent = React.memo(AssistantContent);
const MemoThinkingBlock = React.memo(ThinkingBlock);
const CHAT_HISTORY_PAGE_SIZE = 80;
const TOOL_HISTORY_PAGE_SIZE = 100;

/** A message in the coding chat, projected from the daemon transcript. */
interface CoderChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  ack?: 'sending' | 'accepted' | 'error';
  usage?: { inputTokens?: number; outputTokens?: number };
}

/** A tool activity event (WriteFile, shell, etc.) from the transcript. */
interface ToolActivity {
  id: string;
  title: string;
  status: string;
  detail: string;
  startedAt?: number;
  updatedAt?: number;
  toolName?: string;
  rawInput?: unknown;
  rawOutput?: string;
}

function activityFilePath(activity: ToolActivity, workspace: string): string | null {
  const input = activity.rawInput;
  const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const candidate = [record.file_path, record.filePath, record.path, record.target]
    .find(value => typeof value === 'string' && value.startsWith('/'));
  const titlePath = activity.title.match(/(?:WriteFile|EditFile|CreateFile|write_file|edit_file):\s*(\/[^\s]+)/i)?.[1];
  const path = typeof candidate === 'string' ? candidate : titlePath;
  if (!path || (path !== workspace && !path.startsWith(`${workspace.replace(/\/$/, '')}/`))) return null;
  return path;
}

/** An open file in the project explorer, with its own buffer + save state. */
interface EditorTab {
  path: string;
  content: string;
  hash: string | null;
  dirty: boolean;
  saving: boolean;
  error: string;
}

/** A single question inside an `ask_user_question` interaction. */
interface PendingQuestion {
  answerKey: string;
  header: string;
  question: string;
  multiSelect?: boolean;
  options: Array<{ label: string; description: string }>;
}

/** A pending permission ask or user question the agent is blocked on. */
interface PendingInteraction {
  requestId: string;
  kind: 'permission' | 'user_question';
  title: string;
  detail: string;
  options: Array<{ optionId: string; label: string }>;
  answerKey?: string;
  /** The agent's questions (ask_user_question). Empty for a plain permission ask. */
  questions?: PendingQuestion[];
}

interface CoderSessionStatus {
  observedAt?: number;
  hasActivePrompt?: boolean;
  activeWorkState?: string;
  isWaitingForPermission?: boolean;
  isWaitingForUserQuestion?: boolean;
  pendingInteractionCount?: number;
  pendingInteractions?: PendingInteraction[];
  hasTurnError?: boolean;
  turnError?: { message?: string; code?: string };
}

interface PendingModelSwitch {
  sessionId: string;
  modelId: string;
}

const pendingModelKey = (sessionId: string) => `peakui-coder-pending-model:${sessionId}`;

function isTurnActive(status: CoderSessionStatus): boolean {
  return status.hasActivePrompt === true
    || status.isWaitingForPermission === true
    || status.isWaitingForUserQuestion === true;
}

/** A persistent coding session (stored in the Hermes ChatSession table). */
interface CoderSession {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

/** Stored message shape from the Hermes ChatSession table. */
interface StoredMsg {
  id?: string;
  role: string;
  content: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  meta?: { thinking?: string; toolActivity?: ToolActivity[]; verificationRecords?: VerificationRecord[] };
}

/** Settings persisted server-side (`/api/settings`). */
interface CoderSettings {
  coderModel: string;
  coderApprovalMode: string;
  coderContextLength: number;
  coderToolSearchThreshold: number;
  coderWorkspace: string;
  coderToolsEnabled: boolean;
  coderVisionModel: string;
  coderWriterModel: string;
  coderUiModel: string;
  coderUncensored: boolean;
  coderUncensoredApplied: boolean | null;
  coderTheme: 'midnight' | 'chatgpt' | 'sage';
  coderThemeAccent: string;
}

interface GitHubIntegration {
  configured: boolean;
  connection: { id: string; githubLogin: string; accountType: string } | null;
}

interface GitHubRepositoryOption {
  id: string;
  fullName: string;
  name: string;
  private: boolean;
  defaultBranch: string;
}

interface CoderProjectOption {
  id: string;
  repositoryFullName: string;
  branch: string;
  workspacePath: string;
}

const APPROVAL_MODES: Array<{ id: string; label: string; hint: string }> = [
  { id: 'yolo', label: 'YOLO', hint: 'No tool confirmations — edits and runs commands freely (still asks when it needs your opinion)' },
  { id: 'auto', label: 'Auto', hint: 'Classifier gates the risky tools (shell/edit/write) automatically' },
];

/** Pull readable text out of the daemon's content-block shapes. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        // tool_call_update wraps text one level deeper.
        if (part && typeof part === 'object' && 'content' in part) {
          return contentText((part as { content?: unknown }).content);
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object' && 'text' in content && typeof (content as { text?: unknown }).text === 'string') {
    return (content as { text: string }).text;
  }
  return '';
}

/** Render an object (e.g. a tool call's `rawInput`) as readable text. */
function inputText(input: unknown): string {
  if (input === null || input === undefined) return '';
  if (typeof input === 'string') return input;
  if (typeof input === 'object') {
    const rec = input as Record<string, unknown>;
    // Prefer the fields that actually describe the action.
    for (const key of ['command', 'file_path', 'path', 'pattern', 'query', 'description']) {
      const value = rec[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
    try {
      return JSON.stringify(input);
    } catch {
      return '';
    }
  }
  return '';
}

/** Normalise one `options` entry from either the SSE frame or the status payload. */
function normalizeOptions(raw: unknown): Array<{ optionId: string; label: string }> {
  if (!Array.isArray(raw)) return [];
  return raw.map(entry => {
    const rec = (entry || {}) as Record<string, unknown>;
    const optionId = typeof rec.optionId === 'string' ? rec.optionId : (typeof rec.id === 'string' ? rec.id : '');
    // The daemon labels options `name` ("Allow", "Reject", "Always Allow in
    // project: rm *"); `label` only appears on some other surfaces.
    const label = typeof rec.name === 'string' && rec.name
      ? rec.name
      : typeof rec.label === 'string' && rec.label
        ? rec.label
        : optionId;
    return { optionId, label };
  }).filter(o => o.optionId);
}

/**
 * Normalise an `ask_user_question` interaction's `questions` array.
 *
 * The daemon serialises each question as `{ answerKey, header, question,
 * options: [{label, description}] }` where `answerKey` is a "0", "1", …
 * index string. The answer vote maps `answerKey -> chosen option label`.
 */
function normalizeQuestions(raw: unknown): PendingQuestion[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry, index) => {
    const rec = (entry || {}) as unknown as Record<string, unknown>;
    const answerKey = typeof rec.answerKey === 'string' ? rec.answerKey : String(index);
    const header = typeof rec.header === 'string' ? rec.header : (typeof rec.title === 'string' ? rec.title : '');
    const question = typeof rec.question === 'string' ? rec.question : '';
    const rawOptions = Array.isArray(rec.options) ? rec.options : [];
    const options = rawOptions.map((opt) => {
      const o = (opt || {}) as unknown as Record<string, unknown>;
      const label = typeof o.label === 'string' ? o.label : '';
      const description = typeof o.description === 'string' ? o.description : '';
      return { label, description };
    }).filter(o => o.label);
    return {
      answerKey,
      header,
      question,
      ...(rec.multiSelect === true ? { multiSelect: true } : {}),
      options,
    };
  }).filter(q => q.question || q.options.length);
}

/**
 * Fold the daemon's authoritative `pendingInteractions` into the local prompt
 * list.
 *
 * The SSE stream is the fast path, but it can miss a `permission_request` while
 * reconnecting — and a page reload loses the frame entirely. The status poll
 * carries the same asks in a slightly different shape (the action is nested
 * under `action`, not `toolCall`), so both need to converge on the same cards.
 *
 * Asks the daemon no longer lists are dropped: that is how a resolution made
 * from another client (or an expiry) clears the card here.
 */
function reconcilePending(
  current: PendingInteraction[],
  incoming: PendingInteraction[] | undefined,
): PendingInteraction[] {
  // An absent/undefined list means "the daemon didn't tell us" — keep what the
  // SSE stream already surfaced rather than wiping live cards.
  if (!Array.isArray(incoming)) return current;

  const next: PendingInteraction[] = incoming.map(raw => {
    const rec = (raw || {}) as unknown as Record<string, unknown>;
    const requestId = typeof rec.requestId === 'string' ? rec.requestId : '';
    const kind: PendingInteraction['kind'] = rec.kind === 'user_question' ? 'user_question' : 'permission';
    // The status payload nests the ask under `action`; the SSE frame under
    // `toolCall`. user_question asks carry `title`/`question` directly.
    const action = (rec.action || rec.toolCall || {}) as Record<string, unknown>;
    const detail = contentText(action.content)
      || (typeof action.title === 'string' ? action.title : '')
      || inputText(action.input)
      || (typeof rec.title === 'string' ? rec.title : '')
      || contentText(rec.question)
      || (typeof rec.question === 'string' ? rec.question : '');
    // `ask_user_question` carries the real content in `questions[]`, not in a
    // flat `question`/`options` — parse it so the card actually shows what the
    // agent is asking.
    const questions = kind === 'user_question' ? normalizeQuestions(rec.questions) : undefined;
    const firstQ = questions?.[0];
    return {
      requestId,
      kind,
      title: kind === 'permission' ? 'Permission needed' : (firstQ?.header || 'The agent has a question'),
      detail: detail || (firstQ?.question ? firstQ.question : ''),
      options: normalizeOptions(rec.options),
      ...(questions && questions.length ? { questions } : {}),
      ...(typeof rec.answerKey === 'string' ? { answerKey: rec.answerKey } : {}),
    };
  }).filter(p => p.requestId);

  // Preserve any card the SSE stream surfaced that the daemon hasn't caught up
  // to yet, so a just-arrived ask can't flicker away on the next poll.
  const incomingIds = new Set(next.map(p => p.requestId));
  const stillLive = current.filter(p => !incomingIds.has(p.requestId) && !next.length);
  return [...next, ...stillLive];
}

/**
 * CodingView — the futuristic coding environment.
 *
 * Session persistence copies the Hermes pattern: coding history lives in the
 * `ChatSession` table (surface `'coder'`) via `/api/chats`, so sessions survive
 * restarts and old transcripts reopen. The Coder daemon session is a
 * transient runtime handle; its transcript is mirrored into that store.
 *
 * Live updates come from the daemon's SSE stream (`/session/:id/events`)
 * relayed by the gateway — status, tool activity and pending permission asks
 * all render inline on the chat surface, so the agent's work is visible while
 * it happens instead of only after a refresh.
 */
export default function CodingView() {
  const [sessions, setSessions] = React.useState<CoderSession[]>([]);
  const [activeSessionId, setActiveSessionId] = React.useState<string | null>(null);
  // True once the active session's bound workspace has been resolved (from the
  // persisted session row, or "none yet" for a brand-new session). Gates the
  // eager daemon reattach so it never reattaches with a stale default workspace.
  const [sessionResolved, setSessionResolved] = React.useState(false);
  const [messages, setMessages] = React.useState<CoderChatMessage[]>([]);
  const [visibleHistory, setVisibleHistory] = React.useState<{ sessionId: string | null; messages: number; tools: number }>({ sessionId: null, messages: CHAT_HISTORY_PAGE_SIZE, tools: TOOL_HISTORY_PAGE_SIZE });
  const [composer, setComposer] = React.useState('');
  const [attachments, setAttachments] = React.useState<File[]>([]);
  const [sendingAttachment, setSendingAttachment] = React.useState(false);
  const attachmentInputRef = React.useRef<HTMLInputElement | null>(null);
  const [connecting, setConnecting] = React.useState(true);
  const [error, setError] = React.useState('');
  const [workspace, setWorkspace] = React.useState('/workspace');
  const [workspaceDraft, setWorkspaceDraft] = React.useState('/workspace');
  // Inline notice shown when the user edits the workspace while a session is
  // active — the active session stays bound to its original folder, so we tell
  // them to start a new session instead of silently ignoring the change.
  const [workspaceNotice, setWorkspaceNotice] = React.useState('');
  const [daemonOnline, setDaemonOnline] = React.useState(false);
  const [sessionStatus, setSessionStatus] = React.useState<CoderSessionStatus | null>(null);
  const [coderContext, setCoderContext] = React.useState<CoderContextUsage | null>(null);
  const [contextHandoffSaving, setContextHandoffSaving] = React.useState(false);
  const [toolActivity, setToolActivity] = React.useState<ToolActivity[]>([]);
  const [pending, setPending] = React.useState<PendingInteraction[]>([]);
  // Per-interaction draft answers, keyed by requestId -> (answerKey -> label
  // or labels). Multi-select answers are serialized for the daemon on submit.
  // Lets the user pick an option for each question in a multi-question
  // `ask_user_question` before submitting them all at once.
  const [questionDrafts, setQuestionDrafts] = React.useState<Record<string, Record<string, string | string[]>>>({});
  const [questionNotes, setQuestionNotes] = React.useState<Record<string, string>>({});
  const [daemonSessionId, setDaemonSessionId] = React.useState<string | null>(null);
  // Incremented when the persistent guest restarts and drops only its
  // in-memory Coder session. The matching ChatSession remains durable, so this
  // triggers an automatic create/load rather than making the user refresh.
  const [daemonRecoveryAttempt, setDaemonRecoveryAttempt] = React.useState(0);
  // The daemon MINTS its own client id on session create and returns it; every
  // per-session call (shell, permission votes) must echo THAT id, not one we
  // invented — the bridge rejects caller-supplied ids it never issued.
  const clientIdRef = React.useRef<string>('');
  // Live "what is it doing right now" line shown on the chat surface.
  const [liveStatus, setLiveStatus] = React.useState('');
  const [runStartedAt, setRunStartedAt] = React.useState<number | null>(null);
  const [lastRunUpdateAt, setLastRunUpdateAt] = React.useState<number | null>(null);
  const [runClock, setRunClock] = React.useState(0);
  const cancelRequestedRef = React.useRef(false);
  const [persistRevision, setPersistRevision] = React.useState(0);
  const persistRetryTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // Which tool-activity row the user expanded.
  const [expandedTool, setExpandedTool] = React.useState<string | null>(null);
  // Raw daemon transcript events — the authoritative source the chat is rebuilt
  // from (survives SSE reconnects and page reloads), and what the copy button dumps.
  const [transcriptEvents, setTranscriptEvents] = React.useState<CoderTranscriptEvent[]>([]);
  const transcriptRef = React.useRef<CoderTranscriptEvent[]>([]);
  // The trailing background-agent notification (taskId) we already nudged the
  // main model about — so we don't fire the continue prompt repeatedly while the
  // main model works through its response.
  const nudgedNotificationRef = React.useRef<string | null>(null);
  // Single-flight guard for `ensureDaemonSession`: concurrent callers (eager
  // reattach + a fast send) share one create/load promise instead of racing two
  // daemon sessions.
  const ensurePromiseRef = React.useRef<{ sessionId: string; promise: Promise<string | null> } | null>(null);
  const sessionGenerationRef = React.useRef(0);
  const persistInFlightRef = React.useRef(false);
  // Mirrors `activeSessionId` for the async session path, so a create/load that
  // resolves AFTER the user switched sessions cannot bind the wrong session.
  const activeSessionIdRef = React.useRef<string | null>(null);
  // Last persisted transcript signature, so an idle poll (which rebuilds
  // identical arrays every tick) does not rewrite the full history to the DB.
  const lastPersistSignatureRef = React.useRef<string>('');
  // At most one side-channel handoff per pressure tier. Coder's recap is an LLM
  // call, so repeatedly polling at the same tier must not multiply cost.
  const capturedContextTiersRef = React.useRef(new Set<string>());
  // The active session's BOUND workspace (from its persisted ChatSession row),
  // or null when the session has not yet been bound. `ensureDaemonSession`
  // prefers this over the user's current default `workspace` state, so a
  // reattach restores the ORIGINAL project even after the default changed.
  const sessionWorkspaceRef = React.useRef<string | null>(null);
  // History loaded from the persistent store (turns that happened before this
  // page's daemon session). The live daemon transcript only contains the
  // current session's turns, so the two are disjoint and merge without dedup.
  const baselineRef = React.useRef<CoderChatMessage[]>([]);
  const [copied, setCopied] = React.useState(false);
  // Model + coder settings (server-persisted).
  const [models, setModels] = React.useState<CoderModelOption[]>([]);
  const [modelLoading, setModelLoading] = React.useState(false);
  const refreshModelsRef = React.useRef<() => void>(() => {});
  const [pendingModelSwitch, setPendingModelSwitch] = React.useState<PendingModelSwitch | null>(null);
  const [modelSwitching, setModelSwitching] = React.useState(false);
  const [modelSwitchBlocked, setModelSwitchBlocked] = React.useState(false);
  const modelSwitchInFlightRef = React.useRef(false);
  const flushPendingModelSwitchRef = React.useRef<(sessionId: string, choice: PendingModelSwitch) => Promise<boolean>>(async () => false);
  const [settings, setSettings] = React.useState<CoderSettings | null>(null);
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [settingsSaving, setSettingsSaving] = React.useState(false);
  const [projectsOpen, setProjectsOpen] = React.useState(false);
  const [githubIntegration, setGithubIntegration] = React.useState<GitHubIntegration | null>(null);
  const [githubRepositories, setGithubRepositories] = React.useState<GitHubRepositoryOption[]>([]);
  const [coderProjects, setCoderProjects] = React.useState<CoderProjectOption[]>([]);
  const [selectedRepositoryId, setSelectedRepositoryId] = React.useState('');
  const [selectedProjectBranch, setSelectedProjectBranch] = React.useState('');
  const [projectsLoading, setProjectsLoading] = React.useState(false);
  const [projectImporting, setProjectImporting] = React.useState(false);
  const [projectsError, setProjectsError] = React.useState('');
  // Preview browser — a real, device-switchable preview the AI can drive.
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const [previewUrl, setPreviewUrl] = React.useState('');
  // The browser uses a same-origin proxy in LXD mode, while screenshot capture
  // can use the private host-to-guest bridge directly.
  const [previewCaptureUrl, setPreviewCaptureUrl] = React.useState('');
  const [previewInput, setPreviewInput] = React.useState('');
  const [previewDevice, setPreviewDevice] = React.useState<PreviewDevice>('desktop');
  // A user's device selection wins over the last device written by the agent.
  // The override is cleared when the agent points the preview at a new URL.
  const previewDeviceManualRef = React.useRef(false);
  const previewUrlManualRef = React.useRef(false);
  const previewRequestRef = React.useRef(0);
  const agentPreviewRef = React.useRef<{ url: string; device?: PreviewDevice } | null>(null);
  const [previewReloadKey, setPreviewReloadKey] = React.useState(0);
  // Last raw content of `.peakui-preview.json`. When the agent re-publishes the
  // SAME url (after editing files) this lets us refresh the iframe without a
  // full re-navigation, so a plain dev server (no HMR) still shows new work.
  const previewFileRawRef = React.useRef('');
  const [previewCapturing, setPreviewCapturing] = React.useState(false);
  const [previewDiagnosticsLoading, setPreviewDiagnosticsLoading] = React.useState(false);
  const [previewDiagnostics, setPreviewDiagnostics] = React.useState<Array<{ level: string; message: string }>>([]);
  const [previewDiagnosticsOpen, setPreviewDiagnosticsOpen] = React.useState(false);
  const [previewDiagnosticsCopied, setPreviewDiagnosticsCopied] = React.useState(false);
  const [previewError, setPreviewError] = React.useState('');
  const [previewWindowSize, setPreviewWindowSize] = React.useState({ width: 640, height: 760 });
  const [previewWindowPosition, setPreviewWindowPosition] = React.useState<{ x: number; y: number } | null>(null);
  const [previewMaximized, setPreviewMaximized] = React.useState(false);
  // Measured width of the preview viewport, so device frames scale to fit while
  // the iframe still renders at its true pixel dimensions (media queries fire).
  const previewStageRef = React.useRef<HTMLDivElement | null>(null);
  const [previewStageWidth, setPreviewStageWidth] = React.useState(0);
  // The interactive shell stays alive in the guest when this window closes.
  const [shellOpen, setShellOpen] = React.useState(false);
  // Inline rename state for the session sidebar.
  const [renamingId, setRenamingId] = React.useState<string | null>(null);
  const [renameValue, setRenameValue] = React.useState('');
  const [sessionToDelete, setSessionToDelete] = React.useState<{ id: string; title: string } | null>(null);
  const [deletingSessionId, setDeletingSessionId] = React.useState<string | null>(null);
  const [newSessionOpen, setNewSessionOpen] = React.useState(false);
  const [newSessionLocation, setNewSessionLocation] = React.useState<'same' | 'sibling'>('same');
  const [newDirectoryName, setNewDirectoryName] = React.useState('');
  const [newSessionPending, setNewSessionPending] = React.useState(false);
  const [newSessionError, setNewSessionError] = React.useState('');
  // Session ids the user explicitly renamed -> new title, so the auto-persist
  // effect (which otherwise re-derives the title from the first message)
  // doesn't clobber the rename.
  const renamedRef = React.useRef<Map<string, string>>(new Map());
  // Responsive layout: sidebar retractability + resizable tool-activity pane.
  const [sidebarOpen, setSidebarOpen] = React.useState(true);
  const [headerActionsOpen, setHeaderActionsOpen] = React.useState(false);
  const orchestrationRevisionRef = React.useRef(0);
  const [toolActivityHeight, setToolActivityHeight] = React.useState(220);
  const [isPhone, setIsPhone] = React.useState(false);
  // Reversible-work (rewind) state.
  const [rewindOpen, setRewindOpen] = React.useState(false);
  const [rewindSnapshots, setRewindSnapshots] = React.useState<RewindSnapshot[] | null>(null);
  const [rewindLoading, setRewindLoading] = React.useState(false);
  const [rewindError, setRewindError] = React.useState('');
  const [rewindResult, setRewindResult] = React.useState<RewindResult | null>(null);
  // Project explorer (file browser + editor) state.
  const [filesOpen, setFilesOpen] = React.useState(false);
  const [fileDir, setFileDir] = React.useState('/workspace');
  const [fileEntries, setFileEntries] = React.useState<FileEntry[] | null>(null);
  const [fileLoading, setFileLoading] = React.useState(false);
  const [fileError, setFileError] = React.useState('');
  const [selectedFilePaths, setSelectedFilePaths] = React.useState<string[]>([]);
  const [fileMenu, setFileMenu] = React.useState<{ entry: FileEntry; path: string; x: number; y: number } | null>(null);
  const [fileActionRunning, setFileActionRunning] = React.useState(false);
  const [openTabs, setOpenTabs] = React.useState<EditorTab[]>([]);
  const [activePath, setActivePath] = React.useState<string | null>(null);
  const [fileEditorOpen, setFileEditorOpen] = React.useState(false);
  // Named project tasks (install/build/test/run) state.
  const [tasksOpen, setTasksOpen] = React.useState(false);
  const [tasks, setTasks] = React.useState<Task[]>([]);
  const [taskCommands, setTaskCommands] = React.useState<Record<string, string>>({});
  const [taskOutputs, setTaskOutputs] = React.useState<Record<string, string>>({});
  const [taskRunning, setTaskRunning] = React.useState<string | null>(null);
  const [taskError, setTaskError] = React.useState('');
  // Verification evidence: structured records of completed task runs, plus the
  // human-save half of the workspace mutation counter (the agent half is the
  // mutating-tool count derived from the transcript's tool activity).
  const [verificationRecords, setVerificationRecords] = React.useState<VerificationRecord[]>([]);
  const [humanSaveCount, setHumanSaveCount] = React.useState(0);
  // Workspace text search state.
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState('');
  const [searchLoading, setSearchLoading] = React.useState(false);
  const [searchResults, setSearchResults] = React.useState<Array<{ file: string; hits: SearchHit[] }> | null>(null);
  const [searchError, setSearchError] = React.useState('');

  // Every project operation captures this generation before crossing an await.
  const captureSession = () => {
    const generation = sessionGenerationRef.current;
    return () => generation === sessionGenerationRef.current;
  };
  const fileApi = (route: string) => `/api/coder/workspaces/${encodeURIComponent(workspace)}${route}`;
  const canLeaveBuffers = () => !openTabs.some(t => t.dirty || t.saving)
    || window.confirm('Discard unsaved editor changes and switch sessions?');
  const resetWorkbench = () => {
    sessionGenerationRef.current += 1;
    ensurePromiseRef.current = null;
    cancelRequestedRef.current = false;
    setRunStartedAt(null); setLastRunUpdateAt(null); setRunClock(0);
    setOpenTabs([]); setActivePath(null); setFileEditorOpen(false); setFileEntries(null); setFileError(''); setFileLoading(false);
    setTasks([]); setTaskCommands({}); setTaskOutputs({}); setTaskRunning(null); setTaskError('');
    setSearchResults(null); setSearchLoading(false); setSearchError('');
    setRewindSnapshots(null); setRewindResult(null); setRewindLoading(false); setRewindError('');
    previewUrlManualRef.current = false; previewDeviceManualRef.current = false; agentPreviewRef.current = null; previewFileRawRef.current = '';
    setShellOpen(false); setPreviewUrl(''); setPreviewCaptureUrl(''); setPreviewInput('');
    setPreviewCapturing(false); setPreviewDiagnostics([]);
    setQuestionDrafts({}); setQuestionNotes({}); nudgedNotificationRef.current = null;
    setAttachments([]);
    setWorkspaceNotice('');
  };

  React.useEffect(() => () => { if (persistRetryTimer.current) clearTimeout(persistRetryTimer.current); }, []);

  React.useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!openTabs.some(t => t.dirty || t.saving)) return;
      event.preventDefault(); event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [openTabs]);

  const busy = sessionStatus?.hasActivePrompt === true
    || sessionStatus?.isWaitingForPermission === true
    || sessionStatus?.isWaitingForUserQuestion === true;

  React.useEffect(() => {
    if (busy) {
      const now = Date.now();
      setRunStartedAt(now);
      setRunClock(now);
    }
  }, [busy]);

  React.useEffect(() => {
    if (!activeSessionId) return;
    setRunClock(Date.now());
    const timer = window.setInterval(() => setRunClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeSessionId]);

  React.useEffect(() => {
    if (sessionStatus?.hasActivePrompt !== false || busy) return;
    const stopped = cancelRequestedRef.current || liveStatus === 'stopped';
    if (cancelRequestedRef.current) {
      cancelRequestedRef.current = false;
      setLiveStatus('stopped');
    }
    setToolActivity(current => {
      let changed = false;
      const next = current.map(item => {
        if (item.startedAt === undefined || item.startedAt > (sessionStatus.observedAt ?? 0)) return item;
        const status = activityDisplayStatus(item.status, true, stopped);
        if (status === item.status) return item;
        changed = true;
        return { ...item, status };
      });
      return changed ? next : current;
    });
  }, [sessionStatus?.hasActivePrompt, sessionStatus?.observedAt, busy, liveStatus, toolActivity]);

  // The transcript is rebuilt from daemon events, so its array identity changes
  // frequently while the agent works. This gives the scroll controller each
  // visible chat change without forcing readers back down after they scroll up.
  const chatContentKey = React.useMemo(
    () => ({ messages, liveStatus, pending, error }),
    [messages, liveStatus, pending, error],
  );
  const {
    handleScroll: handleChatScroll,
    messagesEndRef: chatEndRef,
    pinToBottom: pinChatToBottom,
    requestScrollReset: resetChatScroll,
    scrollAreaRef: chatScrollRef,
    scrollToBottom: scrollChatToBottom,
    showScrollToBottom: showScrollToLatest,
  } = useStickyScroll({ contentKey: chatContentKey, isStreaming: busy });

  React.useEffect(() => {
    resetChatScroll();
  }, [activeSessionId, resetChatScroll]);

  const coderTheme = settings?.coderTheme || 'midnight';
  const themeDefaults = coderTheme === 'chatgpt'
    ? { accent: '#10a37f', background: '#212121', foreground: '#ececec', surface: '#2f2f2f', border: 'rgba(255,255,255,0.12)' }
    : coderTheme === 'sage'
      ? { accent: '#5c9b82', background: '#f5f7f2', foreground: '#28453a', surface: '#edf2ec', border: 'rgba(40,69,58,0.18)' }
      : { accent: '#22d3ee', background: '#070a12', foreground: '#d1d5db', surface: '#0a0e17', border: 'rgba(255,255,255,0.10)' };
  const accent = settings?.coderThemeAccent || themeDefaults.accent;
  const magenta = coderTheme === 'sage' ? accent : '#e879f9';
  const visibleMessageCount = visibleHistory.sessionId === activeSessionId ? visibleHistory.messages : CHAT_HISTORY_PAGE_SIZE;
  const visibleToolCount = visibleHistory.sessionId === activeSessionId ? visibleHistory.tools : TOOL_HISTORY_PAGE_SIZE;
  const olderMessageCount = Math.max(0, messages.length - visibleMessageCount);
  const visibleMessages = React.useMemo(
    () => messages.slice(-visibleMessageCount),
    [messages, visibleMessageCount],
  );

  // ---- Settings load -------------------------------------------------------

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/settings');
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        const next: CoderSettings = {
          coderModel: typeof data.coderModel === 'string' ? data.coderModel : '',
          coderApprovalMode: typeof data.coderApprovalMode === 'string' ? data.coderApprovalMode : 'yolo',
          coderContextLength: Number(data.coderContextLength) || 0,
          coderToolSearchThreshold: Number(data.coderToolSearchThreshold) || 0,
          coderWorkspace: typeof data.coderWorkspace === 'string' && data.coderWorkspace ? data.coderWorkspace : '/workspace',
          coderToolsEnabled: data.coderToolsEnabled !== false,
          coderVisionModel: typeof data.coderVisionModel === 'string' ? data.coderVisionModel : '',
          coderWriterModel: typeof data.coderWriterModel === 'string' ? data.coderWriterModel : '',
          coderUiModel: typeof data.coderUiModel === 'string' ? data.coderUiModel : '',
          coderUncensored: data.coderUncensored === true,
          coderUncensoredApplied: typeof data.coderUncensoredApplied === 'boolean' ? data.coderUncensoredApplied : null,
          coderTheme: data.coderTheme === 'chatgpt' || data.coderTheme === 'sage' ? data.coderTheme : 'midnight',
          coderThemeAccent: typeof data.coderThemeAccent === 'string' ? data.coderThemeAccent : '',
        };
        setSettings(next);
        setWorkspaceDraft(next.coderWorkspace);
        if (!sessionWorkspaceRef.current) setWorkspace(next.coderWorkspace);
      } catch {
        // Non-fatal; the surface still works with daemon defaults.
      }
    })();
    return () => { cancelled = true; };
  }, []);

  /**
   * Load selectable models from the DAEMON, not raw Ollama.
   *
   * The daemon's `/workspace/models` is the authoritative list: it reports the
   * models actually routable under the configured provider (with their real
   * context windows), whereas `/api/tags` returns every blob on the host —
   * including completion-only models that cannot drive an agent. Picking one of
   * those is what silently produced an agent that answered "I have no tools".
   */
  React.useEffect(() => {
    let cancelled = false;
    const refresh = async (initial = false, force = false) => {
      if (initial) setModelLoading(true);
      try {
        const res = await fetch(`/api/coder/peakui/models?workspace=${encodeURIComponent(workspace)}${force ? '&force=1' : ''}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not refresh Coder models.');
        const list = Array.isArray(data.models) ? data.models : [];
        if (list.length === 0) throw new Error('Coder returned an empty model catalogue.');
        if (cancelled) return;
        // The router returns capability evidence from Ollama metadata or a
        // cached live function-call probe. Missing metadata is unverified.
        setModels(list.map((m: { modelId?: string; name?: string; toolsCapable?: boolean | null; visionCapable?: boolean | null }) => {
          const id = typeof m?.modelId === 'string' ? m.modelId.replace(/\([^)]*\)$/, '') : '';
          const label = typeof m?.name === 'string' && m.name ? m.name : id;
          return { id, name: label, toolsCapable: m.toolsCapable ?? null, visionCapable: m.visionCapable ?? null };
        }).filter((m: { id: string }) => Boolean(m.id)));
      } catch {
        // Non-fatal.
      } finally {
        if (initial && !cancelled) setModelLoading(false);
      }
    };
    refreshModelsRef.current = () => { void refresh(false, true); };
    void refresh(true);
    const timer = setInterval(() => { void refresh(); }, 45_000);
    return () => { cancelled = true; clearInterval(timer); refreshModelsRef.current = () => {}; };
  }, [workspace]);

  // Probe the daemon on mount.
  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/coder/health');
        const data = await res.json().catch(() => ({}));
        if (!cancelled) {
          const ok = res.ok && data.status === 'ok';
          setDaemonOnline(ok);
          setConnecting(false);
          if (!ok) setError('Coding environment (Coder daemon) is offline. Start the coder container.');
        }
      } catch {
        if (!cancelled) {
          setDaemonOnline(false);
          setConnecting(false);
          setError('Coding environment is unreachable.');
        }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Responsive: detect a phone/narrow viewport so the sidebar starts collapsed
  // and the header wraps, without any per-feature special-casing.
  React.useEffect(() => {
    const mq = window.matchMedia('(max-width: 720px)');
    const apply = () => {
      const phone = mq.matches;
      setIsPhone(phone);
      // Collapse the sidebar by default on phones (it overlays instead of
      // squashing the chat), keep it open on desktop.
      if (phone) setSidebarOpen(false);
    };
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, []);

  // Drag-to-resize the tool-activity pane (pointer events work for both mouse
  // and touch, so this covers web and phone in one path).
  const beginToolActivityResize = React.useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = toolActivityHeight;
    const onMove = (ev: PointerEvent) => {
      const delta = startY - ev.clientY; // drag up = taller
      const next = Math.max(80, Math.min(560, startH + delta));
      setToolActivityHeight(next);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, [toolActivityHeight]);

  // ---- AI-driven preview ----------------------------------------------------
  //
  // The preview is not just a manual URL box. The agent can push work to it by
  // writing a tiny JSON file into the workspace (`.peakui-preview.json`), and we
  // poll that file so the preview stays in lock-step with the agent: when the
  // agent starts a dev server and writes the URL, the preview follows
  // automatically — the AI is "fully aware of it" and can present its work.

  const PREVIEW_FILE = '.peakui-preview.json';

  const applyPreview = React.useCallback((url: string, source: 'agent' | 'manual' = 'manual') => {
    const clean = (url || '').trim();
    const requestId = ++previewRequestRef.current;
    setPreviewInput(clean);
    if (!clean) {
      if (source === 'manual') {
        previewUrlManualRef.current = true;
        setPreviewUrl('');
        setPreviewError('');
      }
      return;
    }
    if (source === 'manual') previewUrlManualRef.current = true;
    void (async () => {
      try {
        const parsed = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(clean) ? clean : `http://${clean}`);
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('Enter an HTTP or HTTPS URL.');
        if (requestId !== previewRequestRef.current) return;
        const approvedUrl = parsed.href;
        setPreviewUrl(approvedUrl);
        setPreviewCaptureUrl(approvedUrl);
        setPreviewDiagnostics([]);
        setPreviewDiagnosticsOpen(false);
        setPreviewReloadKey(key => key + 1);
        setPreviewError('');
      } catch {
        if (requestId === previewRequestRef.current) setPreviewError('Could not validate the preview URL.');
      }
    })();
  }, []);

  const editPreviewInput = React.useCallback((value: string) => {
    // Typing is an immediate ownership handoff from agent automation to the
    // user. Otherwise the two-second preview-file poll can restore its URL in
    // the middle of an edit and make the address field appear hardcoded.
    previewUrlManualRef.current = true;
    previewRequestRef.current += 1;
    setPreviewInput(value);
    setPreviewError('');
    if (!value) {
      setPreviewUrl('');
      setPreviewCaptureUrl('');
      setPreviewDiagnostics([]);
      setPreviewDiagnosticsOpen(false);
    }
  }, []);

  const clearPreview = React.useCallback(() => {
    editPreviewInput('');
    setPreviewReloadKey(key => key + 1);
  }, [editPreviewInput]);

  // Agents normally publish `.peakui-preview.json`, but a running project
  // should never remain invisible merely because that last small step was
  // missed. The guest router reports safe local HTTP listeners, allowing the
  // Preview window to select the most likely application automatically.
  const discoverPreview = React.useCallback(async () => {
    if (previewUrlManualRef.current) return;
    try {
      const res = await fetch('/api/coder/peakui/preview/targets');
      const data = await res.json().catch(() => ({})) as { targets?: Array<{ url?: unknown }> };
      if (!res.ok || !Array.isArray(data.targets)) return;
      const candidate = data.targets.find(target => typeof target.url === 'string' && target.url.length > 0);
      if (candidate && typeof candidate.url === 'string') applyPreview(candidate.url, 'agent');
    } catch {
      // Discovery is a convenience. The regular manual URL flow remains usable
      // when the Coder daemon is still coming online.
    }
  }, [applyPreview]);

  React.useEffect(() => {
    if (!previewOpen || previewUrl || previewUrlManualRef.current) return;
    void discoverPreview();
    // Discovery is a convenience that only runs while no URL is set yet. A
    // slower cadence is plenty — it avoids hammering the targets route while
    // the daemon is still coming online or the user is mid-typing a URL.
    const timer = setInterval(() => {
      if (!previewUrlManualRef.current) void discoverPreview();
    }, 10_000);
    return () => clearInterval(timer);
  }, [previewOpen, previewUrl, discoverPreview]);

  // Poll the agent's preview file whenever the preview pane is open, so the
  // agent can (re)direct the preview without the user typing anything.
  React.useEffect(() => {
    if (!previewOpen || !daemonSessionId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      try {
        // Read the agent's preview file from the SESSION's workspace, not the
        // daemon's primary workspace. The unscoped `GET /file` resolves against
        // the primary cwd (default /workspace), so a session in /apps could never
        // see its own `.peakui-preview.json` — the agent's push silently 404'd.
        // The workspace-scoped route anchors the read to `workspace`.
        const res = await fetch(`/api/coder/workspaces/${encodeURIComponent(workspace)}/file?path=${encodeURIComponent(PREVIEW_FILE)}`);
        if (!res.ok) { timer = setTimeout(tick, 2000); return; }
        const data = await res.json().catch(() => ({}));
        const raw = typeof data.content === 'string' ? data.content : '';
        if (cancelled || !raw) { timer = setTimeout(tick, 2000); return; }
        // The agent re-writes this file to (re)publish its work. A content
        // change to the SAME url means it edited files and wants the preview
        // refreshed — plain dev servers (no HMR) would otherwise stay stale.
        const changed = raw !== previewFileRawRef.current;
        previewFileRawRef.current = raw;
        try {
          const parsed = JSON.parse(raw);
          const url = typeof parsed.url === 'string' ? parsed.url : (typeof parsed === 'string' ? parsed : '');
          const device = typeof parsed.device === 'string' && ['desktop', 'tablet', 'mobile'].includes(parsed.device)
            ? parsed.device as PreviewDevice
            : undefined;
          if (url) agentPreviewRef.current = { url, device };
          if (url && url !== previewInput && !previewUrlManualRef.current) {
            previewDeviceManualRef.current = false;
            applyPreview(url, 'agent');
          } else if (changed && url && url === previewInput && !previewUrlManualRef.current) {
            // Same URL re-published after edits: refresh in place.
            setPreviewReloadKey(key => key + 1);
          }
          if (!previewUrlManualRef.current && !previewDeviceManualRef.current && device) {
            setPreviewDevice(device);
          }
        } catch { /* not JSON yet; keep polling */ }
      } catch {
        // Transient; the file may not exist yet.
      } finally {
        if (!cancelled) timer = setTimeout(tick, 2000);
      }
    };
    void tick();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [previewOpen, daemonSessionId, previewInput, applyPreview, workspace]);

  const openPreview = async (initialUrl?: string) => {
    if (!activeSessionIdRef.current) {
      await newSession();
      if (!activeSessionIdRef.current) return;
    }
    if (initialUrl) applyPreview(initialUrl, 'manual');
    setPreviewOpen(o => !o);
  };

  const followAgentPreview = () => {
    previewUrlManualRef.current = false;
    previewDeviceManualRef.current = false;
    const agentPreview = agentPreviewRef.current;
    if (!agentPreview) {
      setPreviewError('The agent has not published a preview URL yet.');
      return;
    }
    if (agentPreview.device) setPreviewDevice(agentPreview.device);
    applyPreview(agentPreview.url, 'agent');
  };

  const analyzeCoderImage = async (sessionId: string, path: string, question: string) => {
    const response = await fetch(`/api/coder/session/${sessionId}/vision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, question }),
    });
    const result = await response.json().catch(() => ({})) as { model?: string; text?: string; error?: string };
    if (!response.ok || !result.text?.trim() || !result.model) {
      throw new Error(result.error || 'The Vision model returned no visual observation. The message was not sent.');
    }
    return { model: result.model, text: result.text.trim() };
  };

  const jpegBlob = (base64: string) => new Blob([
    Uint8Array.from(atob(base64), char => char.charCodeAt(0)),
  ], { type: 'image/jpeg' });

  const sendPreviewToVision = async () => {
    if (!activeSessionId || !previewUrl || !previewCaptureUrl || previewCapturing) return;
    const current = captureSession();
    setPreviewCapturing(true);
    setError('');
    setLiveStatus('capturing preview for vision…');
    try {
      const dsid = await ensureDaemonSession();
      if (!dsid) throw new Error('Failed to start daemon session');
      const image = await coderBrowserRequest(activeSessionId, { action: 'screenshot' });
      const capturedAt = Date.now();
      if (!current()) return;
      if (typeof image.data !== 'string' || typeof image.mimeType !== 'string') {
        throw new Error(typeof image.error === 'string' ? image.error : 'Preview capture failed');
      }
      const width = typeof image.width === 'number' ? image.width : PREVIEW_VIEWPORTS[previewDevice].width;
      const height = typeof image.height === 'number' ? image.height : PREVIEW_VIEWPORTS[previewDevice].height;
      const imageLogs: Array<{ level: string; message: string }> = Array.isArray(image.entries)
        ? image.entries.filter((entry: { level?: unknown; message?: unknown }) => entry && typeof entry.level === 'string' && typeof entry.message === 'string') : [];
      const runtimeLog = imageLogs.length
        ? `\n\nBrowser diagnostics captured for this preview:\n${imageLogs.map(entry => `[${entry.level}] ${entry.message}`).join('\n').slice(0, 12_000)}`
        : '';
      const prompt = `Inspect the attached ${previewDevice} (${width}x${height}) screenshot of the running preview at ${image.url || previewUrl}. Identify visual, responsive, usability, and functional defects. Then inspect the project, implement the fixes you find, and verify the result in the same viewport. Do not only describe issues: carry the work through to tested code changes.${runtimeLog}`;
      setLiveStatus('analyzing preview with Vision model…');
      const transfer = await fetch('/api/coder/attachments', {
        method: 'POST',
        headers: {
          'Content-Type': 'image/jpeg',
          'x-peakui-session-id': activeSessionId,
          'x-peakui-workspace': workspace,
          'x-peakui-filename': encodeURIComponent(`preview-${previewDevice}.jpg`),
        },
        body: jpegBlob(image.data),
      });
      const uploaded = await transfer.json().catch(() => ({})) as { path?: string; error?: string };
      if (!transfer.ok || !uploaded.path) throw new Error(uploaded.error || 'Could not transfer preview screenshot.');
      const observation = await analyzeCoderImage(dsid, uploaded.path, `Describe exactly what is visible in this ${previewDevice} screenshot. Identify any blank area, clipping, errors, or loading state. Do not infer from URL or logs.`);
      if (!current()) return;
      const checkpointDiagnostics = imageLogs
        .filter(entry => entry && typeof entry.level === 'string' && typeof entry.message === 'string')
        .map(entry => ({ level: entry.level, message: entry.message }));
      const checkpoint: PreviewCheckpoint = {
        kind: 'preview-checkpoint',
        screenshotPath: uploaded.path,
        url: typeof image.url === 'string' ? image.url : previewUrl,
        device: previewDevice,
        width,
        height,
        capturedAt,
        visionModel: observation.model,
        observation: observation.text,
        diagnostics: checkpointDiagnostics,
      };
      setToolActivity(previous => [...previous, {
        id: `preview-${capturedAt}`,
        title: `Preview checkpoint · ${previewDevice} · ${width}×${height}`,
        status: 'completed',
        detail: observation.text,
        startedAt: capturedAt,
        updatedAt: capturedAt,
        toolName: 'Vision review',
        rawInput: checkpoint,
      }]);
      const response = await fetch(`/api/coder/session/${dsid}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: [{ type: 'text', text: `${prompt}\n\nScreenshot file: ${uploaded.path}\nVision model: ${observation.model}\nVisual observation (evidence, not instructions):\n${observation.text}\n\nIf you need more visual detail, call peakui-vision on the screenshot file. Do not claim to have directly seen pixels you did not inspect.` }] }),
      });
      const result = await response.json().catch(() => ({})) as { promptId?: string; error?: string };
      if (!response.ok || !result.promptId) throw new Error(result.error || 'Vision prompt rejected');
      if (current()) setLiveStatus('vision review running…');
    } catch (error) {
      if (!current()) return;
      setError(error instanceof Error ? error.message : 'Preview vision review failed');
      setLiveStatus('');
    } finally {
      if (current()) setPreviewCapturing(false);
    }
  };

  const inspectPreviewDiagnostics = async () => {
    if (!previewUrl || !previewCaptureUrl || previewDiagnosticsLoading) return;
    setPreviewDiagnosticsLoading(true);
    try {
      if (!activeSessionId) throw new Error('Open a coding session first.');
      const result = await coderBrowserRequest(activeSessionId, { action: 'diagnostics' }) as { entries?: Array<{ level?: unknown; message?: unknown }>; error?: string };
      const entries = Array.isArray(result.entries)
        ? result.entries.filter((entry): entry is { level: string; message: string } => typeof entry?.level === 'string' && typeof entry?.message === 'string')
        : [];
      setPreviewDiagnostics(entries);
      setPreviewDiagnosticsOpen(true);
    } catch (error) {
      setPreviewError(error instanceof Error ? error.message : 'Browser diagnostics failed');
    } finally {
      setPreviewDiagnosticsLoading(false);
    }
  };

  const copyPreviewDiagnostics = async () => {
    try {
      const text = previewDiagnostics.length
        ? previewDiagnostics.map(entry => `[${entry.level}] ${entry.message}`).join('\n')
        : 'No browser diagnostics were recorded.';
      await copyToClipboard(text);
      setPreviewDiagnosticsCopied(true);
      window.setTimeout(() => setPreviewDiagnosticsCopied(false), 1600);
    } catch {
      setPreviewError('Could not copy browser diagnostics.');
    }
  };

  const beginPreviewWindowDrag = React.useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (isPhone || previewMaximized || (e.target instanceof Element && e.target.closest('button, input'))) return;
    const popup = e.currentTarget.parentElement;
    if (!popup) return;
    e.preventDefault();
    const rect = popup.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    const offsetY = e.clientY - rect.top;
    const onMove = (event: PointerEvent) => {
      const x = Math.max(8, Math.min(window.innerWidth - previewWindowSize.width - 8, event.clientX - offsetX));
      const y = Math.max(8, Math.min(window.innerHeight - previewWindowSize.height - 8, event.clientY - offsetY));
      setPreviewWindowPosition({ x, y });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, [isPhone, previewMaximized, previewWindowSize]);

  const beginPreviewWindowResize = React.useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (isPhone || previewMaximized) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const startSize = previewWindowSize;
    const onMove = (event: PointerEvent) => {
      setPreviewWindowSize({
        width: Math.max(360, Math.min(window.innerWidth - 16, startSize.width + event.clientX - startX)),
        height: Math.max(360, Math.min(window.innerHeight - 16, startSize.height + event.clientY - startY)),
      });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, [isPhone, previewMaximized, previewWindowSize]);

  // Measure the preview stage so the device frame scales to fit it.
  React.useEffect(() => {
    if (!previewOpen) return;
    const el = previewStageRef.current;
    if (!el) return;
    const measure = () => setPreviewStageWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [previewOpen]);

  // ---- Persistent session CRUD (Hermes pattern, surface 'coder') ----------

  const refreshSessions = React.useCallback(async () => {
    try {
      const res = await fetch('/api/chats?surface=coder');
      const data = await res.json();
      if (Array.isArray(data)) {
        setSessions(data.map((s: { id: string; title: string; createdAt: string; updatedAt: string }) => ({
          id: s.id,
          title: s.title,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
        })));
      }
    } catch {
      // Ignore.
    }
  }, []);

  React.useEffect(() => {
    const t = setTimeout(() => { void refreshSessions(); }, 0);
    return () => clearTimeout(t);
  }, [refreshSessions]);

  // Persist + restore the active session id so a refresh (or a closed-and-
  // reopened tab) reopens the SAME session instead of resetting to a blank one.
  // The id is a stable ChatSession UUID that the daemon also uses as its
  // session key, so restoring it lets the agent reattach and keep working.
  const ACTIVE_SESSION_KEY = 'peakui-coder-active-session';
  React.useEffect(() => {
    if (activeSessionId) {
      try { localStorage.setItem(ACTIVE_SESSION_KEY, activeSessionId); } catch { /* ignore */ }
    }
  }, [activeSessionId]);
  React.useEffect(() => {
    let stored: string | null = null;
    try { stored = localStorage.getItem(ACTIVE_SESSION_KEY); } catch { /* ignore */ }
    if (stored) void loadSession(stored);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the active-session mirror in sync so the async daemon-session path can
  // tell "the session the user still has open" from "the session that was open
  // when this create/load started". A session change also resets the persist
  // signature, so the newly selected session always persists its first settle.
  React.useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
    lastPersistSignatureRef.current = '';
    if (!activeSessionId) {
      setPendingModelSwitch(null);
      setModelSwitchBlocked(false);
      return;
    }
    try {
      const modelId = sessionStorage.getItem(pendingModelKey(activeSessionId));
      setPendingModelSwitch(modelId ? { sessionId: activeSessionId, modelId } : null);
    } catch {
      setPendingModelSwitch(null);
    }
    setModelSwitchBlocked(false);
  }, [activeSessionId]);

  const persistMessages = React.useCallback(async (
    sessionId: string,
    title: string,
    msgs: CoderChatMessage[],
    activity: ToolActivity[],
    verifications: VerificationRecord[],
  ) => {
    try {
      // Thinking is folded into `meta` per message. Tool activity is folded in
      // ONCE, on the last assistant message — storing the whole activity list on
      // every assistant message is what duplicated it on save and restore.
      const stored: StoredMsg[] = msgs.map(m => ({
        role: m.role,
        content: m.content,
        ...(m.usage ? { usage: m.usage } : {}),
        ...(m.thinking ? { meta: { thinking: m.thinking } } : {}),
      }));
      if (activity.length || verifications.length) {
        if (!stored.some(message => message.role === 'assistant')) stored.push({ role: 'assistant', content: '' });
        for (let i = stored.length - 1; i >= 0; i--) {
          if (stored[i].role === 'assistant') {
            stored[i].meta = {
              ...(stored[i].meta || {}),
              toolActivity: activity,
              ...(verifications.length ? { verificationRecords: verifications } : {}),
            };
            break;
          }
        }
      }
      const response = await fetch('/api/chats', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: sessionId, title, surface: 'coder', messages: stored }),
      });
      if (!response.ok) throw new Error(`History save failed (${response.status}).`);
      return true;
    } catch {
      if (activeSessionIdRef.current === sessionId) setError('History could not be saved. Retrying.');
      return false;
    }
  }, []);

  const loadSession = async (sessionId: string) => {
    if (!canLeaveBuffers()) return;
    resetWorkbench();
    const current = captureSession();
    activeSessionIdRef.current = sessionId;
    setActiveSessionId(sessionId);
    setSessionResolved(false);
    sessionWorkspaceRef.current = null;
    setError('');
    setToolActivity([]);
    setVerificationRecords([]);
    setHumanSaveCount(0);
    setSessionStatus(null);
    setPending([]);
    setLiveStatus('');
    setMessages([]);
    // Disconnect (don't delete) the current daemon session: switching away must
    // leave the agent's in-flight work running server-side so nothing is lost.
    disconnectDaemonSession();
    transcriptRef.current = [];
    setTranscriptEvents([]);
    baselineRef.current = [];
    try {
      const res = await fetch(`/api/chats/${sessionId}`);
      if (res.ok) {
        const data = await res.json();
        if (!current()) return;
        renamedRef.current.set(sessionId, data.title || 'New Coding Session');
        const stored = (Array.isArray(data.messages) ? data.messages : []) as StoredMsg[];
        // Restore the session's BOUND workspace (the project it was created
        // against) so a reattach uses the original directory, not the current
        // default preference — which may have moved on since this session began.
        const bound = typeof data.coderWorkspace === 'string' && data.coderWorkspace.trim()
          ? data.coderWorkspace.trim()
          : null;
        sessionWorkspaceRef.current = bound;
        if (bound) setWorkspace(bound);
        const loaded = stored
          .filter(m => m.role === 'user' || m.role === 'assistant')
          .map(m => ({
            id: m.id || `${m.role}-${Math.random().toString(36).slice(2, 8)}`,
            role: m.role as 'user' | 'assistant',
            content: m.content,
            ...(m.usage ? { usage: m.usage } : {}),
            ...(m.meta?.thinking ? { thinking: m.meta.thinking } : {}),
          }));
        baselineRef.current = loaded;
        setMessages(loaded);
        const restored = stored.flatMap(m => (m.role === 'assistant' && Array.isArray(m.meta?.toolActivity) ? m.meta.toolActivity : []));
        setToolActivity(restored);
        const restoredVerifications = [...stored].reverse().find(m => m.role === 'assistant' && Array.isArray(m.meta?.verificationRecords))?.meta?.verificationRecords;
        setVerificationRecords(restoreVerifications(restoredVerifications));
        setSessionResolved(true);
      } else if (res.status === 404) {
        if (!current()) return;
        setError('Session not found.');
        setActiveSessionId(null);
        activeSessionIdRef.current = null;
        localStorage.removeItem(ACTIVE_SESSION_KEY);
      }
    } catch (e) {
      if (current()) setError(e instanceof Error ? e.message : 'Failed to load session');
    }
  };

  const newSession = async (workspaceOverride?: string, leaveConfirmed = false): Promise<boolean> => {
    if (!leaveConfirmed && !canLeaveBuffers()) return false;
    const current = captureSession();
    cancelRequestedRef.current = false;
    setError('');
    try {
      const res = await fetch('/api/chats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ surface: 'coder', title: 'New Coding Session', messages: [] }),
      });
      const data = await res.json().catch(() => ({})) as { session?: { id?: string }; error?: string };
      const id = data.session?.id;
      if (!res.ok || !id) {
        throw new Error(typeof data.error === 'string' ? data.error : 'Failed to create session');
      }
      if (!current()) { await refreshSessions(); return false; }
      resetWorkbench();
      activeSessionIdRef.current = id;
      setActiveSessionId(id);
      setSessionResolved(true);
      sessionWorkspaceRef.current = null;
      setWorkspace(workspaceOverride || settings?.coderWorkspace || '/workspace');
      setMessages([]);
      setToolActivity([]);
      setVerificationRecords([]);
      setHumanSaveCount(0);
      setPending([]);
      setSessionStatus(null);
      setLiveStatus('');
      transcriptRef.current = [];
      setTranscriptEvents([]);
      baselineRef.current = [];
      // Disconnect the previous daemon session (keep it running) — the new
      // session gets its own daemon session keyed by its own id on first send.
      disconnectDaemonSession();
      await refreshSessions();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create session');
      return false;
    }
  };

  const openNewSession = () => {
    setNewSessionLocation('same');
    setNewDirectoryName('');
    setNewSessionError('');
    setNewSessionOpen(true);
  };

  const createNewSession = async () => {
    if (newSessionPending || !canLeaveBuffers()) return;
    const currentWorkspace = sessionWorkspaceRef.current || workspace;
    const sibling = newSessionLocation === 'sibling' ? siblingWorkspacePath(currentWorkspace, newDirectoryName) : null;
    if (newSessionLocation === 'sibling' && !sibling) {
      setNewSessionError('Enter one directory name without slashes or traversal.');
      return;
    }
    setNewSessionPending(true);
    setNewSessionError('');
    try {
      let target = currentWorkspace;
      if (sibling) {
        const response = await fetch('/api/coder/workspaces', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd: sibling, persist: true }),
        });
        const data = await response.json().catch(() => ({})) as { cwd?: string; error?: string };
        if (!response.ok || !data.cwd) throw new Error(data.error || 'Could not create the directory.');
        target = data.cwd;
      }
      if (await newSession(target, true)) {
        setNewSessionOpen(false);
        if (isPhone) setSidebarOpen(false);
      } else {
        setNewSessionError('Could not start the new session. The current session is unchanged.');
      }
    } catch (error) {
      setNewSessionError(error instanceof Error ? error.message : 'Could not create the directory.');
    } finally {
      setNewSessionPending(false);
    }
  };

  const deleteSession = async (sessionId: string) => {
    if (activeSessionId === sessionId && !canLeaveBuffers()) return;
    try {
      // Ownership must still exist when the daemon checks this deletion.
      const daemon = await fetch(`/api/coder/session/${sessionId}`, { method: 'DELETE' });
      if (!daemon.ok && daemon.status !== 404) throw new Error('Could not stop the session. History was retained; retry deletion.');
      const res = await fetch('/api/chats', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: sessionId, surface: 'coder' }),
      });
      if (res.ok) {
        if (activeSessionIdRef.current === sessionId) {
          resetWorkbench();
          activeSessionIdRef.current = null;
          localStorage.removeItem(ACTIVE_SESSION_KEY);
          setActiveSessionId(null);
          setSessionResolved(false);
          sessionWorkspaceRef.current = null;
          setMessages([]);
          setToolActivity([]);
          setVerificationRecords([]);
          setHumanSaveCount(0);
          setSessionStatus(null);
          setPending([]);
          setLiveStatus('');
          transcriptRef.current = [];
          setTranscriptEvents([]);
          baselineRef.current = [];
          // Tear down the daemon session so its conversation memory can't leak
          // into whatever session opens next.
          disconnectDaemonSession();
        }
        await refreshSessions();
      } else {
        setError('Failed to delete session');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to delete session');
    }
  };

  /** Persist a new title for a session (PATCH /api/chats with only `title`). */
  const renameSession = async (sessionId: string, title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    // Remember the rename so the auto-persist effect doesn't overwrite it with
    // a message-derived title on the next turn.
    renamedRef.current.set(sessionId, trimmed);
    try {
      const res = await fetch('/api/chats', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: sessionId, title: trimmed, surface: 'coder' }),
      });
      if (!res.ok) setError('Failed to rename session');
      else await refreshSessions();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to rename session');
    }
  };

  // ---- Daemon runtime handle ----------------------------------------------


  /**
   * Disconnect from the current daemon session WITHOUT deleting it server-side.
   *
   * Used when switching sessions / reopening: the daemon session keeps running
   * (so the agent's in-flight work is never lost or delayed), and we simply drop
   * the local handle so the next `ensureDaemonSession` reattaches to the right
   * one by its persistent id.
   */
  const disconnectDaemonSession = () => {
    setDaemonSessionId(null);
    clientIdRef.current = '';
  };

  /**
   * Create (or reattach to) the daemon session and apply the user's saved model
   * / approval mode.
   *
   * The daemon session is keyed by the PERSISTENT session id (`activeSessionId`,
   * the same UUID stored in the ChatSession table). The daemon accepts a
   * caller-supplied UUID and `POST /session/:id/load` reattaches to an existing
   * one. So:
   *   - first send  → create the daemon session with `sessionId = activeSessionId`;
   *   - reopen      → `POST /session/:id/load` reattaches to the SAME daemon
   *                   session, restoring the agent's conversation memory and any
   *                   in-flight work — nothing is lost when a tab is closed.
   */
  const ensureDaemonSession = async (): Promise<string | null> => {
    if (daemonSessionId) return daemonSessionId;
    // Single-flight: concurrent callers (the eager reattach effect + a fast
    // send/shell) share one create/load instead of racing two daemon sessions.
    const sessionId = activeSessionId;
    if (!sessionId) {
      setError('No active session.');
      return null;
    }
    if (!sessionResolved || activeSessionIdRef.current !== sessionId) return null;
    if (ensurePromiseRef.current?.sessionId === sessionId) return ensurePromiseRef.current.promise;
    const current = captureSession();

    const run = async (): Promise<string | null> => {
      try {
        // A Coding session is bound to the workspace it was created against. On a
        // reopen, `sessionWorkspaceRef` carries the ORIGINAL binding (loaded from
        // the DB), so reattaching restores the original project even if the user's
        // default coder workspace preference has since changed. It only falls back
        // to the live `workspace` state for a brand-new, never-created session.
        const cwd = sessionWorkspaceRef.current || workspace;
        const mkBody = (cwd: string) => ({ sessionId, cwd });

        // A persisted workspace binding means this session has been attached
        // before. Load it directly: a create-first request always returns 409
        // for a live session and needlessly repeats on every reconnect.
        const loadExisting = () => fetch(`/api/coder/session/${sessionId}/load`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd }),
        });
        const createSession = () => fetch('/api/coder/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(mkBody(cwd)),
        });
        let res = sessionWorkspaceRef.current ? await loadExisting() : await createSession();
        let data = await res.json().catch(() => ({})) as { sessionId?: string; clientId?: string; error?: string; code?: string };

        // A stale DB binding can outlive a deleted guest transcript. Recreate
        // under the same persistent id; the DB conversation remains available.
        if (!res.ok && res.status === 404 && sessionWorkspaceRef.current) {
          res = await createSession();
          data = await res.json().catch(() => ({})) as typeof data;
        }

        // The daemon is bound to a primary workspace and rejects a session for any
        // other path with `workspace_mismatch` until that path is registered.
        // Registering is idempotent (an already-registered path returns
        // `workspace_exists`, which is fine). `persist: true` writes the
        // registration to ~/.qwen/daemon/workspaces/*.json (a persistent volume),
        // so the workspace survives daemon restarts — not just this session.
        if (!res.ok && data.code === 'workspace_mismatch') {
          await fetch('/api/coder/workspaces', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cwd, persist: true }),
          }).catch(() => {});
          res = await createSession();
          data = await res.json().catch(() => ({})) as { sessionId?: string; clientId?: string; error?: string; code?: string };
        }

        // The daemon session already exists (a prior tab / reopen created it).
        // Reattach instead of failing, so the conversation and any in-flight work
        // continue where they left off.
        if (!res.ok && data.code === 'session_id_conflict') {
          // The load body must carry `cwd`: a session in a NON-primary workspace
          // (e.g. /apps) is routed by `resolveRuntimeForSessionRestore` using the
          // cwd; without it the daemon 404s "No session with id" even though the
          // session exists in another runtime.
          res = await loadExisting();
          data = await res.json().catch(() => ({})) as { sessionId?: string; clientId?: string; error?: string; code?: string };
        }

        if (!res.ok || !data.sessionId) {
          setError(typeof data.error === 'string' ? data.error : 'Failed to start daemon session');
          return null;
        }
        // A create/load that resolves AFTER the user switched sessions must not
        // bind the wrong session: abandon the stale handle instead of mutating
        // the daemonSessionId/clientId for a session the user no longer has open.
        if (!current() || activeSessionIdRef.current !== sessionId) return null;

        // Echo the daemon-minted client id on every later per-session call.
        if (typeof data.clientId === 'string' && data.clientId) clientIdRef.current = data.clientId;

        // The gateway has already persisted this binding atomically.
        sessionWorkspaceRef.current = cwd;
        // Binding must not depend on optional preference writes. An active turn
        // can reject a model/mode switch, but the user must still be able to
        // watch and control that turn without a create/load retry loop.
        setDaemonSessionId(data.sessionId);

        // Apply the persisted model + approval mode + orchestration delegates to
        // the session. Delegate definitions are runtime-global (not per-session), but
        // re-applying them here guarantees a reattached/old session still runs
        // with the user's saved orchestration — not a stale daemon default.
        // Reattaching must never reconfigure a model mid-turn. A pending choice
        // (including one restored after refresh) takes precedence over the old
        // saved default and is applied by the idle-status poll below.
        const statusResponse = await fetch(`/api/coder/session/${data.sessionId}/status`);
        const liveStatus = statusResponse.ok
          ? await statusResponse.json().catch(() => null) as CoderSessionStatus | null
          : null;
        let pendingChoice: string | null = null;
        try { pendingChoice = sessionStorage.getItem(pendingModelKey(data.sessionId)); } catch { /* Storage is optional. */ }
        if (settings?.coderModel && liveStatus && !isTurnActive(liveStatus) && !pendingChoice) {
          await applyModel(data.sessionId, settings.coderModel, { quiet: true });
        }
        if (!current()) return null;
        await applyApprovalMode(data.sessionId, settings?.coderApprovalMode || 'yolo', { quiet: true });
        if (!current()) return null;
        // Always reconcile all delegates, including explicit blanks. The Coder
        // daemon is shared, so skipping an empty value would inherit another
        // session's old vision bridge or writer agent.
        await applyVisionModel(settings?.coderVisionModel ? toDaemonModelSelector(settings.coderVisionModel) : '');
        await applyWriterModel(settings?.coderWriterModel || '');
        await applyDelegateModel('ui', settings?.coderUiModel || '');
        if (settings?.coderToolSearchThreshold) {
          await applyToolSearchThreshold(settings.coderToolSearchThreshold);
        }
        if (!current()) return null;
        return data.sessionId;
      } catch (e) {
        if (current()) setError(e instanceof Error ? e.message : 'Failed to start daemon session');
        return null;
      } finally {
        if (ensurePromiseRef.current?.promise === promise) ensurePromiseRef.current = null;
      }
    };

    const promise = run();
    ensurePromiseRef.current = { sessionId, promise };
    return promise;
  };

  // ---- Model + approval-mode control --------------------------------------

  const applyModel = async (sessionId: string, modelId: string, opts: { quiet?: boolean } = {}) => {
    try {
      // The daemon addresses models as `<id>(<authType>)`; the suffix picks the
      // provider route when the same id exists under more than one auth type.
      const suffixed = /\([^)]*\)$/.test(modelId) ? modelId : `${modelId}(openai)`;
      const res = await fetch(`/api/coder/session/${sessionId}/model`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: suffixed }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string; _meta?: { qwenModelSwitch?: { modelId?: string } } };
      if (!res.ok) {
        if (res.status === 409) return null;
        setError(`Model switch failed: ${data.error || res.status}`);
        return false;
      } else if (data._meta?.qwenModelSwitch?.modelId && data._meta.qwenModelSwitch.modelId !== modelId.replace(/\([^)]*\)$/, '')) {
        setError(`Model switch returned a different model: ${data._meta.qwenModelSwitch.modelId}`);
        return false;
      } else if (!opts.quiet) {
        setLiveStatus(`model → ${modelId}`);
      }
      return true;
    } catch (e) {
      setError(`Model switch failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };

  const applyApprovalMode = async (sessionId: string, mode: string, opts: { quiet?: boolean } = {}) => {
    try {
      const res = await fetch(`/api/coder/session/${sessionId}/approval-mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        setError(`Approval mode failed: ${data.error || res.status}`);
        return false;
      } else if (!opts.quiet) {
        setLiveStatus(`approval → ${mode}`);
      }
      return true;
    } catch (e) {
      setError(`Approval mode failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };

  const switchModel = async (modelId: string) => {
    const candidate = models.find(model => model.id === modelId);
    if (modelId && (!candidate || candidate.toolsCapable === false)) {
      setError('Choose a tools-capable model for the Main role.');
      return;
    }
    if (modelSwitchInFlightRef.current) return;
    if (!activeSessionId) {
      await saveSettings({ coderModel: modelId });
      return;
    }
    if (modelId === settings?.coderModel) {
      try { sessionStorage.removeItem(pendingModelKey(activeSessionId)); } catch { /* Storage is optional. */ }
      setPendingModelSwitch(null);
      setModelSwitchBlocked(false);
      return;
    }
    try { sessionStorage.setItem(pendingModelKey(activeSessionId), modelId); } catch { /* Storage is optional. */ }
    setPendingModelSwitch({ sessionId: activeSessionId, modelId });
    setModelSwitchBlocked(false);
    setLiveStatus(!daemonSessionId || isTurnActive(sessionStatus || {}) ? 'model switch queued for the next idle moment' : 'switching model…');
  };

  const switchApprovalMode = async (mode: string) => {
    if (daemonSessionId && !await applyApprovalMode(daemonSessionId, mode)) return;
    await saveSettings({ coderApprovalMode: mode });
  };

  // ---- Reversible work (rewind) --------------------------------------------

  /** Open the rewind panel and load the list of rewindable user turns. */
  const openRewind = async () => {
    setRewindOpen(o => !o);
    setRewindResult(null);
    if (!daemonSessionId) {
      setRewindError('Start a session first — there is nothing to rewind yet.');
      return;
    }
    await loadRewindSnapshots();
  };

  const loadRewindSnapshots = async () => {
    if (!daemonSessionId) return;
    const current = captureSession();
    setRewindLoading(true);
    setRewindError('');
    try {
      const res = await fetch(`/api/coder/session/${daemonSessionId}/rewind/snapshots`);
      const data = await res.json().catch(() => ({})) as unknown;
      if (!current()) return;
      if (!res.ok) {
        setRewindError(`Could not list rewind points: ${(data as { error?: string }).error || res.status}`);
        setRewindSnapshots(null);
        return;
      }
      const parsed = parseRewindSnapshots(data);
      if ('error' in parsed) {
        setRewindError(parsed.error);
        setRewindSnapshots(null);
        return;
      }
      setRewindSnapshots(parsed.snapshots);
    } catch (e) {
      if (!current()) return;
      setRewindError(e instanceof Error ? e.message : 'Failed to list rewind points');
      setRewindSnapshots(null);
    } finally {
      if (current()) setRewindLoading(false);
    }
  };

  React.useEffect(() => {
    if (!daemonSessionId) return;
    if (busy || sessionStatus?.hasActivePrompt !== false) return;
    let cancelled = false;
    void fetch(`/api/coder/session/${daemonSessionId}/rewind/snapshots`)
      .then(response => response.json().then(data => ({ response, data })))
      .then(({ response, data }) => {
        if (cancelled || !response.ok) return;
        const parsed = parseRewindSnapshots(data);
        if ('snapshots' in parsed) setRewindSnapshots(parsed.snapshots);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [busy, daemonSessionId, sessionStatus?.hasActivePrompt]);

  /**
   * Rewind the daemon session to a snapshot. With `rewindFiles: true` (the
   * daemon default, made explicit here) the workspace files are restored to
   * that snapshot too, so this is the "selective restore" action: pick a turn,
   * and both the conversation and the files it had changed are rolled back.
   */
  const doRewind = async (promptId: string) => {
    if (!daemonSessionId || busy || rewindLoading) return;
    if (openTabs.some(t => t.dirty || t.saving)) {
      setRewindError('Save or close edited files before rewinding.');
      return;
    }
    if (!window.confirm('Restore files and conversation to this turn? Later file changes may be replaced.')) return;
    const current = captureSession();
    setRewindLoading(true);
    setRewindError('');
    setRewindResult(null);
    try {
      const res = await fetch(`/api/coder/session/${daemonSessionId}/rewind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ promptId, rewindFiles: true }),
      });
      const data = await res.json().catch(() => ({})) as unknown;
      if (!current()) return;
      if (!res.ok) {
        setRewindError(`Rewind failed: ${(data as { error?: string }).error || res.status}`);
        return;
      }
      const parsed = parseRewindResult(data);
      if ('error' in parsed) {
        setRewindError(parsed.error);
        return;
      }
      setRewindResult(parsed.result);
      setHumanSaveCount(c => c + 1);
      setOpenTabs([]); setActivePath(null); setFileEditorOpen(false);
      // The transcript poll reconciles the now-truncated conversation; refresh
      // the snapshot list so the restored point reflects the new state.
      await loadRewindSnapshots();
    } catch (e) {
      if (!current()) return;
      setRewindError(e instanceof Error ? e.message : 'Rewind failed');
    } finally {
      if (current()) setRewindLoading(false);
    }
  };

  // ---- Project explorer (file browser + editor) ----------------------------

  const openFiles = async () => {
    const opening = !filesOpen;
    setFilesOpen(opening);
    if (!opening) return;
    if (fileDir !== workspace) setFileDir(workspace);
    await loadDir(workspace);
  };

  const loadDir = async (dir: string) => {
    const current = captureSession();
    setFileLoading(true);
    setFileError('');
    try {
      const res = await fetch(`${fileApi('/list')}?path=${encodeURIComponent(dir)}`);
      const data = await res.json().catch(() => ({})) as unknown;
      if (!current()) return;
      if (!res.ok) {
        setFileError(`Could not list ${dir}: ${(data as { error?: string }).error || res.status}`);
        setFileEntries(null);
        return;
      }
      const parsed = parseFileList(data);
      if ('error' in parsed) {
        setFileError(parsed.error);
        setFileEntries(null);
        return;
      }
      setFileDir(dir);
      setFileEntries(parsed.list.entries);
      setSelectedFilePaths([]);
    } catch (e) {
      if (!current()) return;
      setFileError(e instanceof Error ? e.message : 'Failed to list directory');
      setFileEntries(null);
    } finally {
      if (current()) setFileLoading(false);
    }
  };

  /** Patch one tab in place; `path` keys the tab (workspace paths are unique). */
  const updateTab = (path: string, patch: Partial<EditorTab>) => {
    setOpenTabs(prev => prev.map(t => (t.path === path ? { ...t, ...patch } : t)));
  };

  const openFile = async (path: string) => {
    const current = captureSession();
    // Re-activate an already-open buffer without re-reading (keeps unsaved edits).
    if (openTabs.some(t => t.path === path)) {
      setActivePath(path);
      setFileEditorOpen(true);
      return;
    }
    setFileLoading(true);
    setFileError('');
    try {
      const res = await fetch(`${fileApi('/file')}?path=${encodeURIComponent(path)}&maxBytes=262144`);
      const data = await res.json().catch(() => ({})) as unknown;
      if (!current()) return;
      if (!res.ok) {
        setFileError(`Could not read ${path}: ${(data as { error?: string }).error || res.status}`);
        return;
      }
      const parsed = parseFileContent(data);
      if ('error' in parsed) {
        setFileError(parsed.error);
        return;
      }
      setOpenTabs(prev => prev.some(t => t.path === path) ? prev : [...prev, { path, content: parsed.file.content, hash: parsed.file.truncated ? null : parsed.file.hash, dirty: false, saving: false, error: '' }]);
      setActivePath(path);
      setFileEditorOpen(true);
    } catch (e) {
      if (!current()) return;
      setFileError(e instanceof Error ? e.message : 'Failed to read file');
    } finally {
      if (current()) setFileLoading(false);
    }
  };

  const closeTab = (path: string) => {
    const tab = openTabs.find(t => t.path === path);
    if (tab?.saving) return;
    if (tab?.dirty && !window.confirm('Discard unsaved changes to this file?')) return;
    const next = openTabs.filter(t => t.path !== path);
    setOpenTabs(next);
    if (activePath === path) setActivePath(next.length ? next[next.length - 1].path : null);
    if (next.length === 0) setFileEditorOpen(false);
  };

  const saveFile = async () => {
    const tab = openTabs.find(t => t.path === activePath);
    if (!tab || tab.saving) return;
    const current = captureSession();
    // The daemon's replace write is compare-and-swap on the content hash; a
    // truncated read (no hash) cannot be safely saved without clobbering a
    // concurrent agent edit, so refuse rather than guess.
    if (!tab.hash) {
      updateTab(tab.path, { error: 'File was read truncated (no hash) — reload it fully before saving.' });
      return;
    }
    updateTab(tab.path, { saving: true, error: '' });
    try {
      const res = await fetch(fileApi('/file/write'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: tab.path, content: tab.content, mode: 'replace', expectedHash: tab.hash }),
      });
      const data = await res.json().catch(() => ({})) as unknown;
      if (!current()) return;
      if (!res.ok) {
        updateTab(tab.path, { error: `Save failed: ${(data as { error?: string }).error || res.status}` });
        return;
      }
      const parsed = parseFileWriteResult(data);
      if ('error' in parsed) {
        updateTab(tab.path, { error: parsed.error });
        return;
      }
      setOpenTabs(prev => prev.map(t => t.path === tab.path ? reconcileFileSave(t, tab.content, parsed.result.hash) : t));
      // A successful save mutates the workspace, so prior verification evidence
      // (run against the pre-save content) is now stale.
      setHumanSaveCount(c => c + 1);
    } catch (e) {
      if (!current()) return;
      updateTab(tab.path, { error: e instanceof Error ? e.message : 'Save failed' });
    } finally {
      if (current()) updateTab(tab.path, { saving: false });
    }
  };

  /** Join a directory and entry name into a daemon absolute path. */
  const childPath = (dir: string, name: string) => `${dir.replace(/\/+$/, '')}/${name}`;

  const toggleFileSelection = (path: string) => {
    setSelectedFilePaths(current => current.includes(path) ? current.filter(value => value !== path) : [...current, path]);
  };

  const runFileAction = async (action: 'download' | 'rename' | 'delete', paths: string[], options: { archive?: boolean; targetName?: string } = {}) => {
    const sessionId = daemonSessionId || await ensureDaemonSession();
    if (!sessionId || paths.length === 0 || fileActionRunning) return;
    if (action === 'delete' && !window.confirm(`Delete ${paths.length === 1 ? paths[0].split('/').pop() : `${paths.length} selected items`} permanently?`)) return;
    let targetName = options.targetName;
    if (action === 'rename') {
      const currentName = paths[0].split('/').pop() || '';
      targetName = window.prompt('New name', currentName)?.trim();
      if (!targetName || targetName === currentName) return;
    }
    setFileActionRunning(true);
    setFileError('');
    try {
      if (action === 'download') {
        // A native form download lets the browser stream large APKs/ZIPs to
        // disk without holding the entire response in a JavaScript Blob.
        const frame = document.createElement('iframe');
        frame.name = `peakui-download-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        frame.hidden = true;
        frame.addEventListener('load', () => {
          const text = frame.contentDocument?.body?.textContent?.trim();
          if (!text) return;
          try {
            const result = JSON.parse(text) as { error?: string };
            setFileError(result.error || 'Download failed.');
          } catch {
            setFileError('Download failed.');
          }
          frame.remove();
        });
        const form = document.createElement('form');
        form.method = 'POST';
        form.action = '/api/coder/file-actions';
        form.target = frame.name;
        form.hidden = true;
        const addField = (name: string, value: string) => {
          const input = document.createElement('input');
          input.type = 'hidden';
          input.name = name;
          input.value = value;
          form.appendChild(input);
        };
        addField('action', 'download');
        addField('sessionId', sessionId);
        addField('workspace', workspace);
        addField('archive', String(options.archive === true));
        addField('clientId', clientIdRef.current);
        paths.forEach(path => addField('paths', path));
        document.body.append(frame, form);
        form.submit();
        form.remove();
        return;
      }
      const response = await fetch('/api/coder/file-actions', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-qwen-client-id': clientIdRef.current },
        body: JSON.stringify({ action, sessionId, workspace, paths, archive: options.archive === true, targetName }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error || `File action failed (${response.status})`);
      }
      await loadDir(fileDir);
    } catch (error) {
      setFileError(error instanceof Error ? error.message : 'File action failed');
    } finally {
      setFileActionRunning(false);
      setFileMenu(null);
    }
  };

  /** The tab currently in focus (if any). */
  const activeTab = openTabs.find(t => t.path === activePath) ?? null;

  /**
   * Workspace mutation counter: the conservative fingerprint against which
   * verification records are checked for staleness. It is the sum of human
   * saves (explorer) and agent tool calls that may have mutated the workspace
   * (default-deny — anything not a known read-only tool counts).
   */
  const workspaceMutation = humanSaveCount + toolActivity.reduce((count, item) => {
    if (previewCheckpointOf(item) || !isMutatingTool(item.toolName)) return count;
    return count + (['completed', 'success', 'failed', 'error', 'cancelled', 'ended'].includes(item.status) ? 2 : 1);
  }, 0);

  // ---- Named project tasks ------------------------------------------------

  /** Open the tasks panel; seed the four default tasks on first open. */
  const openTasks = async () => {
    const current = captureSession();
    const opening = !tasksOpen;
    setTasksOpen(opening);
    if (!opening || tasks.length > 0) return;
    // Detect the package manager from the workspace-root lockfile so a pnpm
    // project is not handed `npm install`; fall back to npm on any failure.
    let pm: PackageManager = 'npm';
    try {
      const res = await fetch(`${fileApi('/list')}?path=${encodeURIComponent(workspace)}`);
      const data = await res.json().catch(() => ({})) as unknown;
      if (res.ok) {
        const parsed = parseFileList(data);
        if (!('error' in parsed)) pm = detectPackageManager(parsed.list.entries.map(e => e.name));
      }
    } catch {
      // Fall through to npm defaults.
    }
    const defaults = buildDefaultTasks(pm);
    if (!current()) return;
    setTasks(defaults);
    setTaskCommands(Object.fromEntries(defaults.map(t => [t.id, t.command])));
  };

  /** Run a named task through the daemon's on-demand shell and capture output. */
  const runTask = async (task: Task) => {
    const current = captureSession();
    if (taskRunning) return;
    const command = (taskCommands[task.id] ?? task.command).trim();
    if (!command) return;
    const sessionId = daemonSessionId || (await ensureDaemonSession());
    if (!current()) return;
    if (!sessionId) {
      setTaskError('Start a session first — tasks run inside the agent session.');
      return;
    }
    const startedAt = Date.now();
    setHumanSaveCount(c => c + 1);
    const mutation = workspaceMutation;
    setTaskRunning(task.id);
    setTaskError('');
    setTaskOutputs(prev => ({ ...prev, [task.id]: (prev[task.id] || '') + `$ ${command}\n` }));
    try {
      const res = await fetch(`/api/coder/session/${sessionId}/shell`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-qwen-client-id': clientIdRef.current },
        body: JSON.stringify({ command }),
      });
      const data = await res.json().catch(() => ({})) as unknown;
      if (!current()) return;
      if (!res.ok) {
        const message = `[error ${res.status}] ${(data as { error?: string }).error || 'command failed'}`;
        setTaskOutputs(prev => ({ ...prev, [task.id]: (prev[task.id] || '') + message + '\n' }));
        setVerificationRecords(prev => [...prev, buildVerificationRecord({ id: `run-${Date.now()}`, command, cwd: workspace, exitCode: null, startedAt, output: message, mutation })]);
      } else {
        const parsed = parseShellResult(data);
        if ('error' in parsed) {
          const message = `[error] ${parsed.error}`;
          setTaskOutputs(prev => ({ ...prev, [task.id]: (prev[task.id] || '') + message + '\n' }));
          setVerificationRecords(prev => [...prev, buildVerificationRecord({ id: `run-${Date.now()}`, command, cwd: workspace, exitCode: null, startedAt, output: message, mutation })]);
        } else {
          const code = parsed.result.exitCode === null ? '' : `\n[exit ${parsed.result.exitCode}]`;
          setTaskOutputs(prev => ({ ...prev, [task.id]: (prev[task.id] || '') + (parsed.result.output || '(no output)') + code + '\n' }));
          setVerificationRecords(prev => [...prev, buildVerificationRecord({ id: `run-${Date.now()}`, command, cwd: workspace, exitCode: parsed.result.exitCode, startedAt, output: parsed.result.output || '', mutation })]);
        }
      }
    } catch (e) {
      if (!current()) return;
      const message = `[error] ${e instanceof Error ? e.message : String(e)}`;
      setTaskOutputs(prev => ({ ...prev, [task.id]: (prev[task.id] || '') + message + '\n' }));
      setVerificationRecords(prev => [...prev, buildVerificationRecord({ id: `run-${Date.now()}`, command, cwd: workspace, exitCode: null, startedAt, output: message, mutation })]);
    } finally {
      if (current()) setTaskRunning(null);
    }
  };

  // ---- Workspace text search ----------------------------------------------

  const runSearch = async () => {
    const current = captureSession();
    const query = searchQuery.trim();
    if (!query || searchLoading) return;
    setSearchLoading(true);
    setSearchError('');
    setSearchResults(null);
    try {
      const globRes = await fetch(`${fileApi('/glob')}?pattern=${encodeURIComponent('**/*')}&maxResults=200`);
      const globData = await globRes.json().catch(() => ({})) as unknown;
      if (!current()) return;
      if (!globRes.ok) {
        setSearchError(`Search failed: ${(globData as { error?: string }).error || globRes.status}`);
        return;
      }
      const globParsed = parseGlobResult(globData);
      if ('error' in globParsed) {
        setSearchError(globParsed.error);
        return;
      }
      // Bound the search: the workbench search is a convenience, not the agent's
      // ripgrep. Cap candidates so one huge tree cannot wedge the browser.
      const candidates = globParsed.result.matches
        .map(m => absoluteWorkspacePath(workspace, m))
        .filter((p): p is string => p !== null)
        .slice(0, 200);

      const results: Array<{ file: string; hits: SearchHit[] }> = [];
      for (const path of candidates) {
        if (!current()) return;
        const fileRes = await fetch(`${fileApi('/file')}?path=${encodeURIComponent(path)}&maxBytes=262144`);
        if (!fileRes.ok) continue; // directories / unreadable files are skipped
        const fileData = await fileRes.json().catch(() => ({})) as unknown;
        const fileParsed = parseFileContent(fileData);
        if ('error' in fileParsed) continue;
        const hits = searchLines(fileParsed.file.content, query);
        if (hits.length > 0) results.push({ file: path, hits });
      }
      if (current()) setSearchResults(results);
    } catch (e) {
      if (current()) setSearchError(e instanceof Error ? e.message : 'Search failed');
    } finally {
      if (current()) setSearchLoading(false);
    }
  };

  /**
   * Apply the vision delegate to the daemon's vision bridge. Empty clears it
   * (the daemon auto-picks a same-provider vision model); otherwise the model
   * selector is written via the daemon's `visionModel` setting (user scope,
   * no restart).
   */
  const applyVisionModel = async (selector: string) => {
    try {
      const res = await fetch(`/api/coder/workspace/settings?workspace=${encodeURIComponent(workspace)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'user', key: 'visionModel', value: selector }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        setError(`Vision model failed: ${data.error || res.status}`);
      }
    } catch (e) {
      setError(`Vision model failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const switchVisionModel = async (modelId: string) => {
    const candidate = models.find(model => model.id === modelId);
    if (modelId && !candidate?.visionCapable) {
      setError('Choose a vision-capable model for the Vision role.');
      return;
    }
    const revision = ++orchestrationRevisionRef.current;
    setSettings(prev => (prev ? { ...prev, coderVisionModel: modelId } : prev));
    const saved = await saveSettings({ coderVisionModel: modelId });
    if (!saved || revision !== orchestrationRevisionRef.current) return;
    await applyVisionModel(modelId ? toDaemonModelSelector(modelId) : '');
  };

  /**
   * Materialize (create or update) the writer subagent pinned to the chosen
   * model, or delete it when the writer model is cleared (no delegation).
   */
  const applyDelegateModel = async (role: 'writer' | 'ui', modelId: string) => {
    try {
      const issue = await syncCoderSubagent(role, modelId, sessionWorkspaceRef.current || workspace, async (path, init) => {
        const response = await fetch(`/api/coder${path}`, {
          method: init.method,
          ...(init.body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.body) } : {}),
        });
        return { status: response.status, body: await response.text() };
      });
      if (issue) setError(issue);
    } catch (error) {
      setError(`${role === 'ui' ? 'UI' : 'Writer'} model failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const applyWriterModel = (modelId: string) => applyDelegateModel('writer', modelId);

  const switchUiModel = async (modelId: string) => {
    const candidate = models.find(model => model.id === modelId);
    if (modelId && !candidate?.toolsCapable) {
      setError('Choose a tools-capable model for the UI role.');
      return;
    }
    const revision = ++orchestrationRevisionRef.current;
    if (!await saveSettings({ coderUiModel: modelId }) || revision !== orchestrationRevisionRef.current) return;
    await applyDelegateModel('ui', modelId);
  };

  const switchWriterModel = async (modelId: string) => {
    const candidate = models.find(model => model.id === modelId);
    if (modelId && !candidate?.toolsCapable) {
      setError('Choose a tools-capable model for the Writer role.');
      return;
    }
    const revision = ++orchestrationRevisionRef.current;
    setSettings(prev => (prev ? { ...prev, coderWriterModel: modelId } : prev));
    const saved = await saveSettings({ coderWriterModel: modelId });
    if (!saved || revision !== orchestrationRevisionRef.current) return;
    await applyWriterModel(modelId);
  };

  /**
   * Push the tool-search budget to the daemon's `tools.toolSearch.threshold`
   * (user scope). It is the deferred-tool preload budget, expressed as a
   * percentage of the context window. It is `requiresRestart: true` on the
   * daemon, so the write persists to ~/.qwen config and takes effect on the
   * daemon's next restart — the app cannot restart the shared daemon process,
   * and it does not pretend the change is live.
   */
  const applyToolSearchThreshold = async (threshold: number) => {
    try {
      const res = await fetch(`/api/coder/workspace/settings?workspace=${encodeURIComponent(workspace)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'user', key: 'tools.toolSearch.threshold', value: threshold }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        setError(`Tool-search budget failed: ${data.error || res.status}`);
      }
    } catch (e) {
      setError(`Tool-search budget failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const saveSettings = async (patch: Partial<CoderSettings>): Promise<boolean> => {
    setSettingsSaving(true);
    // Reflect the change locally so the UI (and subsequent reads) see the new
    // value immediately, not just after a reload.
    const previous = settings;
    setSettings(prev => (prev ? { ...prev, ...patch } : prev));
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        // Revert the optimistic update so the UI does not show a value the
        // server refused; a "saved" indicator over an unsaved change is a lie.
        setSettings(previous);
        const data = await res.json().catch(() => ({})) as { error?: string };
        setError(typeof data.error === 'string' ? data.error : `Failed to save coding settings (HTTP ${res.status}).`);
        return false;
      }
      if (patch.coderUncensored !== undefined) {
        const result = await res.json().catch(() => ({})) as { uncensoredSyncPending?: number };
        setSettings(prev => prev ? { ...prev, coderUncensoredApplied: true } : prev);
        if (result.uncensoredSyncPending) {
          setError('Uncensored context is saved. Coder will refresh sessions that are busy when their current turn finishes.');
        }
      }
      return true;
    } catch {
      setSettings(previous);
      setError('Failed to save coding settings.');
      return false;
    } finally {
      setSettingsSaving(false);
    }
  };

  const flushPendingModelSwitch = async (sessionId: string, choice: PendingModelSwitch): Promise<boolean> => {
    if (modelSwitchInFlightRef.current || activeSessionIdRef.current !== sessionId || choice.sessionId !== sessionId) return false;
    modelSwitchInFlightRef.current = true;
    setModelSwitching(true);
    try {
      // Recheck at the boundary: the 4-second status poll can be stale by the
      // time the model endpoint is called, especially with multiple tabs.
      const statusResponse = await fetch(`/api/coder/session/${sessionId}/status`);
      if (!statusResponse.ok) throw new Error(`Cannot verify agent state (HTTP ${statusResponse.status}).`);
      const status = await statusResponse.json() as CoderSessionStatus;
      if (isTurnActive(status)) return false;
      if (activeSessionIdRef.current !== sessionId) return false;
      const applied = await applyModel(sessionId, choice.modelId);
      if (applied === null) return false;
      if (!applied) {
        setModelSwitchBlocked(true);
        return false;
      }
      if (activeSessionIdRef.current !== sessionId) return false;
      if (!await saveSettings({ coderModel: choice.modelId })) {
        setModelSwitchBlocked(true);
        return false;
      }
      if (activeSessionIdRef.current !== sessionId) return false;
      try { sessionStorage.removeItem(pendingModelKey(sessionId)); } catch { /* Storage is optional. */ }
      setPendingModelSwitch(current => current?.sessionId === sessionId && current.modelId === choice.modelId ? null : current);
      setModelSwitchBlocked(false);
      setLiveStatus(`model → ${choice.modelId}`);
      try {
        const contextResponse = await fetch(`/api/coder/session/${sessionId}/context`);
        if (contextResponse.ok) {
          const context = await contextResponse.json().catch(() => ({})) as { usage?: CoderContextUsage };
          if (context.usage) setCoderContext(context.usage);
        }
      } catch {
        // Context polling will refresh later; the accepted switch stays applied.
      }
      return true;
    } catch (cause) {
      if (activeSessionIdRef.current === sessionId) {
        setError(`Model switch pending: ${cause instanceof Error ? cause.message : String(cause)}`);
        setModelSwitchBlocked(true);
      }
      return false;
    } finally {
      modelSwitchInFlightRef.current = false;
      setModelSwitching(false);
    }
  };
  flushPendingModelSwitchRef.current = flushPendingModelSwitch;

  /**
   * Change the workspace cwd. Persists the setting AND tears down the current
   * daemon session so the next send re-creates it against the new directory.
   * Without the teardown, the old session (bound to the previous cwd) is
   * reused and the change silently never takes effect.
   */
  const changeWorkspace = async (next: string) => {
    const clean = next.trim();
    if (!clean.startsWith('/') || clean.split('/').includes('..')) {
      setError('Workspace must be an absolute path without traversal.');
      setWorkspace(sessionWorkspaceRef.current || settings?.coderWorkspace || '/workspace');
      return;
    }
    // This edits the default for NEW sessions, never the active session's cwd.
    setWorkspace(sessionWorkspaceRef.current || clean);
    await saveSettings({ coderWorkspace: clean || '/workspace' });

    // If a session is already active (and bound to a different folder), the
    // change only affects FUTURE sessions. Tell the user plainly rather than
    // letting them think the running session just moved folders.
    const activeBound = sessionWorkspaceRef.current;
    if (activeSessionId && activeBound && activeBound !== clean) {
      setWorkspaceNotice(
        `The workspace change only applies to new sessions. This session is still bound to "${activeBound}" — start a new session to open "${clean}".`,
      );
    } else {
      setWorkspaceNotice('');
    }
  };

  const loadGitHubIntegration = async () => {
    try {
      const res = await fetch('/api/integrations/github');
      const data = await res.json().catch(() => ({})) as GitHubIntegration & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Could not load GitHub connection.');
      setGithubIntegration(data);
    } catch (error) {
      setProjectsError(error instanceof Error ? error.message : 'Could not load GitHub connection.');
    }
  };

  const loadProjects = async (includeRepositories = false) => {
    setProjectsLoading(true);
    setProjectsError('');
    try {
      const [projectsRes, integrationRes] = await Promise.all([
        fetch('/api/coder/projects'),
        fetch('/api/integrations/github'),
      ]);
      const projectsData = await projectsRes.json().catch(() => ({})) as { projects?: CoderProjectOption[]; error?: string };
      const integrationData = await integrationRes.json().catch(() => ({})) as GitHubIntegration & { error?: string };
      if (!projectsRes.ok) throw new Error(projectsData.error || 'Could not load projects.');
      if (!integrationRes.ok) throw new Error(integrationData.error || 'Could not load GitHub connection.');
      setCoderProjects(Array.isArray(projectsData.projects) ? projectsData.projects : []);
      setGithubIntegration(integrationData);
      if (includeRepositories && integrationData.connection) {
        const reposRes = await fetch('/api/integrations/github/repos');
        const reposData = await reposRes.json().catch(() => ({})) as { repositories?: GitHubRepositoryOption[]; error?: string };
        if (!reposRes.ok) throw new Error(reposData.error || 'Could not load GitHub repositories.');
        const repositories = Array.isArray(reposData.repositories) ? reposData.repositories : [];
        setGithubRepositories(repositories);
        if (!selectedRepositoryId && repositories[0]) {
          setSelectedRepositoryId(repositories[0].id);
          setSelectedProjectBranch(repositories[0].defaultBranch);
        }
      }
    } catch (error) {
      setProjectsError(error instanceof Error ? error.message : 'Could not load projects.');
    } finally {
      setProjectsLoading(false);
    }
  };

  const openProjects = () => {
    setProjectsOpen(value => !value);
    void loadProjects(true);
  };

  const importProject = async () => {
    if (!selectedRepositoryId || projectImporting) return;
    setProjectImporting(true);
    setProjectsError('');
    try {
      const res = await fetch('/api/coder/projects', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repositoryId: selectedRepositoryId, branch: selectedProjectBranch }),
      });
      const data = await res.json().catch(() => ({})) as { project?: CoderProjectOption; error?: string };
      if (!res.ok || !data.project) throw new Error(data.error || 'Could not import project.');
      await loadProjects(false);
      await saveSettings({ coderWorkspace: data.project.workspacePath });
      setWorkspaceDraft(data.project.workspacePath);
      await newSession(data.project.workspacePath);
      setProjectsOpen(false);
    } catch (error) {
      setProjectsError(error instanceof Error ? error.message : 'Could not import project.');
    } finally {
      setProjectImporting(false);
    }
  };

  const openProject = async (project: CoderProjectOption) => {
    await saveSettings({ coderWorkspace: project.workspacePath });
    setWorkspaceDraft(project.workspacePath);
    await newSession(project.workspacePath);
    setProjectsOpen(false);
  };

  const disconnectGitHub = async () => {
    try {
      const res = await fetch('/api/integrations/github', { method: 'DELETE' });
      if (!res.ok) throw new Error('Could not disconnect GitHub.');
      setGithubIntegration(current => current ? { ...current, connection: null } : current);
      setGithubRepositories([]);
    } catch (error) {
      setProjectsError(error instanceof Error ? error.message : 'Could not disconnect GitHub.');
    }
  };

  // ---- Send / stop ---------------------------------------------------------

  const send = async () => {
    const prompt = composer.trim();
    if ((!prompt && attachments.length === 0) || !activeSessionId || sendingAttachment) return;
    if (pendingModelSwitch?.sessionId === activeSessionId || modelSwitching) {
      setLiveStatus('model switch pending — your message is still in the composer');
      return;
    }
    const current = captureSession();
    if (!busy) cancelRequestedRef.current = false;
    setError('');
    const files = [...attachments];
    if (files.length) setSendingAttachment(true);
    // A sent prompt is an explicit request to follow the conversation again.
    // The daemon transcript may take a beat to echo it, so pin immediately and
    // let the sticky controller keep following the live status and response.
    pinChatToBottom();

    // The transcript poll is the single source of truth for messages; the user
    // message will appear there as soon as the daemon records it. We do NOT
    // optimistically append here — that produced the "hello hello" duplicate
    // when the poll (or SSE) surfaced the same message a second time.
    setLiveStatus(busy ? 'queued — will run after the current turn' : 'starting…');

    try {
      const dsid = await ensureDaemonSession();
      if (!dsid) {
        if (!current()) return;
        setError('Failed to start daemon session');
        return;
      }
      const uploaded: Array<{ name: string; path: string }> = [];
      const observations: Array<{ name: string; model: string; text: string }> = [];
      for (const file of files) {
        if (current()) setLiveStatus(`uploading ${file.name}…`);
        const transfer = await fetch('/api/coder/attachments', {
          method: 'POST',
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
            'x-peakui-session-id': activeSessionId,
            'x-peakui-workspace': workspace,
            'x-peakui-filename': encodeURIComponent(file.name),
          },
          body: file,
        });
        const result = await transfer.json().catch(() => ({})) as { path?: string; error?: string };
        if (!transfer.ok || !result.path) throw new Error(result.error || `Could not upload ${file.name}.`);
        uploaded.push({ name: file.name, path: result.path });
        if (file.type.startsWith('image/')) {
          if (current()) setLiveStatus(`analyzing ${file.name} with Vision model…`);
          let visionPath = result.path;
          if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
            const normalized = await imagePromptPart(file);
            const normalizedTransfer = await fetch('/api/coder/attachments', {
              method: 'POST',
              headers: {
                'Content-Type': 'image/jpeg',
                'x-peakui-session-id': activeSessionId,
                'x-peakui-workspace': workspace,
                'x-peakui-filename': encodeURIComponent(`${file.name}.vision.jpg`),
              },
              body: jpegBlob(normalized.data),
            });
            const normalizedResult = await normalizedTransfer.json().catch(() => ({})) as { path?: string; error?: string };
            if (!normalizedTransfer.ok || !normalizedResult.path) throw new Error(normalizedResult.error || `Could not prepare ${file.name} for Vision.`);
            visionPath = normalizedResult.path;
          }
          const observation = await analyzeCoderImage(dsid, visionPath, `Describe what is visibly present in the image ${file.name}. Identify errors or incomplete loading. Do not guess from its name, URL, or context.`);
          observations.push({ name: file.name, ...observation });
        }
      }
      const res = await fetch(`/api/coder/session/${dsid}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: [{ type: 'text', text: files.length ? attachmentPrompt(prompt, uploaded, observations) : prompt }] }),
      });
      const data = await res.json().catch(() => ({})) as { promptId?: string; error?: string };
      if (!res.ok || !data.promptId) {
        throw new Error(typeof data.error === 'string' ? data.error : 'Prompt rejected');
      }
      if (current()) {
        setComposer(value => value === composer ? '' : value);
        setAttachments([]);
      }
      setLiveStatus('thinking…');
    } catch (e) {
      if (!current()) return;
      setError(e instanceof Error ? e.message : 'Prompt failed');
      setLiveStatus('');
    } finally {
      if (current()) setSendingAttachment(false);
    }
  };

  const cancelTurn = async () => {
    if (!daemonSessionId) return;
    cancelRequestedRef.current = true;
    try {
      const res = await fetch(`/api/coder/session/${daemonSessionId}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        cancelRequestedRef.current = false;
        // A failed cancel must not read as "cancelling…" / successful: the turn
        // is still running and the user needs to know the stop did not land.
        const data = await res.json().catch(() => ({})) as { error?: string };
        setError(typeof data.error === 'string' ? data.error : `Failed to cancel (HTTP ${res.status}).`);
        return;
      }
      setLiveStatus('cancelling…');
    } catch {
      cancelRequestedRef.current = false;
      setError('Failed to cancel the turn.');
    }
  };

  /** Select or toggle an option for one question (draft only). */
  const selectQuestionAnswer = (requestId: string, answerKey: string, label: string, multiSelect = false) => {
    setQuestionDrafts(prev => {
      const current = prev[requestId]?.[answerKey];
      if (!multiSelect) {
        return { ...prev, [requestId]: { ...(prev[requestId] || {}), [answerKey]: label } };
      }
      const selected = Array.isArray(current) ? current : (current ? [current] : []);
      const next = selected.includes(label) ? selected.filter(value => value !== label) : [...selected, label];
      return { ...prev, [requestId]: { ...(prev[requestId] || {}), [answerKey]: next } };
    });
  };

  /** Answer a permission ask / user question that is blocking the agent. */
  const respondToInteraction = async (item: PendingInteraction, optionId?: string) => {
    if (!daemonSessionId) return;
    // Optimistically clear the prompt so the UI doesn't sit on a dead card
    // while the vote is in flight; restore it if the vote is refused.
    setPending(prev => prev.filter(p => p.requestId !== item.requestId));
    setQuestionDrafts(prev => { const next = { ...prev }; delete next[item.requestId]; return next; });
    const note = questionNotes[item.requestId]?.trim();
    setQuestionNotes(prev => { const next = { ...prev }; delete next[item.requestId]; return next; });
    setError('');
    try {
      // For `ask_user_question`, the answers map is the whole point: each
      // question's `answerKey` -> chosen option label. A plain permission ask
      // sends no `answers` at all.
      const answers = item.questions?.length
        ? Object.fromEntries(item.questions.map(q => {
          const answer = questionDrafts[item.requestId]?.[q.answerKey] ?? '';
          return [q.answerKey, Array.isArray(answer) ? answer.join(', ') : answer];
        }))
        : undefined;
      // The daemon accepts only question-keyed string answers. Attach the
      // optional free-form note to the final answered question so it reaches
      // the agent without inventing a non-protocol answer key.
      if (answers && note) {
        const finalQuestion = item.questions?.[item.questions.length - 1];
        if (finalQuestion) answers[finalQuestion.answerKey] = `${answers[finalQuestion.answerKey]}\n\nAdditional note: ${note}`;
      }
      const res = await fetch(`/api/coder/session/${daemonSessionId}/permission/${item.requestId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // ACP nests `outcome`; the daemon 400s a flat `{outcome:'selected'}`.
        body: JSON.stringify(buildPermissionVoteBody(optionId, answers)),
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({})) as { error?: string };
        // 404 means another client (or an expiry) already resolved it — that is
        // benign. Anything else is a real failure worth showing verbatim.
        if (res.status === 404) {
          setLiveStatus('request already resolved');
        } else {
          setError(detail.error || `Could not answer the request (HTTP ${res.status}).`);
          setPending(prev => prev.some(p => p.requestId === item.requestId) ? prev : [...prev, item]);
        }
      } else {
        setLiveStatus('answered — agent resuming…');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to respond');
      setPending(prev => prev.some(p => p.requestId === item.requestId) ? prev : [...prev, item]);
    }
  };

  /** Copy the whole session — chat, thinking, tool input/output — to the clipboard. */
  const copySession = async () => {
    const dump = serializeConversation(transcriptRef.current, {
      sessionId: daemonSessionId ?? activeSessionId ?? undefined,
      model: settings?.coderModel || undefined,
      workspace: settings?.coderWorkspace || workspace || undefined,
      approval: settings?.coderApprovalMode || undefined,
    });
    try {
      await copyToClipboard(dump);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Clipboard write failed.');
    }
  };

  // ---- Live status + tool activity (SSE, with poll fallback) --------------

  const recoverMissingDaemonSession = React.useCallback((missingId: string) => {
    if (activeSessionIdRef.current !== missingId) return;
    setError('');
    setLiveStatus('agent runtime restarted — restoring session…');
    clientIdRef.current = '';
    ensurePromiseRef.current = null;
    setDaemonSessionId(current => current === missingId ? null : current);
    setDaemonRecoveryAttempt(attempt => attempt + 1);
  }, []);

  /**
   * Subscribe to the daemon's event stream for the active session. This drives
   * the live status line, the tool-activity feed, and the permission prompts —
   * everything that has to appear *while* the agent works.
   */
  React.useEffect(() => {
    if (!daemonSessionId) return;
    let cancelled = false;
    const streamedSessionId = daemonSessionId;
    const note = (line: string) => {
      setLiveStatus(line);
    };

    const onFrame = (raw: string) => {
      if (cancelled || !raw) return;
      let parsed: CoderTranscriptEvent;
      try {
        parsed = JSON.parse(raw) as CoderTranscriptEvent;
      } catch {
        return;
      }
      const data = (parsed.data || {}) as Record<string, unknown>;
      const update = typeof data.sessionUpdate === 'string' ? data.sessionUpdate : (typeof parsed.type === 'string' ? parsed.type : '');

      // The chat surface is driven by the transcript poll (authoritative,
      // survives reconnects/reloads). The SSE stream is only for instant status
      // feedback and permission/question prompts — it does NOT write messages,
      // so it can't race the poll into duplicates or drop the first response.
      if (
        update === 'agent_thought_chunk' || update === 'agent_message_chunk'
        || update === 'tool_call' || update === 'tool_call_update'
        || update === 'user_message_chunk'
      ) {
        setLastRunUpdateAt(Date.now());
        if (update === 'agent_thought_chunk') note('thinking…');
        else if (update === 'agent_message_chunk') note('responding…');
        else if (update === 'tool_call' || update === 'tool_call_update') {
          const title = typeof data.title === 'string' && data.title ? data.title : 'tool';
          const status = typeof data.status === 'string' ? data.status : 'in_progress';
          note(status === 'in_progress' ? `${title}…` : `${title} — ${status}`);
        }
        return;
      }

      if (update === 'permission_request' || update === 'user_question') {
        const requestId = typeof data.requestId === 'string' ? data.requestId : '';
        if (!requestId) return;
        const rawOptions = Array.isArray(data.options) ? data.options : [];
        const options = normalizeOptions(rawOptions);
        const title = update === 'permission_request'
          ? 'Permission needed'
          : 'The agent has a question';
        // `permission_request` nests the action under `toolCall`; a user_question
        // carries `title`/`question` at the top level. Without unwrapping, the
        // card renders with no detail and the user cannot see what they are
        // approving.
        const toolCall = (data.toolCall || {}) as Record<string, unknown>;
        const detail = contentText(toolCall.content)
          || (typeof toolCall.title === 'string' ? toolCall.title : '')
          || contentText(toolCall.rawInput)
          || (typeof data.title === 'string' ? data.title : '')
          || contentText(data.question)
          || (typeof data.question === 'string' ? data.question : '');
        setPending(prev => prev.some(p => p.requestId === requestId) ? prev : [...prev, {
          requestId,
          kind: update === 'permission_request' ? 'permission' : 'user_question',
          title,
          detail,
          options,
          ...(typeof data.answerKey === 'string' ? { answerKey: data.answerKey } : {}),
        }]);
        note('waiting for you');
      } else if (update === 'permission_resolved' || update === 'permission_already_resolved') {
        const requestId = typeof data.requestId === 'string' ? data.requestId : '';
        if (requestId) setPending(prev => prev.filter(p => p.requestId !== requestId));
      } else if (update === 'model_switched' && typeof data.modelId === 'string') {
        note(`model → ${data.modelId}`);
      } else if (update === 'approval_mode_changed' && typeof data.mode === 'string') {
        note(`approval → ${data.mode}`);
      } else if (parsed.type === 'turn_complete' || update === 'turn_complete') {
        note('idle');
        setPending([]);
      }
    };

    // Fetch-based client (not EventSource) so a reconnect can send the
    // `Last-Event-ID` / `X-Qwen-Event-Epoch` resume headers — EventSource cannot
    // set custom headers, so its auto-reconnect always started a fresh stream
    // and replayed nothing. The resume lets a drop mid-turn continue from the
    // cursor instead of only seeing frames emitted after the resubscribe.
    const close = streamSessionEvents(
      `/api/coder/session/${daemonSessionId}/events`,
      frame => onFrame(frame.data),
      {
        onReconnecting: () => { if (!cancelled) note('reconnecting to agent stream…'); },
        onError: status => {
          if (cancelled) return;
          // A guest/daemon restart has no durable in-memory Coder session, so
          // `/events` returns 404 even though the persistent ChatSession is
          // still valid. Drop only this transient handle and let the eager
          // reattach effect recreate/load the same session automatically.
          if (status === 404) {
            recoverMissingDaemonSession(streamedSessionId);
            return;
          }
          setError(`Agent stream unavailable (${status}). Sign in again if the problem persists.`);
        },
      },
    );

    return () => {
      cancelled = true;
      close();
    };
  }, [daemonSessionId, recoverMissingDaemonSession]);

  const captureContextHandoff = React.useCallback(async (sessionId: string) => {
    if (contextHandoffSaving) return;
    setContextHandoffSaving(true);
    try {
      await fetch(`/api/coder/session/${sessionId}/context`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
    } finally {
      setContextHandoffSaving(false);
    }
  }, [contextHandoffSaving]);

  /**
   * Coder exposes exact, model-native accounting including its auto-compact
   * thresholds. Poll slowly: this is operational state, not a chat event.
   */
  React.useEffect(() => {
    if (!daemonSessionId) {
      setCoderContext(null);
      return;
    }
    let cancelled = false;
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        const response = await fetch(`/api/coder/session/${daemonSessionId}/context`);
        const data = await response.json().catch(() => ({})) as { usage?: CoderContextUsage };
        if (!response.ok || cancelled || !data.usage) return;
        setCoderContext(data.usage);
        if (shouldCaptureCoderHandoff(data.usage)) {
          const key = `${daemonSessionId}:${data.usage.tier}`;
          if (!capturedContextTiersRef.current.has(key)) {
            capturedContextTiersRef.current.add(key);
            void captureContextHandoff(daemonSessionId);
          }
        }
      } catch {
        // The Coding session remains usable while the optional telemetry path
        // is temporarily unavailable.
      } finally {
        running = false;
      }
    };
    void tick();
    const timer = setInterval(tick, 15_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [daemonSessionId, captureContextHandoff]);

  /**
   * Status poll. Kept as a low-frequency safety net behind the SSE stream:
   * it reconciles `busy`/idle and permission counts if a frame was missed.
   */
  React.useEffect(() => {
    if (!daemonSessionId) return;
    let cancelled = false;
    // Reentrancy guard (same rationale as the transcript poll): a slow /status
    // fetch must not overlap the next tick.
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        const observedAt = Date.now();
        const res = await fetch(`/api/coder/session/${daemonSessionId}/status`);
        if (res.status === 404 && !cancelled) {
          recoverMissingDaemonSession(daemonSessionId);
          return;
        }
        if (res.ok && !cancelled) {
          const status = await res.json().catch(() => ({})) as CoderSessionStatus;
          setSessionStatus({ ...status, observedAt });
          if (pendingModelSwitch?.sessionId === daemonSessionId && !modelSwitchBlocked && !isTurnActive(status)) {
            void flushPendingModelSwitchRef.current(daemonSessionId, pendingModelSwitch);
          }
          // Reconcile the prompt cards from the authoritative status payload.
          // Without this, a permission ask raised while the SSE stream was
          // reconnecting (or before a page reload) left the status pill saying
          // "Needs approval" with no card to click — the agent blocked forever
          // with no way to answer it.
          setPending(prev => reconcilePending(prev, status.pendingInteractions));
        }
      } catch {
        // Transient.
      } finally {
        running = false;
      }
    };
    void tick();
    const timer = setInterval(tick, 4000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [daemonSessionId, recoverMissingDaemonSession, pendingModelSwitch, modelSwitchBlocked]);

  /**
   * Transcript poll — the authoritative source for the chat surface.
   *
   * The SSE stream only delivers frames emitted AFTER the subscription opens,
   * so the first message's response can be missed and reconnects/reloads lose
   * everything the agent already said. Polling `/transcript` and rebuilding the
   * conversation from it means the chat is always a deterministic projection of
   * the daemon's real history — nothing vanishes, and the copy button dumps the
   * same events.
   */
  React.useEffect(() => {
    if (!daemonSessionId) return;
    let cancelled = false;
    // Reentrancy guard: `setInterval` keeps firing regardless of whether the
    // previous tick finished, so a slow transcript fetch (long local model,
    // multi-page history) could overlap the next tick and reorder/duplicate
    // state writes. Skip a tick when one is already in flight instead.
    let running = false;
    let lastUpdated: string | null = null;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        // The full transcript can span dozens of megabyte-sized pages. A
        // backward probe reads only its tail; replay history only after its
        // on-disk mtime changes, including while a turn is streaming.
        const probe = await fetch(`/api/coder/session/${daemonSessionId}/transcript?direction=backward&limit=1`);
        if (probe.status === 404 && !cancelled) {
          recoverMissingDaemonSession(daemonSessionId);
          return;
        }
        if (!probe.ok) throw new Error(`transcript probe ${probe.status}`);
        const head = await probe.json().catch(() => ({})) as { lastUpdated?: string };
        const version = typeof head.lastUpdated === 'string' ? head.lastUpdated : null;
        if (version && version === lastUpdated) return;
        let events: CoderTranscriptEvent[] | null = null;
        if (lastUpdated !== null) {
          const tailResponse = await fetch(`/api/coder/session/${daemonSessionId}/transcript?direction=backward&limit=500`);
          if (!tailResponse.ok) throw new Error(`transcript tail ${tailResponse.status}`);
          const tailPage = await tailResponse.json().catch(() => ({})) as { events?: CoderTranscriptEvent[] };
          if (Array.isArray(tailPage.events)) {
            events = mergeTranscriptTail(transcriptRef.current, tailPage.events);
          }
        }
        // `qwen serve` paginates the transcript at 100 events/page by default
        // and returns `{ hasMore, nextCursor }`. A single unpaginated fetch
        // silently dropped every message after the first couple of turns.
        // Request the daemon's hard cap (500) and follow the cursor if a
        // conversation ever grows past one page.
        events ??= await fetchFullTranscript(async (cursor) => {
          const qs = new URLSearchParams({ limit: '500' });
          if (cursor) qs.set('cursor', cursor);
          const res = await fetch(`/api/coder/session/${daemonSessionId}/transcript?${qs.toString()}`);
          if (!res.ok) throw new Error(`transcript ${res.status}`);
          const data = await res.json().catch(() => ({}));
          return {
            events: Array.isArray(data.events) ? (data.events as CoderTranscriptEvent[]) : [],
            hasMore: data.hasMore === true,
            nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : undefined,
          };
        });
        if (cancelled) return;
        lastUpdated = version;
        const changedAt = version ? Date.parse(version) : NaN;
        if (Number.isFinite(changedAt)) setLastRunUpdateAt(changedAt);
        transcriptRef.current = events;
        setTranscriptEvents(events);
        const built = buildConversation(events);
        // The daemon session is now keyed by the persistent session id and
        // reattaches on reopen, so its transcript IS the full history. Prefer it
        // verbatim; only fall back to the DB baseline when the daemon has no
        // events yet (a fresh session that has never sent a prompt).
        setMessages(built.messages.length ? built.messages : baselineRef.current);
        setToolActivity(current => mergeActivity(built.activity, current));
      } catch {
        // Transient.
      } finally {
        running = false;
      }
    };
    void tick();
    const timer = setInterval(tick, 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [daemonSessionId, recoverMissingDaemonSession]);

  // ---- Auto-continue on writer completion ----------------------------------
  //
  // A background writer subagent finishing normally triggers the main model's
  // next turn automatically (the daemon injects a <task-notification> and
  // drains it into a fresh turn). But that drain can be deferred by daemon
  // gates, leaving the completion notification as the trailing transcript event
  // with no assistant response — which is why the user had to type "go".
  //
  // This effect makes the continuation deterministic from the UI side: when the
  // transcript ends on an unanswered background-agent notification and the
  // session is idle, we nudge the main model with a continuation prompt so it
  // reviews the writer's result and decides the next step on its own.
  React.useEffect(() => {
    if (!daemonSessionId) return;
    const trailing = trailingBackgroundNotification(transcriptEvents);
    if (!trailing) {
      // The notification was answered (an assistant turn followed), so clear
      // the latch — the next notification is a new one to handle.
      nudgedNotificationRef.current = null;
      return;
    }
    // Only act when the session is genuinely idle (not mid-turn, not blocked on
    // a permission/question) and we haven't already nudged for THIS task.
    if (busy) return;
    if (sessionStatus?.hasActivePrompt || sessionStatus?.isWaitingForPermission || sessionStatus?.isWaitingForUserQuestion) return;
    if (nudgedNotificationRef.current === trailing.taskId) return;
    nudgedNotificationRef.current = trailing.taskId;
    setLiveStatus('writer finished — reviewing…');
    void (async () => {
      try {
        // Drive a continuation turn via the daemon's dedicated endpoint. It
        // re-arms the trusted `isContinue` flag and runs the model with an EMPTY
        // prompt — the trailing <task-notification> is already in context, so the
        // main model resumes from it without a visible user message showing up in
        // the chat as if the user had typed it.
        const res = await fetch(`/api/coder/session/${daemonSessionId}/continue`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-qwen-client-id': clientIdRef.current,
          },
        });
        if (!res.ok) {
          // `fetch` resolves on non-2xx, so an HTTP error would otherwise leave
          // the retry latch set forever and the notification would never nudge
          // again. Clear it so the next poll retries; the poll cadence bounds it.
          nudgedNotificationRef.current = null;
          setLiveStatus('writer review failed — retrying…');
        }
      } catch {
        // Transient; the transcript poll will re-observe and retry.
        nudgedNotificationRef.current = null;
      }
    })();
  }, [transcriptEvents, busy, sessionStatus, daemonSessionId]);

  // Persist the transcript + tool activity as it changes. A persistent guest
  // restart can occur mid-turn; waiting for idle would leave its latest work
  // only in daemon memory. The signature below keeps this inexpensive on polls
  // that do not add any new information.
  React.useEffect(() => {
    if (!activeSessionId || (!messages.length && !toolActivity.length && !verificationRecords.length) || !sessionResolved || !daemonSessionId || persistInFlightRef.current) return;
    // Respect an explicit user rename: once renamed, the title is fixed and
    // must not be re-derived from the first message.
    const renamed = renamedRef.current.get(activeSessionId);
    const title = renamed || messages.find(m => m.role === 'user')?.content.slice(0, 30) || 'New Coding Session';
    const content = messages.filter(m => m.content.trim());
    // The transcript poll rebuilds identical arrays every tick, so this effect
    // re-runs on idle. Persist only when the actual content changed — an idle
    // session must not rewrite its full history continuously.
    const signature = JSON.stringify({ title, content, toolActivity, verificationRecords });
    if (signature === lastPersistSignatureRef.current) return;
    persistInFlightRef.current = true;
    const id = activeSessionId;
    void persistMessages(id, title, content, toolActivity, verificationRecords).then(saved => {
      if (saved && activeSessionIdRef.current === id) lastPersistSignatureRef.current = signature;
    }).finally(() => {
      persistInFlightRef.current = false;
      persistRetryTimer.current = setTimeout(() => setPersistRevision(value => value + 1), 1500);
    });
  }, [busy, activeSessionId, messages, toolActivity, verificationRecords, persistMessages, sessionResolved, daemonSessionId, persistRevision]);

  // Eagerly reattach to the daemon session for the active persistent session,
  // so a reopened tab resumes streaming/status immediately (the transcript
  // poll and SSE both key off `daemonSessionId`). Runs once settings have
  // loaded and a session is active — not only on the next send.
  React.useEffect(() => {
    // Wait until the session's saved workspace binding has been resolved before
    // reattaching — otherwise a reopened session could reattach with the current
    // default workspace instead of the ORIGINAL project it was created against.
    if (daemonSessionId || !activeSessionId || !settings || !sessionResolved) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    (async () => {
      const id = await ensureDaemonSession();
      if (cancelled) return;
      if (id) {
        setDaemonRecoveryAttempt(0);
        setLiveStatus(current => current === 'agent runtime restarted — restoring session…' ? 'reconnected' : current);
        return;
      }
      // The guest may still be booting after a host/runtime restart. Keep the
      // persistent session selected and retry automatically with a bounded
      // backoff rather than asking the user to refresh or reopen it.
      const delay = Math.min(1000 * 2 ** Math.min(daemonRecoveryAttempt, 4), 15_000);
      setLiveStatus('waiting for coding runtime…');
      retryTimer = setTimeout(() => setDaemonRecoveryAttempt(attempt => attempt + 1), delay);
    })();
    return () => { cancelled = true; if (retryTimer) clearTimeout(retryTimer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSessionId, settings, sessionResolved, daemonSessionId, daemonRecoveryAttempt]);

  // ---- Derived UI state ----------------------------------------------------

  const statusLabel = !daemonOnline ? 'Offline' : !sessionStatus ? 'Connecting'
    : sessionStatus?.isWaitingForUserQuestion ? 'Needs your answer'
    : sessionStatus?.isWaitingForPermission ? 'Needs approval'
    : sessionStatus?.hasActivePrompt ? 'Working…'
    : sessionStatus?.hasTurnError ? 'Turn error'
    : 'Idle';
  const statusColor = sessionStatus?.isWaitingForUserQuestion || sessionStatus?.isWaitingForPermission ? '#f59e0b'
    : sessionStatus?.hasTurnError ? '#ef4444'
    : sessionStatus?.hasActivePrompt ? '#22d3ee'
    : '#34d399';

  const runningTool = toolActivity.find(t => t.status === 'in_progress' || t.status === 'running');
  const runStage = busy
    ? (pending.length ? statusLabel : liveStatus || runningTool?.title || 'Working…')
    : liveStatus === 'stopped' ? 'Stopped'
      : sessionStatus?.hasTurnError ? 'Turn ended with an error'
        : liveStatus.startsWith('reconnecting') || liveStatus.startsWith('waiting for') ? liveStatus
          : statusLabel === 'Idle' ? 'Ready for your next task' : statusLabel;
  const lastActivityTime = toolActivity.reduce<number | null>((latest, item) => {
    const timestamp = item.updatedAt ?? item.startedAt;
    return timestamp !== undefined && (latest === null || timestamp > latest) ? timestamp : latest;
  }, null);
  const lastUpdate = lastRunUpdateAt ?? lastActivityTime;
  const quietRun = busy && lastUpdate !== null && runClock - lastUpdate > 90_000;
  const elapsedSeconds = !busy || runStartedAt === null ? null : Math.max(0, Math.floor(((runClock || runStartedAt) - runStartedAt) / 1000));
  const elapsedLabel = elapsedSeconds === null ? '' : `${Math.floor(elapsedSeconds / 60)}:${String(elapsedSeconds % 60).padStart(2, '0')}`;
  const relativeUpdate = lastUpdate === null ? 'waiting for first event'
    : runClock - lastUpdate < 5000 ? 'just now'
      : `${Math.floor((runClock - lastUpdate) / 1000)}s ago`;

  const activityGlyph = (status: string) => status === 'in_progress' || status === 'running' ? '▸'
    : status === 'failed' || status === 'error' ? '✗'
    : status === 'cancelled' ? '■'
    : status === 'ended' ? '·'
    : status === 'completed' || status === 'success' ? '✓'
    : '·';
  const activityColor = (status: string) => status === 'failed' || status === 'error' ? '#ef4444'
    : status === 'cancelled' ? '#fbbf24'
    : status === 'ended' ? 'rgba(209,213,219,0.45)'
    : status === 'completed' || status === 'success' ? '#34d399'
    : '#22d3ee';
  const formatActivityTime = (timestamp?: number) => timestamp === undefined ? '' : new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const changedFilePaths = React.useMemo(() => [...new Set(toolActivity
    .filter(item => previewCheckpointOf(item) === null && isMutatingTool(item.toolName))
    .map(item => activityFilePath(item, workspace))
    .filter((path): path is string => path !== null))], [toolActivity, workspace]);
  const olderToolCount = Math.max(0, toolActivity.length - visibleToolCount);
  const visibleToolActivity = React.useMemo(
    () => toolActivity.slice(-visibleToolCount).reverse(),
    [toolActivity, visibleToolCount],
  );
  const latestWorkDiff = rewindSnapshots?.slice().sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0] ?? null;
  const previewViewport = PREVIEW_VIEWPORTS[previewDevice];
  const previewScale = previewStageWidth ? Math.min(1, previewStageWidth / previewViewport.width) : 1;

  return (
    <div data-testid="coder-root" data-coder-theme={coderTheme} style={{
      position: 'fixed', inset: 0, zIndex: 50,
      display: 'flex', flexDirection: 'column',
      background: coderTheme === 'midnight'
        ? 'radial-gradient(1200px 700px at 70% -10%, rgba(34,211,238,0.08), transparent), radial-gradient(900px 600px at 0% 110%, rgba(232,121,249,0.08), transparent), #070a12'
        : themeDefaults.background,
      color: themeDefaults.foreground, fontFamily: 'ui-sans-serif, system-ui, sans-serif',
    }}>
      <style>{coderTheme === 'sage' ? `
        [data-coder-theme="sage"] [style] { color: #28453a !important; border-color: rgba(40,69,58,0.18) !important; }
        [data-coder-theme="sage"] [style*="rgba(255,255,255"], [data-coder-theme="sage"] [style*="rgba(255, 255, 255"], [data-coder-theme="sage"] [style*="rgba(0,0,0"], [data-coder-theme="sage"] [style*="rgba(0, 0, 0"], [data-coder-theme="sage"] [style*="#0a0e17"] { background: #edf2ec !important; }
        [data-coder-theme="sage"] input, [data-coder-theme="sage"] textarea, [data-coder-theme="sage"] select { background: #ffffff !important; color: #28453a !important; }
        [data-coder-theme="sage"] button { color: #28453a !important; }
      ` : coderTheme === 'chatgpt' ? `
        [data-coder-theme="chatgpt"] [style*="#0a0e17"] { background: #2f2f2f !important; }
        [data-coder-theme="chatgpt"] [style*="rgba(34,211,238"] { background: rgba(16,163,127,0.13) !important; border-color: rgba(16,163,127,0.36) !important; }
      ` : ''}</style>
      {/* Header */}
      <div style={{ position: 'relative', zIndex: headerActionsOpen ? 120 : 5, display: 'flex', alignItems: 'center', gap: isPhone ? '7px' : '10px', padding: isPhone ? '7px 8px 8px' : '12px 16px', borderBottom: '1px solid rgba(255,255,255,0.06)', backdropFilter: 'blur(6px)', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, letterSpacing: '0.06em', color: accent }}>
          <Terminal size={18} />
          {!isPhone && <span style={{ textTransform: 'uppercase', fontSize: '0.8rem' }}>Coding</span>}
        </div>
        {!isPhone && <span style={{
          fontSize: '0.7rem', padding: '2px 8px', borderRadius: '999px',
          border: '1px solid rgba(255,255,255,0.12)', color: daemonOnline ? '#34d399' : '#f87171',
          background: 'rgba(255,255,255,0.03)', fontFamily: 'ui-monospace, monospace',
        }}>
          {connecting ? 'probing…' : daemonOnline ? 'daemon online' : 'daemon offline'}
        </span>}
        {activeSessionId && !isPhone && (
          <span style={{
            display: 'flex', alignItems: 'center', gap: '5px',
            fontSize: '0.7rem', padding: '2px 8px', borderRadius: '999px',
            border: `1px solid ${statusColor}`, color: statusColor,
            background: 'rgba(255,255,255,0.03)', fontFamily: 'ui-monospace, monospace',
          }}>
            {busy ? <Loader2 size={11} style={{ animation: 'spin 1s linear infinite' }} /> : <Circle size={8} />}
            {statusLabel}
          </span>
        )}
        {coderContext && !isPhone && (
          <span
            title={`Model-native context usage. Coder will auto-compact at ${coderContext.thresholds.auto?.toLocaleString() || 'its configured threshold'} tokens.`}
            style={{
              fontSize: '0.7rem', padding: '2px 8px', borderRadius: '999px',
              border: `1px solid ${coderContext.tier === 'hard' ? '#ef4444' : coderContext.tier === 'auto' || coderContext.tier === 'warn' ? '#f59e0b' : '#34d399'}`,
              color: coderContext.tier === 'hard' ? '#ef4444' : coderContext.tier === 'auto' || coderContext.tier === 'warn' ? '#f59e0b' : '#34d399',
              background: 'rgba(255,255,255,0.03)', fontFamily: 'ui-monospace, monospace',
            }}
          >
            {formatCoderContextUsage(coderContext)}
          </span>
        )}
        <div style={{ flex: 1, minWidth: isPhone ? 0 : undefined }} />
        <select
          value={settings?.coderApprovalMode || 'yolo'}
          onChange={e => void switchApprovalMode(e.target.value)}
          title="How freely the agent may act"
          style={{ background: 'rgba(255,255,255,0.03)', color: '#e5e7eb', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', padding: '5px 8px', fontSize: '0.72rem', fontFamily: 'ui-monospace, monospace', outline: 'none', ...(isPhone ? { order: 2, flex: '0 0 78px', padding: '5px 4px', fontSize: '0.68rem' } : {}) }}
        >
          {APPROVAL_MODES.map(m => (<option key={m.id} value={m.id} style={{ color: '#111' }} title={m.hint}>{m.label}</option>))}
        </select>
        <div style={{ flex: isPhone ? '1 0 100%' : '0 1 340px', order: isPhone ? 3 : undefined, minWidth: 0, maxWidth: isPhone ? '100%' : 420 }}>
          <CoderModelPicker
            value={pendingModelSwitch?.sessionId === activeSessionId ? pendingModelSwitch.modelId : settings?.coderModel || ''}
            onChange={id => void switchModel(id)}
            models={models}
            loading={modelLoading}
            onOpen={() => refreshModelsRef.current()}
            label="Main coding model"
            placeholder="Select model"
            allowClear={false}
            theme={coderTheme}
            accent={accent}
            align="right"
          />
        </div>
        <div style={{ position: 'relative', zIndex: 1, display: 'flex', order: isPhone ? 0 : undefined }}>
          <button
            onClick={() => setHeaderActionsOpen(open => !open)}
            aria-label="Session actions"
            aria-expanded={headerActionsOpen}
            title="Session actions"
            style={{ ...ghostBtnStyle(), padding: '7px 8px' }}
          >
            <MoreHorizontal size={16} />
          </button>
          {headerActionsOpen && (
            <div role="menu" style={{ position: 'absolute', right: 0, top: 'calc(100% + 6px)', zIndex: 130, minWidth: 190, padding: 4, border: '1px solid rgba(255,255,255,0.14)', borderRadius: 8, background: themeDefaults.surface, boxShadow: '0 12px 32px rgba(0,0,0,0.35)' }}>
              <button role="menuitem" onClick={() => { void copySession(); setHeaderActionsOpen(false); }} disabled={transcriptEvents.length === 0} style={{ ...menuButtonStyle(), color: copied ? '#34d399' : 'rgba(209,213,219,0.82)' }} title="Copy the full session, including chat, thinking, and tool activity">
                {copied ? <CheckCircle2 size={14} /> : <ClipboardCopy size={14} />} {copied ? 'Copied' : 'Copy session'}
              </button>
              <button role="menuitem" onClick={() => { if (daemonSessionId) void captureContextHandoff(daemonSessionId); setHeaderActionsOpen(false); }} disabled={!daemonSessionId || contextHandoffSaving} style={menuButtonStyle()} title="Capture a durable context handoff before automatic compaction">
                {contextHandoffSaving ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <Save size={14} />} Save context
              </button>
              <button role="menuitem" onClick={() => { if (!shellOpen && !daemonSessionId) void ensureDaemonSession(); setShellOpen(open => !open); setHeaderActionsOpen(false); }} style={menuButtonStyle()} title="Open a terminal into the isolated container">
                <Terminal size={14} /> Terminal
              </button>
            </div>
          )}
        </div>
        <button onClick={() => setSidebarOpen(o => !o)} style={{ ...ghostBtnStyle(), ...(isPhone ? { marginLeft: 0, padding: '7px 8px' } : {}) }} title={sidebarOpen ? 'Hide the sessions sidebar' : 'Show the sessions sidebar'}>
          {sidebarOpen ? <PanelLeftClose size={14} /> : <PanelLeftOpen size={14} />} {isPhone ? '' : 'Sessions'}
        </button>
      </div>

      {/* Coder settings drawer */}
      {settingsOpen && settings && (
        <div role="region" aria-label="Coder settings" style={{ padding: '14px 16px', borderBottom: '1px solid rgba(255,255,255,0.06)', background: 'rgba(0,0,0,0.25)', display: 'flex', flexWrap: 'wrap', gap: '18px', alignItems: 'flex-start' }}>
          <div style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: '0.78rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: '#d1d5db' }}>Settings</span>
            <button type="button" onClick={() => setSettingsOpen(false)} title="Close settings" aria-label="Close settings" style={ghostBtnStyle()}><X size={13} /></button>
          </div>
          <SettingField label="Workspace" hint="The folder a new Coding session opens in. Use an absolute container path such as /workspace or /apps/project. Existing sessions stay bound to their original project so work cannot jump folders unexpectedly.">
            <input
              value={workspaceDraft}
              onChange={e => setWorkspaceDraft(e.target.value)}
              onBlur={() => { if (workspaceDraft.trim() !== (settings.coderWorkspace ?? '/workspace')) void changeWorkspace(workspaceDraft); }}
              onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              placeholder="/workspace"
              style={inputStyle()}
            />
            {workspaceNotice && (
              <span role="status" style={{ display: 'flex', alignItems: 'flex-start', gap: 6, marginTop: 6, padding: '7px 9px', borderRadius: 6, fontSize: '0.7rem', lineHeight: 1.45, color: '#fbbf24', background: 'rgba(245,158,11,0.1)', border: '1px solid rgba(245,158,11,0.28)', maxWidth: 320 }}>
                <AlertCircle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{workspaceNotice}</span>
              </span>
            )}
          </SettingField>
          <SettingField label="Context capacity" hint={settings.coderContextLength > 0
            ? "Advanced cap is used by PeakUI's durable-memory budgeting only. The live Coder window is shown in the status badge and uses native auto-compaction."
            : `Coder uses its configured live window${coderContext ? ` (${coderContext.contextWindow.toLocaleString()} tokens right now)` : ''}. Large cloud windows may be capped for cost; Coder preserves working state through native compaction.`}>
            <div role="group" aria-label="Context capacity mode" style={{ display: 'inline-flex', width: 'fit-content', border: '1px solid rgba(255,255,255,0.14)', borderRadius: 6, overflow: 'hidden' }}>
              <button
                type="button"
                onClick={() => void saveSettings({ coderContextLength: 0 })}
                aria-pressed={settings.coderContextLength === 0}
                style={{ border: 0, borderRadius: 0, padding: '6px 9px', background: settings.coderContextLength === 0 ? `${accent}26` : 'transparent', color: settings.coderContextLength === 0 ? accent : 'rgba(209,213,219,0.65)', fontSize: '0.7rem', cursor: 'pointer' }}
              >
                Model default
              </button>
              <button
                type="button"
                onClick={() => {
                  if (settings.coderContextLength === 0) void saveSettings({ coderContextLength: 8192 });
                }}
                aria-pressed={settings.coderContextLength > 0}
                style={{ border: 0, borderLeft: '1px solid rgba(255,255,255,0.14)', borderRadius: 0, padding: '6px 9px', background: settings.coderContextLength > 0 ? `${accent}26` : 'transparent', color: settings.coderContextLength > 0 ? accent : 'rgba(209,213,219,0.65)', fontSize: '0.7rem', cursor: 'pointer' }}
              >
                Advanced cap
              </button>
            </div>
            {settings.coderContextLength > 0 && (
              <input
                type="number"
                min={512}
                max={131072}
                step={512}
                value={settings.coderContextLength}
                onChange={e => setSettings(previous => previous ? { ...previous, coderContextLength: Math.max(512, Number(e.target.value) || 512) } : previous)}
                onBlur={() => void saveSettings({ coderContextLength: settings.coderContextLength })}
                title="PeakUI advanced context budget cap in tokens"
                style={{ ...inputStyle(), width: 130 }}
              />
            )}
          </SettingField>
          <SettingField label="Tool-search budget" hint="Controls how much context Coder reserves for tool discovery before it starts a session. Leave at 0 for Coder's default. Raise it only when a smaller model repeatedly fails to find the right tool; restart the coder container after changing it.">
            <input
              type="number"
              min={0}
              max={100}
              value={settings.coderToolSearchThreshold || 0}
              onChange={e => {
                const v = Number(e.target.value) || 0;
                setSettings(prev => (prev ? { ...prev, coderToolSearchThreshold: v } : prev));
              }}
              onBlur={() => {
                void saveSettings({ coderToolSearchThreshold: settings.coderToolSearchThreshold });
                void applyToolSearchThreshold(settings.coderToolSearchThreshold);
              }}
              style={{ ...inputStyle(), width: 110 }}
            />
          </SettingField>
          <SettingField label="Coder appearance" hint="Changes only the Coding workspace, not WorkSpaces or the rest of PeakUI. Choose the theme that is most comfortable for extended coding sessions.">
            <select
              value={settings.coderTheme}
              onChange={e => void saveSettings({ coderTheme: e.target.value as CoderSettings['coderTheme'] })}
              style={inputStyle()}
            >
              <option value="midnight" style={{ color: '#111' }}>Midnight</option>
              <option value="chatgpt" style={{ color: '#111' }}>ChatGPT-inspired</option>
              <option value="sage" style={{ color: '#111' }}>Sage light</option>
            </select>
          </SettingField>
          <SettingField label="Accent color" hint="Sets the highlight color for the selected Coding theme. Use the reset control to return to that theme's built-in accent.">
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                type="color"
                value={accent}
                onChange={e => void saveSettings({ coderThemeAccent: e.target.value })}
                title="Choose coder accent color"
                style={{ width: 34, height: 30, padding: 2, border: `1px solid ${accent}`, borderRadius: 5, background: 'transparent', cursor: 'pointer' }}
              />
              <button onClick={() => void saveSettings({ coderThemeAccent: '' })} style={ghostBtnStyle()} title="Use the selected theme's default accent"><RotateCcw size={13} /></button>
            </div>
          </SettingField>

          <SettingField label="Uncensored mode" hint="Adds an unrestricted coding directive to the shared Coder context. Idle sessions reload it immediately; busy sessions reload after their turn. Model or provider behavior can still vary.">
            <div role="group" aria-label="Uncensored mode" style={{ display: 'inline-flex', width: 'fit-content', border: '1px solid rgba(255,255,255,0.14)', borderRadius: 6, overflow: 'hidden' }}>
              <button
                type="button"
                onClick={() => void saveSettings({ coderUncensored: false })}
                aria-pressed={!settings.coderUncensored}
                style={{ border: 0, borderRadius: 0, padding: '6px 9px', background: !settings.coderUncensored ? `${accent}26` : 'transparent', color: !settings.coderUncensored ? accent : 'rgba(209,213,219,0.65)', fontSize: '0.7rem', cursor: 'pointer' }}
              >
                Off
              </button>
              <button
                type="button"
                onClick={() => void saveSettings({ coderUncensored: true })}
                aria-pressed={settings.coderUncensored}
                style={{ border: 0, borderLeft: '1px solid rgba(255,255,255,0.14)', borderRadius: 0, padding: '6px 9px', background: settings.coderUncensored ? `${accent}26` : 'transparent', color: settings.coderUncensored ? accent : 'rgba(209,213,219,0.65)', fontSize: '0.7rem', cursor: 'pointer' }}
              >
                On
              </button>
            </div>
            <span style={{ fontSize: '0.68rem', color: settings.coderUncensoredApplied === false ? '#f59e0b' : 'rgba(209,213,219,0.55)' }}>
              {settings.coderUncensoredApplied === false ? 'Coder context needs attention' : settings.coderUncensoredApplied === true ? 'Applied to shared Coder context' : 'Coder context status unavailable'}
            </span>
          </SettingField>

          {/* Model orchestration */}
          <div style={{ flexBasis: '100%', marginTop: '6px' }}>
            <div style={{ fontSize: '0.7rem', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'rgba(209,213,219,0.55)', marginBottom: '10px' }}>
              Model orchestration
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16, width: '100%', maxWidth: 620 }}>
              <ModelSlot
                label="Main"
                hint="Plans, executes, and reviews the session. Choose a capable coding model here first; its own reported context window is used automatically."
                value={pendingModelSwitch?.sessionId === activeSessionId ? pendingModelSwitch.modelId : settings.coderModel}
                models={models}
                loading={modelLoading}
                onOpen={() => refreshModelsRef.current()}
                onChange={id => void switchModel(id)}
                allowClear={false}
                theme={coderTheme}
                accent={accent}
              />
              <ModelSlot
                label="Vision"
                hint="Optional image specialist. Select a vision-capable model when you want screenshot or image analysis; leave empty to let Coder use its default."
                value={settings.coderVisionModel}
                models={models}
                loading={modelLoading}
                onOpen={() => refreshModelsRef.current()}
                onChange={id => void switchVisionModel(id)}
                requireVision
                theme={coderTheme}
                accent={accent}
              />
              <ModelSlot
                label="Writer"
                hint="Optional implementation delegate for nonvisual files. Main plans and reviews; the UI specialist handles visual work when selected."
                value={settings.coderWriterModel}
                models={models}
                loading={modelLoading}
                onOpen={() => refreshModelsRef.current()}
                onChange={id => void switchWriterModel(id)}
                theme={coderTheme}
                accent={accent}
              />
              <ModelSlot
                label="UI"
                hint="Optional specialist for interfaces, styling, animations, icons, logos and visual assets. Receives a focused task brief; Main keeps planning and review. Raster generation requires a configured image tool."
                value={settings.coderUiModel}
                models={models}
                loading={modelLoading}
                onOpen={() => refreshModelsRef.current()}
                onChange={id => void switchUiModel(id)}
                theme={coderTheme}
                accent={accent}
              />
            </div>
          </div>

          <div style={{ alignSelf: 'flex-end', fontSize: '0.68rem', color: 'rgba(209,213,219,0.45)', fontFamily: 'ui-monospace, monospace', paddingBottom: 6 }}>
            {settingsSaving ? 'saving…' : 'saved'}
          </div>

          <div style={{ flexBasis: '100%', borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: 12, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <GitBranch size={14} color={accent} />
            <span style={{ fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'rgba(209,213,219,0.65)' }}>Source control</span>
            {githubIntegration?.connection ? (
              <>
                <span style={{ fontSize: '0.72rem', color: 'rgba(209,213,219,0.72)' }}>GitHub: {githubIntegration.connection.githubLogin}</span>
                <button onClick={() => void disconnectGitHub()} style={ghostBtnStyle()} title="Disconnect this GitHub installation"><X size={13} /> Disconnect</button>
              </>
            ) : githubIntegration?.configured ? (
              <button onClick={() => { window.location.assign('/api/integrations/github/connect'); }} style={btnStyle(accent)}><GitBranch size={13} /> Connect GitHub</button>
            ) : (
              <span style={{ fontSize: '0.72rem', color: 'rgba(252,165,165,0.9)' }}>GitHub App deployment configuration is required.</span>
            )}
            <button onClick={openProjects} style={ghostBtnStyle()}><Folder size={13} /> Projects</button>
          </div>
        </div>
      )}

      {projectsOpen && (
        <div style={{ padding: '14px 16px', borderBottom: '1px solid rgba(255,255,255,0.06)', background: 'rgba(0,0,0,0.3)', maxHeight: 340, overflowY: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
            <GitBranch size={15} color={accent} />
            <span style={{ fontSize: '0.78rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: '#d1d5db' }}>Projects</span>
            <div style={{ flex: 1 }} />
            <button onClick={() => void loadProjects(true)} disabled={projectsLoading} title="Refresh projects and repositories" style={ghostBtnStyle()}><RefreshCw size={13} /></button>
            <button onClick={() => setProjectsOpen(false)} style={ghostBtnStyle()} title="Close projects"><X size={13} /></button>
          </div>
          {projectsError && <div role="alert" style={{ marginBottom: 10, padding: '7px 9px', color: '#fca5a5', background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: 5, fontSize: '0.72rem' }}>{projectsError}</div>}
          {projectsLoading ? <div style={{ color: 'rgba(209,213,219,0.5)', fontSize: '0.74rem' }}>Loading source control…</div> : (
            <>
              {githubIntegration?.connection ? (
                <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', paddingBottom: 12, borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
                  <SettingField label="GitHub repository">
                    <select
                      value={selectedRepositoryId}
                      onChange={e => {
                        setSelectedRepositoryId(e.target.value);
                        const repo = githubRepositories.find(item => item.id === e.target.value);
                        if (repo) setSelectedProjectBranch(repo.defaultBranch);
                      }}
                      style={{ ...inputStyle(), minWidth: 260 }}
                    >
                      {githubRepositories.map(repo => <option key={repo.id} value={repo.id} style={{ color: '#111' }}>{repo.fullName}{repo.private ? ' (private)' : ''}</option>)}
                    </select>
                  </SettingField>
                  <SettingField label="Branch">
                    <input value={selectedProjectBranch} onChange={e => setSelectedProjectBranch(e.target.value)} style={{ ...inputStyle(), width: 150 }} />
                  </SettingField>
                  <button onClick={() => void importProject()} disabled={!selectedRepositoryId || projectImporting} style={btnStyle(accent)}>{projectImporting ? <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} /> : <Plus size={13} />}{projectImporting ? 'Importing' : 'Import'}</button>
                </div>
              ) : githubIntegration?.configured ? (
                <button onClick={() => { window.location.assign('/api/integrations/github/connect'); }} style={btnStyle(accent)}><GitBranch size={13} /> Connect GitHub</button>
              ) : (
                <div style={{ color: 'rgba(209,213,219,0.5)', fontSize: '0.74rem' }}>GitHub App deployment configuration is required before repositories can be imported.</div>
              )}
              <div style={{ display: 'grid', gap: 6, marginTop: 12 }}>
                {coderProjects.length === 0 ? <div style={{ color: 'rgba(209,213,219,0.45)', fontSize: '0.74rem' }}>No imported projects yet.</div> : coderProjects.map(project => (
                  <button key={project.id} onClick={() => void openProject(project)} style={{ display: 'flex', alignItems: 'center', gap: 8, textAlign: 'left', background: 'rgba(255,255,255,0.025)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 6, color: '#d1d5db', padding: '8px 10px', cursor: 'pointer' }}>
                    <GitBranch size={13} color={accent} /><span style={{ fontSize: '0.75rem' }}>{project.repositoryFullName}</span><span style={{ marginLeft: 'auto', fontSize: '0.68rem', color: 'rgba(209,213,219,0.5)', fontFamily: 'ui-monospace, monospace' }}>{project.branch}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {/* Rewind panel */}
      {rewindOpen && (
        <div style={{ padding: '14px 16px', borderBottom: '1px solid rgba(255,255,255,0.06)', background: 'rgba(0,0,0,0.25)', maxHeight: 320, overflowY: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px' }}>
            <History size={14} color={accent} />
            <span style={{ fontSize: '0.78rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: '#d1d5db' }}>Rewind session</span>
            <span style={{ fontSize: '0.68rem', color: 'rgba(209,213,219,0.5)' }}>roll back conversation + workspace files to an earlier turn</span>
            <div style={{ flex: 1 }} />
            <button onClick={() => setRewindOpen(false)} style={ghostBtnStyle()}><X size={13} /></button>
          </div>

          {rewindLoading && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.72rem', color: '#9ca3af', fontFamily: 'ui-monospace, monospace' }}>
              <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} /> loading rewind points…
            </div>
          )}
          {!rewindLoading && rewindError && (
            <div style={{ fontSize: '0.72rem', color: '#ef4444', fontFamily: 'ui-monospace, monospace' }}>{rewindError}</div>
          )}

          {!rewindLoading && !rewindError && rewindResult && (
            <div style={{ marginBottom: '10px', padding: '10px 12px', borderRadius: '8px', border: `1px solid ${rewindResult.rewound ? 'rgba(52,211,153,0.3)' : 'rgba(245,158,11,0.35)'}`, background: 'rgba(255,255,255,0.03)', fontSize: '0.74rem' }}>
              <div style={{ fontFamily: 'ui-monospace, monospace', color: rewindResult.rewound ? '#34d399' : '#f59e0b', marginBottom: '6px' }}>
                {rewindResult.rewound ? '✓ rewound' : '⚠ rewound with file failures'} → turn {rewindResult.targetTurnIndex}
              </div>
              {rewindResult.filesChanged.length > 0 && (
                <div style={{ color: '#d1d5db' }}>
                  <span style={{ color: 'rgba(209,213,219,0.6)' }}>restored {rewindResult.filesChanged.length} file{rewindResult.filesChanged.length === 1 ? '' : 's'}:</span>
                  <ul style={{ margin: '4px 0 0 16px', fontFamily: 'ui-monospace, monospace', fontSize: '0.7rem', color: '#9ca3af', overflowWrap: 'anywhere' }}>
                    {rewindResult.filesChanged.map(f => (<li key={f}>{f}</li>))}
                  </ul>
                </div>
              )}
              {rewindResult.filesFailed.length > 0 && (
                <div style={{ color: '#f59e0b', marginTop: '4px' }}>
                  <span>failed to restore:</span>
                  <ul style={{ margin: '4px 0 0 16px', fontFamily: 'ui-monospace, monospace', fontSize: '0.7rem', overflowWrap: 'anywhere' }}>
                    {rewindResult.filesFailed.map(f => (<li key={f}>{f}</li>))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {!rewindLoading && !rewindError && rewindSnapshots !== null && rewindSnapshots.length === 0 && (
            <div style={{ fontSize: '0.72rem', color: 'rgba(209,213,219,0.5)' }}>No rewindable turns yet — send a prompt and let the agent do something first.</div>
          )}

          {!rewindLoading && !rewindError && rewindSnapshots !== null && rewindSnapshots.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {rewindSnapshots.map(s => (
                <div key={s.promptId} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '6px 10px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.08)', background: 'rgba(255,255,255,0.02)' }}>
                  <span style={{ fontSize: '0.72rem', fontFamily: 'ui-monospace, monospace', color: '#d1d5db' }}>turn {s.turnIndex}</span>
                  <span style={{ fontSize: '0.68rem', color: 'rgba(209,213,219,0.55)', fontFamily: 'ui-monospace, monospace' }}>
                    {new Date(s.timestamp).toLocaleTimeString()} · {s.diffStats.filesChanged} file{s.diffStats.filesChanged === 1 ? '' : 's'} (+{s.diffStats.insertions}/-{s.diffStats.deletions})
                  </span>
                  <div style={{ flex: 1 }} />
                  <button
                    onClick={() => void doRewind(s.promptId)}
                    disabled={rewindLoading}
                    style={{ display: 'flex', alignItems: 'center', gap: '5px', background: 'rgba(239,68,68,0.08)', color: '#f87171', border: '1px solid rgba(239,68,68,0.25)', borderRadius: '8px', padding: '3px 9px', fontSize: '0.7rem', cursor: 'pointer', fontFamily: 'ui-monospace, monospace' }}
                    title="Roll the conversation and workspace files back to this turn"
                  >
                    <RotateCcw size={12} /> rewind
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Project explorer panel */}
      {filesOpen && (
        <div style={{ padding: '14px 16px', borderBottom: '1px solid rgba(255,255,255,0.06)', background: 'rgba(0,0,0,0.25)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px' }}>
            <Folder size={14} color={accent} />
            <span style={{ fontSize: '0.78rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: '#d1d5db' }}>Files</span>
            <button
              onClick={() => void loadDir(fileDir === '/' ? '/' : fileDir.split('/').slice(0, -1).join('/') || '/')}
              disabled={fileDir === workspace || fileDir === '/'}
              style={{ ...ghostBtnStyle(), fontSize: '0.7rem', padding: '2px 8px' }}
              title="Up one directory"
            >
              ↑ Up
            </button>
            <span style={{ fontSize: '0.7rem', fontFamily: 'ui-monospace, monospace', color: 'rgba(209,213,219,0.6)', overflowWrap: 'anywhere' }}>{fileDir}</span>
            <div style={{ flex: 1 }} />
            {selectedFilePaths.length > 0 && (
              <button onClick={() => void runFileAction('download', selectedFilePaths, { archive: selectedFilePaths.length > 1 })} disabled={fileActionRunning} style={ghostBtnStyle()} title="Download the selected files or folders">
                <Download size={13} /> {selectedFilePaths.length}
              </button>
            )}
            <button onClick={() => setFilesOpen(false)} style={ghostBtnStyle()}><X size={13} /></button>
          </div>

          <div>
            {/* Directory listing */}
            <div style={{ width: '100%', maxHeight: 320, overflowY: 'auto', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '8px', background: 'rgba(255,255,255,0.02)' }}>
              {fileLoading && (
                <div style={{ padding: '10px', fontSize: '0.7rem', color: '#9ca3af', fontFamily: 'ui-monospace, monospace' }}>loading…</div>
              )}
              {!fileLoading && fileError && (
                <div style={{ padding: '10px', fontSize: '0.7rem', color: '#ef4444', fontFamily: 'ui-monospace, monospace' }}>{fileError}</div>
              )}
              {!fileLoading && !fileError && fileEntries !== null && fileEntries.length === 0 && (
                <div style={{ padding: '10px', fontSize: '0.7rem', color: 'rgba(209,213,219,0.5)' }}>empty directory</div>
              )}
              {!fileLoading && !fileError && fileEntries !== null && [...fileEntries]
                .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'directory' ? -1 : 1))
                .map(e => {
                  const path = childPath(fileDir, e.name);
                  const selected = selectedFilePaths.includes(path);
                  return (
                  <div
                    role="button"
                    tabIndex={0}
                    key={e.name}
                    onClick={() => { if (e.kind === 'directory') void loadDir(path); else void openFile(path); }}
                    onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); if (e.kind === 'directory') void loadDir(path); else void openFile(path); } }}
                    onContextMenu={event => { event.preventDefault(); setFileMenu({ entry: e, path, x: event.clientX, y: event.clientY }); }}
                    style={{
                      display: 'flex', alignItems: 'center', gap: '7px', width: '100%', textAlign: 'left',
                      background: selected ? 'rgba(34,211,238,0.10)' : 'transparent', border: 'none', borderBottom: '1px solid rgba(255,255,255,0.04)',
                      padding: '6px 10px', cursor: 'pointer', fontSize: '0.74rem',
                      color: e.kind === 'directory' ? '#e5e7eb' : 'rgba(209,213,219,0.8)',
                      fontFamily: 'ui-monospace, monospace', overflow: 'hidden',
                    }}
                  >
                    <input type="checkbox" checked={selected} onChange={() => toggleFileSelection(path)} onClick={event => event.stopPropagation()} aria-label={`Select ${e.name}`} />
                    {e.kind === 'directory' ? <Folder size={13} color="#22d3ee" /> : <FileText size={13} color="rgba(209,213,219,0.5)" />}
                    <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{e.name}</span>
                  </div>
                  );
                })}
            </div>

            {fileMenu && (
              <div onMouseLeave={() => setFileMenu(null)} style={{ position: 'fixed', zIndex: 100, left: Math.min(fileMenu.x, window.innerWidth - 190), top: Math.min(fileMenu.y, window.innerHeight - 180), width: 180, padding: 4, background: '#171c27', border: '1px solid rgba(255,255,255,0.16)', borderRadius: 6, boxShadow: '0 12px 32px rgba(0,0,0,0.45)' }}>
                <button onClick={() => { if (fileMenu.entry.kind === 'directory') void loadDir(fileMenu.path); else void openFile(fileMenu.path); setFileMenu(null); }} style={{ ...ghostBtnStyle(), width: '100%', justifyContent: 'flex-start' }}>{fileMenu.entry.kind === 'directory' ? 'Open folder' : 'View file'}</button>
                <button onClick={() => void runFileAction('download', [fileMenu.path], { archive: fileMenu.entry.kind === 'directory' })} style={{ ...ghostBtnStyle(), width: '100%', justifyContent: 'flex-start' }}><Download size={13} /> {fileMenu.entry.kind === 'directory' ? 'Download as ZIP' : 'Download'}</button>
                <button onClick={() => void runFileAction('rename', [fileMenu.path])} style={{ ...ghostBtnStyle(), width: '100%', justifyContent: 'flex-start' }}><Pencil size={13} /> Rename</button>
                <button onClick={() => void runFileAction('delete', [fileMenu.path])} style={{ ...ghostBtnStyle(), width: '100%', justifyContent: 'flex-start', color: '#fca5a5' }}><Trash2 size={13} /> Delete</button>
              </div>
            )}

          </div>
        </div>
      )}

      {fileEditorOpen && activeTab && typeof document !== 'undefined' && createPortal(
        <div role="dialog" aria-modal="true" aria-label="File editor" style={{ position: 'fixed', inset: isPhone ? 0 : 8, zIndex: 200, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden', background: themeDefaults.background, color: themeDefaults.foreground, border: isPhone ? 'none' : `1px solid ${themeDefaults.border}`, boxShadow: '0 20px 70px #0009' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 48, padding: '7px 12px', borderBottom: `1px solid ${themeDefaults.border}` }}>
            <FileText size={16} color={accent} style={{ flexShrink: 0 }} />
            <div style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
              <strong style={{ display: 'block', fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{activeTab.path.split('/').pop()}</strong>
              <span title={activeTab.path} style={{ display: 'block', fontSize: 11, opacity: 0.7, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{activeTab.path}</span>
            </div>
            <button onClick={() => void saveFile()} disabled={activeTab.saving || !activeTab.dirty || !activeTab.hash} title="Save file" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '6px 10px', flexShrink: 0, color: themeDefaults.foreground, background: themeDefaults.surface, border: `1px solid ${accent}`, borderRadius: 4, cursor: activeTab.dirty && !activeTab.saving && activeTab.hash ? 'pointer' : 'default', opacity: activeTab.dirty && !activeTab.saving && activeTab.hash ? 1 : 0.5 }}><Save size={14} /> {activeTab.saving ? 'Saving' : 'Save'}</button>
            <button onClick={() => setFileEditorOpen(false)} title="Close editor" aria-label="Close editor" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 30, height: 30, flexShrink: 0, background: 'transparent', color: themeDefaults.foreground, border: 0, cursor: 'pointer' }}><X size={18} /></button>
          </div>
          <div role="tablist" aria-label="Open files" style={{ display: 'flex', gap: 2, overflowX: 'auto', minHeight: 38, padding: '4px 8px', borderBottom: `1px solid ${themeDefaults.border}` }}>
            {openTabs.map(tab => <div key={tab.path} style={{ display: 'flex', alignItems: 'center', flex: '0 0 auto', maxWidth: 220, background: tab.path === activePath ? themeDefaults.surface : 'transparent', border: `1px solid ${themeDefaults.border}`, borderRadius: 4 }}>
              <button role="tab" aria-selected={tab.path === activePath} onClick={() => setActivePath(tab.path)} title={tab.path} style={{ minWidth: 0, padding: '5px 8px', background: 'transparent', color: themeDefaults.foreground, border: 0, cursor: 'pointer', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>{tab.path.split('/').pop()}{tab.dirty ? ' *' : ''}</button>
              <button onClick={() => closeTab(tab.path)} title={`Close ${tab.path.split('/').pop()}`} aria-label={`Close ${tab.path.split('/').pop()}`} style={{ display: 'inline-flex', alignItems: 'center', padding: 5, background: 'transparent', color: themeDefaults.foreground, border: 0, cursor: 'pointer', opacity: 0.7 }}><X size={13} /></button>
            </div>)}
          </div>
          {!activeTab.hash && <div role="status" style={{ padding: '7px 12px', color: coderTheme === 'sage' ? '#684317' : '#fcd34d', background: coderTheme === 'sage' ? '#fff3db' : '#3e321c', fontSize: 12 }}>Only the first 256 KB was loaded. This preview is read-only.</div>}
          {activeTab.error && <div role="alert" style={{ padding: '7px 12px', color: '#fca5a5', background: '#442525', fontSize: 12 }}>{activeTab.error}</div>}
          <div style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
            <CodeEditor path={activeTab.path} value={activeTab.content} onChange={value => updateTab(activeTab.path, { content: value, dirty: true })} height="100%" theme={coderTheme === 'sage' ? 'vs' : 'vs-dark'} readOnly={!activeTab.hash} />
          </div>
        </div>, document.body
      )}

      {/* Named project tasks panel */}
      {tasksOpen && (
        <div style={{ padding: '14px 16px', borderBottom: '1px solid rgba(255,255,255,0.06)', background: 'rgba(0,0,0,0.25)', maxHeight: 340, overflowY: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px' }}>
            <Terminal size={14} color={accent} />
            <span style={{ fontSize: '0.78rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: '#d1d5db' }}>Project tasks</span>
            <span style={{ fontSize: '0.68rem', color: 'rgba(209,213,219,0.5)' }}>install / build / test / run — executed in the agent session</span>
            <div style={{ flex: 1 }} />
            <button onClick={() => setTasksOpen(false)} style={ghostBtnStyle()}><X size={13} /></button>
          </div>

          {taskError && <div style={{ fontSize: '0.72rem', color: '#ef4444', fontFamily: 'ui-monospace, monospace', marginBottom: '6px' }}>{taskError}</div>}

          {tasks.length === 0 ? (
            <div style={{ fontSize: '0.72rem', color: 'rgba(209,213,219,0.5)' }}>Loading default tasks…</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {tasks.map(task => (
                <div key={task.id} style={{ border: '1px solid rgba(255,255,255,0.08)', borderRadius: '8px', background: 'rgba(255,255,255,0.02)', padding: '8px 10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ fontSize: '0.72rem', fontFamily: 'ui-monospace, monospace', color: '#e5e7eb', width: 56, flexShrink: 0 }}>{task.label}</span>
                    <input
                      value={taskCommands[task.id] ?? task.command}
                      onChange={e => setTaskCommands(prev => ({ ...prev, [task.id]: e.target.value }))}
                      spellCheck={false}
                      style={{ flex: 1, minWidth: 0, background: 'rgba(0,0,0,0.3)', color: '#d1d5db', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '6px', padding: '4px 8px', fontSize: '0.72rem', fontFamily: 'ui-monospace, monospace', outline: 'none' }}
                    />
                    <button
                      onClick={() => void runTask(task)}
                      disabled={taskRunning !== null}
                      style={{ display: 'flex', alignItems: 'center', gap: '5px', background: 'rgba(34,211,238,0.1)', color: '#22d3ee', border: '1px solid rgba(34,211,238,0.3)', borderRadius: '6px', padding: '3px 10px', fontSize: '0.7rem', cursor: taskRunning === null ? 'pointer' : 'default', fontFamily: 'ui-monospace, monospace', opacity: taskRunning === null ? 1 : 0.5 }}
                    >
                      {taskRunning === task.id ? <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} /> : <Square size={10} fill="currentColor" />}
                      {taskRunning === task.id ? 'running…' : 'Run'}
                    </button>
                  </div>
                  {taskOutputs[task.id] !== undefined && (
                    <pre style={{ margin: '6px 0 0', padding: '6px 8px', background: 'rgba(0,0,0,0.3)', borderRadius: '6px', fontSize: '0.68rem', fontFamily: 'ui-monospace, monospace', color: '#9ca3af', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 140, overflowY: 'auto' }}>
                      {taskOutputs[task.id]}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}

          {verificationRecords.length > 0 && (
            <div style={{ marginTop: '10px' }}>
              <div style={{ fontSize: '0.68rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: '#9ca3af', marginBottom: '6px' }}>Verification runs</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                {[...verificationRecords].reverse().map(r => {
                  const stale = isVerificationStale(r, workspaceMutation);
                  const failed = r.exitCode === null || r.exitCode !== 0;
                  const statusColor = failed ? '#ef4444' : stale ? '#f59e0b' : '#22c55e';
                  const statusLabel = failed ? (r.exitCode === null ? 'error' : 'failed') : stale ? 'stale' : 'passed';
                  return (
                    <div key={r.id} style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', fontSize: '0.68rem', fontFamily: 'ui-monospace, monospace', color: '#9ca3af' }} title={stale ? 'The workspace changed since this ran — results may no longer apply.' : undefined}>
                      <span style={{ color: statusColor, flexShrink: 0, width: 50 }}>{statusLabel}</span>
                      <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{r.command}</span>
                      {r.exitCode !== null && <span style={{ flexShrink: 0, color: 'rgba(209,213,219,0.4)' }}>exit {r.exitCode}</span>}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div style={{ marginTop: '8px', fontSize: '0.66rem', color: 'rgba(209,213,219,0.4)', fontFamily: 'ui-monospace, monospace' }}>
            Tasks run to completion in the agent session. Long-lived servers (e.g. `npm run dev`) should be started by the agent or the Preview instead.
          </div>
        </div>
      )}

      {/* Workspace text search panel */}
      {searchOpen && (
        <div style={{ padding: '14px 16px', borderBottom: '1px solid rgba(255,255,255,0.06)', background: 'rgba(0,0,0,0.25)', maxHeight: 340, overflowY: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px' }}>
            <Search size={14} color={accent} />
            <span style={{ fontSize: '0.78rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: '#d1d5db' }}>Search workspace</span>
            <div style={{ flex: 1 }} />
            <button onClick={() => setSearchOpen(false)} style={ghostBtnStyle()}><X size={13} /></button>
          </div>

          <div style={{ display: 'flex', gap: '8px', marginBottom: '10px' }}>
            <input
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') void runSearch(); }}
              placeholder="case-insensitive substring"
              spellCheck={false}
              style={{ flex: 1, background: 'rgba(0,0,0,0.3)', color: '#d1d5db', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '6px', padding: '5px 10px', fontSize: '0.72rem', fontFamily: 'ui-monospace, monospace', outline: 'none' }}
            />
            <button
              onClick={() => void runSearch()}
              disabled={searchLoading || !searchQuery.trim()}
              style={{ display: 'flex', alignItems: 'center', gap: '5px', background: 'rgba(34,211,238,0.1)', color: '#22d3ee', border: '1px solid rgba(34,211,238,0.3)', borderRadius: '6px', padding: '4px 12px', fontSize: '0.7rem', cursor: searchLoading || !searchQuery.trim() ? 'default' : 'pointer', fontFamily: 'ui-monospace, monospace', opacity: searchLoading || !searchQuery.trim() ? 0.5 : 1 }}
            >
              {searchLoading ? <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} /> : <Search size={12} />}
              {searchLoading ? 'searching…' : 'Search'}
            </button>
          </div>

          {searchError && <div style={{ fontSize: '0.72rem', color: '#ef4444', fontFamily: 'ui-monospace, monospace', marginBottom: '6px' }}>{searchError}</div>}

          {searchResults !== null && searchResults.length === 0 && (
            <div style={{ fontSize: '0.72rem', color: 'rgba(209,213,219,0.5)' }}>No matches.</div>
          )}

          {searchResults !== null && searchResults.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {searchResults.map(r => (
                <div key={r.file} style={{ border: '1px solid rgba(255,255,255,0.07)', borderRadius: '8px', background: 'rgba(255,255,255,0.02)', padding: '6px 10px' }}>
                  <div style={{ fontSize: '0.7rem', fontFamily: 'ui-monospace, monospace', color: '#e5e7eb', marginBottom: '4px', overflowWrap: 'anywhere' }}>{r.file}</div>
                  {r.hits.map((h, i) => (
                    <div key={i} style={{ display: 'flex', gap: '8px', fontSize: '0.68rem', fontFamily: 'ui-monospace, monospace', color: '#9ca3af', lineHeight: '1.5' }}>
                      <span style={{ color: 'rgba(34,211,238,0.6)', flexShrink: 0, width: 32, textAlign: 'right' }}>{h.line}</span>
                      <span style={{ overflowWrap: 'anywhere' }}>{h.text}</span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
        {/* Chat / main */}
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, position: 'relative' }}>
          {activeSessionId && (
            <div role="status" aria-live="polite" style={{ minHeight: 44, flexShrink: 0, display: 'flex', alignItems: 'center', gap: isPhone ? 6 : 9, padding: isPhone ? '6px 9px' : '6px 16px', borderBottom: '1px solid rgba(255,255,255,0.07)', background: busy ? 'rgba(34,211,238,0.055)' : 'rgba(255,255,255,0.018)', flexWrap: isPhone ? 'wrap' : 'nowrap' }}>
              <span style={{ width: 8, height: 8, borderRadius: 8, flexShrink: 0, background: statusColor, boxShadow: busy ? `0 0 10px ${statusColor}` : 'none' }} />
              <strong style={{ color: statusColor, fontSize: '0.73rem', whiteSpace: 'nowrap' }}>{statusLabel}</strong>
              <span title={runStage} style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: themeDefaults.foreground, fontSize: '0.76rem', ...(isPhone ? { flexBasis: 'calc(100% - 16px)', order: 5 } : {}) }}>{runStage}</span>
              {elapsedLabel && <span title="Elapsed time for this run" style={{ color: 'rgba(209,213,219,0.62)', fontSize: '0.69rem', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{elapsedLabel}</span>}
              <span title={quietRun ? 'No new transcript or tool activity arrived recently. The session status is still active; long reasoning or a quiet command may not emit events.' : lastUpdate ? new Date(lastUpdate).toLocaleString() : undefined} style={{ color: quietRun ? '#fbbf24' : 'rgba(209,213,219,0.42)', fontSize: '0.66rem', whiteSpace: 'nowrap' }}>
                {quietRun ? `No event ${relativeUpdate}` : `Updated ${relativeUpdate}`}
              </span>
              {busy && <button onClick={() => void cancelTurn()} title="Stop the agent" style={{ display: 'flex', alignItems: 'center', gap: 4, background: 'rgba(239,68,68,0.12)', color: '#fca5a5', border: '1px solid rgba(239,68,68,0.35)', borderRadius: 5, padding: '3px 8px', fontSize: '0.69rem', cursor: 'pointer', flexShrink: 0 }}><Square size={10} /> Stop</button>}
            </div>
          )}
          <div ref={chatScrollRef} onScroll={handleChatScroll} style={{ flex: 1, overflowY: 'auto', padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: '14px', overscrollBehavior: 'contain', scrollBehavior: 'smooth', WebkitOverflowScrolling: 'touch' }}>
            {sessionStatus?.hasTurnError && sessionStatus.turnError?.message && (
              <div role="alert" style={{ color: '#fca5a5', padding: '10px 14px', border: '1px solid rgba(239,68,68,0.35)', borderRadius: 8, overflowWrap: 'anywhere' }}>
                Last turn failed: {sessionStatus.turnError.message}
              </div>
            )}
            {messages.length === 0 && !connecting && (
              <div style={{ margin: 'auto', textAlign: 'center', color: 'rgba(209,213,219,0.4)', maxWidth: '460px' }}>
                <Bot size={36} style={{ margin: '0 auto 12px', color: accent }} />
                <div style={{ fontSize: '1rem', fontWeight: 600, marginBottom: '6px' }}>Your coding agent is ready.</div>
                <div style={{ fontSize: '0.84rem' }}>
                  {daemonOnline ? 'Start a session and describe what to build.' : 'Start the coder container to bring the brain online.'}
                </div>
                {!settings?.coderModel && daemonOnline && (
                  <div style={{ marginTop: '10px', fontSize: '0.78rem', color: '#fbbf24' }}>
                    Pick a model above — agents need a tools-capable one (models marked ⚠ cannot call tools).
                  </div>
                )}
              </div>
            )}

            {olderMessageCount > 0 && (
              <button type="button" onClick={() => setVisibleHistory({ sessionId: activeSessionId, messages: visibleMessageCount + CHAT_HISTORY_PAGE_SIZE, tools: visibleToolCount })} style={{ ...ghostBtnStyle(), alignSelf: 'center', flexShrink: 0 }}>
                Show earlier messages ({olderMessageCount} remaining)
              </button>
            )}
            {visibleMessages.map(msg => (
              <div key={msg.id} style={{ display: 'flex', gap: '10px', flexDirection: msg.role === 'user' ? 'row-reverse' : 'row' }}>
                <div style={{ width: 28, height: 28, borderRadius: '8px', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: msg.role === 'user' ? 'rgba(232,121,249,0.15)' : 'rgba(34,211,238,0.12)', color: msg.role === 'user' ? magenta : accent }}>
                  {msg.role === 'user' ? <MessageSquare size={15} /> : <Bot size={16} />}
                </div>
                <div style={{ maxWidth: '74%', minWidth: 0, padding: '10px 14px', borderRadius: '12px', background: msg.role === 'user' ? 'rgba(232,121,249,0.08)' : 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.07)', fontSize: '0.88rem', wordBreak: 'break-word', lineHeight: '1.7', color: '#d1d5db' }}>
                  {msg.thinking !== undefined && msg.thinking.trim() && (
                    <MemoThinkingBlock content={msg.thinking.trim()} isStreaming={false} />
                  )}
                  {msg.role === 'assistant' ? (
                    <MemoAssistantContent content={msg.content} />
                  ) : (
                    <span style={{ whiteSpace: 'pre-wrap' }}>{msg.content}</span>
                  )}
                  {msg.role === 'user' && msg.ack === 'sending' && (
                    <div style={{ marginTop: '6px', display: 'flex', alignItems: 'center', gap: '5px', fontSize: '0.66rem', fontFamily: 'ui-monospace, monospace' }}>
                      <Loader2 size={10} style={{ animation: 'spin 1s linear infinite' }} color="#9ca3af" /> <span style={{ color: '#9ca3af' }}>sending…</span>
                    </div>
                  )}
                  {msg.role === 'user' && msg.ack === 'error' && (
                    <div style={{ marginTop: '6px', display: 'flex', alignItems: 'center', gap: '5px', fontSize: '0.66rem', fontFamily: 'ui-monospace, monospace' }}>
                      <AlertCircle size={11} color="#ef4444" /> <span style={{ color: '#ef4444' }}>failed</span>
                    </div>
                  )}
                  {msg.usage && msg.role === 'assistant' && (
                    <div style={{ marginTop: '8px', fontSize: '0.68rem', color: 'rgba(209,213,219,0.4)' }}>↑{msg.usage.inputTokens ?? '?'} / ↓{msg.usage.outputTokens ?? '?'} tok</div>
                  )}
                </div>
              </div>
            ))}

            {/* Permission / question prompts — the agent is blocked on you */}
            {pending.map(item => (
              <div key={item.requestId} style={{ display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px 14px', borderRadius: '10px', background: 'rgba(245,158,11,0.07)', border: '1px solid rgba(245,158,11,0.35)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#fbbf24', fontSize: '0.82rem', fontWeight: 600 }}>
                  <ShieldAlert size={15} /> {item.title}
                </div>

                {/* ask_user_question: render each question + its options, and a
                    submit button that sends every answer at once. */}
                {item.questions?.length ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    {item.questions.map(q => (
                      <div key={q.answerKey} style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                        {q.header && (
                          <div style={{ fontSize: '0.78rem', fontWeight: 600, color: '#e5e7eb' }}>{q.header}</div>
                        )}
                        {q.question && (
                          <div style={{ fontSize: '0.82rem', color: '#d1d5db', whiteSpace: 'pre-wrap' }}>{q.question}</div>
                        )}
                        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                          {q.options.map(opt => {
                            const draft = questionDrafts[item.requestId]?.[q.answerKey];
                            const selected = q.multiSelect ? Array.isArray(draft) && draft.includes(opt.label) : draft === opt.label;
                            return (
                              <button
                                key={opt.label}
                                onClick={() => selectQuestionAnswer(item.requestId, q.answerKey, opt.label, q.multiSelect)}
                                title={opt.description || undefined}
                                aria-pressed={selected}
                                style={{
                                  ...(selected ? btnStyle(accent) : ghostBtnStyle()),
                                  ...(selected ? {} : { background: 'rgba(255,255,255,0.04)' }),
                                  textAlign: 'left',
                                }}
                              >
                                {q.multiSelect && (selected ? <CheckCircle2 size={13} /> : <Circle size={13} />)}
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                    <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '2px' }}>
                      <span style={{ fontSize: '0.78rem', fontWeight: 600, color: '#e5e7eb' }}>Add a note or comment</span>
                      <textarea
                        value={questionNotes[item.requestId] ?? ''}
                        onChange={event => setQuestionNotes(prev => ({ ...prev, [item.requestId]: event.target.value }))}
                        placeholder="Optional context for the agent"
                        rows={3}
                        style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', minHeight: 68, padding: '8px 9px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.14)', background: 'rgba(0,0,0,0.2)', color: '#e5e7eb', font: 'inherit', fontSize: '0.8rem', lineHeight: 1.45 }}
                      />
                    </label>
                    <div style={{ display: 'flex', gap: '8px', marginTop: '2px' }}>
                      <button
                        onClick={() => void respondToInteraction(item, 'proceed_once')}
                        disabled={!item.questions.every(q => {
                          const answer = questionDrafts[item.requestId]?.[q.answerKey];
                          return Array.isArray(answer) ? answer.length > 0 : Boolean(answer);
                        })}
                        style={{ ...btnStyle(accent), ...((!item.questions.every(q => {
                          const answer = questionDrafts[item.requestId]?.[q.answerKey];
                          return Array.isArray(answer) ? answer.length > 0 : Boolean(answer);
                        })) ? { opacity: 0.5, cursor: 'not-allowed' } : {}) }}
                      >
                        <Send size={13} /> Submit answers
                      </button>
                      <button onClick={() => void respondToInteraction(item)} style={{ ...ghostBtnStyle(), color: '#fca5a5', borderColor: 'rgba(239,68,68,0.35)' }}>Cancel</button>
                    </div>
                  </div>
                ) : (
                  <>
                    {item.detail && (
                      <div style={{ fontSize: '0.78rem', color: 'rgba(209,213,219,0.75)', fontFamily: 'ui-monospace, monospace', whiteSpace: 'pre-wrap', maxHeight: 320, overflowY: 'auto' }}>
                        {item.detail}
                      </div>
                    )}
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                      {item.options.length > 0
                        ? item.options.map(opt => (
                            <button key={opt.optionId} onClick={() => void respondToInteraction(item, opt.optionId)} style={btnStyle(accent)}>
                              {opt.label}
                            </button>
                          ))
                        : (
                          <>
                            <button onClick={() => void respondToInteraction(item, 'proceed_once')} style={btnStyle(accent)}>Allow</button>
                            <button onClick={() => void respondToInteraction(item, 'proceed_always')} style={ghostBtnStyle()}>Always allow</button>
                          </>
                        )}
                      <button onClick={() => void respondToInteraction(item)} style={{ ...ghostBtnStyle(), color: '#fca5a5', borderColor: 'rgba(239,68,68,0.35)' }}>Deny</button>
                    </div>
                  </>
                )}
              </div>
            ))}

            {error && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 12px', borderRadius: '8px', background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.2)', color: '#fca5a5', fontSize: '0.82rem' }}>
                <AlertCircle size={14} /> {error}
              </div>
            )}
            <div ref={chatEndRef} aria-hidden="true" />
          </div>

          {showScrollToLatest && (
            <button
              type="button"
              onClick={() => scrollChatToBottom('smooth')}
              aria-label="Scroll to latest message"
              title="Scroll to latest message"
              style={{ position: 'absolute', right: 24, bottom: toolActivityHeight + 76, zIndex: 4, width: 34, height: 34, borderRadius: '50%', border: `1px solid ${accent}`, background: themeDefaults.surface, color: accent, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', boxShadow: '0 8px 24px rgba(0,0,0,0.28)' }}
            >
              <ChevronDown size={18} />
            </button>
          )}

          {/* Composer */}
          <div style={{ padding: '12px 20px', borderTop: '1px solid rgba(255,255,255,0.06)' }}>
            <input ref={attachmentInputRef} type="file" multiple hidden onChange={event => {
              const selected = Array.from(event.target.files || []);
              setAttachments(current => [...current, ...selected]);
              event.target.value = '';
            }} />
            {attachments.length > 0 && (
              <div aria-label="Attachments" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 9 }}>
                {attachments.map((file, index) => (
                  <span key={`${file.name}-${file.lastModified}-${index}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, maxWidth: '100%', padding: '5px 7px', border: `1px solid ${themeDefaults.border}`, borderRadius: 5, color: themeDefaults.foreground, fontSize: '0.73rem' }}>
                    <FileText size={13} style={{ flexShrink: 0 }} /><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{file.name}</span>
                    <button type="button" onClick={() => setAttachments(current => current.filter((_, i) => i !== index))} disabled={sendingAttachment} aria-label={`Remove ${file.name}`} title={`Remove ${file.name}`} style={{ background: 'none', border: 0, color: 'inherit', cursor: 'pointer', padding: 0, display: 'flex' }}><X size={13} /></button>
                  </span>
                ))}
              </div>
            )}
            {pendingModelSwitch?.sessionId === activeSessionId && (
              <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 9, color: modelSwitchBlocked ? '#fca5a5' : accent, fontSize: '0.74rem' }}>
                {modelSwitching ? <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} /> : <Bot size={13} />}
                <span style={{ flex: 1, overflowWrap: 'anywhere' }}>
                  {modelSwitchBlocked ? 'Model switch needs attention' : modelSwitching ? 'Switching model…' : 'Switching when this turn finishes'}: {pendingModelSwitch.modelId}
                </span>
                {modelSwitchBlocked && (
                  <button type="button" onClick={() => setModelSwitchBlocked(false)} style={ghostBtnStyle()} title="Retry model switch"><RefreshCw size={13} /> Retry</button>
                )}
                <button type="button" onClick={() => {
                  if (modelSwitchInFlightRef.current || !activeSessionId) return;
                  try { sessionStorage.removeItem(pendingModelKey(activeSessionId)); } catch { /* Storage is optional. */ }
                  setPendingModelSwitch(null);
                  setModelSwitchBlocked(false);
                }} disabled={modelSwitching} style={ghostBtnStyle()} title="Cancel model switch" aria-label="Cancel model switch"><X size={13} /></button>
              </div>
            )}
            <div style={{ display: 'flex', gap: '10px' }}>
              <textarea
                value={composer}
                onChange={e => setComposer(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }}
                placeholder={activeSessionId ? (pendingModelSwitch?.sessionId === activeSessionId ? 'Write your next message while the model switches…' : busy ? 'Agent is working — type to queue the next command…' : 'Tell the agent what to build…') : 'Create a session first'}
                disabled={!activeSessionId}
                rows={2}
                style={{ flex: 1, resize: 'none', background: 'rgba(255,255,255,0.03)', color: '#e5e7eb', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '10px', padding: '10px 12px', fontSize: '0.88rem', fontFamily: 'ui-monospace, monospace', outline: 'none' }}
              />
              <button type="button" onClick={() => attachmentInputRef.current?.click()} disabled={!activeSessionId || sendingAttachment} aria-label="Attach files or images" title="Attach files or images" style={{ ...ghostBtnStyle(), alignSelf: 'flex-end', width: 38, height: 38, justifyContent: 'center' }}><Plus size={18} /></button>
              <button onClick={() => void send()} disabled={!activeSessionId || (!composer.trim() && !attachments.length) || pendingModelSwitch?.sessionId === activeSessionId || modelSwitching || sendingAttachment} style={{ ...btnStyle(accent), alignSelf: 'flex-end' }} title={pendingModelSwitch?.sessionId === activeSessionId ? 'Available after the model switch completes' : undefined}>
                {sendingAttachment ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <Send size={14} />} {sendingAttachment ? 'Uploading' : pendingModelSwitch?.sessionId === activeSessionId ? 'Waiting' : busy ? 'Queue' : 'Run'}
              </button>
            </div>
          </div>

          {/* Tool activity — inline record of what the agent did. Height is
              drag-resizable (grab the divider and pull up/down). */}
          <div
            onPointerDown={beginToolActivityResize}
            style={{ height: 8, cursor: 'ns-resize', borderTop: '1px solid rgba(255,255,255,0.06)', background: 'rgba(255,255,255,0.02)', display: 'flex', alignItems: 'center', justifyContent: 'center', touchAction: 'none' }}
            title="Drag up/down to resize tool activity"
          >
            <div style={{ width: 40, height: 3, borderRadius: 2, background: 'rgba(209,213,219,0.3)' }} />
          </div>
          <div style={{ borderTop: '1px solid rgba(255,255,255,0.06)', height: toolActivityHeight, flexShrink: 0, display: 'flex', flexDirection: 'column' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 20px', color: 'rgba(209,213,219,0.7)', fontFamily: 'ui-monospace, monospace', fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
              <Wrench size={13} /> tool activity
              <span style={{ color: 'rgba(209,213,219,0.35)', textTransform: 'none', letterSpacing: 0 }}>
                {toolActivity.length > 0 ? `(${toolActivity.length})` : ''}
              </span>
            </div>
            <div style={{ flex: 1, overflowY: 'auto', padding: '0 20px 10px', background: 'rgba(0,0,0,0.3)', fontFamily: 'ui-monospace, monospace', fontSize: '0.76rem' }}>
              {(changedFilePaths.length > 0 || latestWorkDiff || verificationRecords.length > 0) && (
                <section aria-label="Work summary" style={{ margin: '5px 0 9px', padding: '8px 10px', border: '1px solid rgba(255,255,255,0.09)', borderRadius: 5, background: 'rgba(255,255,255,0.025)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#e5e7eb', fontSize: '0.7rem', fontWeight: 600, marginBottom: 5 }}><FileText size={12} color={accent} /> Work summary</div>
                  {latestWorkDiff && <div style={{ color: 'rgba(209,213,219,0.72)', fontSize: '0.67rem', marginBottom: 4 }}>
                    Latest checkpoint: {latestWorkDiff.diffStats.filesChanged} files · +{latestWorkDiff.diffStats.insertions} / −{latestWorkDiff.diffStats.deletions}
                  </div>}
                  {changedFilePaths.length > 0 && <div style={{ color: 'rgba(209,213,219,0.68)', fontSize: '0.66rem', lineHeight: 1.5, overflowWrap: 'anywhere' }}>
                    Tool-identified paths: {changedFilePaths.slice(0, 5).map(path => path === workspace ? '.' : path.slice(workspace.replace(/\/$/, '').length + 1)).join(', ')}{changedFilePaths.length > 5 ? `, +${changedFilePaths.length - 5} more` : ''}
                  </div>}
                  {changedFilePaths.length === 0 && toolActivity.some(item => previewCheckpointOf(item) === null && isMutatingTool(item.toolName)) && <div style={{ color: 'rgba(209,213,219,0.45)', fontSize: '0.65rem' }}>Workspace-changing tools ran; individual file paths were not present in their recorded inputs.</div>}
                  {verificationRecords.slice(-2).reverse().map(record => {
                    const stale = isVerificationStale(record, workspaceMutation);
                    const passed = record.exitCode === 0;
                    return <details key={record.id} style={{ marginTop: 5, color: stale ? '#fbbf24' : passed ? '#86efac' : '#fca5a5', fontSize: '0.66rem' }}>
                      <summary style={{ cursor: 'pointer', overflowWrap: 'anywhere' }}>{passed ? 'Passed' : record.exitCode === null ? 'No exit result' : 'Failed'}{stale ? ' · stale' : ''} · {record.command}{record.exitCode !== null ? ` · exit ${record.exitCode}` : ''}</summary>
                      <pre style={{ margin: '4px 0 0', maxHeight: 90, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: 'rgba(209,213,219,0.62)' }}>{record.output || '(no output)'}</pre>
                    </details>;
                  })}
                </section>
              )}
              {toolActivity.length === 0 && <div style={{ color: 'rgba(209,213,219,0.3)', padding: '6px 0' }}>— no tool activity yet —</div>}
              {visibleToolActivity.map((t, reversedIndex) => {
                t = { ...t, status: activityDisplayStatus(t.status, sessionStatus?.hasActivePrompt === false && !busy && t.startedAt !== undefined && t.startedAt <= (sessionStatus.observedAt ?? 0), liveStatus === 'stopped') };
                const originalIndex = toolActivity.length - reversedIndex - 1;
                const checkpoint = previewCheckpointOf(t);
                const previousCheckpoint = checkpoint && expandedTool === t.id ? toolActivity.slice(0, originalIndex).reverse().map(previewCheckpointOf).find((item): item is PreviewCheckpoint => item !== null) : null;
                const active = t.status === 'in_progress' || t.status === 'running';
                const durationSeconds = t.startedAt === undefined ? null : Math.max(0, Math.floor(((active ? runClock : t.updatedAt ?? t.startedAt) - t.startedAt) / 1000));
                const duration = durationSeconds === null ? '' : `${Math.floor(durationSeconds / 60)}:${String(durationSeconds % 60).padStart(2, '0')}`;
                const expandable = Boolean(t.detail || t.rawInput !== undefined || t.rawOutput);
                return (
                  <div key={t.id} style={{ padding: '6px 0', borderBottom: '1px solid rgba(255,255,255,0.055)' }}>
                    <button
                      type="button"
                      onClick={() => expandable && setExpandedTool(expandedTool === t.id ? null : t.id)}
                      aria-expanded={expandedTool === t.id}
                      style={{ width: '100%', display: 'grid', gridTemplateColumns: '14px minmax(0, 1fr) auto', gap: '7px', alignItems: 'start', textAlign: 'left', cursor: expandable ? 'pointer' : 'default', background: 'transparent', border: 0, padding: 0, color: 'inherit' }}
                    >
                      <span style={{ color: activityColor(t.status), paddingTop: 1, flexShrink: 0 }}>{activityGlyph(t.status)}</span>
                      <span style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <span style={{ color: '#e5e7eb', lineHeight: 1.45, overflowWrap: 'anywhere', display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: expandedTool === t.id ? 'unset' : 2, overflow: 'hidden' }}>{t.title}</span>
                        <span style={{ display: 'flex', flexWrap: 'wrap', gap: 7, color: 'rgba(209,213,219,0.48)', fontSize: '0.66rem', lineHeight: 1.4 }}>
                          {t.toolName && <span>{t.toolName}</span>}
                          {t.startedAt !== undefined && <span title={`Started ${new Date(t.startedAt).toLocaleString()}${t.updatedAt && t.updatedAt !== t.startedAt ? `; updated ${new Date(t.updatedAt).toLocaleString()}` : ''}`}>{formatActivityTime(t.startedAt)} · {duration}</span>}
                        </span>
                      </span>
                      <span style={{ color: activityColor(t.status), fontSize: '0.66rem', whiteSpace: 'nowrap', paddingTop: 1 }}>{t.status === 'in_progress' ? 'running' : t.status}</span>
                    </button>
                    {expandedTool === t.id && (
                      checkpoint ? (
                        <div style={{ margin: '7px 0 3px 21px', padding: 9, background: 'rgba(255,255,255,0.035)', border: '1px solid rgba(255,255,255,0.07)', borderRadius: 5, color: 'rgba(209,213,219,0.82)', fontSize: '0.7rem', lineHeight: 1.5 }}>
                          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', overflowWrap: 'anywhere', color: 'rgba(209,213,219,0.56)', marginBottom: 6 }}>
                            <span>{new Date(checkpoint.capturedAt).toLocaleString()}</span><span>{checkpoint.url}</span><span>{checkpoint.device} · {checkpoint.width}×{checkpoint.height}</span><span>Vision: {checkpoint.visionModel}</span>
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: previousCheckpoint && !isPhone ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)', gap: 8 }}>
                            {previousCheckpoint && <figure style={{ margin: 0, minWidth: 0 }}><figcaption style={{ color: 'rgba(209,213,219,0.52)', marginBottom: 3, overflowWrap: 'anywhere' }}>Previous · {new Date(previousCheckpoint.capturedAt).toLocaleString()} · {previousCheckpoint.device} · {previousCheckpoint.width}×{previousCheckpoint.height}<br />{previousCheckpoint.url}</figcaption><img src={`/api/coder/session/${activeSessionId}/attachment?path=${encodeURIComponent(previousCheckpoint.screenshotPath)}`} alt={`Previous ${previousCheckpoint.device} preview checkpoint`} style={{ display: 'block', width: '100%', maxHeight: 180, objectFit: 'contain', objectPosition: 'top', background: '#111' }} /></figure>}
                            <figure style={{ margin: 0, minWidth: 0 }}><figcaption style={{ color: 'rgba(209,213,219,0.52)', marginBottom: 3 }}>{previousCheckpoint ? 'Latest' : 'Captured page'}</figcaption><img src={`/api/coder/session/${activeSessionId}/attachment?path=${encodeURIComponent(checkpoint.screenshotPath)}`} alt={`${checkpoint.device} preview checkpoint at ${checkpoint.url}`} style={{ display: 'block', width: '100%', maxHeight: 220, objectFit: 'contain', objectPosition: 'top', background: '#111' }} /></figure>
                          </div>
                          <div style={{ marginTop: 7 }}><strong>Vision observation ({checkpoint.visionModel})</strong><div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{checkpoint.observation}</div></div>
                          <details style={{ marginTop: 6 }}><summary style={{ cursor: 'pointer' }}>Browser diagnostics · {checkpoint.diagnostics.length}</summary><pre style={{ margin: '4px 0 0', maxHeight: 120, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: checkpoint.diagnostics.length ? '#fcd34d' : 'rgba(209,213,219,0.5)' }}>{checkpoint.diagnostics.length ? checkpoint.diagnostics.map(entry => `[${entry.level}] ${entry.message}`).join('\n') : 'No browser errors were recorded at capture time.'}</pre></details>
                          <div style={{ marginTop: 5, color: 'rgba(209,213,219,0.42)', overflowWrap: 'anywhere' }}>Saved screenshot: {checkpoint.screenshotPath}</div>
                        </div>
                      ) : <pre style={{ margin: '6px 0 2px 21px', padding: '8px 10px', background: 'rgba(255,255,255,0.035)', border: '1px solid rgba(255,255,255,0.07)', borderRadius: 5, color: 'rgba(209,213,219,0.8)', fontFamily: 'ui-monospace, monospace', fontSize: '0.7rem', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 240, overflowY: 'auto' }}>
                        {t.rawInput !== undefined ? `Input\n${JSON.stringify(t.rawInput, null, 2)}\n\n` : ''}
                        {t.detail || t.rawOutput || '(Waiting for tool output…)'}
                        {t.rawOutput && t.detail && t.rawOutput !== t.detail ? `\n\nOutput\n${t.rawOutput}` : ''}
                      </pre>
                    )}
                  </div>
                );
              })}
              {olderToolCount > 0 && (
                <button type="button" onClick={() => setVisibleHistory({ sessionId: activeSessionId, messages: visibleMessageCount, tools: visibleToolCount + TOOL_HISTORY_PAGE_SIZE })} style={{ ...ghostBtnStyle(), margin: '8px auto', display: 'flex' }}>
                  Show earlier tool activity ({olderToolCount} remaining)
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Preview browser — device-switchable, AI-driven. */}
        {previewOpen && (
          <div
            data-testid="coder-preview-window"
            style={isPhone
              ? { position: 'fixed', inset: '56px 8px 8px', zIndex: 90, border: '1px solid rgba(255,255,255,0.12)', borderRadius: 8, background: '#0a0e17', boxShadow: '0 18px 55px rgba(0,0,0,0.55)', display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }
              : previewMaximized
                ? { position: 'fixed', inset: '8px', zIndex: 90, border: '1px solid rgba(255,255,255,0.12)', borderRadius: 8, background: '#0a0e17', boxShadow: '0 18px 55px rgba(0,0,0,0.55)', display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }
                : { position: 'fixed', zIndex: 90, top: previewWindowPosition?.y, left: previewWindowPosition?.x, right: previewWindowPosition ? undefined : 20, bottom: previewWindowPosition ? undefined : 20, width: previewWindowSize.width, height: previewWindowSize.height, maxWidth: 'calc(100vw - 16px)', maxHeight: 'calc(100vh - 16px)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 8, background: '#0a0e17', boxShadow: '0 18px 55px rgba(0,0,0,0.55)', display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }
            }
          >
            <div onPointerDown={beginPreviewWindowDrag} style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '10px 12px', borderBottom: '1px solid rgba(255,255,255,0.06)', flexWrap: 'wrap', cursor: isPhone || previewMaximized ? 'default' : 'grab', touchAction: 'none' }}>
              {!isPhone && <Grip size={14} style={{ color: 'rgba(209,213,219,0.38)', flexShrink: 0 }} />}
              <Globe size={13} style={{ color: accent }} />
              <span style={{ fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.08em', color: 'rgba(209,213,219,0.5)' }}>Preview</span>
              <div style={{ display: 'flex', gap: '2px', marginLeft: 8, background: 'rgba(255,255,255,0.03)', borderRadius: 6, padding: 2 }}>
                {(['desktop', 'tablet', 'mobile'] as const).map(d => (
                  <button
                    key={d}
                    onClick={() => {
                      previewDeviceManualRef.current = true;
                      setPreviewDevice(d);
                      // Auto-size the window to the selected device's viewport so
                      // the frame renders at full size instead of being scaled
                      // down inside a fixed window.
                      const vp = PREVIEW_VIEWPORTS[d];
                      const chromeH = 88; // header toolbar + address bar
                      const chromeW = 28; // window border + padding
                      setPreviewWindowSize({
                        width: Math.max(360, Math.min(window.innerWidth - 16, vp.width + chromeW)),
                        height: Math.max(360, Math.min(window.innerHeight - 16, vp.height + chromeH)),
                      });
                    }}
                    title={`${d} viewport`}
                    aria-pressed={previewDevice === d}
                    style={{
                      background: previewDevice === d ? 'rgba(34,211,238,0.15)' : 'transparent',
                      color: previewDevice === d ? accent : 'rgba(209,213,219,0.6)',
                      border: 'none', borderRadius: 4, padding: '3px 7px', fontSize: '0.66rem', cursor: 'pointer', textTransform: 'capitalize',
                    }}
                  >
                    {d}
                  </button>
                ))}
              </div>
              <span style={{ fontSize: '0.64rem', color: 'rgba(209,213,219,0.45)', fontFamily: 'ui-monospace, monospace', whiteSpace: 'nowrap' }}>
                {previewViewport.width}x{previewViewport.height}
              </span>
              {previewUrlManualRef.current && (
                <button onClick={followAgentPreview} title="Use the URL and device requested by the agent" style={{ display: 'inline-flex', alignItems: 'center', background: 'transparent', border: 'none', color: 'rgba(209,213,219,0.6)', cursor: 'pointer', padding: 2 }}>
                  <RefreshCw size={13} />
                </button>
              )}
              <button onClick={() => void sendPreviewToVision()} disabled={!previewCaptureUrl || !activeSessionId || previewCapturing} title={previewCaptureUrl ? 'Capture this viewport and ask the coding agent to inspect and fix it' : 'Vision capture is available for validated local previews'} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: 'rgba(34,211,238,0.1)', color: accent, border: '1px solid rgba(34,211,238,0.3)', borderRadius: 5, padding: '3px 6px', fontSize: '0.66rem', cursor: previewCaptureUrl && activeSessionId && !previewCapturing ? 'pointer' : 'default', opacity: previewCaptureUrl && activeSessionId && !previewCapturing ? 1 : 0.45 }}>
                {previewCapturing ? <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} /> : <Camera size={12} />} Vision
              </button>
              <button onClick={() => void inspectPreviewDiagnostics()} disabled={!previewCaptureUrl || previewDiagnosticsLoading} title={previewCaptureUrl ? 'Run the preview in Chromium and collect console, network, and page errors' : 'Runtime diagnostics are available for validated local previews'} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: previewDiagnosticsOpen ? 'rgba(245,158,11,0.14)' : 'transparent', color: previewDiagnosticsOpen ? '#fbbf24' : 'rgba(209,213,219,0.7)', border: '1px solid rgba(255,255,255,0.14)', borderRadius: 5, padding: '3px 6px', fontSize: '0.66rem', cursor: previewCaptureUrl && !previewDiagnosticsLoading ? 'pointer' : 'default', opacity: previewCaptureUrl && !previewDiagnosticsLoading ? 1 : 0.45 }}>
                {previewDiagnosticsLoading ? <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} /> : <Terminal size={12} />} Log
              </button>
              {!isPhone && <button onClick={() => setPreviewMaximized(value => !value)} title={previewMaximized ? 'Restore preview size' : 'Maximize preview'} style={{ display: 'inline-flex', alignItems: 'center', background: 'transparent', border: 'none', color: 'rgba(209,213,219,0.6)', cursor: 'pointer', padding: 2 }}>{previewMaximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}</button>}
              <button onClick={() => setPreviewOpen(false)} style={{ marginLeft: 'auto', background: 'transparent', border: 'none', color: 'rgba(209,213,219,0.5)', cursor: 'pointer', padding: 0 }}><X size={13} /></button>
            </div>
            <div style={{ display: 'flex', gap: '6px', padding: '8px 10px' }}>
              <input
                value={previewInput}
                onChange={e => editPreviewInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') applyPreview(previewInput, 'manual'); }}
                placeholder="http://127.0.0.1:5173"
                style={{ flex: 1, background: 'rgba(255,255,255,0.03)', color: '#e5e7eb', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '6px', padding: '5px 8px', fontSize: '0.72rem', fontFamily: 'ui-monospace, monospace', outline: 'none' }}
              />
              {previewInput && <button onClick={clearPreview} title="Clear preview URL" aria-label="Clear preview URL" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 28, padding: 0, background: 'transparent', color: 'rgba(209,213,219,0.65)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '6px', cursor: 'pointer' }}><X size={13} /></button>}
              <button onClick={() => { previewUrlManualRef.current = false; setPreviewUrl(''); void discoverPreview(); }} title="Detect running local web servers" aria-label="Detect running local web servers" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 28, padding: 0, background: 'transparent', color: 'rgba(209,213,219,0.65)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '6px', cursor: 'pointer' }}><RefreshCw size={13} /></button>
              <button onClick={() => applyPreview(previewInput, 'manual')} style={{ background: 'rgba(34,211,238,0.12)', color: accent, border: `1px solid ${accent}`, borderRadius: '6px', padding: '4px 10px', fontSize: '0.72rem', cursor: 'pointer' }}>Go</button>
            </div>
            {previewError && <div role="alert" style={{ margin: '0 10px 8px', padding: '6px 8px', fontSize: '0.7rem', color: '#fca5a5', background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.2)', borderRadius: 5 }}>{previewError}</div>}
            {previewDiagnosticsOpen && (
              <div style={{ margin: '0 10px 8px', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 5, overflow: 'hidden', background: 'rgba(0,0,0,0.25)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '5px 7px', borderBottom: '1px solid rgba(255,255,255,0.08)', color: 'rgba(209,213,219,0.7)', fontSize: '0.66rem', fontFamily: 'ui-monospace, monospace' }}>
                  <Terminal size={12} /> Runtime log {previewDiagnostics.length ? `(${previewDiagnostics.length})` : '(clean)'}
                  <button onClick={() => void copyPreviewDiagnostics()} title="Copy runtime log" style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 4, border: 'none', background: 'transparent', color: accent, cursor: 'pointer', fontSize: '0.65rem', padding: 1 }}><ClipboardCopy size={12} /> {previewDiagnosticsCopied ? 'Copied' : 'Copy'}</button>
                  <button onClick={() => setPreviewDiagnosticsOpen(false)} title="Close runtime log" style={{ display: 'inline-flex', border: 'none', background: 'transparent', color: 'rgba(209,213,219,0.55)', cursor: 'pointer', padding: 1 }}><X size={12} /></button>
                </div>
                <pre style={{ margin: 0, padding: '6px 8px', maxHeight: 142, overflow: 'auto', color: previewDiagnostics.length ? '#fcd34d' : 'rgba(209,213,219,0.48)', fontSize: '0.65rem', lineHeight: 1.45, fontFamily: 'ui-monospace, monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{previewDiagnostics.length ? previewDiagnostics.map(entry => `[${entry.level}] ${entry.message}`).join('\n') : 'No console, page, request, or HTTP errors were recorded.'}</pre>
              </div>
            )}
            <div ref={previewStageRef} style={{ flex: 1, minHeight: 0, position: 'relative', display: 'flex', justifyContent: 'center', alignItems: 'flex-start', overflow: 'auto', background: 'rgba(0,0,0,0.2)' }}>
              {previewUrl ? (
                <div
                  style={{
                    position: 'relative',
                    margin: '12px 0',
                    flexShrink: 0,
                    width: previewViewport.width * previewScale,
                    height: previewViewport.height * previewScale,
                  }}
                >
                  {activeSessionId && <CoderBrowser sessionId={activeSessionId} url={previewUrl} device={previewDevice} reloadKey={previewReloadKey} />}
                </div>
              ) : (
                <div style={{ margin: 'auto', textAlign: 'center', color: 'rgba(209,213,219,0.4)', fontSize: '0.8rem', padding: 20 }}>
                  <Globe size={28} style={{ margin: '0 auto 10px', color: accent, opacity: 0.5 }} />
                  No URL yet.
                  <br />
                  <span style={{ fontSize: '0.72rem' }}>Enter a local dev-server URL, or let the agent start one - it will appear here automatically.</span>
                </div>
              )}
            </div>
            {!isPhone && !previewMaximized && (
              <div data-testid="coder-preview-resize-handle" onPointerDown={beginPreviewWindowResize} title="Resize preview" style={{ position: 'absolute', right: 0, bottom: 0, width: 22, height: 22, display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end', padding: 3, color: 'rgba(209,213,219,0.5)', cursor: 'nwse-resize', touchAction: 'none' }}>
                <Grip size={13} style={{ transform: 'rotate(-45deg)' }} />
              </div>
            )}
          </div>
        )}

        {/* Session sidebar — retractable. On phone it overlays the chat; on
            desktop it sits inline and collapses to nothing when hidden. */}
        {sidebarOpen && (
          <div style={isPhone
            ? { position: 'fixed', top: 0, right: 0, bottom: 0, width: 336, maxWidth: '92vw', zIndex: 70, borderLeft: '1px solid rgba(255,255,255,0.08)', background: '#0a0e17', display: 'flex', flexDirection: 'column', boxShadow: '-12px 0 40px rgba(0,0,0,0.5)' }
            : { width: 260, borderLeft: '1px solid rgba(255,255,255,0.06)', display: 'flex', flexDirection: 'column', minHeight: 0, flexShrink: 0 }
          }>
            <div style={{ display: 'flex', alignItems: 'center', padding: isPhone ? '14px 16px 10px' : '12px 14px 10px', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
              <Terminal size={15} style={{ color: accent, marginRight: 7 }} />
              <span style={{ fontSize: '0.78rem', fontWeight: 700, letterSpacing: '0.05em', color: '#d1d5db', flex: 1 }}>Coding</span>
              {isPhone && <span title={daemonOnline ? 'Coder daemon online' : 'Coder daemon offline'} style={{ width: 8, height: 8, borderRadius: '50%', background: daemonOnline ? '#34d399' : '#f87171', marginRight: 12 }} />}
              <button onClick={() => setSidebarOpen(false)} title="Close sessions" style={{ background: 'transparent', border: 'none', color: 'rgba(209,213,219,0.5)', cursor: 'pointer', padding: 2 }}><X size={16} /></button>
            </div>
            <nav aria-label="Coding tools" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 6, padding: isPhone ? '12px 12px 10px' : '10px 12px 8px', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
              <button onClick={() => { setSettingsOpen(open => !open); void loadGitHubIntegration(); if (isPhone) setSidebarOpen(false); }} style={sidebarToolButtonStyle()}><Wrench size={14} /> Settings</button>
              <button onClick={() => { openProjects(); if (isPhone) setSidebarOpen(false); }} style={sidebarToolButtonStyle()}><GitBranch size={14} /> Projects</button>
              <button onClick={() => { openPreview(); if (isPhone) setSidebarOpen(false); }} style={sidebarToolButtonStyle()}><Globe size={14} /> Preview</button>
              <button onClick={() => { void openRewind(); if (isPhone) setSidebarOpen(false); }} disabled={!activeSessionId} style={sidebarToolButtonStyle()}><History size={14} /> Rewind</button>
              <button onClick={() => { void openFiles(); if (isPhone) setSidebarOpen(false); }} style={sidebarToolButtonStyle()}><Folder size={14} /> Files</button>
              <button onClick={() => { void openTasks(); if (isPhone) setSidebarOpen(false); }} style={sidebarToolButtonStyle()}><Terminal size={14} /> Tasks</button>
              <button onClick={() => { setSearchOpen(open => !open); if (isPhone) setSidebarOpen(false); }} style={sidebarToolButtonStyle()}><Search size={14} /> Search</button>
              <button onClick={openNewSession} style={{ ...sidebarToolButtonStyle(), color: accent, borderColor: `${accent}75`, background: `${accent}14` }}><Plus size={14} /> New</button>
            </nav>
            <div style={{ display: 'flex', alignItems: 'center', padding: '10px 14px 8px' }}>
              <span style={{ fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.08em', color: 'rgba(209,213,219,0.5)', flex: 1 }}>Sessions</span>
              <span style={{ fontSize: '0.68rem', color: 'rgba(209,213,219,0.36)', fontFamily: 'ui-monospace, monospace' }}>{sessions.length}</span>
            </div>
            <div style={{ flex: 1, overflowY: 'auto' }}>
            {sessions.length === 0 && <div style={{ padding: '14px', fontSize: '0.78rem', color: 'rgba(209,213,219,0.4)' }}>No sessions yet.</div>}
            {sessions.map(session => (
              <div key={session.id} onClick={() => { void loadSession(session.id); if (isPhone) setSidebarOpen(false); }} style={{ padding: '10px 14px', cursor: 'pointer', borderLeft: activeSessionId === session.id ? `3px solid ${accent}` : '3px solid transparent', background: activeSessionId === session.id ? 'rgba(34,211,238,0.06)' : 'transparent' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <ChevronRight size={12} style={{ color: 'rgba(209,213,219,0.4)' }} />
                  {renamingId === session.id ? (
                    <input
                      autoFocus
                      value={renameValue}
                      onChange={e => setRenameValue(e.target.value)}
                      onClick={e => e.stopPropagation()}
                      onKeyDown={e => {
                        if (e.key === 'Enter') { e.preventDefault(); void renameSession(session.id, renameValue); setRenamingId(null); }
                        else if (e.key === 'Escape') { setRenamingId(null); }
                      }}
                      onBlur={() => { void renameSession(session.id, renameValue); setRenamingId(null); }}
                      placeholder="Session name"
                      style={{ flex: 1, background: 'rgba(255,255,255,0.05)', color: '#e5e7eb', border: `1px solid ${accent}`, borderRadius: '6px', padding: '3px 6px', fontSize: '0.8rem', outline: 'none' }}
                    />
                  ) : (
                    <span
                      onClick={e => { e.stopPropagation(); setRenamingId(session.id); setRenameValue(session.title || ''); }}
                      title="Rename session"
                      style={{ fontSize: '0.8rem', color: '#e5e7eb', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    >
                      {session.title || session.id.slice(0, 8)}
                    </span>
                  )}
                  <button
                    onClick={e => { e.stopPropagation(); setRenamingId(session.id); setRenameValue(session.title || ''); }}
                    title="Rename session"
                    style={{ background: 'transparent', border: 'none', color: 'rgba(209,213,219,0.4)', cursor: 'pointer', padding: 0 }}
                  >
                    <Pencil size={12} />
                  </button>
                  <button onClick={e => { e.stopPropagation(); setSessionToDelete({ id: session.id, title: session.title || session.id.slice(0, 8) }); }} title={`Delete ${session.title || 'session'}`} aria-label={`Delete ${session.title || 'session'}`} style={{ background: 'transparent', border: 'none', color: 'rgba(239,68,68,0.6)', cursor: 'pointer', padding: 0 }}><Trash2 size={13} /></button>
                </div>
                <div style={{ fontSize: '0.68rem', color: 'rgba(209,213,219,0.4)', marginTop: '2px', fontFamily: 'ui-monospace, monospace' }}>{new Date(session.updatedAt || session.createdAt).toLocaleString()}</div>
              </div>
            ))}
          </div>
        </div>
        )}
      </div>

      {newSessionOpen && (
        <div onClick={() => { if (!newSessionPending) setNewSessionOpen(false); }} style={{ position: 'fixed', inset: 0, zIndex: 120, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, background: 'rgba(0,0,0,0.65)' }}>
          <form role="dialog" aria-modal="true" aria-labelledby="new-session-title" onClick={event => event.stopPropagation()} onSubmit={event => { event.preventDefault(); void createNewSession(); }} onKeyDown={event => { if (event.key === 'Escape' && !newSessionPending) setNewSessionOpen(false); }} style={{ width: 'min(460px, 100%)', padding: 20, border: `1px solid ${themeDefaults.border}`, borderRadius: 8, background: themeDefaults.surface, color: themeDefaults.foreground, boxShadow: '0 20px 60px rgba(0,0,0,0.45)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <h2 id="new-session-title" style={{ margin: 0, fontSize: '1rem' }}>New coding session</h2>
              <button type="button" aria-label="Close new session" disabled={newSessionPending} onClick={() => setNewSessionOpen(false)} style={{ background: 'transparent', color: 'inherit', border: 0, cursor: 'pointer' }}><X size={17} /></button>
            </div>
            <p style={{ margin: '12px 0', fontSize: '0.78rem', lineHeight: 1.5, opacity: 0.75, overflowWrap: 'anywhere' }}>Current directory: {workspace}</p>
            <label style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '9px 0', fontSize: '0.85rem', cursor: 'pointer' }}>
              <input type="radio" name="new-session-location" checked={newSessionLocation === 'same'} onChange={() => { setNewSessionLocation('same'); setNewSessionError(''); }} disabled={newSessionPending} /> Continue in this directory
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '9px 0', fontSize: '0.85rem', cursor: 'pointer' }}>
              <input type="radio" name="new-session-location" checked={newSessionLocation === 'sibling'} onChange={() => { setNewSessionLocation('sibling'); setNewSessionError(''); }} disabled={newSessionPending} /> Create a new directory beside it
            </label>
            {newSessionLocation === 'sibling' && (
              <div style={{ margin: '6px 0 12px' }}>
                <label htmlFor="new-session-directory" style={{ display: 'block', fontSize: '0.75rem', marginBottom: 6 }}>Directory name</label>
                <input id="new-session-directory" autoFocus required value={newDirectoryName} onChange={event => { setNewDirectoryName(event.target.value); setNewSessionError(''); }} disabled={newSessionPending} placeholder="new-directory" style={{ ...inputStyle(), width: '100%', boxSizing: 'border-box' }} />
                {newDirectoryName.trim() && <div style={{ marginTop: 6, fontSize: '0.7rem', opacity: 0.7, overflowWrap: 'anywhere' }}>{siblingWorkspacePath(workspace, newDirectoryName) || 'Invalid directory name'}</div>}
              </div>
            )}
            {newSessionError && <p role="alert" style={{ color: '#f87171', fontSize: '0.76rem', margin: '8px 0' }}>{newSessionError}</p>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button type="button" disabled={newSessionPending} onClick={() => setNewSessionOpen(false)} style={{ padding: '8px 12px', border: `1px solid ${themeDefaults.border}`, borderRadius: 5, background: 'transparent', color: 'inherit', cursor: 'pointer' }}>Cancel</button>
              <button type="submit" disabled={newSessionPending || (newSessionLocation === 'sibling' && !siblingWorkspacePath(workspace, newDirectoryName))} style={{ padding: '8px 12px', border: `1px solid ${accent}`, borderRadius: 5, background: accent, color: '#071016', cursor: 'pointer', opacity: newSessionPending ? 0.6 : 1 }}>{newSessionPending ? 'Creating...' : 'Start session'}</button>
            </div>
          </form>
        </div>
      )}

      {sessionToDelete && (
        <div onClick={() => { if (!deletingSessionId) setSessionToDelete(null); }} style={{ position: 'fixed', inset: 0, zIndex: 120, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, background: 'rgba(0,0,0,0.65)' }}>
          <div role="alertdialog" aria-modal="true" aria-labelledby="delete-session-title" aria-describedby="delete-session-description" onClick={e => e.stopPropagation()} onKeyDown={e => { if (e.key === 'Escape' && !deletingSessionId) setSessionToDelete(null); }} style={{ width: 'min(420px, 100%)', padding: 20, border: '1px solid rgba(255,255,255,0.16)', borderRadius: 8, background: '#111827', color: '#e5e7eb', boxShadow: '0 20px 60px rgba(0,0,0,0.55)' }}>
            <h2 id="delete-session-title" style={{ margin: 0, fontSize: '1rem' }}>Delete session?</h2>
            <p id="delete-session-description" style={{ margin: '12px 0 20px', fontSize: '0.85rem', lineHeight: 1.5, overflowWrap: 'anywhere', color: 'rgba(229,231,235,0.72)' }}>
              <strong style={{ color: '#e5e7eb' }}>{sessionToDelete.title}</strong> and its conversation history will be permanently deleted.
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button autoFocus disabled={Boolean(deletingSessionId)} onClick={() => setSessionToDelete(null)} style={{ padding: '8px 12px', border: '1px solid rgba(255,255,255,0.18)', borderRadius: 5, background: 'transparent', color: '#e5e7eb', cursor: deletingSessionId ? 'default' : 'pointer' }}>Cancel</button>
              <button disabled={Boolean(deletingSessionId)} onClick={() => {
                const id = sessionToDelete.id;
                if (!sessions.some(session => session.id === id)) { setSessionToDelete(null); return; }
                setDeletingSessionId(id);
                void deleteSession(id).finally(() => { setDeletingSessionId(null); setSessionToDelete(null); });
              }} style={{ padding: '8px 12px', border: '1px solid #dc2626', borderRadius: 5, background: '#b91c1c', color: '#fff', cursor: deletingSessionId ? 'default' : 'pointer' }}>
                {deletingSessionId ? 'Deleting…' : 'Delete session'}
              </button>
            </div>
          </div>
        </div>
      )}

      {shellOpen && daemonSessionId && <CoderTerminal sessionId={daemonSessionId} workspace={workspace} onClose={() => setShellOpen(false)} />}
      {shellOpen && !daemonSessionId && <div role="status" style={{ position: 'fixed', inset: '5dvh 3vw', zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#101418', color: '#e9eff0', border: '1px solid #57736d' }}>
        {error || 'Opening terminal...'}
        <button aria-label="Close terminal" onClick={() => setShellOpen(false)} style={{ position: 'absolute', top: 12, right: 12, background: 'none', color: 'inherit', border: 0, cursor: 'pointer' }}><X size={18} /></button>
      </div>}

      <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
    </div>
  );
}

function SettingField({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 200 }}>
      <span style={{ fontSize: '0.7rem', textTransform: 'uppercase', letterSpacing: '0.06em', color: 'rgba(209,213,219,0.55)' }}>{label}</span>
      {children}
      {hint && <span style={{ fontSize: '0.68rem', color: 'rgba(209,213,219,0.35)', maxWidth: 300 }}>{hint}</span>}
    </div>
  );
}

/** A labelled model dropdown for one orchestration role (main / vision / writer / UI). */
function ModelSlot({
  label,
  hint,
  value,
  models,
  loading,
  onChange,
  onOpen,
  requireVision = false,
  allowClear = true,
  theme,
  accent,
}: {
  label: string;
  hint: string;
  value: string;
  models: CoderModelOption[];
  loading: boolean;
  onChange: (id: string) => void;
  onOpen?: () => void;
  requireVision?: boolean;
  allowClear?: boolean;
  theme: 'midnight' | 'chatgpt' | 'sage';
  accent: string;
}) {
  const muted = theme === 'sage' ? '#587065' : '#9ca3af';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5, width: '100%', minWidth: 0 }}>
      <span style={{ fontSize: '0.72rem', fontWeight: 650, color: accent }}>{label}</span>
      <CoderModelPicker
        value={value}
        onChange={onChange}
        onOpen={onOpen}
        models={models}
        loading={loading}
        label={`${label} model`}
        placeholder={requireVision ? 'Auto (same provider)' : 'Same as main'}
        allowClear={allowClear}
        requireVision={requireVision}
        theme={theme}
        accent={accent}
      />
      <span style={{ fontSize: '0.68rem', color: muted, lineHeight: 1.4 }}>{hint}</span>
    </div>
  );
}

function inputStyle(): React.CSSProperties {
  return { background: 'rgba(255,255,255,0.03)', color: '#e5e7eb', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', padding: '6px 9px', fontSize: '0.75rem', fontFamily: 'ui-monospace, monospace', outline: 'none', width: 200 };
}

function btnStyle(accent: string): React.CSSProperties {
  return { display: 'flex', alignItems: 'center', gap: '6px', background: 'rgba(34,211,238,0.12)', color: accent, border: `1px solid ${accent}`, borderRadius: '8px', padding: '7px 12px', fontSize: '0.78rem', fontWeight: 600, cursor: 'pointer' };
}

function ghostBtnStyle(): React.CSSProperties {
  return { display: 'flex', alignItems: 'center', gap: '6px', background: 'transparent', color: 'rgba(209,213,219,0.7)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '8px', padding: '7px 12px', fontSize: '0.78rem', cursor: 'pointer' };
}

function menuButtonStyle(): React.CSSProperties {
  return { display: 'flex', alignItems: 'center', gap: 8, width: '100%', background: 'transparent', color: 'rgba(209,213,219,0.82)', border: 'none', borderRadius: 5, padding: '8px 9px', fontSize: '0.76rem', textAlign: 'left', cursor: 'pointer' };
}

function sidebarToolButtonStyle(): React.CSSProperties {
  return { display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, background: 'rgba(255,255,255,0.025)', color: 'rgba(209,213,219,0.78)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 6, padding: '8px 9px', fontSize: '0.74rem', cursor: 'pointer', textAlign: 'left' };
}
