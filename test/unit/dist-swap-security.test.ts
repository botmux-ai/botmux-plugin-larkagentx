import { afterEach, describe, it, expect } from 'bun:test';
import {
  existsSync,
  lstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultSwapFs,
  STAMP_DIRNAME,
  STAMP_FILENAME,
  swapDistAtomically,
  writeStagingStamp,
  type SwapFs,
} from '../../scripts/dist-swap.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'lark-stamp-swap-'));
  roots.push(root);
  return root;
}

function setup(root: string, distIsSymlink = false): { dist: string; staging: string; realDist?: string } {
  const staging = join(root, 'staging');
  mkdirSync(staging, { recursive: true });
  writeFileSync(join(staging, 'service.js'), 'NEW-SERVICE\n');
  writeStagingStamp(staging, 1_700_000_000_000);

  const dist = join(root, 'dist');
  if (distIsSymlink) {
    const realDist = join(root, 'real-dist');
    mkdirSync(realDist, { recursive: true });
    writeFileSync(join(realDist, 'service.js'), 'OLD-SERVICE\n');
    symlinkSync(realDist, dist);
    return { dist, staging, realDist };
  }
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'service.js'), 'OLD-SERVICE\n');
  return { dist, staging };
}

function stampPath(dist: string): string {
  return join(dist, STAMP_DIRNAME, STAMP_FILENAME);
}

/** Rename fs that fails every rename whose destination is `distDir`. */
function failingRenameToDist(dist: string): SwapFs {
  return {
    ...defaultSwapFs,
    rename: (src, dst) => {
      if (String(dst) === dist) throw new Error('injected rename-to-dist failure');
      return renameSync(src, dst);
    },
  };
}

