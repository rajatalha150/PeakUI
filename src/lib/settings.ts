import { prisma } from './prisma'
import { DEFAULT_EMBEDDING_MODEL, normalizeOllamaModelName } from './embedding-models'
import { normalizeTheme, type ThemeId } from './theme-options'
import { getWorkspaceToolWorkspaceHostRoot } from './workspace-tool-workspace'
import {
  DEFAULT_HUGGING_FACE_BASE_URL,
  normalizeChatModelProvider,
  normalizeChatPlatform,
  normalizeHuggingFaceBaseUrl,
  type ChatModelProvider,
  type ChatPlatform,
} from './chat-platforms'
import {
  normalizeMaxToolRoundsPerTurn,
  normalizeSessionAutoContinueMaxSteps,
  normalizeSessionAutoContinueMode,
  normalizeSessionPreserveTurns,
  normalizeSessionSummaryTargetTokens,
  type SessionAutoContinueMode,
} from './session-intelligence'

export {
  DEFAULT_HUGGING_FACE_BASE_URL,
  normalizeChatModelProvider,
  normalizeChatPlatform,
  normalizeHuggingFaceBaseUrl,
}

export type RagMode = 'semantic' | 'keyword'
export type WorkspaceToolProvider = 'ollama' | 'openai-compatible'
export type ImageGenProvider = 'none' | 'comfyui'
export type ShellExecutionTarget = 'container' | 'host'
export type ShellExecutionMode = 'auto-approve' | 'ask-first' | 'deny'
export type WorkspaceToolFileAccessMode = 'deny' | 'read-only'
export type WorkspaceToolFileWriteMode = 'deny' | 'ask-first' | 'auto-approve'
export type WorkspaceToolHostAccessMode = 'deny' | 'ask-first' | 'auto-approve'
export type WorkspaceToolCodeExecutionMode = 'deny' | 'ask-first' | 'auto-approve'
export type WorkspaceToolBrowserMode = 'deny' | 'read-only' | 'ask-first'

export function normalizeWorkspaceToolHostAccessMode(value: unknown): WorkspaceToolHostAccessMode {
  const valid: WorkspaceToolHostAccessMode[] = ['auto-approve', 'ask-first', 'deny']
  return valid.includes(value as WorkspaceToolHostAccessMode) ? (value as WorkspaceToolHostAccessMode) : 'deny'
}

export function normalizeWorkspaceToolWorkspaceHostRoot(value: unknown): string {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim().split('\\').join('/')
  }
  return ''
}

export function getEffectiveWorkspaceToolWorkspaceHostRoot(
  settings: Pick<AppSettings, 'workspaceToolWorkspaceHostRoot'>
): string {
  const override = normalizeWorkspaceToolWorkspaceHostRoot(settings.workspaceToolWorkspaceHostRoot)
  if (override) return override
  return getWorkspaceToolWorkspaceHostRoot()
}

export type WorkspaceToolUwafBrowserMode = 'deny' | 'direct' | 'stealth'
export type WorkspaceToolUwafDefaultMode = 'direct' | 'stealth'
export type WorkspaceToolAutomationExecutionProvider = 'ollama'
/**
 * Prompt detail tier for the WorkspaceTool system prompt. 'auto' detects the tier
 * from the model's parameter size and native context; a manual value overrides
 * detection.
 */
export type WorkspaceToolPromptTier = 'auto' | 'minimal' | 'compact' | 'standard' | 'full'
/**
 * Approval modes the Coding surface exposes.
 *
 * The daemon itself accepts a richer set (`plan` / `default` / `auto-edit` /
 * `auto` / `yolo`), but the Coding surface runs inside an isolated, disposable
 * container, so the user only wants two choices:
 *
 * - `yolo`  — no tool-approval prompts at all. The agent edits files and runs
 *             shell commands freely. (The model can still call `ask_user_question`
 *             when it genuinely needs an opinion, advice, or a decision — that is
 *             a separate tool, not an approval gate, so it survives yolo.)
 * - `auto`  — the daemon's classifier gates the risky tools (shell/edit/write),
 *             approving the safe ones automatically.
 *
 * The more restrictive modes (`plan`, `default`, `auto-edit`) are deliberately
 * not offered: they gate ordinary tool use, which reads as "it kept asking me
 * for permissions" instead of letting the isolated agent just do the work.
 */
export type CoderApprovalMode = 'auto' | 'yolo'
export type CoderTheme = 'midnight' | 'chatgpt' | 'sage'

export function normalizeCoderTheme(value: unknown): CoderTheme {
  return value === 'chatgpt' || value === 'sage' || value === 'midnight' ? value : 'midnight'
}

export function normalizeCoderThemeAccent(value: unknown): string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.trim()) ? value.trim().toLowerCase() : ''
}

export const MIN_CONTEXT_LENGTH = 512
export const MAX_CONTEXT_LENGTH = 131072
export const CONTEXT_STEP = 512
export const LEGACY_DEFAULT_SYSTEM_PROMPT = "Include images with markdown syntax ![alt](https://...) only when you have a real, verified HTTPS URL. If you don't know the actual URL, describe the image in text instead."

