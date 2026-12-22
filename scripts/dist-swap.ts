import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * Secure dist swap + build stamp.
 *
 * Security model (Phase 3 review P1): the stamp must never be written through a
 * path that still lives inside the existing dist/ tree after the swap. A
 * pre-planted nested symlink, dangling symlink or hardlink under a preserved
 * `botmux-build/` directory could otherwise redirect the stamp write outside the
 * repo (or overwrite a sibling via a hardlink inode). The fix:
 *   1. a fresh `botmux-build/stamp` regular file is created inside the PRIVATE
 *      staging tree (mkdtemp 0700) before the swap;
 *   2. every old top-level dist entry (including `botmux-build`) is renamed to
 *      a private backup — rename moves symlinks/hardlinks as directory entries
 *      without following them;
 *   3. staging entries are renamed in, with `botmux-build` ordered LAST so the
 *      new stamp is the final commit point;
 *   4. there is NO write through `dist/botmux-build/stamp` after the swap.
 *
 * `fs` is injectable so the rollback path can be exercised deterministically.
 */
export const STAMP_DIRNAME = 'botmux-build';
export const STAMP_FILENAME = 'stamp';

export interface SwapFs {
  lstat: typeof lstatSync;
  exists: typeof existsSync;
  mkdir: typeof mkdirSync;
  mkdtemp: typeof mkdtempSync;
  readdir: typeof readdirSync;
  rename: typeof renameSync;
  rm: typeof rmSync;
  writeFile: typeof writeFileSync;
}

export const defaultSwapFs: SwapFs = {
  lstat: lstatSync,
  exists: existsSync,
  mkdir: mkdirSync,
  mkdtemp: mkdtempSync,
  readdir: readdirSync,
  rename: renameSync,
  rm: rmSync,
  writeFile: writeFileSync,
};

/** Recursively reject symlinks (lstat also catches dangling symlinks). */
export function assertNoSymlinks(dir: string, fs: SwapFs = defaultSwapFs): void {
  let entries: string[];
  try {
    entries = fs.readdir(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = join(dir, name);
    const st = fs.lstat(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink in build tree: ${full}`);
    }
    if (st.isDirectory()) assertNoSymlinks(full, fs);
  }
}

/** Create the fresh commit stamp inside the private staging tree. */
export function writeStagingStamp(
  stagingDir: string,
  now: number = Date.now(),
  fs: SwapFs = defaultSwapFs,
): string {
  const stampDir = join(stagingDir, STAMP_DIRNAME);
  fs.mkdir(stampDir, { recursive: true, mode: 0o700 });
  const stampPath = join(stampDir, STAMP_FILENAME);
  // 'wx' fails if a stamp already exists (a fresh staging tree never has one).
  fs.writeFile(stampPath, `${now}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return stampPath;
}

/**
 * Swap a fully-built staging tree into dist. Moves old entries to a private
 * backup and rolls back on failure. Never writes through dist after the rename.
 */
export function swapDistAtomically(
  stagingDir: string,
  distDir: string,
  repoRoot: string,
  fs: SwapFs = defaultSwapFs,
): void {
  if (fs.exists(distDir)) {
    const distStat = fs.lstat(distDir);
    if (distStat.isSymbolicLink()) {
      throw new Error(`Refusing to swap through a symbolic-link dist root: ${distDir}`);
    }
  } else {
    fs.mkdir(distDir, { recursive: true, mode: 0o755 });
  }

  // Private, unique backup on the same filesystem so renames are atomic.
  const backupDir = fs.mkdtemp(join(repoRoot, '.dist-previous-'));
  const movedOut: string[] = [];
  const movedIn: string[] = [];

  try {
    for (const name of fs.readdir(distDir)) {
      fs.rename(join(distDir, name), join(backupDir, name));
      movedOut.push(name);
    }

    const stagingNames = fs.readdir(stagingDir);
    // Stamp directory goes last so the new stamp is the final commit point.
    const ordered = [
      ...stagingNames.filter(name => name !== STAMP_DIRNAME),
      ...stagingNames.filter(name => name === STAMP_DIRNAME),
    ];

    for (const name of ordered) {
      fs.rename(join(stagingDir, name), join(distDir, name));
      movedIn.push(name);
    }

    fs.rm(backupDir, { recursive: true, force: true });
  } catch (err) {
    // Best-effort rollback: remove newly moved-in entries, then restore the
    // original tree from backup. rm does not follow a top-level symlink.
    for (const name of movedIn) {
      fs.rm(join(distDir, name), { recursive: true, force: true });
    }
    for (const name of movedOut) {
      const backupEntry = join(backupDir, name);
      if (fs.exists(backupEntry)) {
        try {
          fs.rename(backupEntry, join(distDir, name));
        } catch {
          // Preserve the backup for manual recovery if rollback rename fails.
        }
      }
    }
    try {
      fs.rm(backupDir, { recursive: true, force: true });
    } catch {
      // leave backup for recovery
    }
    throw err;
  }
}
