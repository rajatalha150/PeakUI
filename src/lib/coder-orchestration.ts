/**
 * Multi-model orchestration for the Coding surface.
 *
 * The daemon (Coder) natively supports these roles:
 *
 *  - **Main** (`coderModel`)        — planner/executor, the session's own model.
 *  - **Vision** (`coderVisionModel`) — the daemon's *vision bridge*: when a
 *    text-only main model receives an image, the daemon transcribes it through
 *    this model and feeds the text back to the main model. Applied via the
 *    daemon's `visionModel` setting (`POST /workspace/settings`, user scope,
 *    `requiresRestart: false`).
 *  - **Writer** (`coderWriterModel`) — a dedicated subagent pinned to a
 *    different model, materialized at `~/.qwen/agents/` (global/user scope) via
 *    the daemon's agent routes. The main model delegates code/file writing to
 *    it (the `agent` tool with `subagent_type: "peakui-writer"`) and reviews
 *    the result.
 *
 * This module owns the *shapes* of those daemon calls — the subagent frontmatter
 * config and the `authType:model-id` selector syntax — so the UI never hand-rolls
 * YAML or guesses the wire format.
 */

/** Fixed name of the writer subagent, shared by materialize + delete. */
export const CODER_WRITER_AGENT_NAME = 'peakui-writer'
export const CODER_UI_AGENT_NAME = 'peakui-ui'

/** The writer subagent's tool allowlist: read + write + edit + search + shell. */
export const CODER_WRITER_TOOLS = [
  'ReadFile',
  'ReadManyFiles',
  'WriteFile',
  'Edit',
  'Glob',
  'Grep',
  'ListFiles',
  'Shell',
] as const

/**
 * Auth types the daemon recognizes (AuthType enum). A selector's `authType:`
 * prefix is only meaningful when it is one of these — Ollama model names also
 * contain colons (`name:tag`), so a naive `includes(':')` check would misread a
 * tag as an auth type.
 */
const DAEMON_AUTH_TYPES = new Set([
  'openai',
  'openai-responses',
  'qwen-oauth',
  'gemini',
  'vertex-ai',
  'anthropic',
])

/**
 * The daemon's model-selector syntax is `authType:model-id` (subagent frontmatter
 * and `/model --vision`), distinct from the ACP `model-id(authType)` suffix the
 * session model route uses. Ollama is reached via the `openai` auth type.
 *
 * A selector whose prefix (before the first colon) is a known auth type is
 * passed through verbatim; otherwise the bare id is qualified with `openai:`.
 * (Ollama `name:tag` ids such as `deepseek-v4.1-flash:cloud` are correctly
 * treated as bare ids, since `deepseek-v4.1-flash` is not an auth type.)
 */
export function toDaemonModelSelector(modelId: string): string {
  const trimmed = modelId.trim()
  if (!trimmed) return ''
  const colon = trimmed.indexOf(':')
  if (colon > 0 && DAEMON_AUTH_TYPES.has(trimmed.slice(0, colon))) {
    return trimmed
  }
  return `openai:${trimmed}`
}

/** Body for `POST /workspace/agents` that creates the writer subagent. */
export function buildWriterSubagentCreateBody(modelId: string): {
  name: string
  description: string
  systemPrompt: string
  model: string
  tools: string[]
  scope: 'global'
  color: string
} {
  return {
    name: CODER_WRITER_AGENT_NAME,
    description:
      'Proactive code and file writing specialist. Delegate nonvisual code and file authoring to this agent; do not write files yourself when delegation is appropriate. If peakui-ui is available, delegate UI, visuals, layout, animation, branding and logo work directly to peakui-ui instead. Give a focused task brief and relevant file paths, not the full conversation. It reports changed paths and checks for Main to review.',
    systemPrompt:
      'You are the writing specialist. Write or edit code and files exactly as the main agent instructs: the files to create or modify, their paths, and the content. Make the requested changes precisely; do not plan, do not run the app, and do not browse. When done, report each file you wrote or changed and its absolute path so the main agent can review your work.',
    model: toDaemonModelSelector(modelId),
    tools: [...CODER_WRITER_TOOLS],
    scope: 'global',
    color: 'blue',
  }
}

/** Body for `POST /workspace/agents/:name?scope=global` that updates the writer. */
export function buildWriterSubagentUpdateBody(modelId: string): {
  description: string
  systemPrompt: string
  model: string
  tools: string[]
} {
  const create = buildWriterSubagentCreateBody(modelId)
  return {
    description: create.description,
    systemPrompt: create.systemPrompt,
    model: create.model,
    tools: create.tools,
  }
}

/** The `scope` query value for the global (user-level) writer subagent. */
export const CODER_WRITER_AGENT_SCOPE = 'global'

