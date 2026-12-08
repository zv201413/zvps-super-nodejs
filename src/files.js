import { constants } from 'node:fs';
import { access, chown, link, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';

export async function ownedDirectory(path, owner) {
  await mkdir(path, { recursive: true, mode: owner ? 0o750 : 0o700 });
  if (owner) await chown(path, owner.uid, owner.gid);
}

async function publish(file, content, owner, replace) {
  const staging = await mkdtemp(join(dirname(file), '.tmp-'));
  const temp = join(staging, 'file');
  try {
    await writeFile(temp, content, { mode: 0o600 });
    if (owner) await chown(temp, owner.uid, owner.gid);
    if (replace) await rename(temp, file);
    else await link(temp, file);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function writeConfig(file, content, owner) {
  return publish(file, content, owner, true);
}

export async function getOrCreate(file, produce, owner) {
  try {
    return await readFile(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const content = await produce();
  try {
    await publish(file, content, owner, false);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return readFile(file);
}

export async function findExecutable(name, path = process.env.PATH) {
  const candidates = name.includes('/')
    ? [resolve(name)]
    : (path || '').split(delimiter).filter(Boolean).map((dir) => join(dir, name));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  return null;
}
