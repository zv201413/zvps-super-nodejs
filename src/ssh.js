import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import ssh2 from 'ssh2';
import { matchesSecret } from './config.js';
import { getOrCreate } from './files.js';
import { spawnPty, validSize } from './shell.js';

async function authorizedKeys(runtime) {
  let source = runtime.env.SSH_AUTHORIZED_KEYS;
  if (!source) {
    try {
      source = await readFile(join(runtime.dataDir, '.ssh', 'authorized_keys'), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return [];
    }
  }
  return source.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#')).map((line) => {
    if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521))\s/.test(line)) {
      throw new Error('Node SSH 仅支持无选项的 Ed25519、RSA、ECDSA 公钥');
    }
    const key = ssh2.utils.parseKey(line);
    if (key instanceof Error) throw new Error('Node SSH 无法读取已授权公钥');
    return key;
  });
}

function finish(channel, code) {
  if (channel.destroyed) return;
  channel.exit(code);
  channel.end();
}

function runInPty(channel, runtime, args, size) {
  const pty = spawnPty(runtime.shell, args, runtime.env, runtime.dataDir, size.cols, size.rows, size.term);
  let running = true;
  const output = pty.onData((data) => {
    if (!channel.write(data)) pty.pause();
  });
  channel.on('drain', () => pty.resume());
  channel.on('data', (data) => { if (running) pty.write(data.toString()); });
  channel.on('end', () => { if (running) pty.write('\x04'); });
  channel.once('close', () => {
    output.dispose();
    if (running) pty.kill();
  });
  pty.onExit(({ exitCode }) => {
    running = false;
    finish(channel, exitCode);
  });
  return pty;
}

function runInPipes(channel, runtime, args) {
  const child = spawn(runtime.shell, args, { cwd: runtime.dataDir, env: runtime.env, detached: true });
  let running = true;
  channel.pipe(child.stdin);
  child.stdout.pipe(channel, { end: false });
  child.stderr.pipe(channel.stderr, { end: false });
  child.stdin.on('error', () => {});
  child.on('error', () => finish(channel, 1));
  child.on('close', (code) => {
    running = false;
    finish(channel, code ?? 1);
  });
  channel.once('close', () => {
    if (!child.pid || !running) return;
    try {
      process.kill(-child.pid, 'SIGHUP');
    } catch (error) {
      if (error.code !== 'ESRCH') console.warn('[sshd] 无法结束会话进程组');
    }
  });
}

function handleSession(session, runtime) {
  let size;
  let pty;
  session.on('pty', (accept, reject, info) => {
    const cols = info.cols || 80;
    const rows = info.rows || 24;
    if (!validSize(cols, rows)) {
      reject?.();
      return;
    }
    size = { cols, rows, term: info.term || 'xterm-256color' };
    accept?.();
  });
  session.on('window-change', (accept, reject, info) => {
    if (!size || !validSize(info.cols, info.rows)) {
      reject?.();
      return;
    }
    size.cols = info.cols;
    size.rows = info.rows;
    pty?.resize(size.cols, size.rows);
    accept?.();
  });

  function run(accept, reject, command) {
    if (!runtime.shell) {
      reject?.();
      return;
    }
    const channel = accept();
    channel.on('error', () => channel.destroy());
    const args = command === undefined ? (size ? [] : ['-i']) : ['-c', command];
    try {
      if (size) pty = runInPty(channel, runtime, args, size);
      else runInPipes(channel, runtime, args);
    } catch {
      channel.stderr.write('无法启动 shell。交互会话需要 node-pty。\n');
      finish(channel, 1);
    }
  }

  session.on('shell', (accept, reject) => run(accept, reject));
  session.on('exec', (accept, reject, info) => run(accept, reject, info.command));
}

export async function startSsh(runtime) {
  const keys = await authorizedKeys(runtime);
  if (!keys.length && !runtime.sshPassword) {
    console.warn('[sshd] 已设置 SSH_PORT，配置 SSH_PWD 或授权公钥后才会监听');
    return null;
  }
  const key = await getOrCreate(join(runtime.dataDir, 'ssh-host.key'), () => (
    ssh2.utils.generateKeyPairSync('ed25519').private
  ));
  const clients = new Set();
  const server = new ssh2.Server({ hostKeys: [key] }, (client) => {
    clients.add(client);
    client.on('error', () => client.end());
    client.once('close', () => clients.delete(client));
    client.on('authentication', (context) => {
      const methods = [...(runtime.sshPassword ? ['password'] : []), ...(keys.length ? ['publickey'] : [])];
      if (context.username !== runtime.sshUser) return context.reject(methods);
      if (context.method === 'password' && runtime.sshPassword &&
          matchesSecret(runtime.sshPassword, context.password)) return context.accept();
      if (context.method === 'publickey' && keys.some((allowed) => (
        matchesSecret(allowed.getPublicSSH(), context.key.data) &&
        (!context.signature || allowed.verify(context.blob, context.signature, context.hashAlgo) === true)
      ))) return context.accept();
      return context.reject(methods);
    });
    client.on('ready', () => {
      client.on('session', (accept) => handleSession(accept(), runtime));
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(runtime.sshPort, '0.0.0.0', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  console.log(`[sshd] Node SSH 监听 ${runtime.sshPort}`);
  return () => new Promise((resolve) => {
    for (const client of clients) client.end();
    server.close(resolve);
  });
}
