import { spawn } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { keepaliveSettings, readSettings } from './config.js';
import { ownedDirectory } from './files.js';
import { initializeSystem, startNative } from './native.js';
import { openControl, Processes } from './processes.js';
import { shellExecutable } from './shell.js';
import { startSsh } from './ssh.js';
import { startWeb } from './web.js';

const project = fileURLToPath(new URL('..', import.meta.url));

async function keepalive({ range, offset, url }, signal) {
  const headers = {};
  if (url.username || url.password) {
    const value = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    headers.Authorization = `Basic ${Buffer.from(value).toString('base64')}`;
    url.username = '';
    url.password = '';
  }
  while (!signal.aborted) {
    const delay = (offset + Math.floor(Math.random() * range)) * 1000;
    await sleep(delay, undefined, { signal });
    let status = '000';
    try {
      const response = await fetch(url, {
        headers, redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      status = response.status;
      await response.body?.cancel();
    } catch {
      if (signal.aborted) return;
    }
    console.log(`[kpal] HTTP ${status}，间隔 ${delay / 1000} 秒`);
  }
}

async function runOverride(runtime) {
  const child = spawn('/bin/sh', ['-c', runtime.env.SSH_CMD], {
    env: runtime.env, cwd: runtime.dataDir, stdio: 'inherit',
  });
  const onTerm = () => child.kill('SIGTERM');
  const onInt = () => child.kill('SIGINT');
  process.once('SIGTERM', onTerm);
  process.once('SIGINT', onInt);
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 143)));
    });
  } finally {
    process.removeListener('SIGTERM', onTerm);
    process.removeListener('SIGINT', onInt);
  }
}

async function main() {
  const runtime = readSettings();
  runtime.env = {
    ...process.env,
    DATA_DIR: runtime.dataDir,
    SSH_USER: runtime.sshUser,
    PATH: [join(project, 'bin'), project, join(runtime.dataDir, 'bin'), process.env.PATH].filter(Boolean).join(delimiter),
  };
  runtime.owner = await initializeSystem(runtime);
  await ownedDirectory(runtime.dataDir, runtime.owner);
  if (runtime.env.SSH_CMD) return runOverride(runtime);
  runtime.shell = await shellExecutable(runtime.env);

  const processes = new Processes();
  const stop = new AbortController();
  const closers = [() => processes.close()];
  async function begin(start) {
    if (stop.signal.aborted) return false;
    const close = await start();
    if (!close) return false;
    if (stop.signal.aborted) {
      await close();
      return false;
    }
    closers.push(close);
    return true;
  }
  async function close() {
    if (stop.signal.aborted) return;
    stop.abort();
    await Promise.allSettled(closers.map((closeService) => closeService()));
  }
  process.once('SIGTERM', close);
  process.once('SIGINT', close);

  try {
    await begin(() => openControl(runtime, processes));
  } catch (error) {
    console.warn(`[sctl] 无法启动本地管理套接字 (${error.code ?? error.message})`);
  }
  try {
    if (await begin(() => startWeb(runtime))) {
      processes.markRunning('ttyd');
      if (runtime.secondary) processes.markRunning('ttyd2');
    }
  } catch (error) {
    await close();
    throw error;
  }
  if (!runtime.system && runtime.sshPort) {
    try {
      if (await begin(() => startSsh(runtime))) processes.markRunning('sshd');
    } catch (error) {
      console.warn(`[sshd] ${error.code ?? error.message}`);
    }
  }
  if (!stop.signal.aborted && runtime.env.KPAL) {
    try {
      const settings = keepaliveSettings(runtime.env.KPAL);
      processes.markRunning('kpal');
      keepalive(settings, stop.signal).catch(() => {
        if (!stop.signal.aborted) console.warn('[kpal] 请求参数无效');
      });
    } catch (error) {
      console.warn(`[kpal] ${error.message}`);
    }
  }
  if (!stop.signal.aborted) await startNative(runtime, processes);
}

main().catch((error) => {
  console.error(`[zvps] ${error.code ?? error.message}`);
  process.exitCode = 1;
});