describe('secure whole-directory dist swap (Phase 3 P1/P2 convergence)', () => {
  it('positive control: atomically replaces dist with a fresh tree + stamp', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    swapDistAtomically(staging, dist);
    expect(readFileSync(join(dist, 'service.js'), 'utf8')).toBe('NEW-SERVICE\n');
    const st = lstatSync(stampPath(dist));
    expect(st.isFile()).toBe(true);
    expect(st.isSymbolicLink()).toBe(false);
    expect(readFileSync(stampPath(dist), 'utf8')).toBe('1700000000000\n');
  });

  it('works on a clean checkout with no existing dist directory (CI first build)', () => {
    const root = makeRoot();
    const staging = join(root, 'staging');
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, 'service.js'), 'NEW-SERVICE\n');
    writeStagingStamp(staging, 1_700_000_000_000);
    const dist = join(root, 'dist'); // intentionally absent

    swapDistAtomically(staging, dist);

    expect(readFileSync(join(dist, 'service.js'), 'utf8')).toBe('NEW-SERVICE\n');
    expect(lstatSync(stampPath(dist)).isFile()).toBe(true);
  });

  it('moves a nested symlink stamp aside without following it', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    const victim = join(root, 'victim.txt');
    writeFileSync(victim, 'CANARY\n');
    mkdirSync(join(dist, STAMP_DIRNAME), { recursive: true });
    symlinkSync(victim, stampPath(dist));

    swapDistAtomically(staging, dist);

    expect(readFileSync(victim, 'utf8')).toBe('CANARY\n');
    expect(lstatSync(stampPath(dist)).isFile()).toBe(true);
  });

  it('does not create the target of a dangling stamp symlink', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    const missingTarget = join(root, 'does-not-exist-victim');
    mkdirSync(join(dist, STAMP_DIRNAME), { recursive: true });
    symlinkSync(missingTarget, stampPath(dist));

    swapDistAtomically(staging, dist);

    expect(existsSync(missingTarget)).toBe(false);
    expect(lstatSync(stampPath(dist)).isFile()).toBe(true);
  });

  it('severs a hardlink stamp so the linked victim is not rewritten', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    const victim = join(root, 'victim-hardlink.txt');
    writeFileSync(victim, 'CANARY-HARDLINK\n');
    mkdirSync(join(dist, STAMP_DIRNAME), { recursive: true });
    linkSync(victim, stampPath(dist));
    const victimIno = lstatSync(victim).ino;

    swapDistAtomically(staging, dist);

    expect(readFileSync(victim, 'utf8')).toBe('CANARY-HARDLINK\n');
    expect(lstatSync(victim).ino).toBe(victimIno);
    expect(lstatSync(stampPath(dist)).ino).not.toBe(victimIno);
  });

  it('moves a symlinked botmux-build directory without touching its target', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    const outside = join(root, 'outside-stamp-dir');
    mkdirSync(outside, { recursive: true });
    const outsideStamp = join(outside, STAMP_FILENAME);
    writeFileSync(outsideStamp, 'OUTSIDE-CANARY\n');
    symlinkSync(outside, join(dist, STAMP_DIRNAME));

    swapDistAtomically(staging, dist);

    expect(readFileSync(outsideStamp, 'utf8')).toBe('OUTSIDE-CANARY\n');
    expect(lstatSync(join(dist, STAMP_DIRNAME)).isDirectory()).toBe(true);
    expect(lstatSync(join(dist, STAMP_DIRNAME)).isSymbolicLink()).toBe(false);
  });

  it('safely replaces a symlinked dist root without deleting its target', () => {
    const root = makeRoot();
    const { dist, staging, realDist } = setup(root, true);

    swapDistAtomically(staging, dist);

    // The symlink was moved to backup and unlinked; the real target tree survives.
    expect(readFileSync(join(realDist!, 'service.js'), 'utf8')).toBe('OLD-SERVICE\n');
    expect(lstatSync(dist).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(dist, 'service.js'), 'utf8')).toBe('NEW-SERVICE\n');
  });

  it('rolls the whole dist directory back atomically, preserving a dangling symlink entry', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    // A dangling symlink inside the old tree must survive the directory rename restore.
    const dangling = join(dist, 'dangling-entry');
    symlinkSync(join(root, 'missing-target'), dangling);

    // Fail only the staging -> dist rename (src === stagingDir).
    const fs: SwapFs = {
      ...defaultSwapFs,
      rename: (src, dst) => {
        if (String(src) === staging) throw new Error('injected staging->dist failure');
        return renameSync(src, dst);
      },
    };

    expect(() => swapDistAtomically(staging, dist, fs)).toThrow('injected staging->dist failure');
    // Whole old tree restored from backup via a single rename.
    expect(readFileSync(join(dist, 'service.js'), 'utf8')).toBe('OLD-SERVICE\n');
    const restoredLink = lstatSync(dangling);
    expect(restoredLink.isSymbolicLink()).toBe(true);
  });

  it('never deletes the backup when the rollback rename also fails', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);

    // Block every rename whose destination is dist (both the forward and rollback).
    const fs = failingRenameToDist(dist);

    let caught: unknown;
    try {
      swapDistAtomically(staging, dist, fs);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const backupDir = (caught as Error & { backupDir?: string }).backupDir;
    expect(typeof backupDir).toBe('string');
    // Backup must still exist with the previous dist content (not recursively deleted).
    expect(existsSync(backupDir!)).toBe(true);
    expect(readFileSync(join(backupDir!, 'service.js'), 'utf8')).toBe('OLD-SERVICE\n');
  });

  it('closes a dist-root late-swap that points dist at a canary file', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    const canary = join(root, 'late-swap-canary');
    writeFileSync(canary, 'LATE-CANARY\n');

    const fs: SwapFs = {
      ...defaultSwapFs,
      rename: (src, dst) => {
        const result = renameSync(src, dst);
        // Simulate an attacker swapping the absent dist entry to a canary symlink
        // in the window after dist->backup but before staging->dist.
        if (String(src) === dist && String(dst).includes('.dist-previous-')) {
          symlinkSync(canary, dist);
        }
        return result;
      },
    };

    let caught: unknown;
    try {
      swapDistAtomically(staging, dist, fs);
    } catch (err) {
      caught = err;
    }

    // The canary file is never overwritten.
    expect(readFileSync(canary, 'utf8')).toBe('LATE-CANARY\n');
    if (caught) {
      // Fail-closed path must preserve the backup for recovery.
      const backupDir = (caught as Error & { backupDir?: string }).backupDir;
      expect(backupDir && existsSync(backupDir)).toBe(true);
    } else {
      expect(lstatSync(dist).isDirectory()).toBe(true);
    }
  });
});
