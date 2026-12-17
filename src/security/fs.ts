import { constants as fsConstants, promises as fsp } from 'node:fs';
import os from 'node:os';
import { basename, dirname, join, parse as parsePath, relative, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';

export type SecurityFsErrorCode =
  | 'SYMLINK_REJECTED'
  | 'NON_REGULAR_FILE'
  | 'UID_MISMATCH'
  | 'HARDLINK_REJECTED'
  | 'LOCK_TIMEOUT'
  | 'SIZE_EXCEEDED'
  | 'INVALID_PATH';

export class SecurityFsError extends Error {
  readonly code: SecurityFsErrorCode;

  constructor(code: SecurityFsErrorCode, message: string) {
    super(message);
    this.name = 'SecurityFsError';
    this.code = code;
  }
}

export interface SafeReadOptions {
  maxBytes: number;
  requireMode0600?: boolean;
  rejectHardlinks?: boolean;
}

export interface FileLockHandle {
  readonly lockPath: string;
  release(): Promise<void>;
}

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;
const O_DIRECTORY = (fsConstants as Record<string, number>).O_DIRECTORY ?? 0;

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

function isSymlinkErrno(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ELOOP' || code === 'EMLINK';
}

function assertCleanPath(p: string): void {
  if (!p || typeof p !== 'string' || p.includes('\0')) {
    throw new SecurityFsError('INVALID_PATH', 'Filesystem path is invalid');
  }
}

function getTrustedRootBoundary(absPath: string): string {
  const candidates = [resolve(os.tmpdir()), resolve(os.homedir())];
  if (process.platform === 'darwin') {
    candidates.push('/tmp', '/var');
  }
  candidates.sort((a, b) => b.length - a.length);
  for (const root of candidates) {
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
    if (absPath === root || absPath.startsWith(prefix)) {
      return root;
    }
  }
  return parsePath(absPath).root;
}

async function assertNoAncestorSymlinks(absTargetPath: string): Promise<void> {
  const abs = resolve(absTargetPath);
  const boundary = getTrustedRootBoundary(abs);
  const rel = relative(boundary, abs);
  if (!rel || rel === '.') return;

  const segments = rel.split(sep).filter(Boolean);
  let cursor = boundary;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    try {
      const lst = await fsp.lstat(cursor);
      if (lst.isSymbolicLink()) {
        throw new SecurityFsError('SYMLINK_REJECTED', `Refusing symlink in path: ${cursor}`);
      }
    } catch (err: unknown) {
      if (err instanceof SecurityFsError) throw err;
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        break;
      }
      throw err;
    }
  }
}

export async function ensureSecureDir(dirPath: string): Promise<void> {
  assertCleanPath(dirPath);
  const abs = resolve(dirPath);

  await assertNoAncestorSymlinks(abs);
  await fsp.mkdir(abs, { recursive: true, mode: 0o700 });
  await assertNoAncestorSymlinks(abs);

  let dirHandle: fsp.FileHandle | undefined;
  try {
    dirHandle = await fsp.open(abs, fsConstants.O_RDONLY | O_NOFOLLOW | O_DIRECTORY | O_NONBLOCK);
  } catch (err: unknown) {
    if (isSymlinkErrno(err)) {
      throw new SecurityFsError('SYMLINK_REJECTED', `Refusing symlink directory: ${abs}`);
    }
    if ((err as NodeJS.ErrnoException)?.code === 'ENOTDIR') {
      throw new SecurityFsError('NON_REGULAR_FILE', `Expected directory at: ${abs}`);
    }
    const lst = await fsp.lstat(abs);
    if (lst.isSymbolicLink()) {
      throw new SecurityFsError('SYMLINK_REJECTED', `Refusing symlink directory: ${abs}`);
    }
    if (!lst.isDirectory()) {
      throw new SecurityFsError('NON_REGULAR_FILE', `Expected directory at: ${abs}`);
    }
    const uid = currentUid();
    if (uid !== null && lst.uid !== uid) {
      throw new SecurityFsError('UID_MISMATCH', `Directory UID mismatch at: ${abs}`);
    }
    if ((lst.mode & 0o077) !== 0) {
      await fsp.chmod(abs, 0o700);
    }
    return;
  }

  try {
    const st = await dirHandle.stat();
    if (!st.isDirectory()) {
      throw new SecurityFsError('NON_REGULAR_FILE', `Expected directory at: ${abs}`);
    }
    const uid = currentUid();
    if (uid !== null && st.uid !== uid) {
      throw new SecurityFsError('UID_MISMATCH', `Directory UID mismatch at: ${abs}`);
    }
    if ((st.mode & 0o077) !== 0) {
      await dirHandle.chmod(0o700);
    }
  } finally {
    await dirHandle.close().catch(() => {});
  }
}