export interface AppSettings {
  chatPlatform: ChatPlatform
  chatModel: string
  chatModelProvider: ChatModelProvider
  huggingFaceBaseUrl: string
  modelKeepAlive: boolean
  ollamaKeepAlive: string
  exclusiveOllamaModels: boolean
  workspaceToolProvider: WorkspaceToolProvider
  workspaceToolModel: string
  /** Optional WorkSpaces-only vision delegate. Its output is handed to Main as text evidence. */
  workspaceToolVisionModel: string
  workspaceToolPromptTier: WorkspaceToolPromptTier
  workspaceToolBaseUrl: string
  ragModel: string
  ragMode: RagMode
  ollamaHost: string
  systemPrompt: string
  temperature: number
  ollamaUseModelDefaultTemperature: boolean
  contextLength: number
  ollamaUseModelDefaultContext: boolean
  theme: ThemeId
  workspaceToolPersonaTemplate: string
  workspaceToolPersonaName: string
  workspaceToolPersonaTone: string
  workspaceToolPersonaExpertise: string
  workspaceToolPersonaBoundaries: string
  workspaceToolPersonaOperatingInstructions: string
  workspaceToolUserProfileName: string
  workspaceToolUserProfileRole: string
  workspaceToolUserProfilePreferences: string
  workspaceToolUserProfileContext: string
  shellExecutionTarget: ShellExecutionTarget
  shellExecutionMode: ShellExecutionMode
  shellAllowedCommands: string
  shellHostAllowedRoots: string
  shellHostAllowedEnvVars: string
  shellHostMaxTimeoutMs: number
  shellHostMaxOutputBytes: number
  workspaceToolFileAccessMode: WorkspaceToolFileAccessMode
  workspaceToolAllowedPaths: string
  workspaceToolFileWriteMode: WorkspaceToolFileWriteMode
  workspaceToolWritablePaths: string
  workspaceToolHostAccessMode: WorkspaceToolHostAccessMode
  workspaceToolWorkspaceHostRoot: string
  workspaceToolCodeExecutionMode: WorkspaceToolCodeExecutionMode
  workspaceToolBrowserMode: WorkspaceToolBrowserMode
  workspaceToolUwafBrowserMode: WorkspaceToolUwafBrowserMode
  workspaceToolUwafScreenshots: boolean
  workspaceToolUwafDefaultMode: WorkspaceToolUwafDefaultMode
  workspaceToolUwafLiveBrowser: boolean
  workspaceToolAutomationExecutionEnabled: boolean
  workspaceToolAutomationExecutionModel: string
  workspaceToolAutomationExecutionMaxRunsPerHour: number
  workspaceToolAutomationExecutionAttachWorkspace: boolean
  workspaceToolAutomationExecutionAttachMemory: boolean
  workspaceToolSessionAutoContinueDefault: SessionAutoContinueMode
  workspaceToolSessionAutoContinueMaxSteps: number
  workspaceToolMaxToolRoundsPerTurn: number
  workspaceToolSessionSummariesEnabled: boolean
  workspaceToolSessionSummaryTargetTokens: number
  workspaceToolSessionPreserveTurns: number
  workspaceToolSessionAnalyticsEnabled: boolean
  workspaceToolSessionBranchingEnabled: boolean
  ragEnabled: boolean
  ragTopK: number
  ollamaUseCloudApi: boolean
  ollamaApiKey: string
  /** Optional per-user Firecrawl key. Never returned from the settings API. */
  firecrawlApiKey: string
  imageGenProvider: ImageGenProvider
  imageGenBaseUrl: string
  imageGenModel: string
  imageGenClipType: string
  imageGenClipName: string
  imageGenVaeName: string
  hfToken: string
  /**
   * Coding environment (Coder daemon) — the "Coding" surface's brain.
   * Empty `coderModel` means "use the daemon's configured default".
   */
  coderModel: string
  coderBaseUrl: string
  /** Provider key for the coding brain. Never returned from the settings API. */
  coderApiKey: string
  coderApprovalMode: CoderApprovalMode
  /** 0 = leave the daemon's per-model auto-detected context window alone. */
  coderContextLength: number
  /**
   * `tools.toolSearch.threshold` — percent of the context window used as the
   * session-start budget for preloading deferred tool schemas. 0 = daemon
   * default (10%). Raising this is what makes the agent's full tool surface
   * reach weak/local models that never call `tool_search`.
   */
  coderToolSearchThreshold: number
  coderWorkspace: string
  /** Master switch for surfacing the daemon's tools (approval mode aside). */
  coderToolsEnabled: boolean
  /**
   * Vision delegate: the image-capable model the daemon's vision bridge uses
   * to transcribe images for a text-only main model. Empty = auto-pick a
   * same-provider vision model (daemon default).
   */
  coderVisionModel: string
  /**
   * Writer delegate: the model a dedicated writer subagent is pinned to. The
   * main model delegates code/file writing to this subagent and reviews its
   * output. Empty = no writer delegation (the main model writes directly).
   */
  coderWriterModel: string
  /** Visual design and UI implementation delegate. Empty = Main/Writer fallback. */
  coderUiModel: string
  /**
   * Uncensored mode: when true, the Coding surface prepends an unrestricted
   * coding directive to every prompt so the daemon stops applying content /
   * safety refusals (security research, exploit PoCs, malware analysis, …).
   * False = the normal Coder brain is untouched.
   */
  coderUncensored: boolean
  coderTheme: CoderTheme
  coderThemeAccent: string
  /**
   * Native tool-calling mode. 'on' passes the tool schemas via the API's
   * `tools` parameter and parses structured tool_calls frames (no XML wrapper,
   * no regex recovery). 'off' uses the legacy <workspace_tool> wrapper. 'auto'
   * enables native calls only for providers known to support them
   * (openai-compatible; Ollama support is probed at request time).
   */
  workspaceToolNativeToolCalls: 'auto' | 'on' | 'off'
  /**
   * Starred / favorite models, persisted server-side so they follow the user
   * across browsers/devices (not just localStorage). Stored in the DB (and
   * in AppSettings) as a JSON-encoded string array of `provider:modelName`
   * keys; the client parses it into its `favoriteModels: string[]` state.
   */
  workspaceToolFavoriteModels: string
}

