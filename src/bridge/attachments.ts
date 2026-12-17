import type {
  ImUserBridgeAttachment,
  LarkAgentXMessageItem,
} from '../types.ts';
import {
  IM_USER_BRIDGE_MAX_ATTACHMENTS,
  IM_USER_BRIDGE_MAX_FILE_BYTES,
  IM_USER_BRIDGE_MAX_IMAGE_BYTES,
  IM_USER_BRIDGE_MAX_TOTAL_ATTACHMENT_BYTES,
} from '../types.ts';
import type { SecretRegistry } from '../security/redact.ts';
import { BridgeProtocolError } from './errors.ts';

const MIME_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
const UNSAFE_FILENAME_RE = /[<>:"/\\|?*\x00-\x1f\x7f]/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isBase64Char(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 43 ||
    code === 47
  );
}

function hasCanonicalBase64Shape(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0) return false;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const dataLength = value.length - padding;
  for (let index = 0; index < dataLength; index++) {
    if (!isBase64Char(value.charCodeAt(index))) return false;
  }
  for (let index = dataLength; index < value.length; index++) {
    if (value.charCodeAt(index) !== 61) return false;
  }
  return true;
}

export interface ValidatedImUserBridgeAttachment {
  kind: 'image' | 'file';
  name: string;
  mimeType: string;
  dataBase64: string;
  bytes: Buffer;
  width?: number;
  height?: number;
  inlineId?: string;
}

function invalid(code: string, message: string): never {
  throw new BridgeProtocolError(400, code, message);
}

function validateName(raw: unknown, index: number): string {
  if (typeof raw !== 'string') {
    return invalid('invalid_attachment_name', `Attachment ${index + 1} name must be a string.`);
  }
  const name = raw.normalize('NFKC').trim();
  if (
    !name ||
    name.length > 255 ||
    Buffer.byteLength(name, 'utf8') > 255 ||
    name === '.' ||
    name === '..' ||
    UNSAFE_FILENAME_RE.test(name)
  ) {
    return invalid(
      'invalid_attachment_name',
      `Attachment ${index + 1} name must be a safe 1..255 byte filename without path separators or control characters.`,
    );
  }
  return name;
}

function validateMimeType(raw: unknown, kind: 'image' | 'file', index: number): string {
  if (typeof raw !== 'string') {
    return invalid('invalid_attachment_mime', `Attachment ${index + 1} mimeType must be a string.`);
  }
  const mimeType = raw.trim().toLowerCase();
  if (!MIME_RE.test(mimeType) || (kind === 'image' && !mimeType.startsWith('image/'))) {
    return invalid(
      'invalid_attachment_mime',
      `Attachment ${index + 1} has an invalid MIME type for kind "${kind}".`,
    );
  }
  return mimeType;
}

function validateDimension(raw: unknown, field: 'width' | 'height', index: number): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 100_000) {
    return invalid(
      'invalid_attachment_dimensions',
      `Attachment ${index + 1} ${field} must be an integer between 1 and 100000.`,
    );
  }
  return raw;
}

function decodeBase64(raw: unknown, maxBytes: number, index: number): {
  dataBase64: string;
  bytes: Buffer;
} {
  if (typeof raw !== 'string' || !raw) {
    return invalid(
      'invalid_attachment_base64',
      `Attachment ${index + 1} dataBase64 must be a non-empty standard base64 string.`,
    );
  }
  if (raw.startsWith('data:') || !hasCanonicalBase64Shape(raw)) {
    return invalid(
      'invalid_attachment_base64',
      `Attachment ${index + 1} dataBase64 must use canonical standard base64 without a data: prefix.`,
    );
  }
  const maxEncodedBytes = Math.ceil(maxBytes / 3) * 4;
  if (raw.length > maxEncodedBytes) {
    throw new BridgeProtocolError(
      413,
      'attachment_too_large',
      `Attachment ${index + 1} exceeds its decoded size limit of ${maxBytes} bytes.`,
    );
  }
  const bytes = Buffer.from(raw, 'base64');
  if (bytes.length === 0 || bytes.toString('base64') !== raw) {
    return invalid(
      'invalid_attachment_base64',
      `Attachment ${index + 1} dataBase64 is not canonical standard base64.`,
    );
  }
  if (bytes.length > maxBytes) {
    throw new BridgeProtocolError(
      413,
      'attachment_too_large',
      `Attachment ${index + 1} exceeds its decoded size limit of ${maxBytes} bytes.`,
    );
  }
  return { dataBase64: raw, bytes };
}

