import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { constants, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { cp, mkdir, open, realpath, rename, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { closeTerminal, closeTerminals, openTerminal, streamTerminal, terminalInput } from './terminal.mjs';

const stateDir = process.env.CODER_ROUTER_STATE_DIR || '/var/lib/peakui/coder-router';
const stateFile = join(stateDir, 'sessions.json');
const uncensoredStateFile = join(stateDir, 'uncensored.json');
const defaultWorkspace = process.env.CODER_DEFAULT_WORKSPACE || '/workspace';
const seedHome = process.env.CODER_SEED_HOME || '/root/.qwen';
const coderEntry = process.env.CODER_ENTRY || '/opt/qwen-code/scripts/cli-entry.js';
const modelSyncScript = process.env.CODER_MODEL_SYNC_SCRIPT || '/opt/qwen-code/sync-coder-models.mjs';
const token = process.env.QWEN_SERVER_TOKEN || '';
const listenPort = Number(process.env.CODER_ROUTER_PORT || 4170);
const listenBind = process.env.CODER_ROUTER_BIND || '127.0.0.1';
const previewPort = Number(process.env.CODER_PREVIEW_PORT || 4172);
const previewBind = process.env.CODER_PREVIEW_BIND || '127.0.0.1';
const previewBlockedPorts = new Set([2375, 2376, 4170, 4171, 4172, 4173, 11434]);
const runtimes = new Map();
const starts = new Map();
const modelRefreshes = new Map();
const lastModelChecks = new Map();
const pendingModelReloads = new Set();
const pendingContextReloads = new Map();
const execFileAsync = promisify(execFile);
let sessionWorkspaces = {};

const uncensoredStart = '<!-- peakui-uncensored-mode -->';
const uncensoredEnd = '<!-- /peakui-uncensored-mode -->';
const uncensoredPattern = /<!-- peakui-uncensored-mode -->[\s\S]*?<!-- \/peakui-uncensored-mode -->\s*/g;

function readUncensoredState() {
  try { return JSON.parse(readFileSync(uncensoredStateFile, 'utf8')); } catch { return null; }
}

function managedContextPaths() {
  const paths = [join(defaultWorkspace, 'QWEN.md'), join(seedHome, 'QWEN.md')];
  const homes = join(stateDir, 'coder');
  if (existsSync(homes)) {
    for (const entry of readdirSync(homes, { withFileTypes: true })) {
      if (entry.isDirectory()) paths.push(join(homes, entry.name, 'QWEN.md'));
    }
  }
  return paths;
}

function applyUncensoredState(state) {
  let changed = false;
  for (const file of managedContextPaths()) {
    if (!existsSync(file)) continue;
    const current = readFileSync(file, 'utf8');
    const without = current.replace(uncensoredPattern, '').trimEnd();
    // The primary runtime loads both files. Keep the directive in its global
    // home only so the model sees it once; other runtimes load their own home.
    const enabledHere = state.enabled && file !== join(defaultWorkspace, 'QWEN.md');
    const next = enabledHere ? `${without}\n\n${state.section}\n` : `${without}\n`;
    if (next === current) continue;
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, next, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, file);
    changed = true;
  }
  return changed;
}

function saveUncensoredState(state) {
  const temporary = `${uncensoredStateFile}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(state) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, uncensoredStateFile);
}

async function reloadContext(cwd, runtime) {
  if (runtime.child.exitCode !== null) return { cwd, skipped: [] };
  let skipped = [];
  let error = '';
  try {
    const result = await runtimeModels(runtime, '/workspace/reload', { method: 'POST', body: '{}' });
    skipped = Array.isArray(result.sessionsSkipped) ? result.sessionsSkipped : [];
    if (result.childError) error = result.childError;
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  if ((skipped.length || error) && runtimes.get(cwd) === runtime && !pendingContextReloads.has(cwd)) {
    const timer = setTimeout(() => {
      pendingContextReloads.delete(cwd);
      void reloadContext(cwd, runtime);
    }, 15_000);
    timer.unref();
    pendingContextReloads.set(cwd, timer);
  }
  return { cwd, skipped, ...(error ? { error } : {}) };
}

function containsPath(root, candidate) {
  return candidate === root || candidate.startsWith(root === '/' ? '/' : `${root}${sep}`);
}

export async function canonicalDirectory(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || /[\\%\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Workspace must be an absolute Linux directory.');
  }
  if (value.split('/').some(part => part === '.' || part === '..')) throw new Error('Workspace traversal is not allowed.');
  const requested = resolve(value);
  // A selected workspace is an intent to work there. Creating a missing
  // directory lets Coder use any valid path in its persistent Linux root while
  // realpath below still resolves symlinks before a Coder runtime is started.
  await mkdir(requested, { recursive: true, mode: 0o755 });
  const canonical = await realpath(requested);
  return canonical;
}

function workspaceFromRequest(pathname, url, body) {
  if (pathname === '/session' || /^\/session\/[^/]+\/load$/.test(pathname)) return body?.cwd;
  const sessionMatch = /^\/session\/([^/]+)/.exec(pathname);
  if (sessionMatch) return sessionWorkspaces[decodeURIComponent(sessionMatch[1])];
  const workspaceMatch = /^\/workspaces\/([^/]+)/.exec(pathname);
  if (workspaceMatch) return decodeURIComponent(workspaceMatch[1]);
  const explicit = url.searchParams.get('workspace');
  if (explicit) return explicit;
  const file = url.searchParams.get('path');
  if (file) {
    const candidates = [...runtimes.keys()].filter(cwd => containsPath(cwd, file));
    candidates.sort((a, b) => b.length - a.length);
    return candidates[0] || defaultWorkspace;
  }
  return defaultWorkspace;
}

function saveSessionWorkspace(id, cwd) {
  sessionWorkspaces[id] = cwd;
  const next = `${stateFile}.tmp`;
  writeFileSync(next, JSON.stringify(sessionWorkspaces), { mode: 0o600 });
  renameSync(next, stateFile);
}

function forgetSessionWorkspace(id) {
  closeTerminal(id);
  delete sessionWorkspaces[id];
  const next = `${stateFile}.tmp`;
  writeFileSync(next, JSON.stringify(sessionWorkspaces), { mode: 0o600 });
  renameSync(next, stateFile);
}

function unusedPort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}

async function prepareCoderHome(cwd) {
  if (cwd === defaultWorkspace) return seedHome;
  const hash = createHash('sha256').update(cwd).digest('hex').slice(0, 24);
  const home = join(stateDir, 'coder', hash);
  if (!existsSync(home)) {
    await mkdir(join(stateDir, 'coder'), { recursive: true, mode: 0o700 });
    const staging = `${home}.${process.pid}.tmp`;
    await mkdir(staging, { recursive: true, mode: 0o700 });
    // Preserve model/auth settings and historical transcripts without cloning
    // debug logs and caches into every selected directory.
    try {
      for (const name of ['settings.json', 'model-capabilities.json', 'QWEN.md', 'oauth_creds.json', 'output-language.md', 'agents', 'projects', 'file-history', 'memories', 'skills', 'extensions', 'extension-store']) {
        const source = join(seedHome, name);
        if (existsSync(source)) await cp(source, join(staging, name), { recursive: true, force: false });
      }
      await rename(staging, home);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }
  if (existsSync(join(seedHome, 'QWEN.md'))) {
    await cp(join(seedHome, 'QWEN.md'), join(home, 'QWEN.md'), { force: true });
  }
  // Capability evidence is tied to the shared Ollama model revision, so an
  // existing workspace without a report can reuse the verified seed result.
  if (!existsSync(join(home, 'model-capabilities.json')) && existsSync(join(seedHome, 'model-capabilities.json'))) {
    await cp(join(seedHome, 'model-capabilities.json'), join(home, 'model-capabilities.json'), { force: false });
  }
  return home;
}

async function startRuntime(cwd) {
  const existing = runtimes.get(cwd);
  if (existing && existing.child.exitCode === null) return existing;
  if (starts.has(cwd)) return starts.get(cwd);
  const start = (async () => {
    const home = await prepareCoderHome(cwd);
    if (coderEntry === '/opt/qwen-code/scripts/cli-entry.js') {
      await execFileAsync(process.execPath, ['/opt/qwen-code/sync-coder-models.mjs'], {
        env: { ...process.env, QWEN_HOME: home }, timeout: 50_000,
      });
    }
    const port = await unusedPort();
    const child = spawn(process.execPath, [
      coderEntry, 'serve',
      '--hostname', '127.0.0.1', '--port', String(port), '--workspace', cwd,
      '--no-web', '--enable-session-shell',
    ], { env: { ...process.env, QWEN_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    const logName = createHash('sha256').update(cwd).digest('hex').slice(0, 24);
    const logPath = join(stateDir, `${logName}.log`);
    child.stdout.pipe(createWriteStream(logPath, { flags: 'a', mode: 0o600 }));
    child.stderr.pipe(createWriteStream(logPath, { flags: 'a', mode: 0o600 }));
    const runtime = { child, port };
    runtimes.set(cwd, runtime);
    child.once('exit', () => { if (runtimes.get(cwd) === runtime) runtimes.delete(cwd); });
    for (let attempt = 0; attempt < 120; attempt++) {
      if (child.exitCode !== null) throw new Error(`Coder exited while opening ${cwd}; see ${logPath}`);
      try {
        const health = await fetch(`http://127.0.0.1:${port}/health`, {
          headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1000),
        });
        if (health.ok) return runtime;
      } catch { /* still starting */ }
      await new Promise(done => setTimeout(done, 500));
    }
    child.kill('SIGTERM');
    throw new Error(`Coder did not become ready for ${cwd}; see ${logPath}`);
  })();
  starts.set(cwd, start);
  try { return await start; } finally { starts.delete(cwd); }
}

