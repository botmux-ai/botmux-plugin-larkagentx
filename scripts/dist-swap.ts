import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Secure dist swap + build stamp.
 *
 * The stamp is created INSIDE the private staging tree by {@link writeStagingStamp}
 * and is part of the staged directory, so there is never a write through a path
 * inside the existing dist tree after the swap.
 *
 * {@link swapDistAtomically} performs a WHOLE-DIRECTORY replacement at the parent
 * (repo root) entry level using two atomic renames:
 *   1. rename(distDir, backupDir)  — move the current dist aside
 *   2. rename(stagingDir, distDir) — put the fresh tree in place
 * On failure it attempts a single atomic rename(backupDir -> distDir) rollback.
 * This removes the readdir/per-entry move window that a dist-root late-swap could
 * exploit, and rename moves symlinks as links without following them.
 *
 * If the rollback rename also fails, the backup directory is NEVER deleted: it is
 * the only copy of the previous dist and is left on disk for manual recovery.
 */
export const STAMP_DIRNAME = 'botmux-build';
export const STAMP_FILENAME = 'stamp';

export interface SwapFs {
  lstat: typeof lstatSync;
  exists: typeof existsSync;
  mkdtemp: typeof mkdtempSync;
  rename: typeof renameSync;
  rm: typeof rmSync;
  unlink: typeof unlinkSync;
  writeFile: typeof writeFileSync;
}

export const defaultSwapFs: SwapFs = {
  lstat: lstatSync,
  exists: existsSync,
  mkdtemp: mkdtempSync,
  rename: renameSync,
  rm: rmSync,
  unlink: unlinkSync,
  writeFile: writeFileSync,
};

/** Recursively reject symlinks (lstat also catches dangling symlinks). */
export function assertNoSymlinks(dir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink in build tree: ${full}`);
    }
    if (st.isDirectory()) assertNoSymlinks(full);
  }
}

/** Create the fresh commit stamp inside the private staging tree. */
export function writeStagingStamp(
  stagingDir: string,
  now: number = Date.now(),
  fs: SwapFs = defaultSwapFs,
): string {
  const stampDir = join(stagingDir, STAMP_DIRNAME);
  mkdirSync(stampDir, { recursive: true, mode: 0o700 });
  const stampPath = join(stampDir, STAMP_FILENAME);
  // 'wx' fails if a stamp already exists (a fresh staging tree never has one).
  fs.writeFile(stampPath, `${now}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return stampPath;
}

/** Remove a backup path without ever following a top-level symlink. */
function removeBackupSafe(backupDir: string, fs: SwapFs): void {
  let st;
  try {
    st = fs.lstat(backupDir);
  } catch (err) {
    // Nothing to clean (e.g. a fresh checkout with no prior dist).
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    fs.unlink(backupDir);
  } else {
    fs.rm(backupDir, { recursive: true, force: true });
  }
}

/**
 * Replace distDir with the fully-built stagingDir. Throws if the swap fails; when
 * rollback also fails the previous dist is preserved at `backupDir` (attached to
 * the thrown error) and is never deleted.
 */
export function swapDistAtomically(
  stagingDir: string,
  distDir: string,
  fs: SwapFs = defaultSwapFs,
): void {
  const parentDir = dirname(distDir);
  // Unique private backup location. mkdtemp creates an empty directory; remove it
  // so the first rename targets a non-existent path.
  const backupDir = fs.mkdtemp(join(parentDir, '.dist-previous-'));
  fs.rm(backupDir, { recursive: true, force: true });

  let oldMoved = false;
  try {
    if (fs.exists(distDir)) {
      // Moves the dist directory entry itself (or a symlink to it) — never follows.
      fs.rename(distDir, backupDir);
      oldMoved = true;
    }
    fs.rename(stagingDir, distDir);
    // Success: discard the previous tree. A symlinked backup is unlinked, not
    // followed, so an attacker-supplied dist -> outside link cannot be deleted.
    removeBackupSafe(backupDir, fs);
  } catch (err) {
    if (oldMoved) {
      try {
        // Atomic whole-tree restore.
        fs.rename(backupDir, distDir);
      } catch (rollbackErr) {
        // Recovery failed: preserve the backup; deleting it would lose the only
        // copy of the previous dist. Surface the path for manual recovery.
        const error = new Error(
          `dist swap failed and rollback also failed; previous dist preserved at ${backupDir}: ${
            (rollbackErr as Error)?.message ?? String(rollbackErr)
          } (original: ${(err as Error)?.message ?? String(err)})`,
        ) as Error & { backupDir?: string };
        error.backupDir = backupDir;
        throw error;
      }
    }
    throw err;
  }
}