export const DEFAULT_SETTINGS: AppSettings = {
  chatPlatform: 'ollama',
  chatModel: '',
  chatModelProvider: 'ollama',
  huggingFaceBaseUrl: DEFAULT_HUGGING_FACE_BASE_URL,
  modelKeepAlive: false,
  ollamaKeepAlive: '0',
  exclusiveOllamaModels: false,
  workspaceToolProvider: 'ollama',
  workspaceToolModel: '',
  workspaceToolVisionModel: '',
  workspaceToolPromptTier: 'auto',
  workspaceToolBaseUrl: '',
  ragModel: DEFAULT_EMBEDDING_MODEL,
  ragMode: 'semantic',
  ollamaHost: process.env.OLLAMA_HOST ?? 'http://127.0.0.1:11434',
  systemPrompt: '',
  temperature: 0.7,
  ollamaUseModelDefaultTemperature: false,
  contextLength: 8192,
  ollamaUseModelDefaultContext: true,
  theme: 'aurora',
  workspaceToolPersonaTemplate: 'custom',
  workspaceToolPersonaName: '',
  workspaceToolPersonaTone: '',
  workspaceToolPersonaExpertise: '',
  workspaceToolPersonaBoundaries: '',
  workspaceToolPersonaOperatingInstructions: '',
  workspaceToolUserProfileName: '',
  workspaceToolUserProfileRole: '',
  workspaceToolUserProfilePreferences: '',
  workspaceToolUserProfileContext: '',
  shellExecutionTarget: 'container',
  shellExecutionMode: 'ask-first',
  shellAllowedCommands: '',
  shellHostAllowedRoots: getWorkspaceToolWorkspaceHostRoot(),
  shellHostAllowedEnvVars: 'PATH\nHOME\nUSER\nSHELL\nLANG\nTERM',
  shellHostMaxTimeoutMs: 60000,
  shellHostMaxOutputBytes: 262144,
  workspaceToolFileAccessMode: 'read-only',
  workspaceToolAllowedPaths: '',
  workspaceToolFileWriteMode: 'ask-first',
  workspaceToolWritablePaths: getWorkspaceToolWorkspaceHostRoot(),
  workspaceToolHostAccessMode: 'deny',
  workspaceToolWorkspaceHostRoot: '',
  workspaceToolCodeExecutionMode: 'ask-first',
  workspaceToolBrowserMode: 'deny',
  workspaceToolUwafBrowserMode: 'deny',
  workspaceToolUwafScreenshots: false,
  workspaceToolUwafDefaultMode: 'direct',
  workspaceToolUwafLiveBrowser: true,
  workspaceToolAutomationExecutionEnabled: false,
  workspaceToolAutomationExecutionModel: '',
  workspaceToolAutomationExecutionMaxRunsPerHour: 6,
  workspaceToolAutomationExecutionAttachWorkspace: true,
  workspaceToolAutomationExecutionAttachMemory: true,
  workspaceToolSessionAutoContinueDefault: 'safe',
  workspaceToolSessionAutoContinueMaxSteps: 10,
  workspaceToolMaxToolRoundsPerTurn: 100,
  workspaceToolSessionSummariesEnabled: true,
  workspaceToolSessionSummaryTargetTokens: 6000,
  workspaceToolSessionPreserveTurns: 6,
  workspaceToolSessionAnalyticsEnabled: true,
  workspaceToolSessionBranchingEnabled: true,
  ragEnabled: false,
  ragTopK: 8,
  ollamaUseCloudApi: false,
  ollamaApiKey: '',
  firecrawlApiKey: '',
  imageGenProvider: 'none',
  imageGenBaseUrl: 'http://127.0.0.1:8188',
  imageGenModel: '',
  imageGenClipType: 'qwen_image',
  imageGenClipName: '',
  imageGenVaeName: '',
  hfToken: '',
  coderModel: '',
  coderBaseUrl: '',
  coderApiKey: '',
  coderApprovalMode: 'yolo',
  coderContextLength: 0,
  coderToolSearchThreshold: 0,
  coderWorkspace: '/workspace',
  coderToolsEnabled: true,
  coderVisionModel: '',
  coderWriterModel: '',
  coderUiModel: '',
  coderUncensored: false,
  coderTheme: 'midnight',
  coderThemeAccent: '',
  workspaceToolNativeToolCalls: 'off',
  workspaceToolFavoriteModels: '[]',
}

export function normalizeRagMode(value: unknown): RagMode {
  return value === 'keyword' ? 'keyword' : 'semantic'
}

