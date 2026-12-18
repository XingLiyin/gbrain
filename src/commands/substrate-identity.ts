import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ACCESS_ID_RE } from '../core/access/principals.ts';
import { resolveSubstrateBaseUrl, resolveSubstrateTLS, type SubstrateTLS } from './substrate-authorization.ts';

type IdentityResult = { status: 200; username: string } | { status: 401 | 403 } | { status: 503; retryAfterMs?: number };
export type LookupIdentity = (token: string, user: string, cowork: string) => Promise<IdentityResult>;

function retryAfterMs(response: Response): number {
  const value = response.headers.get('Retry-After')?.trim();
  if (!value) return 60_000;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) && delay > 0 ? delay : 60_000;
}

/** Only the service credential is cached. Each sync reads the current identity from Substrate. */
export function substrateIdentity(base: string, clientId: string, secret: string,
  tls?: SubstrateTLS, request = fetch): LookupIdentity {
  let cached: { token: string; until: number } | undefined;
  let pendingToken: Promise<string> | undefined;
  let limitedUntil = 0;
  const pending = new Map<string, Promise<IdentityResult>>();
  async function fetchServiceToken() {
    const now = Date.now();
    const response = await request(base + '/api/platform/oauth/token', {
      method: 'POST', redirect: 'error', tls, signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret }),
    });
    if (response.status === 429) limitedUntil = Math.max(limitedUntil, Date.now() + retryAfterMs(response));
    if (!response.ok) throw new Error('Service authentication failed');
    const data = await response.json() as { access_token?: string; expires_in?: number };
    if (typeof data.access_token !== 'string' || !data.access_token || typeof data.expires_in !== 'number'
        || !Number.isFinite(data.expires_in) || data.expires_in <= 0) throw new Error('Invalid service token');
    cached = { token: data.access_token, until: now + (data.expires_in - 30) * 1000 };
    return cached.token;
  }

  async function serviceToken() {
    if (cached && cached.until > Date.now()) return cached.token;
    pendingToken ??= fetchServiceToken().finally(() => { pendingToken = undefined; });
    return pendingToken;
  }

  async function introspect(userToken: string, subject: string, cowork: string): Promise<IdentityResult> {
    if (limitedUntil > Date.now()) return { status: 503, retryAfterMs: limitedUntil - Date.now() };
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = await serviceToken();
        if (limitedUntil > Date.now()) return { status: 503, retryAfterMs: limitedUntil - Date.now() };
        const response = await request(base + '/api/internal/auth/introspect', {
          method: 'POST', redirect: 'error', tls, signal: AbortSignal.timeout(5000),
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ userToken }),
        });
        if (response.status === 401) {
          if (cached?.token === token) cached = undefined;
          await response.body?.cancel();
          continue;
        }
        if (response.status === 429) {
          const delay = retryAfterMs(response);
          limitedUntil = Math.max(limitedUntil, Date.now() + delay);
          return { status: 503, retryAfterMs: delay };
        }
        if (response.status !== 200) return { status: 503 };
        const data = await response.json() as {
          active?: boolean; user?: { subject?: string; username?: string };
          domains?: { coworkId: string; member: boolean }[];
        };
        if (data.active === false) return { status: 401 };
        if (data.active !== true || !data.user || !Array.isArray(data.domains)) return { status: 503 };
        if (data.user.subject !== subject || !data.domains.some(d =>
          d.coworkId === cowork && d.member === true)) return { status: 403 };
        const username = data.user.username?.trim().toLowerCase();
        // Never manufacture a work number from the subject fallback or truncate an ACL id.
        if (!username || username === subject.toLowerCase() || !ACCESS_ID_RE.test(username)
            || !ACCESS_ID_RE.test('cowork-' + cowork)
            || !ACCESS_ID_RE.test(cowork + '-' + username)) return { status: 403 };
        return { status: 200, username };
      }
    } catch {
      // Never expose service credentials, user tokens or upstream bodies.
    }
    return limitedUntil > Date.now() ? { status: 503, retryAfterMs: limitedUntil - Date.now() } : { status: 503 };
  }

  return (userToken, subject, cowork) => {
    // Share only concurrent verification of the same credential and Cowork, never a completed authorization result.
    const key = createHash('sha256').update(JSON.stringify([userToken, subject, cowork])).digest('hex');
    let check = pending.get(key);
    if (!check) {
      check = introspect(userToken, subject, cowork).finally(() => pending.delete(key));
      pending.set(key, check);
    }
    return check;
  };
}

export function configuredIdentity(env: NodeJS.ProcessEnv = process.env): LookupIdentity {
  const base = resolveSubstrateBaseUrl({ NLC_SUBSTRATE_BASE_URL: env.NLC_SUBSTRATE_INTERNAL_URL });
  const id = env.NLC_SUBSTRATE_CLIENT_ID?.trim();
  const file = env.NLC_SUBSTRATE_CLIENT_SECRET_FILE?.trim();
  if (!base || !id || !file) throw new Error('Missing Substrate internal URL or service credentials');
  const secret = readFileSync(file, 'utf8').trim();
  if (!secret) throw new Error('Empty Substrate service secret');
  const tls = resolveSubstrateTLS(base, { ...env,
    NLC_SUBSTRATE_CA_FILE: base.startsWith('https:') ? env.NLC_SUBSTRATE_CA_FILE : '' });
  return substrateIdentity(base, id, secret, tls);
}