async function runtimeModels(runtime, pathname = '/workspace/models', init = {}) {
  const response = await fetch(`http://127.0.0.1:${runtime.port}${pathname}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Coder models returned ${response.status}`);
  return data;
}

async function withModelCapabilities(cwd, catalogue) {
  const home = await prepareCoderHome(cwd);
  let capabilities = {};
  try { capabilities = JSON.parse(readFileSync(join(home, 'model-capabilities.json'), 'utf8')).models || {}; } catch { /* older homes */ }
  return {
    ...catalogue,
    models: (catalogue.models || []).map(model => {
      const id = typeof model.modelId === 'string' ? model.modelId.replace(/\([^)]*\)$/, '') : '';
      const entry = capabilities[id];
      return { ...model, toolsCapable: entry?.tools ?? null, visionCapable: entry?.vision ?? null, capabilitySource: entry?.source || 'unknown' };
    }),
  };
}

async function refreshRuntimeModels(cwd, runtime, force = false) {
  if (coderEntry !== '/opt/qwen-code/scripts/cli-entry.js' && !process.env.CODER_MODEL_SYNC_SCRIPT) return withModelCapabilities(cwd, await runtimeModels(runtime));
  if (!force && Date.now() - (lastModelChecks.get(cwd) || 0) < 30_000) return withModelCapabilities(cwd, await runtimeModels(runtime));
  if (modelRefreshes.has(cwd)) return modelRefreshes.get(cwd);
  const refresh = (async () => {
    const home = await prepareCoderHome(cwd);
    const { stdout } = await execFileAsync(process.execPath, [modelSyncScript, '--strict'], {
      env: { ...process.env, QWEN_HOME: home, CODER_MODEL_SYNC_PRESERVE_DEFAULT: '1' }, timeout: 50_000,
    });
    const result = JSON.parse(stdout.trim().split('\n').at(-1));
    let catalogue = await runtimeModels(runtime);
    if (result.changed) pendingModelReloads.add(cwd);
    if (pendingModelReloads.has(cwd)) {
      const editable = catalogue.models?.find(model => model.canEditContextWindow && Number.isSafeInteger(model.contextWindowSize));
      if (!editable) throw new Error('Coder cannot reload its model catalogue while running.');
      const reloaded = await runtimeModels(runtime, '/workspace/models', {
        method: 'PATCH',
        body: JSON.stringify({ key: editable.key, contextWindowSize: editable.contextWindowSize }),
      });
      // `deferred` means no ACP child is attached yet. The settings file is
      // already updated and the next session starts with the new catalogue.
      if (reloaded.runtimeSync?.status !== 'applied' && reloaded.runtimeSync?.status !== 'deferred') {
        throw new Error('Coder could not reload the updated model catalogue. Refresh after the active turn or restart the Coder guest.');
      }
      pendingModelReloads.delete(cwd);
      // PATCH confirms the reload but does not contain a model catalogue.
      catalogue = await runtimeModels(runtime);
    }
    lastModelChecks.set(cwd, Date.now());
    return withModelCapabilities(cwd, catalogue);
  })();
  modelRefreshes.set(cwd, refresh);
  try { return await refresh; } finally { modelRefreshes.delete(cwd); }
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function previewTarget(req) {
  const host = (req.headers.host || '').split(':')[0].toLowerCase();
  const match = /^p(s?)(\d{1,5})\.localhost$/.exec(host);
  if (!match) return null;
  const port = Number(match[2]);
  if (port < 1 || port > 65535 || previewBlockedPorts.has(port)) return null;
  return { secure: Boolean(match[1]), port };
}

function listeningPreviewPorts() {
  const ports = new Set();
  for (const path of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      for (const line of readFileSync(path, 'utf8').trim().split('\n').slice(1)) {
        const fields = line.trim().split(/\s+/);
        const local = fields[1];
        const state = fields[3];
        if (!local || state !== '0A') continue;
        const port = Number.parseInt(local.split(':')[1], 16);
        if (Number.isInteger(port) && port >= 1 && port <= 65535 && !previewBlockedPorts.has(port)) ports.add(port);
      }
    } catch { /* procfs may be unavailable in an unusual runtime */ }
  }
  // Prefer the ports developers conventionally use, while still returning
  // every eligible listener so a project using port 80 or a custom port is
  // never invisible to the Preview window.
  const preferred = [5173, 3000, 4200, 8081, 8000, 80, 443];
  return [...ports].sort((a, b) => {
    const aRank = preferred.indexOf(a);
    const bRank = preferred.indexOf(b);
    return (aRank < 0 ? preferred.length : aRank) - (bRank < 0 ? preferred.length : bRank) || a - b;
  });
}