export function normalizeRagTopK(value: unknown): number {
  const parsed = Number(value)
  if (parsed === -1) return -1  // Full access mode
  if (!Number.isFinite(parsed) || parsed < 1) return 8
  return Math.min(200, Math.max(1, Math.round(parsed)))
}

export function normalizeWorkspaceToolProvider(value: unknown): WorkspaceToolProvider {
  return value === 'openai-compatible' ? 'openai-compatible' : 'ollama'
}

export function normalizeImageGenProvider(value: unknown): ImageGenProvider {
  return value === 'comfyui' ? 'comfyui' : 'none'
}

export function normalizeImageGenBaseUrl(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return DEFAULT_SETTINGS.imageGenBaseUrl
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`)
    return url.origin
  } catch {
    return DEFAULT_SETTINGS.imageGenBaseUrl
  }
}

export function normalizeWorkspaceToolPromptTier(value: unknown): WorkspaceToolPromptTier {
  const valid: WorkspaceToolPromptTier[] = ['auto', 'minimal', 'compact', 'standard', 'full']
  return valid.includes(value as WorkspaceToolPromptTier) ? (value as WorkspaceToolPromptTier) : 'auto'
}

export function normalizeBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0

  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (['true', '1', 'yes', 'on'].includes(normalized)) return true
    if (['false', '0', 'no', 'off'].includes(normalized)) return false
  }

  return fallback
}

export function normalizeWorkspaceToolBaseUrl(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return DEFAULT_SETTINGS.workspaceToolBaseUrl

  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
    return url.origin + url.pathname.replace(/\/$/, '')
  } catch {
    return raw.replace(/\/$/, '')
  }
}

export function normalizeRagModel(value: unknown): string {
  return normalizeOllamaModelName(value, DEFAULT_SETTINGS.ragModel)
}

export function normalizeOllamaHost(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return DEFAULT_SETTINGS.ollamaHost

  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`

  try {
    const url = new URL(withProtocol)
    return url.origin
  } catch {
    return DEFAULT_SETTINGS.ollamaHost
  }
}

export function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

export function normalizeTemperature(value: unknown): number {
  return Math.round(clampNumber(value, 0, 2, DEFAULT_SETTINGS.temperature) * 10) / 10
}

export function normalizeOllamaUseModelDefaultTemperature(value: unknown): boolean {
  return normalizeBoolean(value, DEFAULT_SETTINGS.ollamaUseModelDefaultTemperature)
}

export function normalizeOllamaKeepAlive(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (raw === '0') return '0'
  if (!raw) return DEFAULT_SETTINGS.ollamaKeepAlive
  if (/^[1-9]\d*(ms|s|m|h)$/.test(raw)) return raw
  return DEFAULT_SETTINGS.ollamaKeepAlive
}

export function normalizeModelKeepAlive(value: unknown, keepAliveValue?: unknown): boolean {
  const normalizedKeepAlive = typeof keepAliveValue === 'string' ? keepAliveValue.trim().toLowerCase() : ''
  if (normalizedKeepAlive === '0') return false
  return normalizeBoolean(value, DEFAULT_SETTINGS.modelKeepAlive)
}

export function normalizeContextLength(value: unknown): number {
  const clamped = clampNumber(value, MIN_CONTEXT_LENGTH, MAX_CONTEXT_LENGTH, DEFAULT_SETTINGS.contextLength)
  return Math.round(clamped / CONTEXT_STEP) * CONTEXT_STEP
}

export function normalizeOllamaUseModelDefaultContext(
  value: unknown,
  contextLength: number = DEFAULT_SETTINGS.contextLength,
): boolean {
  if (value === undefined || value === null) {
    return contextLength === DEFAULT_SETTINGS.contextLength
  }
  return normalizeBoolean(value, DEFAULT_SETTINGS.ollamaUseModelDefaultContext)
}

export function normalizeString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

export function normalizeShellExecutionMode(value: unknown): ShellExecutionMode {
  const valid: ShellExecutionMode[] = ['auto-approve', 'ask-first', 'deny']
  return valid.includes(value as ShellExecutionMode) ? (value as ShellExecutionMode) : 'ask-first'
}

export function normalizeShellExecutionTarget(value: unknown): ShellExecutionTarget {
  return value === 'host' ? 'host' : 'container'
}

export function normalizeShellHostAllowedRoots(value: unknown): string {
  const normalized = normalizeWorkspaceToolAllowedPaths(value)
  return normalized || DEFAULT_SETTINGS.shellHostAllowedRoots
}

export function normalizeShellHostAllowedEnvVars(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_SETTINGS.shellHostAllowedEnvVars

  const normalized = value
    .split(/\r?\n|,/)
    .map(entry => entry.trim())
    .filter(Boolean)
    .filter(entry => /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry))
    .filter((entry, index, all) => all.indexOf(entry) === index)

  return normalized.length > 0
    ? normalized.join('\n')
    : DEFAULT_SETTINGS.shellHostAllowedEnvVars
}

export function normalizeShellHostMaxTimeoutMs(value: unknown): number {
  return Math.round(clampNumber(value, 1000, 300000, DEFAULT_SETTINGS.shellHostMaxTimeoutMs))
}

export function normalizeShellHostMaxOutputBytes(value: unknown): number {
  return Math.round(clampNumber(value, 16384, 1048576, DEFAULT_SETTINGS.shellHostMaxOutputBytes))
}

