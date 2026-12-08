import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { keepaliveSettings, readSettings } from '../src/config.js';
import { startNative } from '../src/native.js';

test('preserves terminal credential precedence and honors the platform port', () => {
  assert.equal(readSettings({}).primary.auth, null);
  assert.equal(readSettings({ TTYD_P1: '7681::' }).primary.auth, null);
  assert.equal(readSettings({ TTYD_P2: '7682', SSH_USER: 'owner', SSH_PWD: 'shared' }).secondary.auth, 'owner:shared');
  assert.equal(readSettings({ TTYD: 'legacy:password:rest', TTYD_PORT: '8080' }).primary.port, 8080);
  assert.equal(readSettings({ TTYD: 'legacy:password', TTYD_P1: '8081' }).primary.auth, null);
  const settings = readSettings({ TTYD_P1: '7681:owner:two:parts', TTYD_P2: '8080', PORT: '8080' });
  assert.deepEqual(settings.primary, { port: 8080, auth: 'owner:two:parts' });
  assert.equal(settings.secondary.port, 8080);
  assert.throws(() => readSettings({ TTYD_P1: '8080', TTYD_P2: '8080' }), /同一端口/);
});

test('rejects invalid credentials without printing their contents', () => {
  const password = 'private-example';
  for (const value of [
    `0:admin:${password}`, `65536:admin:${password}`, `7681::${password}`, '7681:admin',
    `7681:admin:${password}\n`, `7681:admin:${'测'.repeat(187)}`,
  ]) {
    assert.throws(() => readSettings({ TTYD_P1: value }), (error) => !error.message.includes(password));
  }
  assert.throws(() => readSettings({ SSH_PWD: 'pwd123' }));
});

test('supports KPAL defaults, URL ports and IPv6', () => {
  const cases = [
    ['https://example.test:8443/a', 300, 60, 'https://example.test:8443/a'],
    ['20:https://example.test', 20, 60, 'https://example.test/'],
    [':0:http://[::1]:3000/a', 300, 0, 'http://[::1]:3000/a'],
    ['7::https://example.test/', 7, 60, 'https://example.test/'],
  ];
  for (const [value, expectedRange, expectedOffset, href] of cases) {
    const { range, offset, url } = keepaliveSettings(value);
    assert.deepEqual([range, offset, url.href], [expectedRange, expectedOffset, href]);
  }
});

test('keeps P2P identities and prepares native args without shell interpolation', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'zvps-config-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const password = ' example "quoted" # value ';
  const env = {
    PATH: process.env.PATH,
    HYP2P: `${password}:obfuscation:hy`,
    HYSTERIA_BIN: '/bin/true',
    SBP2P: `${password}:obfuscation`,
    SBP2P_RV: 'https://realm.example.test/api',
    SING_BOX_BIN: '/bin/true',
    ET: '11010:test:secret value:2',
    ET_PEERS: 'udp://relay.example.test:11010, wss://relay.example.test:443',
    ET_ANNOUNCE_IP: '0',
    ET_MODE: 'notun',
    EASYTIER_BIN: '/bin/true',
    ET_ARGS: '["--socks5-port","1080"]',
  };
  const runtime = { ...readSettings({ DATA_DIR: dataDir }), env };
  const processes = [];
  await startNative(runtime, { add(definition) { processes.push(definition); } });
  assert.deepEqual(processes.map(({ name }) => name).sort(), ['easytier', 'hy', 'sb']);

  const p2p = join(dataDir, 'p2p');
  const hy = parse(await readFile(join(p2p, 'config.yaml'), 'utf8'));
  const sb = JSON.parse(await readFile(join(p2p, 'sb-config.json'), 'utf8')).inbounds[0];
  assert.equal(hy.auth.password, password);
  assert.equal(hy.tls.cert, sb.tls.certificate_path);
  assert.equal((await lstat(hy.tls.key)).mode & 0o777, 0o600);
  assert.equal(sb.realm.server_url, env.SBP2P_RV);
  assert.ok(sb.realm.realm_id);
  const args = processes.find(({ name }) => name === 'easytier').args;
  assert.ok(args.includes('secret value'));
  assert.ok(args.includes('10.126.126.2'));
  assert.ok(args.includes('--use-smoltcp'));
  assert.ok(args.includes('--socks5-port'));
  const before = await readFile(join(p2p, 'cert_sha256'), 'utf8');
  await startNative(runtime, { add() {} });
  assert.equal(await readFile(join(p2p, 'cert_sha256'), 'utf8'), before);
  assert.equal(parse(await readFile(join(p2p, 'config.yaml'), 'utf8')).listen, hy.listen);
});
