import { createHash, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function portNumber(value, label, maximum = 65535) {
  if (!/^[0-9]+$/.test(value) || Number(value) < 1 || Number(value) > maximum) {
    throw new Error(`${label} 端口必须在 1–${maximum} 之间`);
  }
  return Number(value);
}

function credential(user, password) {
  if (!user || !password || user.includes(':') || /[\x00-\x1f\x7f]/.test(user + password)) {
    throw new Error('终端凭据必须完整，用户名不能含冒号，凭据不能含控制字符');
  }
  const value = `${user}:${password}`;
  if (Buffer.byteLength(value) > 186) {
    throw new Error('终端用户名与密码合计（含冒号）不能超过 186 字节');
  }
  return value;
}

function terminalSettings(env, name, user, password) {
  const value = env[name];
  if (name === 'TTYD_P2' && !value) return null;

  let port = name === 'TTYD_P1' ? env.TTYD_PORT || '7681' : '7682';
  let auth = null;
  if (value) {
    const parts = /^([^:]*)(?::([^:]*):(.*))?$/s.exec(value);
    if (!parts) throw new Error(`${name} 格式应为 端口:用户:密码`);
    port = parts[1] || port;
    if (parts[2] || parts[3]) auth = credential(parts[2], parts[3]);
  } else if (env.TTYD) {
    const sep = env.TTYD.indexOf(':');
    if (sep < 0) throw new Error('TTYD 格式应为 用户:密码');
    auth = credential(env.TTYD.slice(0, sep), env.TTYD.slice(sep + 1));
  }
  return {
    port: portNumber(port, name),
    auth: auth ?? (password ? credential(user, password) : null),
  };
}

export function matchesSecret(expected, actual) {
  const digest = (value) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(expected), digest(actual));
}

export function readSettings(env = process.env) {
  const system = env.ZVPS_SYSTEM === '1';
  const sshUser = env.SSH_USER || 'zv';
  const sshPassword = env.SSH_PWD || '';
  if (sshPassword === 'pwd123' || /[\x00-\x1f\x7f]/.test(sshPassword)) {
    throw new Error('SSH_PWD 使用了旧镜像公开密码或含控制字符');
  }
  if (system && !/^[a-z_][a-z0-9_-]{0,31}$/i.test(sshUser)) {
    throw new Error('SSH_USER 不是有效的 Linux 用户名');
  }

  const primary = terminalSettings(env, 'TTYD_P1', sshUser, sshPassword);
  const secondary = terminalSettings(env, 'TTYD_P2', sshUser, sshPassword);
  if (env.PORT) {
    primary.port = portNumber(env.PORT, 'PORT');
  } else if (secondary?.port === primary.port) {
    throw new Error('两个终端不能使用同一端口');
  }
  const sshPort = env.SSH_PORT ? portNumber(env.SSH_PORT, 'SSH_PORT') : system ? 22 : null;
  if (sshPort && (sshPort === primary.port || sshPort === secondary?.port)) {
    throw new Error('SSH_PORT 不能与 Web 终端端口相同');
  }

  const systemHome = sshUser === 'root' ? '/root' : join('/home', sshUser);
  const dataDir = resolve(env.DATA_DIR || (system ? systemHome : join(homedir(), '.zvps')));
  const controlSocket = resolve(env.ZVPS_CONTROL_SOCKET || (
    system ? '/run/zvps/control.sock' : join(dataDir, 'control.sock')
  ));
  return { system, systemHome, sshUser, sshPassword, sshPort, primary, secondary, dataDir, controlSocket };
}

export function keepaliveSettings(value) {
  const match = /^(?:([^:]*):(?:([^:]*):)?)?(https?:\/\/.+)$/i.exec(value);
  if (!match) throw new Error('KPAL 格式应为 [范围]:[偏移]:HTTP(S) URL');
  let url;
  try {
    url = new URL(match[3]);
  } catch {
    throw new Error('KPAL 的 HTTP(S) URL 无效');
  }
  const range = /^[0-9]+$/.test(match[1]) && Number(match[1]) > 0 ? Number(match[1]) : 300;
  const offset = /^[0-9]+$/.test(match[2]) ? Number(match[2]) : 60;
  if ((range + offset) * 1000 > 2 ** 31 - 1) throw new Error('KPAL 等待时间过长');
  return { range, offset, url };
}

export function customSupervisorConfig(runtime) {
  return runtime.system ? '/run/zvps/supervisord.conf' : join(runtime.dataDir, 'supervisord-nodejs.conf');
}
