// Behavior tests for drawbridge's HTTP + WebSocket server (alexknowshtml/andy#2492).
// Each test starts server.js on a spare port with a throwaway data folder.
// DO Spaces variables are stripped, so nothing is ever uploaded.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';

const root = join(import.meta.dirname, '..');
let server, base, port, work, dataDir;

before(async () => {
  work = mkdtempSync(join(tmpdir(), 'drawbridge-test-'));
  dataDir = join(work, 'data');
  mkdirSync(dataDir);
  port = 40000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, DRAWBRIDGE_PORT: String(port), DRAWBRIDGE_DATA_DIR: dataDir };
  for (const k of Object.keys(env)) if (k.startsWith('DO_SPACES_')) delete env[k];
  server = spawn(process.execPath, [join(root, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 10000);
    server.stdout.on('data', (d) => { if (String(d).includes('running on port')) { clearTimeout(t); resolve(); } });
    server.on('exit', (c) => reject(new Error(`server exited ${c}`)));
  });
});

after(() => {
  server?.kill('SIGKILL');
  rmSync(work, { recursive: true, force: true });
});

const post = (path, body) => fetch(base + path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

// Raw upgrade request, so the path reaches the server without URL normalization.
function wsUpgradeStatus(rawPath) {
  return new Promise((resolve) => {
    const sock = connect(port, '127.0.0.1', () => {
      sock.write(`GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
    });
    let buf = '';
    sock.on('data', (d) => { buf += d; });
    sock.on('close', () => resolve(buf.split('\r\n')[0]));
    sock.on('error', () => resolve(buf.split('\r\n')[0]));
    setTimeout(() => sock.destroy(), 2000);
  });
}

test('session IDs that would leave the data folder are rejected and write nothing outside it', async () => {
  const res = await post('/api/session/..%2Fescaped/elements', { elements: [{ type: 'rectangle', x: 0, y: 0 }] });
  assert.equal(res.status, 400);
  assert.equal(existsSync(join(work, 'escaped.log')), false, 'wrote a file outside the data folder');

  const restore = await post('/api/session/ok-id/restore', { timestamp: '../../escaped' });
  assert.equal(restore.status, 400);

  const ws = await wsUpgradeStatus('/ws/../escaped');
  assert.doesNotMatch(ws, /101/, 'WebSocket upgrade accepted a traversal ID');
  assert.equal(existsSync(join(work, 'escaped.log')), false);

  // A normal ID still works and stays inside data/.
  const ok = await post('/api/session/aihero-2026_test/elements', { elements: [{ type: 'rectangle', x: 0, y: 0 }] });
  assert.equal(ok.status, 200);
  assert.ok(readdirSync(dataDir).includes('aihero-2026_test.log'));
  assert.match(await wsUpgradeStatus('/ws/aihero-2026_test'), /101/);
});

test('file upload refuses non-image types and oversized images before touching storage', async () => {
  const html = await post('/api/session/upload-test/files', {
    fileId: 'abc123', mimeType: 'text/html', dataURL: 'data:text/html;base64,' + Buffer.from('<script>1</script>').toString('base64'),
  });
  assert.equal(html.status, 400);

  const mismatch = await post('/api/session/upload-test/files', {
    fileId: 'abc124', mimeType: 'image/png', dataURL: 'data:text/html;base64,PGh0bWw+',
  });
  assert.equal(mismatch.status, 400);

  const big = await post('/api/session/upload-test/files', {
    fileId: 'abc125', mimeType: 'image/png', dataURL: 'data:image/png;base64,' + Buffer.alloc(6 * 1024 * 1024).toString('base64'),
  });
  assert.equal(big.status, 413);

  // A small PNG passes validation; with no storage configured it then gets 503.
  const png = await post('/api/session/upload-test/files', {
    fileId: 'abc126', mimeType: 'image/png', dataURL: 'data:image/png;base64,iVBORw0KGgo=',
  });
  assert.equal(png.status, 503);
});
