const REDACTED = '[REDACTED]';

const AUTH_HEADER_RE =
  /\b((?:Proxy-)?Authorization\s*[:=]\s*(?:Bearer|Basic|Token)\s+)[^\s"',;}\]]+/gi;
const BEARER_RE = /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const URL_USERINFO_RE = /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/?#]+)@(?=[^\s/?#@]+)/g;
const KV_SECRET_RE =
  /("(?:agentToken|agent_token|access_token|accessToken|refresh_token|refreshToken|token|secret|password|authorization|cookie|cookies|set-cookie|session|csrf_token|csrfToken)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi;
const COOKIE_HEADER_RE = /\b((?:Cookie|Set-Cookie|X-Csrf-Token)\s*[:=]\s*)[^\r\n]*/gi;

export function scrubSecrets(input: string): string {
  if (!input) return input;
  return input
    .replace(JWT_RE, REDACTED)
    .replace(AUTH_HEADER_RE, `$1${REDACTED}`)
    .replace(BEARER_RE, `$1${REDACTED}`)
    .replace(URL_USERINFO_RE, `$1${REDACTED}@`)
    .replace(COOKIE_HEADER_RE, `$1${REDACTED}`)
    .replace(KV_SECRET_RE, `$1${REDACTED}$3`);
}

export class SecretRegistry {
  private readonly exact = new Set<string>();
  private sortedCache: string[] | null = null;

  register(secret: string | null | undefined): void {
    if (!secret || typeof secret !== 'string') return;
    const trimmed = secret.trim();
    if (trimmed.length < 4) return;
    this.addVariant(trimmed);
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed && encoded.length >= 4) {
      this.addVariant(encoded);
    }
    const b64 = Buffer.from(trimmed, 'utf8').toString('base64');
    if (b64.length >= 8) {
      this.addVariant(b64);
    }
  }

  clear(): void {
    this.exact.clear();
    this.sortedCache = null;
  }

  private addVariant(variant: string): void {
    if (!this.exact.has(variant)) {
      this.exact.add(variant);
      this.sortedCache = null;
    }
  }

  private getSortedSecrets(): string[] {
    if (!this.sortedCache) {
      this.sortedCache = Array.from(this.exact).sort((a, b) => b.length - a.length);
    }
    return this.sortedCache;
  }

  redactString(input: string): string {
    if (!input) return input;
    let out = input;
    for (const secret of this.getSortedSecrets()) {
      if (out.includes(secret)) {
        out = out.split(secret).join(REDACTED);
      }
    }
    return scrubSecrets(out);
  }

  redactUnknown(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return this.redactString(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'symbol' || typeof value === 'function') return undefined;
    if (depth > 8) return '[MaxDepth]';

    if (value instanceof URL) {
      return this.redactString(value.toString());
    }
    if (Buffer.isBuffer(value)) {
      return this.redactString(value.toString('utf8'));
    }
    if (value instanceof Error) {
      return {
        name: value.name,
        message: this.redactString(value.message),
      };
    }
    if (typeof value === 'object') {
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
      if (Array.isArray(value)) {
        return value.map(item => this.redactUnknown(item, depth + 1, seen));
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const lower = k.toLowerCase();
        if (
          lower === 'token' ||
          lower.endsWith('token') ||
          lower === 'authorization' ||
          lower === 'secret' ||
          lower === 'password' ||
          lower === 'cookie' ||
          lower === 'cookies' ||
          lower === 'set-cookie' ||
          lower === 'session'
        ) {
          out[k] = v ? REDACTED : v;
        } else {
          out[k] = this.redactUnknown(v, depth + 1, seen);
        }
      }
      return out;
    }
    return this.redactString(String(value));
  }
}

export const defaultSecretRegistry = new SecretRegistry();

export function formatSafeError(
  err: unknown,
  registry: SecretRegistry = defaultSecretRegistry,
): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const prefix = typeof code === 'string' && code ? `[${code}] ` : '';
    return registry.redactString(`${prefix}${err.message}`);
  }
  return registry.redactString(String(err));
}
