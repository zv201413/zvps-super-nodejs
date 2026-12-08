import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const asset = 'https://github.com/zv201413/komari-agent_new/releases/download/v1.4.9/komari-agent-linux-amd64';
const digest = '1e0b6ec03b94fd8090d0c7315265da9d97b440373011d14b6e20efd9ab970efc';
const bin = fileURLToPath(new URL('../bin/', import.meta.url));

const response = await fetch(asset, { signal: AbortSignal.timeout(120_000) });
if (!response.ok) throw new Error(`Komari 下载失败，HTTP ${response.status}`);

const executable = Buffer.from(await response.arrayBuffer());
if (createHash('sha256').update(executable).digest('hex') !== digest) {
  throw new Error('Komari 二进制的 SHA-256 校验失败');
}

await mkdir(bin, { recursive: true });
const work = await mkdtemp(join(bin, '.komari-'));
try {
  const staging = join(work, 'komari-agent');
  await writeFile(staging, executable);
  await chmod(staging, 0o755);
  await rename(staging, join(bin, 'komari-agent'));
} finally {
  await rm(work, { recursive: true, force: true });
}

console.log('Komari v1.4.9 (linux/amd64) 已写入 bin/komari-agent');
