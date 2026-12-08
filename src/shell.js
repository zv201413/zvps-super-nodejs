import { createRequire } from 'node:module';
import { findExecutable } from './files.js';

const require = createRequire(import.meta.url);

export async function shellExecutable(env) {
  const shell = await findExecutable(env.ZVPS_SHELL || '/bin/bash', env.PATH);
  return shell || (!env.ZVPS_SHELL && await findExecutable('/bin/sh', env.PATH)) || null;
}

export function validSize(cols, rows) {
  return [cols, rows].every((value) => Number.isInteger(value) && value > 0 && value <= 1000);
}

export function spawnPty(shell, args, env, cwd, cols = 80, rows = 24, term = 'xterm-256color') {
  if (!shell) throw new Error('找不到可用的 shell');
  const pty = require('node-pty');
  return pty.spawn(shell, args, { cwd, env: { ...env, TERM: term }, cols, rows, name: term });
}
