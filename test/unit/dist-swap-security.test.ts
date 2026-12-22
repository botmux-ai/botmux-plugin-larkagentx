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

function setup(root: string): { dist: string; staging: string } {
  const dist = join(root, 'dist');
  const staging = join(root, 'staging');
  mkdirSync(dist, { recursive: true });
  mkdirSync(staging, { recursive: true });
  // Old artifact present in dist.
  writeFileSync(join(dist, 'service.js'), 'OLD-SERVICE\n');
  // Fresh staging artifact + commit stamp.
  writeFileSync(join(staging, 'service.js'), 'NEW-SERVICE\n');
  writeStagingStamp(staging, 1_700_000_000_000);
  return { dist, staging };
}

function stampPath(dist: string): string {
  return join(dist, STAMP_DIRNAME, STAMP_FILENAME);
}

describe('secure dist swap / stamp (Phase 3 P1 regression)', () => {
  it('positive control: swaps fresh artifacts and a regular stamp file last', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    swapDistAtomically(staging, dist, root);
    expect(readFileSync(join(dist, 'service.js'), 'utf8')).toBe('NEW-SERVICE\n');
    const st = lstatSync(stampPath(dist));
    expect(st.isFile()).toBe(true);
    expect(st.isSymbolicLink()).toBe(false);
    expect(readFileSync(stampPath(dist), 'utf8')).toBe('1700000000000\n');
  });

  it('does not follow a nested symlink at botmux-build/stamp', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    const victim = join(root, 'victim.txt');
    writeFileSync(victim, 'CANARY\n');
    mkdirSync(join(dist, STAMP_DIRNAME), { recursive: true });
    symlinkSync(victim, stampPath(dist));

    swapDistAtomically(staging, dist, root);

    expect(readFileSync(victim, 'utf8')).toBe('CANARY\n');
    const st = lstatSync(stampPath(dist));
    expect(st.isFile()).toBe(true);
    expect(readFileSync(stampPath(dist), 'utf8')).toMatch(/^\d+\n$/);
  });

  it('does not create the target of a dangling stamp symlink', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    const missingTarget = join(root, 'does-not-exist-victim');
    mkdirSync(join(dist, STAMP_DIRNAME), { recursive: true });
    symlinkSync(missingTarget, stampPath(dist));

    swapDistAtomically(staging, dist, root);

    expect(existsSync(missingTarget)).toBe(false);
    expect(lstatSync(stampPath(dist)).isFile()).toBe(true);
  });

  it('severs a hardlink at the stamp path so the linked victim is not rewritten', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    const victim = join(root, 'victim-hardlink.txt');
    writeFileSync(victim, 'CANARY-HARDLINK\n');
    mkdirSync(join(dist, STAMP_DIRNAME), { recursive: true });
    linkSync(victim, stampPath(dist));
    const victimIno = lstatSync(victim).ino;

    swapDistAtomically(staging, dist, root);

    expect(readFileSync(victim, 'utf8')).toBe('CANARY-HARDLINK\n');
    expect(lstatSync(victim).ino).toBe(victimIno);
    // The new stamp is a fresh inode, not the victim hardlink.
    expect(lstatSync(stampPath(dist)).ino).not.toBe(victimIno);
  });

  it('moves a symlinked botmux-build directory to backup without touching its target', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    const outside = join(root, 'outside-stamp-dir');
    mkdirSync(outside, { recursive: true });
    const outsideStamp = join(outside, STAMP_FILENAME);
    writeFileSync(outsideStamp, 'OUTSIDE-CANARY\n');
    // Replace the real stamp dir with a symlink to the outside directory.
    symlinkSync(outside, join(dist, STAMP_DIRNAME));

    swapDistAtomically(staging, dist, root);

    expect(readFileSync(outsideStamp, 'utf8')).toBe('OUTSIDE-CANARY\n');
    const newStampDir = lstatSync(join(dist, STAMP_DIRNAME));
    expect(newStampDir.isDirectory()).toBe(true);
    expect(newStampDir.isSymbolicLink()).toBe(false);
    expect(lstatSync(stampPath(dist)).isFile()).toBe(true);
  });

  it('refuses a symlinked dist root without writing through it', () => {
    const root = makeRoot();
    const realDist = join(root, 'real-dist');
    mkdirSync(realDist, { recursive: true });
    writeFileSync(join(realDist, 'service.js'), 'REAL-OLD\n');
    const distLink = join(root, 'dist-link');
    symlinkSync(realDist, distLink);
    const staging = join(root, 'staging');
    mkdirSync(staging);
    writeFileSync(join(staging, 'service.js'), 'NEW\n');
    writeStagingStamp(staging);

    expect(() => swapDistAtomically(staging, distLink, root)).toThrow(/symbolic-link dist root/);
    expect(readFileSync(join(realDist, 'service.js'), 'utf8')).toBe('REAL-OLD\n');
  });

  it('is safe against a late-swap of the stamp directory at the final rename', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    const canary = join(root, 'late-swap-canary');
    writeFileSync(canary, 'LATE-CANARY\n');

    const racyFs: SwapFs = {
      ...defaultSwapFs,
      rename: (src, dst) => {
        // Attacker swaps the not-yet-present stamp dir target to a symlink
        // immediately before the final stamp-directory rename.
        if (String(src).endsWith(join(STAMP_DIRNAME)) && String(dst) === join(dist, STAMP_DIRNAME)) {
          symlinkSync(canary, dst);
        }
        return renameSync(src, dst);
      },
    };

    let threw: unknown;
    try {
      swapDistAtomically(staging, dist, root, racyFs);
    } catch (err) {
      threw = err;
    }

    // The canary must never be rewritten regardless of rename outcome.
    expect(readFileSync(canary, 'utf8')).toBe('LATE-CANARY\n');
    if (!threw) {
      expect(lstatSync(join(dist, STAMP_DIRNAME)).isSymbolicLink()).toBe(false);
      expect(lstatSync(stampPath(dist)).isFile()).toBe(true);
    }
  });

  it('rolls moved-out entries back when a move-in rename fails', () => {
    const root = makeRoot();
    const { dist, staging } = setup(root);
    const target = join(dist, 'service.js');
    let injected = false;
    const failingFs: SwapFs = {
      ...defaultSwapFs,
      rename: (src, dst) => {
        // Fail only the first move-in attempt; the rollback rename must succeed.
        if (!injected && String(dst) === target) {
          injected = true;
          throw new Error('injected move-in failure');
        }
        return renameSync(src, dst);
      },
    };

    expect(() => swapDistAtomically(staging, dist, root, failingFs)).toThrow('injected move-in failure');
    // Original tree restored from backup.
    expect(readFileSync(target, 'utf8')).toBe('OLD-SERVICE\n');
  });
});
