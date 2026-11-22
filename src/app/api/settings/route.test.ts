import { expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ auth: vi.fn(), settingsFindUnique: vi.fn(), settingsUpsert: vi.fn(), coderSync: vi.fn(), coderStatus: vi.fn() }))
vi.mock('@/lib/request-auth', () => ({ getCurrentAuth: mocks.auth }))
vi.mock('@/lib/prisma', () => ({ prisma: { userSettings: { findUnique: mocks.settingsFindUnique, upsert: mocks.settingsUpsert } } }))
vi.mock('@/lib/coder-uncensored-sync', () => ({ syncCoderUncensoredContext: mocks.coderSync, getCoderUncensoredContextStatus: mocks.coderStatus }))

import { GET, POST } from './route'

it('refuses shared Coder context changes from non-admin users', async () => {
  mocks.auth.mockResolvedValue({ user: { id: 'user-1', role: 'USER' } })
  const response = await POST(new Request('http://localhost/api/settings', {
    method: 'POST',
    body: JSON.stringify({ coderUncensored: true }),
  }))
  expect(response.status).toBe(403)
  expect(mocks.settingsUpsert).not.toHaveBeenCalled()
  expect(mocks.coderSync).not.toHaveBeenCalled()
})

it('does not save an enabled toggle when Coder fails to apply its context', async () => {
  mocks.auth.mockResolvedValue({ user: { id: 'admin-1', role: 'ADMIN' } })
  mocks.settingsFindUnique.mockResolvedValue({ coderUncensored: false })
  mocks.coderSync.mockResolvedValue({ ok: false, changed: false, error: 'Coder unavailable' })
  const response = await POST(new Request('http://localhost/api/settings', {
    method: 'POST',
    body: JSON.stringify({ coderUncensored: true }),
  }))
  expect(response.status).toBe(502)
  expect(mocks.settingsUpsert).not.toHaveBeenCalled()
})

it('shows the shared Coder state even when another admin has an older saved preference', async () => {
  mocks.auth.mockResolvedValue({ user: { id: 'admin-2', role: 'ADMIN' }, permissions: [] })
  mocks.settingsFindUnique.mockResolvedValue({ coderUncensored: false })
  mocks.coderStatus.mockResolvedValue({ enabled: true, applied: true })
  const response = await GET()
  const data = await response.json()
  expect(response.status).toBe(200)
  expect(data.coderUncensored).toBe(true)
  expect(data.coderUncensoredApplied).toBe(true)
})
