// files.js - the filesystem rules that keep a run from destroying data: replace files
// atomically (temp + rename, never truncate in place), follow symlinks rather than replace
// them, write devices and pipes directly, and let only one run at a time touch a site or an
// output file.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A lock from another host cannot be checked for liveness (a shared volume, or a container
// that was killed and replaced), so it only expires with age.
const FOREIGN_LOCK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// A lock file that cannot be parsed is normally one being written right now.
const UNREADABLE_LOCK_MAX_AGE_MS = 60 * 1000;
const STANDARD_STREAMS = { '/dev/stdin': 0, '/dev/stdout': 1, '/dev/stderr': 2 };

const unique = () => `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

// The path a rename must target so that a symlink survives and what it points at changes.
function resolveTarget(filePath) {
  let current = filePath;
  for (let hops = 0; hops < 40; hops++) {
    let link;
    try {
      link = fs.readlinkSync(current);
    } catch (err) {
      if (err.code === 'EINVAL' || err.code === 'ENOENT') return current; // not a link
      throw err;
    }
    current = path.resolve(path.dirname(current), link);
  }
  throw new Error(`too many symbolic links at ${filePath}`);
}

// The descriptor behind /dev/stdout and friends, else null.
function streamDescriptor(filePath) {
  if (filePath in STANDARD_STREAMS) return STANDARD_STREAMS[filePath];
  const match = /^\/dev\/fd\/(\d+)$/.exec(filePath);
  return match ? Number(match[1]) : null;
}

// True for something that must be written into, never renamed over: a device, pipe or
// socket, including the /dev/stdout family even when it is redirected to a regular file.
function isDirectTarget(filePath) {
  if (streamDescriptor(filePath) !== null) return true;
  try {
    const stat = fs.statSync(filePath);
    return !stat.isFile() && !stat.isDirectory();
  } catch {
    return false;
  }
}

function writeDirect(filePath, data) {
  const fd = streamDescriptor(filePath);
  // Opening /dev/stdout again would truncate a redirected file, and fails on a socket.
  if (fd === null) return fs.writeFileSync(filePath, data);
  const buffer = Buffer.from(data);
  let offset = 0;
  while (offset < buffer.length) {
    try {
      offset += fs.writeSync(fd, buffer, offset);
    } catch (err) {
      if (err.code !== 'EAGAIN') throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); // pipe is full
    }
  }
  return undefined;
}

function syncFile(filePath) {
  const fd = fs.openSync(filePath, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Replaces `filePath` with `data` so that a reader, or a crash, sees the old contents or the
// new ones and nothing in between.
function writeAtomic(filePath, data) {
  const target = resolveTarget(filePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${unique()}.tmp`;
  try {
    fs.writeFileSync(temp, data);
    if (fs.existsSync(target)) fs.chmodSync(temp, fs.statSync(target).mode);
    syncFile(temp);
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// Appends whole lines to a line-per-record file, atomically.
function appendLinesAtomic(filePath, lines) {
  let existing = '';
  try {
    existing = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  // A line cut short by a killed writer must not swallow the first new one.
  if (existing && !existing.endsWith('\n')) existing += '\n';
  writeAtomic(filePath, existing + lines.map((line) => `${line}\n`).join(''));
}

// Moves a finished temporary file into place.
function moveFile(from, to) {
  const target = resolveTarget(to);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  syncFile(from);
  try {
    fs.renameSync(from, target);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    writeAtomic(target, fs.readFileSync(from));
    fs.rmSync(from);
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Removes `<prefix>….<pid>-<hex>.partial|tmp` files whose process is gone. A live process's
// temporary files are its own business.
function sweepDeadTemporaries(dir, prefix = '') {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const match = /\.(\d+)-[0-9a-f]+\.(partial|tmp)$/.exec(name);
    if (match && name.startsWith(prefix) && !isAlive(Number(match[1]))) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  }
}

const heldTokens = new Set();
const heldLocks = new Map();
process.on('exit', () => {
  for (const release of heldLocks.values()) release();
});

function readLock(lockPath) {
  try {
    const holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return holder && Number.isInteger(holder.pid) ? holder : null;
  } catch {
    return null;
  }
}

function isStale(holder, lockPath) {
  const olderThan = (ms) => {
    try {
      return Date.now() - fs.statSync(lockPath).mtimeMs > ms;
    } catch {
      return true; // released while we were looking
    }
  };
  if (!holder) return olderThan(UNREADABLE_LOCK_MAX_AGE_MS);
  if (holder.host !== os.hostname()) return olderThan(FOREIGN_LOCK_MAX_AGE_MS);
  // Our own pid without our token is an earlier process that had the same pid (containers).
  if (holder.pid === process.pid) return !heldTokens.has(holder.token);
  return !isAlive(holder.pid);
}

// Removes a stale lock. A second, short-lived lock makes sure two processes that both saw it
// as stale cannot each remove it - the later one would delete the earlier one's new lock.
function breakLock(lockPath, token) {
  const breaker = `${lockPath}.break`;
  try {
    fs.writeFileSync(breaker, String(process.pid), { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const owner = Number(fs.readFileSync(breaker, 'utf8'));
    if (owner && !isAlive(owner)) fs.rmSync(breaker, { force: true });
    return;
  }
  try {
    if (readLock(lockPath)?.token === token) fs.rmSync(lockPath, { force: true });
  } finally {
    fs.rmSync(breaker, { force: true });
  }
}

// Takes `lockPath` or throws naming who holds it. -> release()
function acquireLock(lockPath, what) {
  const token = unique();
  const body = JSON.stringify({ pid: process.pid, host: os.hostname(), token, startedAt: new Date().toISOString() });
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.writeFileSync(lockPath, body, { flag: 'wx' });
      heldTokens.add(token);
      const release = () => {
        if (!heldTokens.delete(token)) return;
        heldLocks.delete(token);
        if (readLock(lockPath)?.token === token) fs.rmSync(lockPath, { force: true });
      };
      heldLocks.set(token, release);
      return release;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const holder = readLock(lockPath);
    if (!isStale(holder, lockPath)) break;
    breakLock(lockPath, holder?.token);
  }

  const holder = readLock(lockPath);
  const who = holder ? `pid ${holder.pid} on ${holder.host}, since ${holder.startedAt}` : 'unknown holder';
  const advice = holder && holder.host !== os.hostname()
    ? `That is another machine or container (this one is ${os.hostname()}), so whether it is still running `
      + `cannot be checked from here and the lock only expires after ${FOREIGN_LOCK_MAX_AGE_MS / 3600000} hours. `
      + 'If that run is gone (a stopped container, a renamed machine), delete that file.'
    : 'If no run is active, delete that file.';
  throw new Error(`${what} is in use by another run (${who}; lock file ${lockPath}). ${advice}`);
}

module.exports = {
  resolveTarget,
  isDirectTarget,
  writeDirect,
  writeAtomic,
  appendLinesAtomic,
  moveFile,
  sweepDeadTemporaries,
  acquireLock,
  unique,
};
