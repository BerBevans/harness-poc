import fs from 'node:fs';
import path from 'node:path';

// Larger than any agent's file may be, so an oversized one is refused before it is read into memory.
export const MAX_FILE_BYTES = 256 * 1024;

/**
 * Reads a file the agent may have planted, refusing a symlink anywhere below the repo. The checks and
 * the open are separate steps, so this is safe only once nothing the agent started is still running.
 */
export function readUntrusted(repo, relative) {
  let current = repo;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('symlink');
  }
  // O_NONBLOCK: a FIFO planted at the path would otherwise hang the open until the job times out.
  const fd = fs.openSync(current, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('not a plain file');
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}
