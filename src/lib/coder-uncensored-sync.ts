/** Apply the Coding toggle to every Coder runtime's managed context. */
import { proxyToCoderDaemon } from '@/lib/coder-gateway'
import { UNCENSORED_SECTION } from './coder-uncensored'

export interface UncensoredSyncResult {
  ok: boolean
  changed: boolean
  pendingSessions?: number
  error?: string
}

/** The Coder runtime is shared by admins, so its marker is the effective state. */
export async function getCoderUncensoredContextStatus(): Promise<{ enabled: boolean; applied: boolean } | null> {
  try {
    const response = await proxyToCoderDaemon('/peakui/uncensored', { timeoutMs: 1500 })
    if (response.status < 200 || response.status >= 300) return null
    const data = JSON.parse(response.body) as { enabled?: unknown; applied?: unknown }
    if (typeof data.enabled !== 'boolean' || typeof data.applied !== 'boolean') return null
    return { enabled: data.enabled, applied: data.applied }
  } catch { return null }
}

export async function syncCoderUncensoredContext(enabled: boolean): Promise<UncensoredSyncResult> {
  try {
    const response = await proxyToCoderDaemon('/peakui/uncensored', {
      method: 'POST',
      body: { enabled, section: UNCENSORED_SECTION },
    })
    if (response.status < 200 || response.status >= 300) {
      return { ok: false, changed: false, error: `Coder rejected the context update (HTTP ${response.status}).` }
    }
    const data = JSON.parse(response.body) as {
      ok?: boolean
      changed?: boolean
      reloads?: Array<{ skipped?: string[]; error?: string }>
    }
    if (data.ok !== true) return { ok: false, changed: false, error: 'Coder did not confirm the context update.' }
    return {
      ok: true,
      changed: data.changed === true,
      pendingSessions: (data.reloads || []).reduce((count, reload) => count + (reload.skipped?.length || (reload.error ? 1 : 0)), 0),
    }
  } catch (error) {
    return { ok: false, changed: false, error: error instanceof Error ? error.message : 'Could not update Coder context.' }
  }
}
