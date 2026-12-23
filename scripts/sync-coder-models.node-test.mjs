import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

const exec = promisify(execFile);

test('live model sync adds Ollama pulls without replacing the selected model', async () => {
  const home = await mkdtemp(join(tmpdir(), 'peakui-model-sync-'));
  const settingsPath = join(home, 'settings.json');
  const selected = { id: 'old:cloud', envKey: 'OPENAI_API_KEY', baseUrl: 'http://127.0.0.1/v1', capabilities: { agent: true } };
  await writeFile(settingsPath, JSON.stringify({ model: { name: 'old:cloud' }, modelProviders: { openai: [selected] }, tools: { approvalMode: 'yolo' } }));
  let models = [
    { name: 'old:cloud', capabilities: ['tools'], details: { context_length: 32768 } },
    { name: 'new:cloud', capabilities: ['tools', 'vision'], details: { context_length: 65536 } },
    { name: 'large:cloud', capabilities: ['tools'], details: { context_length: 1048576 } },
    { name: 'large:latest', capabilities: ['tools'], details: { context_length: 1048576 } },
  ];
  const server = http.createServer((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ models })); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, QWEN_HOME: home, OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, CODER_MODEL_SYNC_PRESERVE_DEFAULT: '1', CODER_CLOUD_CONTEXT_BUDGET: '' };
  const script = new URL('./sync-coder-models.mjs', import.meta.url).pathname;
  try {
    const first = await exec(process.execPath, [script, '--strict'], { env });
    assert.equal(JSON.parse(first.stdout.trim().split('\n').at(-1)).changed, true);
    const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
    assert.equal(settings.model.name, 'old:cloud');
    assert.equal(settings.tools.approvalMode, 'yolo');
    assert(settings.modelProviders.openai.some(model => model.id === 'new:cloud' && model.capabilities.vision));
    assert.equal(settings.modelProviders.openai.find(model => model.id === 'old:cloud').generationConfig.contextWindowSize, 32768);
    assert.equal(settings.modelProviders.openai.find(model => model.id === 'large:cloud').generationConfig.contextWindowSize, 1048576);
    assert.equal(settings.modelProviders.openai.find(model => model.id === 'large:latest').generationConfig.contextWindowSize, 1048576);
    const before = (await stat(settingsPath)).mtimeMs;
    const second = await exec(process.execPath, [script, '--strict'], { env });
    assert.equal(JSON.parse(second.stdout.trim().split('\n').at(-1)).changed, false);
    assert.equal((await stat(settingsPath)).mtimeMs, before);
    await exec(process.execPath, [script, '--strict'], { env: { ...env, CODER_CLOUD_CONTEXT_BUDGET: '0' } });
    const uncapped = JSON.parse(await readFile(settingsPath, 'utf8'));
    assert.equal(uncapped.modelProviders.openai.find(model => model.id === 'large:cloud').generationConfig.contextWindowSize, 1048576);
    await exec(process.execPath, [script, '--strict'], { env: { ...env, CODER_CLOUD_CONTEXT_BUDGET: '262144' } });
    const capped = JSON.parse(await readFile(settingsPath, 'utf8'));
    assert.equal(capped.modelProviders.openai.find(model => model.id === 'large:cloud').generationConfig.contextWindowSize, 262144);
    models = [];
    await assert.rejects(exec(process.execPath, [script, '--strict'], { env }));
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  }
});

test('missing Ollama capability metadata is verified with a tool call and cached', async () => {
  const home = await mkdtemp(join(tmpdir(), 'peakui-model-probe-'));
  let probes = 0;
  let revision = '2026-11-20T00:00:00Z';
  let probeFails = false;
  let autoFails = false;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'cloud-tools:latest', modified_at: revision }] }));
    if (req.url === '/api/show') return res.end(JSON.stringify({ model_info: {} }));
    if (req.url === '/v1/chat/completions') {
      probes += 1;
      if (probeFails) return res.writeHead(503).end(JSON.stringify({ error: 'unavailable' }));
      const body = await new Promise(resolve => { let text = ''; req.on('data', chunk => { text += chunk; }); req.on('end', () => resolve(JSON.parse(text))); });
      assert(['required', 'auto'].includes(body.tool_choice));
      if (autoFails && body.tool_choice === 'auto') return res.end(JSON.stringify({ choices: [{ message: { content: 'No call' } }] }));
      return res.end(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: 'peakui_tool_probe', arguments: '{}' } }] } }] }));
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, QWEN_HOME: home, OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1` };
  const script = new URL('./sync-coder-models.mjs', import.meta.url).pathname;
  try {
    await exec(process.execPath, [script, '--strict'], { env });
    const settings = JSON.parse(await readFile(join(home, 'settings.json'), 'utf8'));
    assert.equal(settings.modelProviders.openai[0].capabilities.agent, true);
    const report = JSON.parse(await readFile(join(home, 'model-capabilities.json'), 'utf8'));
    assert.equal(report.models['cloud-tools:latest'].tools, true);
    assert.equal(report.models['cloud-tools:latest'].source, 'probe');
    await exec(process.execPath, [script, '--strict'], { env });
    assert.equal(probes, 2);
    revision = '2026-11-21T00:00:00Z';
    autoFails = true;
    await exec(process.execPath, [script, '--strict'], { env });
    const autoReport = JSON.parse(await readFile(join(home, 'model-capabilities.json'), 'utf8'));
    assert.equal(autoReport.models['cloud-tools:latest'].tools, null);
    assert.equal(probes, 5);
    revision = '2026-11-22T00:00:00Z';
    probeFails = true;
    await exec(process.execPath, [script, '--strict'], { env });
    const uncertainSettings = JSON.parse(await readFile(join(home, 'settings.json'), 'utf8'));
    const uncertainReport = JSON.parse(await readFile(join(home, 'model-capabilities.json'), 'utf8'));
    assert.equal(uncertainSettings.modelProviders.openai[0].capabilities.agent, undefined);
    assert.equal(uncertainReport.models['cloud-tools:latest'].tools, null);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  }
});
