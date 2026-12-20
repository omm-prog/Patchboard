import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_PATH = path.resolve(__dirname, '..', 'server', 'index.mjs');

class McpClient {
  constructor(dataDir) {
    this.proc = spawn(process.execPath, [SERVER_PATH, '--data-dir', dataDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = '';
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => { this.stderr += chunk; });

    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      }
    });
  }

  call(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 8000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

test('MCP stdio server serves tools, ui:// resource, and full review round-trip', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchboard-mcp-data-'));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchboard-mcp-repo-'));
  execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, windowsHide: true });
  fs.writeFileSync(path.join(repoDir, 'index.js'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', 'index.js'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, windowsHide: true });
  fs.writeFileSync(path.join(repoDir, 'index.js'), 'export const v = 2;\nconsole.log(v);\n', 'utf8');

  const client = new McpClient(dataDir);
  try {
    const init = await client.call('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(init.serverInfo.name, 'patchboard');
    assert.ok(init.capabilities.tools);
    assert.ok(init.capabilities.resources);
    client.notify('notifications/initialized');

    const { tools } = await client.call('tools/list');
    const openTool = tools.find((t) => t.name === 'open_review');
    assert.ok(openTool);
    assert.equal(openTool._meta.ui.resourceUri, 'ui://patchboard/app.html');
    const eps = openTool._meta['com.google.antigravity/ui'].entrypoints;
    assert.ok(eps.some((e) => e.type === 'aux_pane'));
    assert.ok(eps.some((e) => e.type === 'global'));

    const appOnly = tools.find((t) => t.name === 'app_add_comment');
    assert.deepEqual(appOnly._meta.ui.visibility, ['app']);

    const { resources } = await client.call('resources/list');
    assert.equal(resources[0].uri, 'ui://patchboard/app.html');
    assert.equal(resources[0].mimeType, 'text/html;profile=mcp-app');

    const uiRes = await client.call('resources/read', { uri: 'ui://patchboard/app.html' });
    const html = uiRes.contents[0].text;
    assert.match(html, /<!doctype html>/i);
    assert.ok(html.length > 50000);
    assert.ok(Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024);
    assert.ok(!html.includes('/*__PATCHBOARD_JS__*/'));
    assert.ok(!html.includes('/*__PATCHBOARD_CSS__*/'));

    const opened = await client.call('tools/call', { name: 'open_review', arguments: { repo: repoDir } });
    assert.equal(opened.structuredContent.hasRepo, true);
    assert.equal(opened.structuredContent.summary.fileCount, 1);
    const hunkHash = opened.structuredContent.initialFileDiff.hunks[0].hunkHash;

    const sum = await client.call('tools/call', { name: 'diff_summary', arguments: { repo: repoDir } });
    assert.match(sum.content[0].text, /Debug log/);

    const added = await client.call('tools/call', {
      name: 'tools_invalid_check',
      arguments: {},
    });
    assert.equal(added.isError, true);

    const commentRes = await client.call('tools/call', {
      name: 'app_add_comment',
      arguments: {
        repo: repoDir,
        file: 'index.js',
        side: 'new',
        line: 2,
        severity: 'change',
        body: 'Remove leftover console.log.',
        hunkHash,
        snippet: 'console.log(v);',
      },
    });
    const commentId = commentRes.structuredContent.comment.id;

    const fetched = await client.call('tools/call', {
      name: 'get_review_comments',
      arguments: { repo: repoDir, status: 'open' },
    });
    assert.equal(fetched.structuredContent.count, 1);
    assert.equal(fetched.structuredContent.comments[0].drifted, false);
    assert.match(fetched.content[0].text, /Remove leftover console\.log/);

    const resolved = await client.call('tools/call', {
      name: 'resolve_comment',
      arguments: { repo: repoDir, id: commentId, resolutionNote: 'Removed log call.' },
    });
    assert.equal(resolved.structuredContent.updated[0].status, 'resolved');

    const patchRes = await client.call('tools/call', {
      name: 'app_get_hunk_patch',
      arguments: { repo: repoDir, file: 'index.js', hunkHash, mode: 'unstaged' },
    });
    assert.match(patchRes.structuredContent.patch, /\+console\.log\(v\);/);

    assert.equal(client.stderr, '');
  } finally {
    client.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
