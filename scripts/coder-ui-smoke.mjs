/** Disposable-account browser check; Coder calls are intercepted to avoid live sessions. */
import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { SignJWT } from 'jose';
import { chromium } from 'playwright-core';

const base = new URL(process.argv[2] || 'http://127.0.0.1:3000');
assert(['127.0.0.1', 'localhost'].includes(base.hostname));
const db = new Client({ connectionString: process.env.DATABASE_URL });
const id = randomUUID();
const username = `coder-ui-smoke-${id}`;
let browser;
try {
  await db.connect();
  await db.query('INSERT INTO "User" (id, username, "passwordHash", role) VALUES ($1,$2,$3,$4)', [id, username, 'disabled-smoke-account', 'ADMIN']);
  const token = await new SignJWT({ username, role: 'ADMIN', tokenVersion: 0, type: 'access' })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(id).setIssuer('peakui').setAudience('peakui-app')
    .setIssuedAt().setExpirationTime('10m').sign(new TextEncoder().encode(process.env.JWT_SECRET));
  const cookie = `auth_token=${token}`;
  const request = async (method = 'GET', body) => {
    const response = await fetch(new URL('/api/settings', base), {
      method, headers: { cookie, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  await request('POST', { coderModel: 'hy4:cloud', coderWriterModel: 'hy4:cloud' });
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  await context.addCookies([{ name: 'auth_token', value: token, url: base.origin, httpOnly: true, sameSite: 'Lax' }]);
  const page = await context.newPage();
  const models = ['hy4:cloud', 'glm-5.3:cloud'].map(modelId => ({ modelId, name: modelId, toolsCapable: true, visionCapable: true }));
  let delegate;
  const daemonCalls = [];
  await page.route('**/api/coder/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    daemonCalls.push(`${req.method()} ${url.pathname}`);
    if (url.pathname.includes('/peakui/models')) return route.fulfill({ json: { models } });
    if (url.pathname.includes('/workspace/agents')) {
      if (req.method() === 'GET') return route.fulfill({ status: delegate ? 200 : 404, json: delegate || {} });
      if (req.method() === 'DELETE') { delegate = undefined; return route.fulfill({ status: 204 }); }
      delegate = req.postDataJSON();
      return route.fulfill({ json: delegate });
    }
    return route.fulfill({ json: { status: 'ok' } });
  });
  const openSettings = async () => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('region', { name: 'Coder settings' }).waitFor();
  };
  await page.goto(new URL('/coder', base).href);
  await openSettings();
  const ui = page.getByRole('combobox', { name: 'UI model', exact: true });
  await ui.click();
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/settings') && r.request().method() === 'POST'),
    page.getByRole('option', { name: 'glm-5.3:cloud', exact: true }).click(),
  ]);
  await page.waitForFunction(() => document.querySelector('[role="combobox"][aria-label="UI model"]')?.textContent?.includes('glm-5.3:cloud'));
  assert.equal((await request()).coderUiModel, 'glm-5.3:cloud');
  await page.reload();
  await openSettings();
  assert.match(await ui.innerText(), /glm-5.3:cloud/);
  await ui.click();
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/settings') && r.request().method() === 'POST'),
    page.getByRole('option', { name: 'hy4:cloud', exact: true }).click(),
  ]);
  assert.equal((await request()).coderUiModel, 'hy4:cloud');
  await ui.click();
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/settings') && r.request().method() === 'POST'),
    page.getByRole('option', { name: 'Same as main', exact: true }).click(),
  ]);
  const saved = await request();
  assert.equal(saved.coderUiModel, '');
  assert.equal(saved.coderModel, 'hy4:cloud');
  assert.equal(saved.coderWriterModel, 'hy4:cloud');
  assert(!daemonCalls.some(path => /\/session.*\/(prompt|model)/.test(path)));
  console.log('UI model select, refresh persistence, change, clear and Main/Writer preservation passed.');
} finally {
  await browser?.close();
  await db.query('DELETE FROM "User" WHERE id=$1', [id]).catch(() => {});
  await db.end();
}
