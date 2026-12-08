import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ssh2 from 'ssh2';
import { WebSocket } from 'ws';

const project = fileURLToPath(new URL('..', import.meta.url));
const execute = promisify(execFile);

async function portNumber() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(check, description) {
  for (let i = 0; i < 100; i++) {
    const result = await check();
    if (result) return result;
    await sleep(40);
  }
  assert.fail(typeof description === 'function' ? description() : description);
}

async function startApp(t, settings = {}, prepare) {
  const directory = await mkdtemp(join(tmpdir(), 'zvps-app-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const port = await portNumber();
  const env = {
    HOME: directory,
    PATH: process.env.PATH,
    PORT: String(port),
    DATA_DIR: directory,
    ...settings,
    ...await prepare?.(directory),
  };
  const child = spawn(process.execPath, ['src/main.js'], { cwd: project, env });
  const stopped = once(child, 'close');
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { logs += data; });
  t.after(async () => {
    child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), 5000);
    await stopped;
    clearTimeout(force);
  });
  const http = `http://127.0.0.1:${port}`;
  const ws = `ws://127.0.0.1:${port}`;
  await waitFor(() => logs.includes(`P1 监听 ${port}`), () => logs);
  return { http, ws, env, directory, logs: () => logs };
}

function auth(value) {
  return { Authorization: `Basic ${Buffer.from(value).toString('base64')}` };
}

function websocket(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(url, { headers, handshakeTimeout: 3000 });
    client.once('open', () => resolve(client));
    client.on('error', reject);
    client.once('unexpected-response', (_, response) => {
      response.resume();
      reject(new Error(`WebSocket HTTP ${response.statusCode}`));
    });
  });
}

test('without credentials only the setup and health endpoints are available', { timeout: 10_000 }, async (t) => {
  const app = await startApp(t);
  for (const path of ['/', '/healthz']) {
    const response = await fetch(app.http + path);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /请先设置终端密码/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await fetch(app.http + '/xterm.js')).status, 404);
  await assert.rejects(websocket(app.ws + '/ws', auth('zv:unused')), /403/);
});

test('authenticates both terminal routes and runs a real resizable PTY', { timeout: 12_000 }, async (t) => {
  const password = "a'\" & / % $ :测试";
  const p2 = await portNumber();
  const app = await startApp(t, {
    TTYD_P1: `7681:admin:${password}`,
    TTYD_P2: `${p2}:other:independent`,
  });
  const primary = auth(`admin:${password}`);
  const secondary = auth('other:independent');
  assert.equal((await fetch(app.http + '/healthz')).status, 401);
  assert.equal((await fetch(app.http, { headers: primary })).status, 200);
  assert.equal((await fetch(app.http + '/terminal2/', { headers: primary })).status, 401);
  assert.equal((await fetch(app.http + '/terminal2/xterm.js', { headers: secondary })).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${p2}/`, { headers: secondary })).status, 200);
  await assert.rejects(websocket(app.ws + '/ws'), /401/);
  await assert.rejects(websocket(app.ws + '/terminal2/ws', primary), /401/);
  await assert.rejects(websocket(app.ws + '/ws', { ...primary, Origin: 'https://other.example' }), /403/);
  const client = await websocket(app.ws + '/terminal2/ws', { ...secondary, Origin: app.http });
  t.after(() => client.terminate());
  let output = '';
  client.on('message', (message) => { output += message.toString(); });
  client.send(JSON.stringify({ type: 'resize', cols: 112, rows: 42 }));
  client.send(JSON.stringify({ type: 'input', data: "stty size; printf 'zvps-%s\\n' 'pty-marker'\r" }));
  await waitFor(() => output.includes('zvps-pty-marker'), () => output + app.logs());
  assert.match(output, /42 112/);
  assert.ok(!app.logs().includes(password));
});

function ssh(options, command) {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    client.on('error', reject);
    client.on('ready', () => client.exec(command, (error, channel) => {
      if (error) {
        client.end();
        reject(error);
        return;
      }
      let output = '';
      channel.on('data', (data) => { output += data.toString(); });
      channel.on('close', (code) => {
        client.end();
        resolve({ output, code });
      });
    }));
    client.connect({ host: '127.0.0.1', readyTimeout: 2000, ...options });
  });
}

test('SSH verifies passwords and public keys and forwards command exit status', { timeout: 12_000 }, async (t) => {
  const port = await portNumber();
  const { public: publicKey, private: privateKey } = ssh2.utils.generateKeyPairSync('ed25519');
  const app = await startApp(t, {
    SSH_PORT: String(port),
    SSH_USER: 'owner',
    SSH_PWD: 'test-ssh-secret',
    SSH_AUTHORIZED_KEYS: publicKey,
  });
  await waitFor(() => app.logs().includes(`Node SSH 监听 ${port}`), 'SSH did not listen');
  const passwd = { port, username: 'owner', password: 'test-ssh-secret' };
  await assert.rejects(ssh({ ...passwd, password: 'wrong' }, 'true'), /authentication/);
  assert.deepEqual(await ssh(passwd, "printf '%s' node-ssh; exit 7"), { output: 'node-ssh', code: 7 });
  assert.deepEqual(await ssh({ port, username: 'owner', privateKey }, "printf '%s' key-auth"), { output: 'key-auth', code: 0 });
  assert.match(await readFile(join(app.directory, 'ssh-host.key'), 'utf8'), /OPENSSH PRIVATE KEY/);
});

test('runs the initialization script once and controls a native child over the local socket', { timeout: 12_000 }, async (t) => {
  const app = await startApp(t, { CF_TOKEN: 'test-tunnel-token', KOMARI: 'echo once >> initialized' }, async (directory) => {
    const binary = join(directory, 'cloudflared-test');
    await writeFile(binary, '#!/bin/sh\n[ "$TUNNEL_TOKEN" = test-tunnel-token ] || exit 1\n[ "$*" = "tunnel --no-autoupdate run" ] || exit 2\ntrap "exit 0" TERM\nwhile :; do sleep 1; done\n', { mode: 0o700 });
    return { CLOUDFLARED_BIN: binary };
  });
  const sctl = async (...args) => (await execute(process.execPath, ['bin/sctl', ...args], {
    cwd: project, env: app.env,
  })).stdout;
  const before = await waitFor(async () => {
    const result = await sctl('status');
    return /cloudflared\s+RUNNING/.test(result) ? result : null;
  }, 'cloudflared child did not start');
  await sctl('restart', 'cloudflared');
  assert.notEqual(await sctl('status', 'cloudflared'), before.split('\n').find((line) => line.startsWith('cloudflared')) + '\n');
  await sctl('stop', 'cloudflared');
  assert.match(await sctl('status', 'cloudflared'), /STOPPED/);
  assert.equal(await readFile(join(app.directory, 'initialized'), 'utf8'), 'once\n');
  assert.ok(!app.logs().includes('test-tunnel-token'));
});