export async function readSecureFile(
  filePath: string,
  opts: SafeReadOptions,
): Promise<Buffer> {
  assertCleanPath(filePath);
  const abs = resolve(filePath);
  await assertNoAncestorSymlinks(abs);
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(abs, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err: unknown) {
    if (isSymlinkErrno(err)) {
      throw new SecurityFsError('SYMLINK_REJECTED', `Refusing symlink file: ${abs}`);
    }
    if ((err as NodeJS.ErrnoException)?.code === 'ENXIO') {
      throw new SecurityFsError('NON_REGULAR_FILE', `Refusing FIFO/special file: ${abs}`);
    }
    throw err;
  }

  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new SecurityFsError('NON_REGULAR_FILE', `Refusing non-regular file: ${abs}`);
    }
    const uid = currentUid();
    if (uid !== null && st.uid !== uid) {
      throw new SecurityFsError('UID_MISMATCH', `File UID mismatch: ${abs}`);
    }
    if (opts.rejectHardlinks !== false && st.nlink > 1) {
      throw new SecurityFsError('HARDLINK_REJECTED', `Refusing hardlinked file: ${abs}`);
    }
    if (st.size > opts.maxBytes) {
      throw new SecurityFsError(
        'SIZE_EXCEEDED',
        `File exceeds maximum allowed size (${opts.maxBytes} bytes): ${abs}`,
      );
    }
    if (opts.requireMode0600 && (st.mode & 0o077) !== 0) {
      await handle.chmod(0o600);
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const { bytesRead } = await handle.read(buf, offset, st.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === st.size ? buf : buf.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export async function readSecureFileIfExists(
  filePath: string,
  opts: SafeReadOptions,
): Promise<Buffer | null> {
  try {
    return await readSecureFile(filePath, opts);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function fsyncDirBestEffort(dirPath: string): Promise<void> {
  let dirHandle: fsp.FileHandle | undefined;
  try {
    dirHandle = await fsp.open(dirPath, fsConstants.O_RDONLY | O_NOFOLLOW);
    await dirHandle.sync();
  } catch {
    // Best-effort fsync
  } finally {
    if (dirHandle) {
      await dirHandle.close().catch(() => {});
    }
  }
}

async function assertTargetRegularIfExists(abs: string): Promise<void> {
  try {
    const existing = await fsp.lstat(abs);
    if (existing.isSymbolicLink()) {
      throw new SecurityFsError('SYMLINK_REJECTED', `Refusing to overwrite symlink: ${abs}`);
    }
    if (!existing.isFile()) {
      throw new SecurityFsError('NON_REGULAR_FILE', `Refusing to overwrite non-regular file: ${abs}`);
    }
    const uid = currentUid();
    if (uid !== null && existing.uid !== uid) {
      throw new SecurityFsError(
        'UID_MISMATCH',
        `Refusing to overwrite file owned by another UID: ${abs}`,
      );
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
}

/**
 * Atomically writes a file with mode 0600 inside a 0700 parent directory using
 * O_CREAT | O_EXCL | O_NOFOLLOW, refusing symlinks or non-regular targets.
 */
export async function writeSecureFileAtomic(
  filePath: string,
  content: Buffer | string,
): Promise<void> {
  assertCleanPath(filePath);
  const abs = resolve(filePath);
  const dir = dirname(abs);
  const base = basename(abs);
  await ensureSecureDir(dir);
  await assertTargetRegularIfExists(abs);

  const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const tmpName = `.${base}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`;
  const tmpPath = join(dir, tmpName);

  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
      0o600,
    );
    await handle.chmod(0o600);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;

    await assertTargetRegularIfExists(abs);
    await fsp.rename(tmpPath, abs);
    await fsyncDirBestEffort(dir);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function removeSecureFileIfExists(filePath: string): Promise<void> {
  assertCleanPath(filePath);
  const abs = resolve(filePath);
  await assertNoAncestorSymlinks(dirname(abs));
  try {
    const existing = await fsp.lstat(abs);
    if (existing.isSymbolicLink()) {
      throw new SecurityFsError('SYMLINK_REJECTED', `Refusing to unlink symlink: ${abs}`);
    }
    if (!existing.isFile()) {
      throw new SecurityFsError('NON_REGULAR_FILE', `Refusing to unlink non-regular file: ${abs}`);
    }
    await fsp.unlink(abs);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

interface LockPayload {
  pid: number;
  startedAt: number;
  nonce: string;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

export async function acquireSecureLock(
  lockPath: string,
  opts?: { timeoutMs?: number; staleMs?: number; pollMs?: number },
): Promise<FileLockHandle> {
  assertCleanPath(lockPath);
  const abs = resolve(lockPath);
  await ensureSecureDir(dirname(abs));

  const timeoutMs = opts?.timeoutMs ?? 8_000;
  const staleMs = opts?.staleMs ?? 20_000;
  const pollMs = opts?.pollMs ?? 25;
  const nonce = randomBytes(16).toString('hex');
  const deadline = Date.now() + timeoutMs;

  while (true) {
    let handle: fsp.FileHandle | undefined;
    try {
      handle = await fsp.open(
        abs,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
        0o600,
      );
      await handle.chmod(0o600);
      const payload: LockPayload = { pid: process.pid, startedAt: Date.now(), nonce };
      await handle.writeFile(JSON.stringify(payload), 'utf8');
      await handle.sync();
      const heldStat = await handle.stat();
      await handle.close();
      handle = undefined;

      let released = false;
      return {
        lockPath: abs,
        async release() {
          if (released) return;
          released = true;
          try {
            const st = await fsp.lstat(abs);
            if (!st.isSymbolicLink() && st.isFile() && st.ino === heldStat.ino && st.dev === heldStat.dev) {
              const raw = await fsp.readFile(abs, 'utf8').catch(() => '');
              const parsed = JSON.parse(raw) as Partial<LockPayload>;
              if (parsed.nonce === nonce) {
                await fsp.unlink(abs).catch(() => {});
              }
            }
          } catch {
            // Already cleaned up
          }
        },
      };
    } catch (err: unknown) {
      if (handle) await handle.close().catch(() => {});
      if (isSymlinkErrno(err)) {
        throw new SecurityFsError('SYMLINK_REJECTED', `Refusing symlink lockfile: ${abs}`);
      }
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw err;
      }

      // Check whether existing lock is stale or owned by dead PID
      try {
        const st = await fsp.lstat(abs);
        if (st.isSymbolicLink()) {
          throw new SecurityFsError('SYMLINK_REJECTED', `Refusing symlink lockfile: ${abs}`);
        }
        let stale = Date.now() - st.mtimeMs > staleMs;
        if (!stale && st.isFile() && st.size <= 4096) {
          const raw = await fsp.readFile(abs, 'utf8').catch(() => '');
          try {
            const parsed = JSON.parse(raw) as Partial<LockPayload>;
            if (typeof parsed.pid === 'number' && !isPidAlive(parsed.pid)) {
              stale = true;
            }
          } catch {
            stale = Date.now() - st.mtimeMs > staleMs;
          }
        }
        if (stale) {
          await fsp.unlink(abs).catch(() => {});
          continue;
        }
      } catch (statErr: unknown) {
        if (statErr instanceof SecurityFsError) throw statErr;
        if ((statErr as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      }

      if (Date.now() >= deadline) {
        throw new SecurityFsError('LOCK_TIMEOUT', `Timed out acquiring lock: ${abs}`);
      }
      await new Promise(r => setTimeout(r, pollMs));
    }
  }
}