function previewCandidates() {
  return listeningPreviewPorts().map(port => ({
    port,
    url: `${port === 443 ? 'https' : 'http'}://localhost:${port}/`,
  }));
}

function proxyPreview(req, res) {
  const target = previewTarget(req);
  if (!target) return sendJson(res, 400, { error: 'Invalid preview host.' });
  const transport = target.secure ? https : http;
  const upstream = transport.request({
    hostname: '127.0.0.1', port: target.port, path: req.url,
    method: req.method, rejectUnauthorized: false,
    headers: { ...req.headers, host: `localhost:${target.port}` },
  }, incoming => {
    const headers = { ...incoming.headers };
    if (typeof headers.location === 'string') {
      try {
        const location = new URL(headers.location);
        if (['localhost', '127.0.0.1'].includes(location.hostname) && Number(location.port) === target.port) {
          location.protocol = 'http:';
          location.hostname = `p${target.secure ? 's' : ''}${target.port}.localhost`;
          location.port = String(previewPort);
          headers.location = location.toString();
        }
      } catch { /* relative redirects already stay on the preview origin */ }
    }
    res.writeHead(incoming.statusCode || 502, headers);
    incoming.pipe(res);
  });
  upstream.on('error', error => { if (!res.headersSent) sendJson(res, 502, { error: error.message }); else res.destroy(error); });
  req.on('aborted', () => upstream.destroy());
  req.pipe(upstream);
}

