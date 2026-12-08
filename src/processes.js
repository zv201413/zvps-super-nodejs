import { spawn } from 'node:child_process';
import { chmod, chown, lstat, mkdir, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { dirname } from 'node:path';

function signalProcess(child, signal) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') console.warn(`无法向 PID ${child.pid} 的进程组发送 ${signal}`);
  }
}

export class Processes {
  #services = new Map();
  #builtins = new Set();
  #closing = false;

  markRunning(name) {
    this.#builtins.add(name);
  }

  add(definition) {
    if (this.#closing) return;
    const { name } = definition;
    if (!/^[A-Za-z0-9_-]+$/.test(name) || this.#services.has(name) || this.#builtins.has(name)) {
      throw new Error('进程名无效或与现有服务冲突');
    }
    const service = { definition, state: 'STOPPED', enabled: true, delay: 1000, child: null };
    this.#services.set(name, service);
    this.#spawn(service);
  }

  #spawn(service) {
    const { name, command, args, cwd, env, restart = true } = service.definition;
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
    service.child = child;
    service.state = 'STARTING';
    const started = Date.now();
    child.on('spawn', () => { service.state = 'RUNNING'; });
    child.on('error', (error) => console.error(`[${name}] 启动失败 ${error.code ?? ''}`));
    service.exited = new Promise((resolve) => child.once('close', (code, signal) => {
      service.child = null;
      service.state = service.enabled ? `EXITED (${signal ?? code ?? 'error'})` : 'STOPPED';
      if (service.enabled && restart && !this.#closing) {
        console.warn(`[${name}] ${service.state}，${service.delay / 1000} 秒后重启`);
        service.state = 'BACKOFF';
        service.timer = setTimeout(() => {
          service.delay = Date.now() - started > 60_000 ? 1000 : Math.min(service.delay * 2, 30_000);
          this.#spawn(service);
        }, service.delay);
      }
      resolve();
    }));
  }

  async #stop(service) {
    service.enabled = false;
    clearTimeout(service.timer);
    service.state = 'STOPPED';
    const child = service.child;
    if (!child) return;
    signalProcess(child, 'SIGTERM');
    const force = setTimeout(() => signalProcess(child, 'SIGKILL'), 4000);
    try {
      await service.exited;
    } finally {
      clearTimeout(force);
    }
  }

  status() {
    const builtins = [...this.#builtins].map((name) => ({ name, state: 'RUNNING', pid: process.pid }));
    const children = [...this.#services].map(([name, service]) => ({
      name, state: service.state, pid: service.child?.pid,
    }));
    return [...builtins, ...children];
  }

  async control(action, name) {
    const service = this.#services.get(name);
    if (!service) return false;
    const operation = (service.operation || Promise.resolve()).then(async () => {
      if (this.#closing) return;
      if (action !== 'start') await this.#stop(service);
      if (action !== 'stop' && !service.child && !this.#closing) {
        clearTimeout(service.timer);
        service.enabled = true;
        service.delay = 1000;
        this.#spawn(service);
      }
    });
    service.operation = operation.catch(() => {});
    await operation;
    return true;
  }

  async close() {
    this.#closing = true;
    await Promise.all([...this.#services.values()].map(async (service) => {
      await service.operation;
      await this.#stop(service);
    }));
  }
}

async function removeStaleSocket(path) {
  let file;
  try {
    file = await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!file.isSocket()) throw new Error('管理套接字的路径已被其他文件占用');
  await new Promise((resolve, reject) => {
    const connection = createConnection(path);
    connection.once('connect', () => {
      connection.destroy();
      reject(new Error('管理套接字已被运行中的实例占用'));
    });
    connection.once('error', (error) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve();
      else reject(error);
    });
  });
  const current = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (current && current.ino === file.ino && current.dev === file.dev) await unlink(path);
}

export async function openControl(runtime, processes) {
  const path = runtime.controlSocket;
  await mkdir(dirname(path), { recursive: true, mode: runtime.owner ? 0o755 : 0o700 });
  await removeStaleSocket(path);
  const server = createServer(async (request, response) => {
    function send(status, data) {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(data));
    }

    if (request.method === 'GET' && request.url === '/status') {
      send(200, processes.status());
      return;
    }
    const match = /^\/(start|stop|restart)\/([A-Za-z0-9_-]+)$/.exec(request.url);
    if (request.method === 'POST' && match) {
      try {
        const known = await processes.control(match[1], match[2]);
        send(known ? 200 : 404, { ok: known });
      } catch {
        send(500, { ok: false });
      }
      return;
    }
    send(404, { ok: false });
  });

  const close = () => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, resolve);
    });
    if (runtime.owner) await chown(path, runtime.owner.uid, runtime.owner.gid);
    await chmod(path, 0o600);
    return close;
  } catch (error) {
    if (server.listening) await close();
    throw error;
  }
}
