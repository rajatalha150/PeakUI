import { describe, expect, it } from 'vitest'
import {
  buildWriterSubagentCreateBody,
  buildWriterSubagentUpdateBody,
  CODER_WRITER_AGENT_NAME,
  CODER_WRITER_AGENT_SCOPE,
  CODER_WRITER_TOOLS,
  toDaemonModelSelector,
  buildUiSubagentCreateBody,
  buildUiSubagentUpdateBody,
  syncCoderSubagent,
} from './coder-orchestration'

describe('toDaemonModelSelector', () => {
  it('qualifies a bare model id with the openai auth type', () => {
    expect(toDaemonModelSelector('deepseek-v4.1-flash:cloud')).toBe('openai:deepseek-v4.1-flash:cloud')
  })

  it('passes through an explicit authType:model-id selector', () => {
    expect(toDaemonModelSelector('anthropic:claude-3-5')).toBe('anthropic:claude-3-5')
  })

  it('returns empty for a blank id', () => {
    expect(toDaemonModelSelector('')).toBe('')
    expect(toDaemonModelSelector('   ')).toBe('')
  })
})

describe('buildWriterSubagentCreateBody', () => {
  it('pins the writer to the chosen model and restricts its tools', () => {
    const body = buildWriterSubagentCreateBody('deepseek-v4-pro:0813-cloud')
    expect(body.name).toBe(CODER_WRITER_AGENT_NAME)
    expect(body.scope).toBe('global')
    expect(body.model).toBe('openai:deepseek-v4-pro:0813-cloud')
    expect(body.tools).toEqual([...CODER_WRITER_TOOLS])
    // It must be a WRITE-capable, not read-only/browse-capable, toolset.
    expect(body.tools).toContain('WriteFile')
    expect(body.tools).toContain('Edit')
    expect(body.tools).not.toContain('WebFetch')
    expect(body.tools).not.toContain('WebSearch')
    expect(body.systemPrompt).toMatch(/write or edit/i)
    // The description must steer the MAIN model to delegate: it advertises
    // proactive use (the agent tool auto-uses agents whose description says so).
    expect(body.description).toMatch(/proactive/i)
    expect(body.description).toMatch(/peakui-ui/i)
  })

  it('always uses the same fixed agent name so create/update/delete agree', () => {
    expect(buildWriterSubagentCreateBody('m1').name).toBe(CODER_WRITER_AGENT_NAME)
    expect(buildWriterSubagentCreateBody('m2').name).toBe(CODER_WRITER_AGENT_NAME)
  })
})

describe('buildWriterSubagentUpdateBody', () => {
  it('mirrors the create body fields minus name/scope (update route shape)', () => {
    const create = buildWriterSubagentCreateBody('muse-glimmer:latest')
    const update = buildWriterSubagentUpdateBody('muse-glimmer:latest')
    expect(update.model).toBe(create.model)
    expect(update.tools).toEqual(create.tools)
    expect(update.description).toBe(create.description)
    expect(update.systemPrompt).toBe(create.systemPrompt)
    // The update route identifies the agent by URL path + scope query, not body.
    expect(update).not.toHaveProperty('name')
    expect(update).not.toHaveProperty('scope')
  })
})

describe('writer agent identity', () => {
  it('uses the global scope for a user-level (not project-level) agent', () => {
    expect(CODER_WRITER_AGENT_SCOPE).toBe('global')
  })
})


describe('UI specialist context and reconciliation', () => {
  it('pins an independent model with visual tools and focused context instructions', () => {
    const body = buildUiSubagentCreateBody('hy4:cloud')
    expect(body.name).toBe('peakui-ui')
    expect(body.model).toBe('openai:hy4:cloud')
    expect(body.tools).toEqual(expect.arrayContaining(['WriteFile', 'Edit', 'Shell', 'ReadFile']))
    expect(body.tools).not.toContain('Agent')
    expect(body.systemPrompt).toContain('Do not switch Main models or reduce any session context window')
    expect(body.systemPrompt).toContain('Do not request or reproduce the full parent conversation')
    expect(body.systemPrompt).toContain('.peakui/ui/')
    expect(buildUiSubagentUpdateBody('other:cloud').model).toBe('openai:other:cloud')
  })

  it('reads current state and performs no write when the model and contract match', async () => {
    const calls: string[] = []
    const issue = await syncCoderSubagent('ui', 'hy4:cloud', '/workspace/project', async (path, init) => {
      calls.push(init.method + ' ' + path)
      return { status: 200, body: JSON.stringify(buildUiSubagentUpdateBody('hy4:cloud')) }
    })
    expect(issue).toBeNull()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('GET /workspace/agents/peakui-ui?scope=global&workspace=%2Fworkspace%2Fproject')
  })

  it('updates a changed model without touching Main or transcript endpoints', async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = []
    expect(await syncCoderSubagent('ui', 'new:cloud', '/workspace', async (path, init) => {
      calls.push({ path, ...init })
      return { status: 200, body: JSON.stringify(buildUiSubagentUpdateBody('old:cloud')) }
    })).toBeNull()
    expect(calls.map(c => c.method)).toEqual(['GET', 'POST'])
    expect(calls[1].body).toMatchObject({ model: 'openai:new:cloud' })
    expect(calls.every(c => c.path.startsWith('/workspace/agents/peakui-ui'))).toBe(true)
  })

  it('clears stale roles and treats a missing blank role as already synchronized', async () => {
    for (const exists of [true, false]) {
      const methods: string[] = []
      expect(await syncCoderSubagent('ui', '', '/workspace', async (_path, init) => {
        methods.push(init.method)
        return { status: exists ? 200 : 404, body: '{}' }
      })).toBeNull()
      expect(methods).toEqual(exists ? ['GET', 'DELETE'] : ['GET'])
    }
  })

  it('creates absent agents and reports failed model configuration', async () => {
    const methods: string[] = []
    expect(await syncCoderSubagent('ui', 'hy4:cloud', '/workspace', async (_path, init) => {
      methods.push(init.method)
      return { status: init.method === 'GET' ? 404 : 201, body: '{}' }
    })).toBeNull()
    expect(methods).toEqual(['GET', 'POST'])
    expect(await syncCoderSubagent('ui', 'hy4:cloud', '/workspace', async () => ({ status: 503, body: '{}' }))).toContain('Could not inspect')
  })
})
