import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { matchesSecret } from './config.js';
import { spawnPty, validSize } from './shell.js';

const require = createRequire(import.meta.url);
const secondaryPath = '/terminal2';
const setupPage = Buffer.from(`<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>ZVPS-Super · 终端配置</title>
<style>body{font:18px/1.7 system-ui,sans-serif;max-width:680px;margin:12vh auto;padding:24px;color:#243047;background:#f6f8fb}code{background:#e8edf5;padding:3px 6px;border-radius:4px}</style>
<h1>请先设置终端密码</h1>
<p>设置 <code>SSH_PWD</code> 后重启应用。默认用户名是 <code>zv</code>，也可以用 <code>SSH_USER</code> 指定。</p>
<p>要给终端配置独立凭据，设置 <code>TTYD_P1=7681:admin:你的密码</code> 或 <code>TTYD_P2</code>。</p>
</html>`);

function authorized(request, terminal) {
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(request.headers.authorization || '');
  return Boolean(terminal.auth && match && matchesSecret(terminal.auth, Buffer.from(match[1], 'base64')));
}

function allowedOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    const hosts = [request.headers.host, request.headers['x-forwarded-host']?.split(',').at(-1)?.trim()];
    return ['http:', 'https:'].includes(url.protocol) &&
      hosts.some((host) => host?.toLowerCase() === url.host);
  } catch {
    return false;
  }
}

function challenge(terminal) {
  return `Basic realm="ZVPS-Super ${terminal.label}", charset="UTF-8"`;
}

function localPath(request, terminal, secondary) {
  const path = request.url?.split('?', 1)[0] || '/';
  if (secondary && (path === secondaryPath || path.startsWith(`${secondaryPath}/`))) {
    return { path: path.slice(secondaryPath.length), terminal: secondary };
  }
  return { path, terminal };
}

function endResponse(request, response, status, body, contentType, headers = {}) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'",
    'Content-Type': contentType,
    'Content-Length': body.length,
    ...headers,
  });
  response.end(request.method === 'HEAD' ? undefined : body);
}

function refuseUpgrade(socket, status, headers = '') {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n${headers}\r\n`);
}

function connectPty(socket, runtime) {
  let terminal;
  try {
    terminal = spawnPty(runtime.shell, [], runtime.env, runtime.dataDir);
  } catch {
    console.error('[ttyd] 无法启动 PTY，请检查 node-pty 和 shell');
    socket.send('无法启动 PTY。请确认平台可以运行 shell 并已安装 node-pty。\r\n');
    socket.close(1011);
    return;
  }

  let running = true;
  const output = terminal.onData((data) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 4 * 1024 * 1024) socket.terminate();
    else socket.send(data);
  });
  terminal.onExit(() => {
    running = false;
    socket.close();
  });
  socket.on('message', (data) => {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      socket.close(1003);
      return;
    }
    if (!running) return;
    if (message?.type === 'input' && typeof message.data === 'string') {
      terminal.write(message.data);
    }
    if (message?.type === 'resize' && validSize(message.cols, message.rows)) {
      terminal.resize(message.cols, message.rows);
    }
  });
  socket.once('close', () => {
    output.dispose();
    if (running) terminal.kill();
  });
}

async function loadAssets() {
  const xterm = require.resolve('@xterm/xterm');
  const files = [
    ['/', new URL('../public/terminal.html', import.meta.url), 'text/html; charset=utf-8'],
    ['/terminal.js', new URL('../public/terminal.js', import.meta.url), 'text/javascript; charset=utf-8'],
    ['/xterm.js', xterm, 'text/javascript; charset=utf-8'],
    ['/xterm.css', join(dirname(xterm), '..', 'css', 'xterm.css'), 'text/css; charset=utf-8'],
    ['/addon-fit.js', require.resolve('@xterm/addon-fit'), 'text/javascript; charset=utf-8'],
  ];
  return new Map(await Promise.all(files.map(async ([path, file, type]) => (
    [path, { content: await readFile(file), type }]
  ))));
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

export async function startWeb(runtime) {
  const primary = { ...runtime.primary, label: 'P1' };
  const secondary = runtime.secondary && { ...runtime.secondary, label: 'P2' };
  const assets = primary.auth || secondary?.auth ? await loadAssets() : new Map();
  const webSockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const listeners = [];
  const heartbeat = setInterval(() => {
    for (const socket of webSockets.clients) {
      if (!socket.alive) socket.terminate();
      else {
        socket.alive = false;
        socket.ping();
      }
    }
  }, 25_000);
  heartbeat.unref();

  async function close() {
    clearInterval(heartbeat);
    for (const socket of webSockets.clients) socket.terminate();
    webSockets.close();
    await Promise.all(listeners.map((server) => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    })));
  }

  async function start(terminal, additional) {
    const server = createServer((request, response) => {
      const selection = localPath(request, terminal, additional);
      const selected = selection.terminal;
      const path = selection.path;
      const text = 'text/plain; charset=utf-8';
      if (selected.auth && !authorized(request, selected)) {
        endResponse(request, response, 401, Buffer.from('需要终端凭据\n'), text, {
          'WWW-Authenticate': challenge(selected),
        });
        return;
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        endResponse(request, response, 405, Buffer.alloc(0), text, { Allow: 'GET, HEAD' });
        return;
      }
      if (!path) {
        endResponse(request, response, 308, Buffer.alloc(0), text, { Location: `${secondaryPath}/` });
        return;
      }
      if (!selected.auth && (path === '/' || path === '/healthz')) {
        endResponse(request, response, 200, setupPage, 'text/html; charset=utf-8');
        return;
      }
      if (selected.auth && path === '/healthz') {
        endResponse(request, response, 200, Buffer.from('ok\n'), text);
        return;
      }
      const asset = selected.auth && assets.get(path);
      if (asset) endResponse(request, response, 200, asset.content, asset.type);
      else endResponse(request, response, 404, Buffer.from('未找到\n'), text);
    });

    server.on('upgrade', (request, socket, head) => {
      const selected = localPath(request, terminal, additional);
      if (!selected.terminal.auth || !allowedOrigin(request)) {
        refuseUpgrade(socket, '403 Forbidden');
      } else if (!authorized(request, selected.terminal)) {
        refuseUpgrade(socket, '401 Unauthorized', `WWW-Authenticate: ${challenge(selected.terminal)}\r\n`);
      } else if (selected.path !== '/ws') {
        refuseUpgrade(socket, '404 Not Found');
      } else {
        webSockets.handleUpgrade(request, socket, head, (connection) => {
          connection.alive = true;
          connection.on('error', () => connection.terminate());
          connection.on('pong', () => { connection.alive = true; });
          connectPty(connection, runtime);
        });
      }
    });
    await listen(server, terminal.port);
    listeners.push(server);
    console.log(`[ttyd] ${terminal.label} 监听 ${terminal.port}${terminal.auth ? '，已启用鉴权' : '，仅提供配置提示页'}`);
  }

  try {
    await start(primary, secondary);
    if (secondary && secondary.port !== primary.port) await start(secondary, null);
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}