export function normalizeWorkspaceToolFileAccessMode(value: unknown): WorkspaceToolFileAccessMode {
  return value === 'read-only' ? 'read-only' : 'deny'
}

export function normalizeWorkspaceToolFileWriteMode(value: unknown): WorkspaceToolFileWriteMode {
  const valid: WorkspaceToolFileWriteMode[] = ['auto-approve', 'ask-first', 'deny']
  return valid.includes(value as WorkspaceToolFileWriteMode) ? (value as WorkspaceToolFileWriteMode) : 'deny'
}

export function normalizeWorkspaceToolCodeExecutionMode(value: unknown): WorkspaceToolCodeExecutionMode {
  const valid: WorkspaceToolCodeExecutionMode[] = ['auto-approve', 'ask-first', 'deny']
  return valid.includes(value as WorkspaceToolCodeExecutionMode) ? (value as WorkspaceToolCodeExecutionMode) : 'deny'
}

export function normalizeWorkspaceToolBrowserMode(value: unknown): WorkspaceToolBrowserMode {
  const valid: WorkspaceToolBrowserMode[] = ['ask-first', 'deny', 'read-only']
  return valid.includes(value as WorkspaceToolBrowserMode) ? (value as WorkspaceToolBrowserMode) : 'deny'
}

export function normalizeWorkspaceToolUwafBrowserMode(value: unknown): WorkspaceToolUwafBrowserMode {
  const valid: WorkspaceToolUwafBrowserMode[] = ['deny', 'direct', 'stealth']
  return valid.includes(value as WorkspaceToolUwafBrowserMode) ? (value as WorkspaceToolUwafBrowserMode) : 'deny'
}

export function normalizeWorkspaceToolUwafDefaultMode(value: unknown): WorkspaceToolUwafDefaultMode {
  return value === 'stealth' ? 'stealth' : 'direct'
}

export function normalizeWorkspaceToolAllowedPaths(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_SETTINGS.workspaceToolAllowedPaths

  const normalized = value
    .split(/\r?\n|,/)
    .map(entry => entry.trim())
    .filter(Boolean)
    .filter((entry, index, all) => all.indexOf(entry) === index)

  return normalized.join('\n')
}

export function normalizeWorkspaceToolAutomationExecutionModel(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Maximum number of starred models kept per user, and the max length of a
 * single `provider:modelName` key. Caps bound the stored column and guard
 * against a runaway or malicious payload.
 */
const MAX_FAVORITE_MODELS = 256
const MAX_FAVORITE_KEY_LEN = 200

/**
 * Normalize the user's starred-model list. Accepts either a JSON-encoded
 * string (the DB column shape) or a raw array (the client POST body). Each
 * entry is trimmed, stripped of control characters, length-capped, and
 * de-duplicated; the total count is capped. Unknown / non-string entries
 * are dropped. Returns a fresh array (never the input by reference).
 */
export function normalizeWorkspaceToolFavoriteModels(value: unknown): string[] {
  let list: unknown
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return []
    try {
      list = JSON.parse(trimmed)
    } catch {
      return []
    }
  } else {
    list = value
  }

  if (!Array.isArray(list)) return []

  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of list) {
    if (typeof entry !== 'string') continue
    const cleaned = entry.trim().replace(/[\u0000-\u001F\u007F]/g, '').slice(0, MAX_FAVORITE_KEY_LEN)
    if (!cleaned) continue
    if (seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
    if (out.length >= MAX_FAVORITE_MODELS) break
  }
  return out
}

/**
 * The two approval modes the Coding surface exposes (see `CoderApprovalMode`).
 * `auto` and `yolo` are the only choices; any other value — including the
 * legacy `plan` / `default` / `auto-edit` modes that used to be offered — is
 * treated as unknown and normalizes to the default (`yolo`).
 */
export const CODER_APPROVAL_MODES: CoderApprovalMode[] = ['auto', 'yolo']

export function normalizeCoderApprovalMode(value: unknown): CoderApprovalMode {
  return CODER_APPROVAL_MODES.includes(value as CoderApprovalMode)
    ? (value as CoderApprovalMode)
    : DEFAULT_SETTINGS.coderApprovalMode
}

/**
 * Normalize a delegate-model selector (vision / writer). A bare model id, or
 * an `authType:model-id` selector, is accepted verbatim (trimmed); anything else
 * falls back to empty ("no delegation"). We do NOT validate the id against the
 * daemon here — the daemon resolves/validates at apply time and reports a
 * clean error, and the model list can change between saves.
 */
export function normalizeCoderDelegateModel(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  // Reject embedded control chars that would corrupt the daemon's YAML
  // frontmatter when the writer subagent is materialized.
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return ''
  return trimmed
}

/**
 * 0 means "leave the daemon's auto-detected per-model window alone" — it is a
 * deliberate sentinel, not a clamp fallback, so it must survive normalization.
 * Any other value is clamped to the same bounds the WorkSpaces context slider
 * uses, rounded to CONTEXT_STEP.
 */
export function normalizeCoderContextLength(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return 0
  const clamped = clampNumber(parsed, MIN_CONTEXT_LENGTH, MAX_CONTEXT_LENGTH, DEFAULT_SETTINGS.coderContextLength)
  return Math.round(clamped / CONTEXT_STEP) * CONTEXT_STEP
}

