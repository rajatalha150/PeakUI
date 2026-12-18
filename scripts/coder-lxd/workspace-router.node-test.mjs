import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { access, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { visionAttachmentPath } from './workspace-router.mjs';

test('vision can only read a real file from the active session attachment directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'peakui-coder-vision-path-'));
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const dir = join(root, '.peakui-attachments', sessionId);
  await mkdir(dir, { recursive: true });
  const image = join(dir, 'screen.png');
  const outside = join(root, 'outside.png');
  const escaped = join(dir, 'escaped.png');
  await writeFile(image, 'image');
  await writeFile(outside, 'secret');
  await symlink(outside, escaped);
  try {
    assert.equal(await visionAttachmentPath(root, sessionId, image), image);
    await assert.rejects(visionAttachmentPath(root, sessionId, outside), /belong to this session/);
    await assert.rejects(visionAttachmentPath(root, sessionId, escaped), /resolves outside this session/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

test('routes parent and nested directories to independent persistent runtimes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'peakui-coder-router-'));
  const workspace = join(root, 'workspace');
  const child = join(workspace, 'vision-proxy');
  const created = join(workspace, 'data');
  const seed = join(root, 'coder-seed');
  await mkdir(child, { recursive: true });
  await mkdir(seed);
  const port = await freePort();
  const previewPort = await freePort();
  const appPort = await freePort();
  const app = http.createServer((req, res) => res.end(`preview:${req.url}`));
  app.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.end(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  await new Promise(done => app.listen(appPort, '127.0.0.1', done));
  const env = {
    ...process.env,
    CODER_ROUTER_PORT: String(port),
    CODER_DEFAULT_WORKSPACE: workspace,
    CODER_PREVIEW_PORT: String(previewPort),
    CODER_ROUTER_STATE_DIR: join(root, 'state'),
    CODER_SEED_HOME: seed,
    CODER_ENTRY: new URL('./mock-coder.mjs', import.meta.url).pathname,
    QWEN_SERVER_TOKEN: 'test-token',
  };
  let router;
  async function start() {
    router = spawn(process.execPath, [new URL('./workspace-router.mjs', import.meta.url).pathname], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (let i = 0; i < 80; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Authorization: 'Bearer test-token' } });
        if (res.ok) return;
      } catch { /* opening */ }
      await new Promise(done => setTimeout(done, 50));
    }
    throw new Error('Router did not start');
  }
  async function stop() {
    router.kill('SIGTERM');
    await new Promise(done => router.once('exit', done));
  }
  async function request(path, body) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer test-token', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() };
  }
  try {
    await start();
    assert.equal((await request('/workspaces', { cwd: child, persist: true })).status, 200);
    assert.equal((await request('/session', { sessionId: 'parent', cwd: workspace })).data.cwd, workspace);
    assert.equal((await request('/session', { sessionId: 'child', cwd: child })).data.cwd, child);
    assert.equal((await request('/session', { sessionId: 'created', cwd: created })).data.cwd, created);
    await access(created);
    assert.equal((await request('/session/parent/status')).data.cwd, workspace);
    assert.equal((await request('/session/child/status')).data.cwd, child);
    const imageSession = '11111111-1111-4111-8111-111111111111';
    await request('/session', { sessionId: imageSession, cwd: child });
    await mkdir(join(child, '.peakui-attachments'));
    const uploads = [];
    for (const content of ['first image', 'second image']) {
      const upload = await fetch(`http://127.0.0.1:${port}/session/${imageSession}/attachment`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token', 'x-peakui-filename': encodeURIComponent('picture.png') },
        body: content,
      });
      assert.equal(upload.status, 201);
      uploads.push((await upload.json()).path);
    }
    assert.notEqual(uploads[0], uploads[1]);
    const imageDir = join(child, '.peakui-attachments', imageSession);
    await mkdir(imageDir, { recursive: true });
    const imagePath = join(imageDir, 'checkpoint.jpg');
    const jpeg = Buffer.from([255, 216, 255, 128, 0, 217]);
    await writeFile(imagePath, jpeg);
    const imageUrl = `http://127.0.0.1:${port}/session/${imageSession}/attachment?${new URLSearchParams({ path: imagePath })}`;
    assert.equal((await fetch(imageUrl)).status, 401);
    const imageResponse = await fetch(imageUrl, { headers: { Authorization: 'Bearer test-token' } });
    assert.equal(imageResponse.status, 200);
    assert.equal(imageResponse.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), jpeg);
    const redirectedSession = '22222222-2222-4222-8222-222222222222';
    await symlink(imageDir, join(child, '.peakui-attachments', redirectedSession));
    await assert.rejects(visionAttachmentPath(child, redirectedSession, join(child, '.peakui-attachments', redirectedSession, 'checkpoint.jpg')), /must not redirect/);
    const artifact = join(child, 'build.apk');
    const bytes = Buffer.alloc(2 * 1024 * 1024, 0x5a);
    await writeFile(artifact, bytes);
    const fileQuery = new URLSearchParams({ workspace: child, path: artifact });
    const downloaded = await fetch(`http://127.0.0.1:${port}/peakui/files/stream?${fileQuery}`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.headers.get('content-length'), String(bytes.length));
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
    const docs = join(child, 'docs');
    await mkdir(docs);
    await writeFile(join(docs, 'note.txt'), 'folder download');
    const archived = await fetch(`http://127.0.0.1:${port}/peakui/files/archive`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace: child, paths: [artifact, docs] }),
    });
    assert.equal(archived.status, 200);
    assert.equal(archived.headers.get('content-type'), 'application/zip');
    const zipPath = join(root, 'download.zip');
    await writeFile(zipPath, Buffer.from(await archived.arrayBuffer()));
    assert.match(execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' }), /docs\/note\.txt/);
    execFileSync('unzip', ['-tq', zipPath]);
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'secret');
    const link = join(child, 'outside-link');
    await symlink(outside, link);
    const escaped = await fetch(`http://127.0.0.1:${port}/peakui/files/stream?${new URLSearchParams({ workspace: child, path: link })}`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(escaped.status, 400);
    assert.equal((await request('/peakui/projects/import', { repositoryUrl: 'file:///tmp/repo', branch: 'main', destination: '/workspace/projects/nope' })).status, 400);
    const preview = await fetch(`http://p${appPort}.localhost:${previewPort}/hello`);
    assert.equal(await preview.text(), 'preview:/hello');
    // Privileged guest ports such as 80 are valid preview targets. Whether a
    // service happens to occupy this port on the test host is irrelevant here:
    // a non-400 response proves the preview router accepted and proxied it.
    const port80 = await fetch(`http://p80.localhost:${previewPort}/`);
    assert.notEqual(port80.status, 400);
    const discovered = await request('/peakui/preview/targets');
    assert.equal(discovered.status, 200);
    assert(discovered.data.targets.some(target => target.port === appPort));
    const ws = new WebSocket(`ws://p${appPort}.localhost:${previewPort}/hmr`);
    await new Promise((resolveOpen, rejectOpen) => {
      ws.onopen = resolveOpen;
      ws.onerror = rejectOpen;
    });
    ws.close();
    assert.equal((await request(`/workspaces/${encodeURIComponent(child)}/file?path=x`)).data.cwd, child);
    assert.equal((await request('/session', { sessionId: 'invalid', cwd: `${workspace}/../outside` })).status, 400);
    await stop();
    await start();
    assert.equal((await request('/session/child/status')).data.cwd, child);
    const deleted = await fetch(`http://127.0.0.1:${port}/session/child`, {
      method: 'DELETE', headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(deleted.status, 200);
    assert.equal((await request('/session/child/status')).status, 404);
  } finally {
    if (router && router.exitCode === null) await stop();
    await new Promise(done => app.close(done));
    await rm(root, { recursive: true, force: true });
  }
});