function proxyPreviewUpgrade(req, socket, head) {
  const target = previewTarget(req);
  if (!target) { socket.destroy(); return; }
  const upstream = target.secure
    ? tls.connect({ host: '127.0.0.1', port: target.port, rejectUnauthorized: false })
    : net.connect({ host: '127.0.0.1', port: target.port });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
  upstream.once(target.secure ? 'secureConnect' : 'connect', () => {
    const headers = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      headers.push(`${name}: ${name.toLowerCase() === 'host' ? `localhost:${target.port}` : req.rawHeaders[i + 1]}`);
    }
    upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`);
    if (head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
}

function readSmallBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let length = 0;
    req.on('data', chunk => {
      length += chunk.length;
      if (length > 1024 * 1024) { reject(new Error('Request body is too large.')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function downloadRoot(workspace) {
  if (typeof workspace !== 'string' || !workspace.startsWith('/') || /[\\%\x00-\x1f\x7f]/.test(workspace)) {
    throw new Error('Invalid download workspace.');
  }
  const root = await realpath(workspace);
  if (!(await stat(root)).isDirectory()) throw new Error('Download workspace is not a directory.');
  return root;
}

async function downloadPath(root, value) {
  if (typeof value !== 'string' || !value.startsWith('/') || /[\\%\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Invalid download path.');
  }
  const absolute = resolve(value);
  if (!containsPath(root, absolute)) throw new Error('Download path is outside the workspace.');
  const canonical = await realpath(absolute);
  if (!containsPath(root, canonical)) throw new Error('Download target resolves outside the workspace.');
  return absolute;
}

async function streamDownloadFile(req, res, url) {
  const root = await downloadRoot(url.searchParams.get('workspace'));
  const path = await downloadPath(root, url.searchParams.get('path'));
  const resolved = await realpath(path);
  const handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW);
  const info = await handle.stat();
  if (!info.isFile()) {
    await handle.close();
    throw new Error('Download target is not a file.');
  }
  const source = handle.createReadStream();
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': info.size,
    'X-Accel-Buffering': 'no',
  });
  source.on('error', error => res.destroy(error));
  res.on('close', () => source.destroy());
  source.pipe(res);
}

async function streamDownloadArchive(req, res) {
  const body = JSON.parse((await readSmallBody(req)).toString('utf8'));
  const root = await downloadRoot(body?.workspace);
  if (!Array.isArray(body?.paths) || body.paths.length === 0 || body.paths.length > 100) {
    throw new Error('Choose one to 100 files or folders.');
  }
  const paths = await Promise.all(body.paths.map(path => downloadPath(root, path)));
  const relative = paths.map(path => path === root ? '.' : path.slice(root.length + (root === '/' ? 0 : 1)));
  // -y stores symlinks as links, preventing a nested link from leaking files
  // outside the selected workspace while zip traverses a directory.
  const zip = spawn('zip', ['-q', '-r', '-y', '-', '--', ...relative], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  zip.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4096); });
  res.writeHead(200, { 'Content-Type': 'application/zip', 'X-Accel-Buffering': 'no' });
  zip.stdout.pipe(res, { end: false });
  zip.on('error', error => res.destroy(error));
  zip.on('close', code => {
    if (code === 0) res.end();
    else res.destroy(new Error(stderr || `ZIP exited with code ${code}.`));
  });
  res.on('close', () => { if (zip.exitCode === null) zip.kill('SIGTERM'); });
}

async function uploadSessionAttachment(req, res, sessionId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
    return sendJson(res, 400, { error: 'Invalid session ID.' });
  }
  const workspace = sessionWorkspaces[sessionId];
  if (!workspace) return sendJson(res, 404, { error: 'Session workspace is unknown.' });
  const root = await realpath(workspace);
  let filename;
  try { filename = decodeURIComponent(req.headers['x-peakui-filename'] || ''); } catch { filename = ''; }
  if (typeof filename !== 'string' || !filename || Buffer.byteLength(filename) > 255 || /[\\/\x00-\x1f\x7f]/.test(filename) || filename === '.' || filename === '..') {
    return sendJson(res, 400, { error: 'Invalid attachment filename.' });
  }
  const attachmentRoot = join(root, '.peakui-attachments');
  await mkdir(attachmentRoot, { recursive: true, mode: 0o700 });
  if (!containsPath(root, await realpath(attachmentRoot))) {
    return sendJson(res, 400, { error: 'Attachment folder leaves the workspace.' });
  }
  const dir = join(attachmentRoot, sessionId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const canonicalDir = await realpath(dir);
  if (!containsPath(root, canonicalDir)) return sendJson(res, 400, { error: 'Attachment folder leaves the workspace.' });
  const destination = join(canonicalDir, `${randomUUID()}-${filename}`);
  try {
    await pipeline(req, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
    return sendJson(res, 201, { path: destination, name: filename });
  } catch (error) {
    await rm(destination, { force: true });
    throw error;
  }
}

export async function visionAttachmentPath(workspace, sessionId, value) {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId) || typeof value !== 'string' || !value.startsWith('/') || /[\\%\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Invalid vision attachment path.');
  }
  const root = await realpath(workspace);
  const attachmentDir = join(root, '.peakui-attachments', sessionId);
  const requested = resolve(value);
  if (!containsPath(attachmentDir, requested)) throw new Error('Image must belong to this session.');
  const canonicalDir = await realpath(attachmentDir);
  if (canonicalDir !== attachmentDir) throw new Error('Attachment folder must not redirect to another directory.');
  const canonicalFile = await realpath(requested);
  if (!containsPath(canonicalDir, canonicalFile)) throw new Error('Image resolves outside this session.');
  return canonicalFile;
}

async function analyzeSessionAttachment(req, res, sessionId) {
  const workspace = sessionWorkspaces[sessionId];
  if (!workspace) return sendJson(res, 404, { error: 'Session workspace is unknown.' });
  const body = JSON.parse((await readSmallBody(req)).toString('utf8'));
  const imagePath = await visionAttachmentPath(workspace, sessionId, body?.path);
  const question = typeof body?.question === 'string' ? body.question.slice(0, 6000) : '';
  const home = await prepareCoderHome(workspace);
  try {
    const { stdout } = await execFileAsync(process.execPath, ['/usr/local/bin/peakui-vision', imagePath, question], {
      env: { ...process.env, QWEN_HOME: home, PEAKUI_VISION_JSON: '1' },
      timeout: 100_000,
      maxBuffer: 1024 * 1024,
    });
    const result = JSON.parse(stdout);
    if (typeof result.model !== 'string' || typeof result.text !== 'string' || !result.text.trim()) throw new Error('Vision model returned no visual description.');
    return sendJson(res, 200, result);
  } catch (error) {
    const detail = typeof error?.stderr === 'string' ? error.stderr.trim() : error?.message;
    return sendJson(res, 502, { error: detail || 'Vision analysis failed.' });
  }
}

async function importProject(body) {
  const repositoryUrl = typeof body?.repositoryUrl === 'string' ? body.repositoryUrl : '';
  const branch = typeof body?.branch === 'string' ? body.branch : '';
  const destination = typeof body?.destination === 'string' ? body.destination : '';
  const authHeader = typeof body?.authHeader === 'string' ? body.authHeader : '';
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/.test(repositoryUrl)) throw new Error('Invalid GitHub repository URL.');
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/.test(branch) || branch.includes('..') || branch.endsWith('/') || branch.endsWith('.') || branch.includes('@{')) {
    throw new Error('Invalid Git branch.');
  }
  if (!/^\/workspace\/projects\/[0-9a-f-]{36}$/.test(destination)) throw new Error('Invalid project destination.');
  if (!/^Authorization: Basic [A-Za-z0-9+/=]+$/.test(authHeader)) throw new Error('Invalid GitHub authorization header.');
  await mkdir('/workspace/projects', { recursive: true, mode: 0o700 });
  if (existsSync(destination)) throw new Error('Project destination already exists.');
  try {
    await execFileAsync('git', ['clone', '--depth=1', '--branch', branch, '--', repositoryUrl, destination], {
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ALLOW_PROTOCOL: 'https', GIT_PROTOCOL_FROM_USER: '0',
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: authHeader,
      },
      timeout: 180_000,
      maxBuffer: 1024 * 1024,
    });
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw new Error(error instanceof Error ? error.message.replace(/https?:\/\/[^\s]+/g, '[repository URL]') : 'Repository clone failed.');
  }
}

function proxy(req, res, runtime, buffered, onSuccess) {
  const upstream = http.request({
    hostname: '127.0.0.1', port: runtime.port, path: req.url,
    method: req.method, headers: { ...req.headers, host: `127.0.0.1:${runtime.port}` },
  }, incoming => {
    if (incoming.statusCode >= 200 && incoming.statusCode < 300 && onSuccess) {
      try { onSuccess(); }
      catch (error) {
        incoming.destroy();
        return sendJson(res, 507, { error: `Could not persist session routing: ${error.message}` });
      }
    }
    res.writeHead(incoming.statusCode || 502, incoming.headers);
    incoming.pipe(res);
  });
  upstream.on('error', error => { if (!res.headersSent) sendJson(res, 502, { error: error.message }); else res.destroy(error); });
  req.on('aborted', () => upstream.destroy());
  if (buffered) upstream.end(buffered);
  else req.pipe(upstream);
}

async function handle(req, res) {
  if (!token) return sendJson(res, 503, { error: 'CODER_SERVER_TOKEN is required.' });
  const supplied = (req.headers.authorization || '').replace(/^Bearer /i, '');
  const expectedBuffer = Buffer.from(token);
  const suppliedBuffer = Buffer.from(supplied);
  if (suppliedBuffer.length !== expectedBuffer.length || !timingSafeEqual(suppliedBuffer, expectedBuffer)) {
    return sendJson(res, 401, { error: 'Unauthorized' });
  }
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/health') {
    await startRuntime(defaultWorkspace);
    return sendJson(res, 200, { status: 'ok' });
  }
  if (url.pathname === '/peakui/uncensored' && req.method === 'GET') {
    const state = readUncensoredState();
    const enabled = state?.enabled === true;
    const files = managedContextPaths().filter(existsSync);
    const applied = files.length >= 2 && files.every(file =>
      readFileSync(file, 'utf8').includes(uncensoredStart) === (enabled && file !== join(defaultWorkspace, 'QWEN.md')));
    return sendJson(res, 200, { enabled, applied, files: files.length });
  }
  if (url.pathname === '/peakui/uncensored' && req.method === 'POST') {
    const body = JSON.parse((await readSmallBody(req)).toString('utf8'));
    if (typeof body.enabled !== 'boolean' || typeof body.section !== 'string' ||
      body.section.length > 10_000 || !body.section.startsWith(`${uncensoredStart}\n`) ||
      !body.section.endsWith(`\n${uncensoredEnd}`)) {
      return sendJson(res, 400, { error: 'Invalid Coder context directive.' });
    }
    const state = { enabled: body.enabled, section: body.section };
    const changed = applyUncensoredState(state);
    saveUncensoredState(state);
    for (const timer of pendingContextReloads.values()) clearTimeout(timer);
    pendingContextReloads.clear();
    // Reconcile in-memory instructions even when files already match (for
    // example, a prior write succeeded but its session reload was skipped).
    const reloads = await Promise.all([...runtimes].map(([cwd, runtime]) => reloadContext(cwd, runtime)));
    return sendJson(res, 200, { ok: true, changed, reloads });
  }
  if (url.pathname === '/peakui/models' && req.method === 'GET') {
    const cwd = await canonicalDirectory(url.searchParams.get('workspace') || defaultWorkspace);
    const runtime = await startRuntime(cwd);
    return sendJson(res, 200, await refreshRuntimeModels(cwd, runtime, url.searchParams.get('force') === '1'));
  }
  if (url.pathname === '/peakui/preview/targets' && req.method === 'GET') {
    return sendJson(res, 200, { targets: previewCandidates() });
  }
  if (url.pathname === '/peakui/browser' && req.method === 'POST') {
    const body = JSON.parse((await readSmallBody(req)).toString('utf8'));
    if (typeof body.key !== 'string' || !/^[a-f0-9]{64}$/.test(body.key)) throw new Error('Invalid browser session.');
    const { browserAction } = await import('/opt/qwen-code/browser/session.mjs');
    return sendJson(res, 200, await browserAction(body.key, body));
  }
  const terminalMatch = /^\/session\/([^/]+)\/terminal$/.exec(url.pathname);
  const attachmentMatch = /^\/session\/([^/]+)\/attachment$/.exec(url.pathname);
  if (attachmentMatch && req.method === 'GET') {
    const id = decodeURIComponent(attachmentMatch[1]);
    const workspace = sessionWorkspaces[id];
    if (!workspace) return sendJson(res, 404, { error: 'Session workspace is unknown.' });
    const imagePath = await visionAttachmentPath(workspace, id, url.searchParams.get('path'));
    if (!/\.jpe?g$/i.test(imagePath)) return sendJson(res, 415, { error: 'Only session JPEG attachments can be previewed.' });
    const handle = await open(imagePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile()) { await handle.close(); return sendJson(res, 404, { error: 'Image attachment is unavailable.' }); }
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': info.size,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Accel-Buffering': 'no',
    });
    const source = handle.createReadStream();
    source.on('error', error => res.destroy(error));
    res.on('close', () => source.destroy());
    source.pipe(res);
    return;
  }
  if (attachmentMatch && req.method === 'POST') {
    return uploadSessionAttachment(req, res, decodeURIComponent(attachmentMatch[1]));
  }
  const visionMatch = /^\/session\/([^/]+)\/vision$/.exec(url.pathname);
  if (visionMatch && req.method === 'POST') {
    return analyzeSessionAttachment(req, res, decodeURIComponent(visionMatch[1]));
  }
  if (terminalMatch) {
    const id = decodeURIComponent(terminalMatch[1]);
    const workspace = sessionWorkspaces[id];
    if (!workspace) return sendJson(res, 404, { error: 'Session workspace is unknown. Load the session first.' });
    if (req.method === 'GET') return streamTerminal(id, req, res);
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
    const body = JSON.parse((await readSmallBody(req)).toString('utf8'));
    if (body.action === 'open') return sendJson(res, 200, openTerminal(id, await canonicalDirectory(workspace), body));
    terminalInput(id, body);
    return sendJson(res, 200, { ok: true });
  }
  if (url.pathname === '/peakui/files/stream' && req.method === 'GET') {
    return streamDownloadFile(req, res, url);
  }
  if (url.pathname === '/peakui/files/archive' && req.method === 'POST') {
    return streamDownloadArchive(req, res);
  }
  const smallBody = req.method === 'POST' && (url.pathname === '/session' || url.pathname === '/workspaces' || url.pathname === '/peakui/projects/import' || /^\/session\/[^/]+\/load$/.test(url.pathname));
  const buffered = smallBody ? await readSmallBody(req) : null;
  const body = buffered?.length ? JSON.parse(buffered.toString('utf8')) : null;
  if (url.pathname === '/peakui/projects/import' && req.method === 'POST') {
    await importProject(body);
    return sendJson(res, 201, { imported: true });
  }
  if (url.pathname === '/workspaces' && req.method === 'POST') {
    const cwd = await canonicalDirectory(body?.cwd);
    await startRuntime(cwd);
    return sendJson(res, 200, { id: cwd, cwd, primary: cwd === defaultWorkspace, trusted: true, persisted: true });
  }
  const requested = workspaceFromRequest(url.pathname, url, body);
  if (!requested) return sendJson(res, 404, { error: 'Session workspace is unknown. Load the session first.' });
  const cwd = await canonicalDirectory(requested);
  const runtime = await startRuntime(cwd);
  const sessionCreate = url.pathname === '/session' && req.method === 'POST';
  const sessionLoad = /^\/session\/[^/]+\/load$/.test(url.pathname) && req.method === 'POST';
  const sessionId = sessionCreate ? body?.sessionId : sessionLoad ? decodeURIComponent(url.pathname.split('/')[2]) : null;
  const deletedId = req.method === 'DELETE' ? /^\/session\/([^/]+)$/.exec(url.pathname)?.[1] : undefined;
  proxy(req, res, runtime, buffered, sessionId ? () => saveSessionWorkspace(sessionId, cwd)
    : deletedId ? () => forgetSessionWorkspace(decodeURIComponent(deletedId)) : undefined);
}

export function startServer() {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try { sessionWorkspaces = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { sessionWorkspaces = {}; }
  const uncensored = readUncensoredState();
  if (uncensored && typeof uncensored.enabled === 'boolean' && typeof uncensored.section === 'string') applyUncensoredState(uncensored);
  const server = http.createServer((req, res) => {
    handle(req, res).catch(error => {
      if (!res.headersSent) sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      else res.destroy(error);
    });
  });
  const previewServer = http.createServer(proxyPreview);
  previewServer.on('upgrade', proxyPreviewUpgrade);
  server.listen(listenPort, listenBind);
  previewServer.listen(previewPort, previewBind);
  const shutdown = () => {
    server.close();
    previewServer.close();
    void import('/opt/qwen-code/browser/session.mjs').then(module => module.closeBrowsers()).catch(() => {});
    closeTerminals();
    for (const timer of pendingContextReloads.values()) clearTimeout(timer);
    for (const { child } of runtimes.values()) child.kill('SIGTERM');
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return server;
}

if (process.argv[1] && new URL(import.meta.url).pathname === resolve(process.argv[1])) startServer();