/** Regular subagents have isolated task context; never use a fork for this role. */
export function buildUiSubagentCreateBody(modelId: string) {
  return {
    name: CODER_UI_AGENT_NAME,
    description: 'Proactive visual design and UI implementation specialist. Use peakui-ui for ALL visual work: interfaces, layouts, responsive behavior, styling, animations, icons, logos, branding and visual assets. This role takes priority over peakui-writer for visual files. Invoke as a regular subagent with a concise task brief, relevant paths, design constraints and screenshot evidence; never fork or copy the full Main transcript. Main keeps planning, backend work and final review.',
    systemPrompt: [
      'You are the UI and visual design specialist. Own UI implementation, styling, accessibility, responsive layouts, animations, icons, logos and visual assets for the assigned task.',
      'Inspect the existing project and follow its design system. Read only relevant files; preserve working behavior and coordinate interface changes with Main. Do not change unrelated backend logic.',
      'Use the supplied task brief and relevant files as context. Do not request or reproduce the full parent conversation. For iterative work, read and update a concise task-specific handoff under .peakui/ui/ containing design decisions, changed paths, checks and remaining work; return its path. Re-read changed files before editing. Never store credentials or unrelated conversation in that note.',
      'Keep tool outputs targeted: use bounded searches, selected file ranges and concise test results. Return a compact result with changed paths, visual decisions, verification evidence and remaining issues rather than full file contents or logs.',
      'Verify the rendered result at the requested viewport sizes using available browser tools or scripts. Use peakui-vision for screenshot inspection when needed; do not claim pixel inspection without evidence.',
      'For raster logo or image generation, use an actual configured generation tool if available. A chat model selection alone does not provide an image generator. If unavailable, report that limitation and use SVG or code-based assets when suitable; do not fabricate a generated image.',
      'Use your assigned model and native context management. Do not switch Main models or reduce any session context window. Do not spawn another delegate.',
    ].join('\n\n'),
    model: toDaemonModelSelector(modelId),
    tools: [...CODER_WRITER_TOOLS, 'WebFetch', 'WebSearch'],
    scope: 'global' as const,
    color: 'purple',
  }
}

export function buildUiSubagentUpdateBody(modelId: string) {
  const create = buildUiSubagentCreateBody(modelId)
  return { description: create.description, systemPrompt: create.systemPrompt, model: create.model, tools: create.tools, color: create.color }
}

type DelegateRequest = (path: string, init: { method: 'GET' | 'POST' | 'DELETE'; body?: unknown }) => Promise<{ status: number; body: string }>

/** Reconcile from daemon state, not a process cache that can outlive a guest. */
export async function syncCoderSubagent(role: 'writer' | 'ui', modelId: string, workspace: string, request: DelegateRequest): Promise<string | null> {
  const name = role === 'ui' ? CODER_UI_AGENT_NAME : CODER_WRITER_AGENT_NAME
  const label = role === 'ui' ? 'UI' : 'Writer'
  const query = `workspace=${encodeURIComponent(workspace)}`
  const path = `/workspace/agents/${name}?scope=global&${query}`
  const existing = await request(path, { method: 'GET' })
  if (existing.status !== 404 && (existing.status < 200 || existing.status >= 300)) return `Could not inspect the ${label} delegate.`
  if (!modelId) {
    if (existing.status === 404) return null
    const removed = await request(path, { method: 'DELETE' })
    return [200, 204, 404].includes(removed.status) ? null : `Could not clear the ${label} delegate.`
  }
  const create = role === 'ui' ? buildUiSubagentCreateBody(modelId) : buildWriterSubagentCreateBody(modelId)
  const update = role === 'ui' ? buildUiSubagentUpdateBody(modelId) : buildWriterSubagentUpdateBody(modelId)
  if (existing.status !== 404) {
    try {
      const current = JSON.parse(existing.body)
      if (current.model === update.model && current.description === update.description && current.systemPrompt === update.systemPrompt && JSON.stringify(current.tools) === JSON.stringify(update.tools)) return null
    } catch { /* Malformed detail is repaired by an explicit update. */ }
  }
  let result = await request(existing.status === 404 ? `/workspace/agents?${query}` : path, {
    method: 'POST', body: existing.status === 404 ? create : update,
  })
  // Another tab may create/delete the definition between the read and write.
  if (result.status === 409 && existing.status === 404) result = await request(path, { method: 'POST', body: update })
  else if (result.status === 404 && existing.status !== 404) result = await request(`/workspace/agents?${query}`, { method: 'POST', body: create })
  return result.status >= 200 && result.status < 300 ? null : `Could not apply the configured ${label} delegate.`
}
