import type { ImUserBridgeErrorResponse } from '../types.ts';

export class BridgeProtocolError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'BridgeProtocolError';
    this.status = status;
    this.code = code;
  }

  toResponse(): ImUserBridgeErrorResponse {
    return { ok: false, code: this.code, message: this.message };
  }
}
