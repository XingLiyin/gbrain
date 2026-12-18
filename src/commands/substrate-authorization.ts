import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** Identity segment constraints for Netlive HTTP routes. */
export const SUBSTRATE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function resolveSubstrateBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.NLC_SUBSTRATE_BASE_URL?.trim();
  if (!value) return undefined;
  const parts = /^https?:\/\/([a-z0-9.[\]:_-]+)(\/[^\\?#\s]*)?$/i.exec(value);
  if (!parts) throw new Error('Invalid NLC_SUBSTRATE_BASE_URL');
  for (const segment of (parts[2] ?? '').split('/')) {
    const decoded = decodeURIComponent(segment);
    if (/^(?:\.{1,2}|admin)$/i.test(decoded) || /[\\/\s]/.test(decoded)) {
      throw new Error('Invalid NLC_SUBSTRATE_BASE_URL');
    }
  }
  const url = new URL(value);
  if (!parts[1].startsWith('[') && parts[1].split(':')[0].toLowerCase() !== url.hostname) {
    throw new Error('Invalid NLC_SUBSTRATE_BASE_URL');
  }
  return url.href.replace(/\/+$/, '').replace(/\/api$/i, '');
}

/** Load once at startup. Never silently fall back to public roots if a CA was configured. */
export function substrateCA(base: string, file = process.env.NLC_SUBSTRATE_CA_FILE): string | undefined {
  if (!file?.trim()) return;
  if (!base.startsWith('https://')) throw new Error('NLC_SUBSTRATE_CA_FILE requires HTTPS');
  try {
    const pem = readFileSync(file.trim(), 'utf8');
    const blocks = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
    const certs = pem.match(blocks);
    if (!certs || pem.replace(blocks, '').trim() || certs.some(cert => !new X509Certificate(cert).ca)) {
      throw new Error();
    }
    return pem;
  } catch {
    throw new Error('NLC_SUBSTRATE_CA_FILE must be a readable PEM CA bundle');
  }
}

export type SubstrateTLS = { rejectUnauthorized: false } | { rejectUnauthorized: true; ca?: string };

/** Only pass these options to Substrate requests. Never change the process-wide TLS policy. */
export function resolveSubstrateTLS(base: string, env: NodeJS.ProcessEnv = process.env): SubstrateTLS | undefined {
  const verify = env.NLC_SUBSTRATE_TLS_VERIFY?.trim() || 'false';
  if (verify !== 'true' && verify !== 'false') {
    throw new RangeError('NLC_SUBSTRATE_TLS_VERIFY must be true or false');
  }
  if (verify === 'false') {
    if (!base.startsWith('https://')) return;
    console.warn(JSON.stringify({ event: 'substrate_tls_verification_disabled' }));
    return { rejectUnauthorized: false };
  }
  const ca = substrateCA(base, env.NLC_SUBSTRATE_CA_FILE ?? '');
  if (!base.startsWith('https://')) return;
  return ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: true };
}

export function networkFailure(error: unknown): string {
  const e = error as { name?: string; code?: string; cause?: { code?: string } };
  const code = e?.cause?.code ?? e?.code ?? '';
  if (e?.name === 'TimeoutError' || /TIMEOUT|TIMEDOUT/.test(code)) return 'timeout';
  if (/DNS|ENOTFOUND|EAI_|EGETADDRINFO/.test(code)) return 'dns';
  if (/TLS|CERT|SSL|ISSUER|VERIFY_LEAF|SELF_SIGNED/.test(code)) return 'tls';
  if (/ECONN|EHOST|ENET|Connection|Socket/.test(code)) return 'connection';
  if (e?.name === 'SyntaxError') return 'invalid_json';
  return 'request_failed';
}

export function requestGrants(base: string, tls?: SubstrateTLS, token?: string, request = fetch, timeoutMs = 5000) {
  return request(base + '/api/me/agents', {
    headers: token ? { Authorization: 'Bearer ' + token } : {},
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    tls,
  });
}

export type CoworkAuthorization =
  | { status: 200; userId: string; coworkId: string }
  | { status: 400 | 401 | 403 | 503 };

export function acceptedTokenSubject(token: string): string | undefined {
  // The caller must first authenticate these exact token bytes with Substrate.
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) return;
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!['HS256', 'HS384', 'HS512'].includes(header?.alg)) return;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (typeof claims?.surrogate_id === 'string' && SUBSTRATE_ID_RE.test(claims.surrogate_id)
        && Number.isSafeInteger(claims.exp) && claims.exp > Date.now() / 1000) return claims.surrogate_id;
  } catch { /* Malformed or unsupported credential. */ }
}

export async function authorizeSubstrateUser(
  base: string, authorization: string | undefined,
  options: { expectedUser?: unknown; fetchImpl?: typeof fetch; timeoutMs?: number; tls?: SubstrateTLS } = {},
): Promise<Exclude<CoworkAuthorization, { status: 200 }> | { status: 200; userId: string; grants: string[] }> {
  const start = performance.now();
  let upstream_status: number | undefined;
  const fail = (status: 400 | 401 | 403 | 503, reason: string) => {
    // No exception text, URLs, headers, identities or response bodies.
    console.warn(JSON.stringify({ event: 'substrate_authorization', status, reason, upstream_status,
      duration_ms: Math.round(performance.now() - start) }));
    return { status };
  };
  const token = /^Bearer ([^\s,]+)$/i.exec(authorization ?? '')?.[1];
  if (!token) return fail(401, 'missing_bearer');
  try {
    const grantsResponse = await requestGrants(base, options.tls, token, options.fetchImpl, options.timeoutMs);
    upstream_status = grantsResponse.status;
    if (grantsResponse.status !== 200) {
      await grantsResponse.body?.cancel();
      if (upstream_status === 401 || upstream_status === 403) return fail(upstream_status, 'upstream_denied');
      return fail(503, 'upstream_http');
    }
    const grants: unknown = await grantsResponse.json();
    if (!Array.isArray(grants) || !grants.every(item => typeof item?.agentId === 'string' && item.agentId.trim())) {
      return fail(503, 'invalid_grants');
    }
    const userId = acceptedTokenSubject(token);
    if (!userId) return fail(401, 'invalid_subject');
    if (options.expectedUser !== undefined && options.expectedUser !== userId) return fail(403, 'identity_mismatch');
    return { status: 200, userId, grants: grants.map(item => item.agentId) };
  } catch (error) {
    return fail(503, networkFailure(error));
  }
}

export async function authorizeSubstrateCowork(
  base: string, authorization: string | undefined, coworkId: unknown,
  options: Parameters<typeof authorizeSubstrateUser>[2] = {},
): Promise<CoworkAuthorization> {
  if (!/^Bearer ([^\s,]+)$/i.test(authorization ?? '')) return { status: 401 };
  if (typeof coworkId !== 'string' || !SUBSTRATE_ID_RE.test(coworkId)) return { status: 400 };
  const user = await authorizeSubstrateUser(base, authorization, options);
  if (user.status !== 200) return user;
  if (!user.grants.includes(coworkId)) return { status: 403 };
  return { status: 200, userId: user.userId, coworkId };
}
