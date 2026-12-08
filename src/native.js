import { execFile } from 'node:child_process';
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { readFile, readdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ssh2 from 'ssh2';
import { stringify } from 'yaml';
import { customSupervisorConfig, portNumber } from './config.js';
import { findExecutable, getOrCreate, ownedDirectory, writeConfig } from './files.js';

const execute = promisify(execFile);
const etaddr = fileURLToPath(new URL('../etaddr.py', import.meta.url));
const initSystem = fileURLToPath(new URL('../scripts/init-system.sh', import.meta.url));
const json = (value) => JSON.stringify(value, null, 2) + '\n';

export async function initializeSystem(runtime) {
  if (!runtime.system) return null;
  if (process.getuid?.() !== 0) throw new Error('ZVPS_SYSTEM=1 需要容器 root 权限');
  try {
    await execute('/bin/sh', [initSystem], { env: runtime.env });
  } catch (error) {
    throw new Error(`容器账户初始化失败 (${error.code ?? 'error'})`);
  }
  const [{ stdout: uid }, { stdout: gid }] = await Promise.all([
    execute('/usr/bin/id', ['-u', runtime.sshUser]),
    execute('/usr/bin/id', ['-g', runtime.sshUser]),
  ]);
  return { uid: Number(uid), gid: Number(gid) };
}

async function executable(runtime, name, variable) {
  const path = await findExecutable(runtime.env[variable] || name, runtime.env.PATH);
  if (!path) throw new Error(`找不到 ${name}，请加入 PATH 或设置 ${variable}`);
  return path;
}

function service(runtime, name, command, args, overrides = {}) {
  return { name, command, args, env: runtime.env, cwd: runtime.dataDir, ...overrides };
}

async function openSsh(runtime) {
  const path = join(runtime.dataDir, 'ssh-host.key');
  await getOrCreate(path, () => ssh2.utils.generateKeyPairSync('ed25519').private);
  return service(runtime, 'sshd', '/usr/sbin/sshd', [
    '-D', '-e', '-p', String(runtime.sshPort), '-h', path,
    '-o', 'PermitRootLogin=yes',
    '-o', `PasswordAuthentication=${runtime.sshPassword ? 'yes' : 'no'}`,
  ]);
}

function parseProxy(value, name, fallback) {
  const [password, obfuscation, alias, ...extra] = value.split(':');
  if (!password || extra.length || (alias && !/^[A-Za-z0-9_-]+$/.test(alias))) {
    throw new Error(`${name} 格式应为 密码:混淆密码:服务名`);
  }
  return { password, obfuscation, alias: alias || fallback };
}

async function createIdentity(runtime, dir) {
  const openssl = await executable(runtime, 'openssl', 'OPENSSL_BIN');
  const staging = await mkdtemp(join(dir, '.tls-'));
  const certificate = join(staging, 'cert');
  const key = join(staging, 'key');
  try {
    await execute(openssl, [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-keyout', key, '-out', certificate, '-days', '3650', '-nodes',
      '-subj', '/CN=cloudflare.com',
    ], { timeout: 10_000 });
    return Buffer.concat(await Promise.all([readFile(certificate), readFile(key)]));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function p2pIdentity(runtime) {
  const dir = join(runtime.dataDir, 'p2p');
  await ownedDirectory(dir, runtime.owner);
  const certificate = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  const readOptional = (file) => readFile(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const [oldCert, oldKey] = await Promise.all([readOptional(certificate), readOptional(key)]);
  if (oldCert || oldKey) {
    if (!oldCert || !oldKey) throw new Error('已有的 P2P 证书和私钥不完整');
    const parsed = new X509Certificate(oldCert);
    if (!parsed.checkPrivateKey(createPrivateKey(oldKey))) throw new Error('已有的 P2P 证书和私钥不匹配');
    return { dir, certificate, key, parsed };
  }
  // Publish the certificate and key together so concurrent starts use one identity.
  const path = join(dir, 'identity.pem');
  const pem = await getOrCreate(path, () => createIdentity(runtime, dir), runtime.owner);
  return { dir, certificate: path, key: path, parsed: new X509Certificate(pem) };
}

async function realmName(runtime, dir, file) {
  const realm = (await getOrCreate(join(dir, file), () => randomBytes(6).toString('hex') + '\n', runtime.owner))
    .toString().trim();
  if (!realm) throw new Error(`${file} 为空`);
  return realm;
}

async function hysteria(runtime) {
  const command = await executable(runtime, 'hysteria', 'HYSTERIA_BIN');
  const { password, obfuscation, alias } = parseProxy(runtime.env.HYP2P, 'HYP2P', 'hy2');
  const { dir, certificate, key, parsed } = await p2pIdentity(runtime);
  const listen = runtime.env.HYP2P_RV || `realm://public@realm.hy2.io/${await realmName(runtime, dir, 'realm_name')}`;
  const obfs = obfuscation ? { type: 'salamander', salamander: { password: obfuscation } } : undefined;
  const config = join(dir, 'config.yaml');
  await Promise.all([
    writeConfig(config, stringify({
      listen, tls: { cert: certificate, key, alpn: ['h3'] }, auth: { type: 'password', password }, obfs,
    }), runtime.owner),
    writeConfig(join(dir, 'client.example.yaml'), stringify({
      server: listen, auth: password, tls: { insecure: true, pinSHA256: parsed.fingerprint256, alpn: ['h3'] }, obfs,
      socks5: { listen: '127.0.0.1:1080' }, http: { listen: '127.0.0.1:8080' },
    }), runtime.owner),
    writeConfig(join(dir, 'cert_sha256'), parsed.fingerprint256 + '\n', runtime.owner),
  ]);
  return service(runtime, alias, command, ['server', '-c', config]);
}

async function singBox(runtime) {
  const command = await executable(runtime, 'sing-box', 'SING_BOX_BIN');
  const { password, obfuscation, alias } = parseProxy(runtime.env.SBP2P, 'SBP2P', 'sb');
  const { dir, certificate, key, parsed } = await p2pIdentity(runtime);
  const url = new URL(runtime.env.SBP2P_RV || 'https://realm.hy2.io');
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('SBP2P_RV 应为 HTTP(S) URL');
  const realm = {
    server_url: url.href,
    token: runtime.env.SBP2P_TOKEN || 'public',
    realm_id: runtime.env.SBP2P_REALM_ID || await realmName(runtime, dir, 'sb_realm_name'),
    stun_servers: ['turn.cloudflare.com:3478'],
  };
  const obfs = obfuscation ? { type: 'salamander', password: obfuscation } : undefined;
  const config = join(dir, 'sb-config.json');
  await Promise.all([
    writeConfig(config, json({
      log: { level: 'error', timestamp: true },
      inbounds: [{
        type: 'hysteria2', tag: 'sb-hy2-in', listen: '0.0.0.0',
        listen_port: portNumber(runtime.env.SBP2P_PORT || '8343', 'SBP2P_PORT'),
        users: [{ password }], obfs, realm,
        tls: { enabled: true, certificate_path: certificate, key_path: key, alpn: ['h3'] },
      }],
      outbounds: [{ type: 'direct', tag: 'direct' }],
    }), runtime.owner),
    writeConfig(join(dir, 'sb-client.json'), json({
      log: { level: 'info', timestamp: true },
      inbounds: [
        { type: 'socks', tag: 'socks-in', listen: '127.0.0.1', listen_port: 1080 },
        { type: 'http', tag: 'http-in', listen: '127.0.0.1', listen_port: 8080 },
      ],
      outbounds: [{
        type: 'hysteria2', tag: 'p2p-out', password, obfs, realm,
        tls: { enabled: true, server_name: 'cloudflare.com', insecure: true, alpn: ['h3'] },
      }],
    }), runtime.owner),
    writeConfig(join(dir, 'sb_cert_sha256'), parsed.fingerprint256 + '\n', runtime.owner),
  ]);
  return service(runtime, alias, command, ['run', '-c', config]);
}

async function canUseTun() {
  try {
    const status = await readFile('/proc/self/status', 'utf8');
    const cap = /^CapEff:\s+([0-9a-f]+)$/mi.exec(status)?.[1];
    if (!cap || !(BigInt(`0x${cap}`) & (1n << 12n))) return false;
    return (await stat('/dev/net/tun')).isCharacterDevice();
  } catch {
    return false;
  }
}

async function easyTierAddress(runtime, port) {
  if (runtime.env.ET_ANNOUNCE_IP === '0') return [];
  const python = await findExecutable('python3', runtime.env.PATH);
  if (!python) return [];
  try {
    const { stdout } = await execute(python, [etaddr, String(port)], { timeout: 10_000, env: runtime.env });
    const values = stdout.trim().split(/\s+/);
    return isIPv4(values[0]) ? values : [];
  } catch {
    return [];
  }
}

async function easyTier(runtime) {
  const env = runtime.env;
  const command = await executable(runtime, 'easytier-core', 'EASYTIER_BIN');
  const [value, network, secret, virtualIp, ...extra] = env.ET.split(':');
  const port = portNumber(value || '11010', 'ET', 65533);
  if (!network || !secret || extra.length) throw new Error('ET 格式应为 端口:网络名:密钥:虚拟 IP');
  const mode = env.ET_MODE || 'auto';
  if (!['auto', 'tun', 'notun'].includes(mode)) throw new Error('ET_MODE 应为 auto、tun 或 notun');
  const tun = mode === 'tun' || (mode === 'auto' && await canUseTun());
  const args = [
    '--network-name', network, '--network-secret', secret,
    '-l', `udp://0.0.0.0:${port}`, '-l', `tcp://0.0.0.0:${port}`,
    '-l', `ws://0.0.0.0:${port + 1}`, '-l', `wss://0.0.0.0:${port + 2}`,
    '--rpc-portal', '127.0.0.1:15888', '--console-log-level', 'info',
  ];
  if (!tun) args.push('--no-tun', '--use-smoltcp');
  const ip = /^[0-9]{1,3}$/.test(virtualIp) && Number(virtualIp) >= 1 && Number(virtualIp) <= 254
    ? `${(env.ET_SUBNET || '10.126.126').replace(/\.+$/, '')}.${virtualIp}` : virtualIp;
  if (ip) args.push('-i', ip);
  else args.push('--dhcp');
  for (const peer of (env.ET_PEERS || '').split(/[,\s]+/).filter(Boolean)) args.push('-p', peer);

  const [publicIp, mappedPort, kind] = await easyTierAddress(runtime, port);
  const name = (env.ET_HOSTNAME || hostname()).replace(/[^A-Za-z0-9-]/g, '-');
  if (publicIp) args.push('--hostname', `ip-${publicIp.replaceAll('.', '-')}-${name}`.slice(0, 32).replace(/-+$/, ''));
  else if (env.ET_HOSTNAME) args.push('--hostname', name);
  if (env.ET_MAPPED === 'auto' && publicIp) {
    args.push('--mapped-listeners', `udp://${publicIp}:${kind === 'cone' ? mappedPort : port}`);
  } else if (env.ET_MAPPED && !['0', 'auto'].includes(env.ET_MAPPED)) {
    args.push('--mapped-listeners', `udp://${env.ET_MAPPED}`);
  }
  if (env.ET_ARGS) {
    const extraArgs = env.ET_ARGS.startsWith('[') ? JSON.parse(env.ET_ARGS) : env.ET_ARGS.trim().split(/\s+/).filter(Boolean);
    if (!Array.isArray(extraArgs) || !extraArgs.every((arg) => typeof arg === 'string')) {
      throw new Error('ET_ARGS 应为参数列表或 JSON 字符串数组');
    }
    args.push(...extraArgs);
  }
  console.log(`[easytier] ${tun ? 'TUN' : 'notun'}，UDP/TCP ${port}，WS ${port + 1}，WSS ${port + 2}`);
  return service(runtime, 'easytier', command, args);
}

async function vnstat(runtime) {
  const command = await findExecutable('vnstatd', runtime.env.PATH);
  if (!command) return null;
  const database = join(runtime.dataDir, 'vnstat_data');
  await ownedDirectory(database, runtime.owner);
  const config = join(runtime.dataDir, 'vnstat.conf');
  const iface = runtime.env.GB_IFACE || 'eth0';
  if (/["\r\n]/.test(database + iface)) throw new Error('vnStat 目录或网卡名含无效字符');
  await writeConfig(config, `DatabaseDir "${database}"\nInterface "${iface}"\n`, runtime.owner);
  return service(runtime, 'vnstat', command, ['-n', '--config', config]);
}

async function customSupervisor(runtime) {
  const dir = join(runtime.dataDir, 'supervisor');
  await ownedDirectory(dir, runtime.owner);
  const files = await readdir(dir);
  if (!runtime.system && !files.some((file) => file.endsWith('.conf'))) return null;
  const command = await executable(runtime, 'supervisord', 'SUPERVISORD_BIN');
  if (/[\s%]/.test(dir)) throw new Error('Supervisor 的数据路径不能含空白或 %');
  const config = customSupervisorConfig(runtime);
  const socket = runtime.system ? '/run/zvps/supervisor.sock' : join(runtime.dataDir, 'supervisor.sock');
  const includes = [
    ...(runtime.system ? ['/etc/supervisor/conf.d/*.conf'] : []),
    join(dir, '*.conf'),
  ];
  await writeConfig(config, `[unix_http_server]
file=${socket}
chmod=0600
${runtime.owner ? `chown=${runtime.owner.uid}:${runtime.owner.gid}` : ''}

[supervisord]
logfile=/dev/null
logfile_maxbytes=0
pidfile=${config}.pid
childlogdir=${runtime.dataDir}

[rpcinterface:supervisor]
supervisor.rpcinterface_factory=supervisor.rpcinterface:make_main_rpcinterface

[supervisorctl]
serverurl=unix://${socket}

[include]
files=${includes.join(' ')}
`, runtime.owner);
  return service(runtime, 'supervisord', command, ['-n', '-c', config]);
}

export async function startNative(runtime, processes) {
  const env = runtime.env;
  if (env.PUNCH) console.warn('[easytier] Node 入口使用 EasyTier 自带的 UDP 打洞和中继');
  const jobs = [
    ['sshd', runtime.system, () => openSsh(runtime)],
    ['cloudflared', env.CF_TOKEN, async () => service(
      runtime, 'cloudflared', await executable(runtime, 'cloudflared', 'CLOUDFLARED_BIN'),
      ['tunnel', '--no-autoupdate', 'run'], { env: { ...env, TUNNEL_TOKEN: env.CF_TOKEN } },
    )],
    ['hy2', env.HYP2P, () => hysteria(runtime)],
    ['sb', env.SBP2P, () => singBox(runtime)],
    ['easytier', env.ET, () => easyTier(runtime)],
    ['vnstat', env.GB, () => vnstat(runtime)],
    ['supervisord', true, () => customSupervisor(runtime)],
    ['komari-init', env.komari || env.KOMARI, () => service(
      runtime, 'komari-init', '/bin/sh', ['-c', env.komari || env.KOMARI], { restart: false },
    )],
  ];
  await Promise.all(jobs.filter(([, enabled]) => enabled).map(async ([name, , prepare]) => {
    try {
      const definition = await prepare();
      if (definition) processes.add(definition);
    } catch (error) {
      // Network and config errors may carry credentials in their input.
      const message = error.input || error.cmd || error instanceof SyntaxError
        ? '初始化配置失败，请检查环境变量或程序依赖'
        : error.code ? `初始化失败 (${error.code})` : error.message;
      console.warn(`[${name}] ${message}`);
    }
  }));
}