export function validateImUserBridgeAttachments(
  raw: ImUserBridgeAttachment[] | undefined,
  registry?: SecretRegistry,
): ValidatedImUserBridgeAttachment[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    return invalid('invalid_attachments', 'attachments must be an array.');
  }
  if (raw.length > IM_USER_BRIDGE_MAX_ATTACHMENTS) {
    return invalid(
      'too_many_attachments',
      `At most ${IM_USER_BRIDGE_MAX_ATTACHMENTS} attachments are allowed per send request.`,
    );
  }

  const result: ValidatedImUserBridgeAttachment[] = [];
  const inlineIds = new Set<string>();
  let totalBytes = 0;
  for (let index = 0; index < raw.length; index++) {
    const candidate: unknown = raw[index];
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return invalid('invalid_attachment', `Attachment ${index + 1} must be an object.`);
    }
    const attachment = candidate as ImUserBridgeAttachment;
    if (attachment.kind !== 'image' && attachment.kind !== 'file') {
      return invalid(
        'invalid_attachment_kind',
        `Attachment ${index + 1} kind must be "image" or "file".`,
      );
    }
    const kind = attachment.kind;
    const maxBytes = kind === 'image' ? IM_USER_BRIDGE_MAX_IMAGE_BYTES : IM_USER_BRIDGE_MAX_FILE_BYTES;
    const name = validateName(attachment.name, index);
    const mimeType = validateMimeType(attachment.mimeType, kind, index);
    const width = validateDimension(attachment.width, 'width', index);
    const height = validateDimension(attachment.height, 'height', index);
    const { dataBase64, bytes } = decodeBase64(attachment.dataBase64, maxBytes, index);
    registry?.register(dataBase64);

    let inlineId: string | undefined;
    if (attachment.inlineId !== undefined) {
      if (
        kind !== 'image' ||
        typeof attachment.inlineId !== 'string' ||
        !UUID_RE.test(attachment.inlineId)
      ) {
        return invalid(
          'invalid_attachment_inline_id',
          `Attachment ${index + 1} inlineId must be a valid UUID on an image.`,
        );
      }
      inlineId = attachment.inlineId;
      if (inlineIds.has(inlineId)) {
        return invalid(
          'invalid_attachment_inline_id',
          `Attachment ${index + 1} inlineId must be unique within the request.`,
        );
      }
      inlineIds.add(inlineId);
    }

    if (attachment.size !== undefined) {
      if (
        typeof attachment.size !== 'number' ||
        !Number.isInteger(attachment.size) ||
        attachment.size < 0 ||
        attachment.size !== bytes.length
      ) {
        return invalid(
          'invalid_attachment_size',
          `Attachment ${index + 1} size must exactly match its decoded byte length.`,
        );
      }
    }

    totalBytes += bytes.length;
    if (totalBytes > IM_USER_BRIDGE_MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new BridgeProtocolError(
        413,
        'attachments_too_large',
        `Combined decoded attachments exceed ${IM_USER_BRIDGE_MAX_TOTAL_ATTACHMENT_BYTES} bytes.`,
      );
    }
    result.push({
      kind,
      name,
      mimeType,
      dataBase64,
      bytes,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(inlineId !== undefined ? { inlineId } : {}),
    });
  }
  return result;
}

export function mergeMessageCandidates(
  ...groups: readonly (readonly LarkAgentXMessageItem[])[]
): LarkAgentXMessageItem[] {
  const byId = new Map<string, LarkAgentXMessageItem>();
  for (const group of groups) {
    for (const message of group) {
      const previous = byId.get(message.messageId);
      byId.set(message.messageId, previous ? { ...previous, ...message } : message);
    }
  }
  return [...byId.values()];
}