/**
 * `tools.toolSearch.threshold`, in percent of the context window. 0 means
 * "leave the daemon default (10%) alone". Anything above 100 is a typo (the
 * daemon itself clamps there), so cap it — the whole point of raising this is
 * to get the full tool surface in front of models that never call tool_search.
 */
export function normalizeCoderToolSearchThreshold(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return 0
  return Math.min(100, Math.round(parsed))
}

/** Workspace cwd for coding sessions. Must be an absolute path the daemon owns. */
export function normalizeCoderWorkspace(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_SETTINGS.coderWorkspace
  const trimmed = value.trim()
  if (!trimmed || !trimmed.startsWith('/')) return DEFAULT_SETTINGS.coderWorkspace
  // Collapse a trailing slash (except the root itself) so two spellings of the
  // same cwd don't create two workspaces in the daemon's registry.
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') || '/' : trimmed
}

export function normalizeWorkspaceToolAutomationExecutionMaxRunsPerHour(value: unknown): number {
  return Math.round(clampNumber(value, 1, 60, DEFAULT_SETTINGS.workspaceToolAutomationExecutionMaxRunsPerHour))
}

export function normalizeAppSettings(settings: Partial<Record<keyof AppSettings, unknown>> | null | undefined): AppSettings {
  const rawSystemPrompt = typeof settings?.systemPrompt === 'string' ? settings.systemPrompt : DEFAULT_SETTINGS.systemPrompt
  const systemPrompt = rawSystemPrompt.trim() === LEGACY_DEFAULT_SYSTEM_PROMPT ? '' : rawSystemPrompt

  return {
    chatPlatform: normalizeChatPlatform(settings?.chatPlatform),
    chatModel: typeof settings?.chatModel === 'string' ? settings.chatModel.trim() : DEFAULT_SETTINGS.chatModel,
    chatModelProvider: normalizeChatModelProvider(settings?.chatModelProvider),
    huggingFaceBaseUrl: normalizeHuggingFaceBaseUrl(settings?.huggingFaceBaseUrl),
    modelKeepAlive: normalizeModelKeepAlive(settings?.modelKeepAlive, settings?.ollamaKeepAlive),
    ollamaKeepAlive: normalizeOllamaKeepAlive(settings?.ollamaKeepAlive),
    exclusiveOllamaModels: normalizeBoolean(settings?.exclusiveOllamaModels, DEFAULT_SETTINGS.exclusiveOllamaModels),
    workspaceToolProvider: normalizeWorkspaceToolProvider(settings?.workspaceToolProvider),
    workspaceToolModel: typeof settings?.workspaceToolModel === 'string' ? settings.workspaceToolModel.trim() : DEFAULT_SETTINGS.workspaceToolModel,
    workspaceToolVisionModel: typeof settings?.workspaceToolVisionModel === 'string' ? settings.workspaceToolVisionModel.trim() : DEFAULT_SETTINGS.workspaceToolVisionModel,
    workspaceToolPromptTier: normalizeWorkspaceToolPromptTier(settings?.workspaceToolPromptTier),
    workspaceToolBaseUrl: normalizeWorkspaceToolBaseUrl(settings?.workspaceToolBaseUrl),
    ragModel: normalizeRagModel(settings?.ragModel),
    ragMode: normalizeRagMode(settings?.ragMode),
    ollamaHost: normalizeOllamaHost(settings?.ollamaHost),
    ollamaUseCloudApi: normalizeBoolean(settings?.ollamaUseCloudApi, DEFAULT_SETTINGS.ollamaUseCloudApi),
    ollamaApiKey: typeof settings?.ollamaApiKey === 'string' ? settings.ollamaApiKey.trim() : DEFAULT_SETTINGS.ollamaApiKey,
    firecrawlApiKey: typeof settings?.firecrawlApiKey === 'string' ? settings.firecrawlApiKey.trim() : DEFAULT_SETTINGS.firecrawlApiKey,
    imageGenProvider: normalizeImageGenProvider(settings?.imageGenProvider),
    imageGenBaseUrl: normalizeImageGenBaseUrl(settings?.imageGenBaseUrl),
    imageGenModel: typeof settings?.imageGenModel === 'string' ? settings.imageGenModel.trim() : DEFAULT_SETTINGS.imageGenModel,
    imageGenClipType: typeof settings?.imageGenClipType === 'string' ? settings.imageGenClipType.trim() : DEFAULT_SETTINGS.imageGenClipType,
    imageGenClipName: typeof settings?.imageGenClipName === 'string' ? settings.imageGenClipName.trim() : DEFAULT_SETTINGS.imageGenClipName,
    imageGenVaeName: typeof settings?.imageGenVaeName === 'string' ? settings.imageGenVaeName.trim() : DEFAULT_SETTINGS.imageGenVaeName,
    hfToken: typeof settings?.hfToken === 'string' ? settings.hfToken.trim() : DEFAULT_SETTINGS.hfToken,
    workspaceToolNativeToolCalls: settings?.workspaceToolNativeToolCalls === 'on' || settings?.workspaceToolNativeToolCalls === 'off' || settings?.workspaceToolNativeToolCalls === 'auto'
      ? settings.workspaceToolNativeToolCalls
      : DEFAULT_SETTINGS.workspaceToolNativeToolCalls,
    systemPrompt,
    temperature: normalizeTemperature(settings?.temperature),
    ollamaUseModelDefaultTemperature: normalizeOllamaUseModelDefaultTemperature(
      settings?.ollamaUseModelDefaultTemperature,
    ),
    contextLength: normalizeContextLength(settings?.contextLength),
    ollamaUseModelDefaultContext: normalizeOllamaUseModelDefaultContext(
      settings?.ollamaUseModelDefaultContext,
      normalizeContextLength(settings?.contextLength),
    ),
    theme: normalizeTheme(settings?.theme),
    workspaceToolPersonaTemplate: normalizeString(settings?.workspaceToolPersonaTemplate, DEFAULT_SETTINGS.workspaceToolPersonaTemplate),
    workspaceToolPersonaName: normalizeString(settings?.workspaceToolPersonaName, DEFAULT_SETTINGS.workspaceToolPersonaName),
    workspaceToolPersonaTone: normalizeString(settings?.workspaceToolPersonaTone, DEFAULT_SETTINGS.workspaceToolPersonaTone),
    workspaceToolPersonaExpertise: normalizeString(settings?.workspaceToolPersonaExpertise, DEFAULT_SETTINGS.workspaceToolPersonaExpertise),
    workspaceToolPersonaBoundaries: normalizeString(settings?.workspaceToolPersonaBoundaries, DEFAULT_SETTINGS.workspaceToolPersonaBoundaries),
    workspaceToolPersonaOperatingInstructions: normalizeString(settings?.workspaceToolPersonaOperatingInstructions, DEFAULT_SETTINGS.workspaceToolPersonaOperatingInstructions),
    workspaceToolUserProfileName: normalizeString(settings?.workspaceToolUserProfileName, DEFAULT_SETTINGS.workspaceToolUserProfileName),
    workspaceToolUserProfileRole: normalizeString(settings?.workspaceToolUserProfileRole, DEFAULT_SETTINGS.workspaceToolUserProfileRole),
    workspaceToolUserProfilePreferences: normalizeString(settings?.workspaceToolUserProfilePreferences, DEFAULT_SETTINGS.workspaceToolUserProfilePreferences),
    workspaceToolUserProfileContext: normalizeString(settings?.workspaceToolUserProfileContext, DEFAULT_SETTINGS.workspaceToolUserProfileContext),
    shellExecutionTarget: normalizeShellExecutionTarget(settings?.shellExecutionTarget),
    shellExecutionMode: normalizeShellExecutionMode(settings?.shellExecutionMode),
    shellAllowedCommands: normalizeString(settings?.shellAllowedCommands, DEFAULT_SETTINGS.shellAllowedCommands),
    shellHostAllowedRoots: normalizeShellHostAllowedRoots(settings?.shellHostAllowedRoots),
    shellHostAllowedEnvVars: normalizeShellHostAllowedEnvVars(settings?.shellHostAllowedEnvVars),
    shellHostMaxTimeoutMs: normalizeShellHostMaxTimeoutMs(settings?.shellHostMaxTimeoutMs),
    shellHostMaxOutputBytes: normalizeShellHostMaxOutputBytes(settings?.shellHostMaxOutputBytes),
    workspaceToolFileAccessMode: normalizeWorkspaceToolFileAccessMode(
      settings?.workspaceToolFileAccessMode ?? DEFAULT_SETTINGS.workspaceToolFileAccessMode
    ),
    workspaceToolAllowedPaths: normalizeWorkspaceToolAllowedPaths(settings?.workspaceToolAllowedPaths),
    workspaceToolFileWriteMode: normalizeWorkspaceToolFileWriteMode(
      settings?.workspaceToolFileWriteMode ?? DEFAULT_SETTINGS.workspaceToolFileWriteMode
    ),
    workspaceToolWritablePaths: normalizeWorkspaceToolAllowedPaths(
      settings?.workspaceToolWritablePaths !== undefined
        ? settings.workspaceToolWritablePaths
        : DEFAULT_SETTINGS.workspaceToolWritablePaths
    ),
    workspaceToolHostAccessMode: normalizeWorkspaceToolHostAccessMode(
      settings?.workspaceToolHostAccessMode ?? DEFAULT_SETTINGS.workspaceToolHostAccessMode
    ),
    workspaceToolWorkspaceHostRoot: normalizeWorkspaceToolWorkspaceHostRoot(
      settings?.workspaceToolWorkspaceHostRoot ?? DEFAULT_SETTINGS.workspaceToolWorkspaceHostRoot
    ),
    workspaceToolCodeExecutionMode: normalizeWorkspaceToolCodeExecutionMode(
      settings?.workspaceToolCodeExecutionMode ?? DEFAULT_SETTINGS.workspaceToolCodeExecutionMode
    ),
    workspaceToolBrowserMode: normalizeWorkspaceToolBrowserMode(
      settings?.workspaceToolBrowserMode ?? DEFAULT_SETTINGS.workspaceToolBrowserMode
    ),
    workspaceToolUwafBrowserMode: normalizeWorkspaceToolUwafBrowserMode(
      settings?.workspaceToolUwafBrowserMode ?? DEFAULT_SETTINGS.workspaceToolUwafBrowserMode
    ),
    workspaceToolUwafScreenshots: false,
    workspaceToolUwafDefaultMode: normalizeWorkspaceToolUwafDefaultMode(settings?.workspaceToolUwafDefaultMode),
    workspaceToolUwafLiveBrowser: normalizeBoolean(settings?.workspaceToolUwafLiveBrowser, DEFAULT_SETTINGS.workspaceToolUwafLiveBrowser),
    workspaceToolAutomationExecutionEnabled: normalizeBoolean(
      settings?.workspaceToolAutomationExecutionEnabled,
      DEFAULT_SETTINGS.workspaceToolAutomationExecutionEnabled,
    ),
    workspaceToolAutomationExecutionModel: normalizeWorkspaceToolAutomationExecutionModel(
      settings?.workspaceToolAutomationExecutionModel,
    ),
    workspaceToolAutomationExecutionMaxRunsPerHour: normalizeWorkspaceToolAutomationExecutionMaxRunsPerHour(
      settings?.workspaceToolAutomationExecutionMaxRunsPerHour,
    ),
    workspaceToolAutomationExecutionAttachWorkspace: normalizeBoolean(
      settings?.workspaceToolAutomationExecutionAttachWorkspace,
      DEFAULT_SETTINGS.workspaceToolAutomationExecutionAttachWorkspace,
    ),
    workspaceToolAutomationExecutionAttachMemory: normalizeBoolean(
      settings?.workspaceToolAutomationExecutionAttachMemory,
      DEFAULT_SETTINGS.workspaceToolAutomationExecutionAttachMemory,
    ),
    workspaceToolSessionAutoContinueDefault: normalizeSessionAutoContinueMode(
      settings?.workspaceToolSessionAutoContinueDefault,
    ),
    workspaceToolSessionAutoContinueMaxSteps: normalizeSessionAutoContinueMaxSteps(
      settings?.workspaceToolSessionAutoContinueMaxSteps,
      DEFAULT_SETTINGS.workspaceToolSessionAutoContinueMaxSteps,
    ),
    workspaceToolMaxToolRoundsPerTurn: normalizeMaxToolRoundsPerTurn(
      settings?.workspaceToolMaxToolRoundsPerTurn,
      DEFAULT_SETTINGS.workspaceToolMaxToolRoundsPerTurn,
    ),
    workspaceToolSessionSummariesEnabled: normalizeBoolean(
      settings?.workspaceToolSessionSummariesEnabled,
      DEFAULT_SETTINGS.workspaceToolSessionSummariesEnabled,
    ),
    workspaceToolSessionSummaryTargetTokens: normalizeSessionSummaryTargetTokens(
      settings?.workspaceToolSessionSummaryTargetTokens,
      DEFAULT_SETTINGS.workspaceToolSessionSummaryTargetTokens,
    ),
    workspaceToolSessionPreserveTurns: normalizeSessionPreserveTurns(
      settings?.workspaceToolSessionPreserveTurns,
      DEFAULT_SETTINGS.workspaceToolSessionPreserveTurns,
    ),
    workspaceToolSessionAnalyticsEnabled: normalizeBoolean(
      settings?.workspaceToolSessionAnalyticsEnabled,
      DEFAULT_SETTINGS.workspaceToolSessionAnalyticsEnabled,
    ),
    workspaceToolSessionBranchingEnabled: normalizeBoolean(
      settings?.workspaceToolSessionBranchingEnabled,
      DEFAULT_SETTINGS.workspaceToolSessionBranchingEnabled,
    ),
    ragEnabled: normalizeBoolean(settings?.ragEnabled, DEFAULT_SETTINGS.ragEnabled),
    ragTopK: normalizeRagTopK(settings?.ragTopK),
    workspaceToolFavoriteModels: JSON.stringify(normalizeWorkspaceToolFavoriteModels(settings?.workspaceToolFavoriteModels)),
    coderModel: typeof settings?.coderModel === 'string' ? settings.coderModel.trim() : DEFAULT_SETTINGS.coderModel,
    coderBaseUrl: typeof settings?.coderBaseUrl === 'string' ? settings.coderBaseUrl.trim() : DEFAULT_SETTINGS.coderBaseUrl,
    coderApiKey: typeof settings?.coderApiKey === 'string' ? settings.coderApiKey.trim() : DEFAULT_SETTINGS.coderApiKey,
    coderApprovalMode: normalizeCoderApprovalMode(settings?.coderApprovalMode),
    coderContextLength: normalizeCoderContextLength(settings?.coderContextLength),
    coderToolSearchThreshold: normalizeCoderToolSearchThreshold(settings?.coderToolSearchThreshold),
    coderWorkspace: normalizeCoderWorkspace(settings?.coderWorkspace),
    coderToolsEnabled: normalizeBoolean(settings?.coderToolsEnabled, DEFAULT_SETTINGS.coderToolsEnabled),
    coderVisionModel: normalizeCoderDelegateModel(settings?.coderVisionModel),
    coderWriterModel: normalizeCoderDelegateModel(settings?.coderWriterModel),
    coderUiModel: normalizeCoderDelegateModel(settings?.coderUiModel),
    coderUncensored: normalizeBoolean(settings?.coderUncensored, DEFAULT_SETTINGS.coderUncensored),
    coderTheme: normalizeCoderTheme(settings?.coderTheme),
    coderThemeAccent: normalizeCoderThemeAccent(settings?.coderThemeAccent),
  }
}

export async function getUserSettings(userId: string): Promise<AppSettings> {
  const settings = await prisma.userSettings.findUnique({ where: { userId } })
  if (!settings) return DEFAULT_SETTINGS

  return normalizeAppSettings(settings)
}
