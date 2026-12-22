import { describe, it, expect } from 'bun:test';
import { expectRejects, expectThrows } from '../helpers/expect-error.ts';
import { BridgeProtocolError } from '../../src/bridge/errors.ts';
import { validateImUserBridgeAttachments } from '../../src/bridge/attachments.ts';
import {
  IM_USER_BRIDGE_MAX_ATTACHMENTS,
  IM_USER_BRIDGE_MAX_FILE_BYTES,
  IM_USER_BRIDGE_MAX_IMAGE_BYTES,
  IM_USER_BRIDGE_MAX_TOTAL_ATTACHMENT_BYTES,
  IM_USER_BRIDGE_FEATURES,
} from '../../src/types.ts';
import type { ImUserBridgeAttachment } from '../../src/types.ts';

function attachment(overrides: Partial<ImUserBridgeAttachment> = {}): ImUserBridgeAttachment {
  return {
    kind: 'image',
    name: 'pixel.png',
    mimeType: 'image/png',
    dataBase64: Buffer.from([0, 1, 2, 253, 254, 255]).toString('base64'),
    ...overrides,
  };
}

function expectProtocolError(
  fn: () => unknown,
  status: number,
  code: string,
): void {
  expectThrows(fn, (err: unknown) => {
    expect(err instanceof BridgeProtocolError).toBeTruthy();
    if (!(err instanceof BridgeProtocolError)) throw new Error('expected a BridgeProtocolError');
    expect(err.status).toBe(status);
    expect(err.code).toBe(code);
    expect(!err.message.includes('AAEC')).toBeTruthy();
    return true;
  });
}

describe('imUserBridge attachment validation', () => {
  it('decodes canonical image/file attachments and exposes the backward-compatible feature advertisement', () => {
    const valid = validateImUserBridgeAttachments([
      attachment({ size: 6, width: 1, height: 1 }),
      attachment({
        kind: 'file',
        name: 'notes.txt',
        mimeType: 'text/plain',
        dataBase64: Buffer.from('plain text').toString('base64'),
      }),
    ]);
    expect(valid.length).toBe(2);
    expect(valid[0]?.bytes).toStrictEqual(Buffer.from([0, 1, 2, 253, 254, 255]));
    expect(valid[1]?.bytes.toString('utf8')).toBe('plain text');
    expect(IM_USER_BRIDGE_FEATURES).toStrictEqual({
      image: true,
      file: true,
      quote: true,
      react: true,
      mentions: true,
      emojis: false,
      richText: true,
      postTitle: false,
      inlineImages: false,
      endpoints: {
        members: '/botmux/im-user-bridge/members',
      },
    });
    expect(IM_USER_BRIDGE_MAX_TOTAL_ATTACHMENT_BYTES).toBe(25 * 1024 * 1024);
  });

  it('rejects unsafe kinds, filenames, MIME values, non-canonical base64, dimensions, and size mismatches', () => {
    expectProtocolError(
      () => validateImUserBridgeAttachments([attachment({ kind: 'video' as 'image' })]),
      400,
      'invalid_attachment_kind',
    );
    for (const name of ['../secret.png', 'folder/image.png', 'bad\x00name.png', '.', '..']) {
      expectProtocolError(
        () => validateImUserBridgeAttachments([attachment({ name })]),
        400,
        'invalid_attachment_name',
      );
    }
    expectProtocolError(
      () => validateImUserBridgeAttachments([attachment({ mimeType: 'text/plain' })]),
      400,
      'invalid_attachment_mime',
    );
    for (const dataBase64 of ['', 'data:image/png;base64,AAEC', 'not base64!', 'YQ']) {
      expectProtocolError(
        () => validateImUserBridgeAttachments([attachment({ dataBase64 })]),
        400,
        'invalid_attachment_base64',
      );
    }
    expectProtocolError(
      () => validateImUserBridgeAttachments([attachment({ size: 5 })]),
      400,
      'invalid_attachment_size',
    );
    expectProtocolError(
      () => validateImUserBridgeAttachments([attachment({ width: 0 })]),
      400,
      'invalid_attachment_dimensions',
    );
    expectProtocolError(
      () => validateImUserBridgeAttachments(
        Array.from({ length: IM_USER_BRIDGE_MAX_ATTACHMENTS + 1 }, () => attachment()),
      ),
      400,
      'too_many_attachments',
    );
  });

  it('accepts only UUID inline image IDs and rejects malformed, duplicate, or file-scoped IDs', () => {
    const uuid = '123e4567-e89b-42d3-a456-426614174000';
    const secondUuid = '123e4567-e89b-52d3-a456-426614174001';
    const valid = validateImUserBridgeAttachments([
      attachment({ inlineId: uuid }),
      attachment({ inlineId: secondUuid }),
    ]);
    expect(valid[0]?.inlineId).toBe(uuid);
    expect(valid[1]?.inlineId).toBe(secondUuid);
    for (const inlineId of [
      'short',
      'safe_image-001',
      'contains/slash-001',
      'contains..dot-001',
      'a'.repeat(65),
      '',
    ]) {
      expectProtocolError(
        () => validateImUserBridgeAttachments([attachment({ inlineId })]),
        400,
        'invalid_attachment_inline_id',
      );
    }
    expectProtocolError(
      () => validateImUserBridgeAttachments([
        attachment({ kind: 'file', mimeType: 'application/octet-stream', inlineId: uuid }),
      ]),
      400,
      'invalid_attachment_inline_id',
    );
    expectProtocolError(
      () => validateImUserBridgeAttachments([
        attachment({ inlineId: uuid }),
        attachment({ inlineId: uuid }),
      ]),
      400,
      'invalid_attachment_inline_id',
    );
  });

  it('enforces per-image, per-file, and aggregate decoded byte limits without echoing content', () => {
    expectProtocolError(
      () => validateImUserBridgeAttachments([
        attachment({ dataBase64: Buffer.alloc(IM_USER_BRIDGE_MAX_IMAGE_BYTES + 1).toString('base64') }),
      ]),
      413,
      'attachment_too_large',
    );
    expectProtocolError(
      () => validateImUserBridgeAttachments([
        attachment({
          kind: 'file',
          name: 'too-large.bin',
          mimeType: 'application/octet-stream',
          dataBase64: Buffer.alloc(IM_USER_BRIDGE_MAX_FILE_BYTES + 1).toString('base64'),
        }),
      ]),
      413,
      'attachment_too_large',
    );

    const partBytes = 13 * 1024 * 1024;
    expectProtocolError(
      () => validateImUserBridgeAttachments([
        attachment({
          kind: 'file',
          name: 'part-a.bin',
          mimeType: 'application/octet-stream',
          dataBase64: Buffer.alloc(partBytes, 1).toString('base64'),
        }),
        attachment({
          kind: 'file',
          name: 'part-b.bin',
          mimeType: 'application/octet-stream',
          dataBase64: Buffer.alloc(partBytes, 2).toString('base64'),
        }),
      ]),
      413,
      'attachments_too_large',
    );
  });
});
