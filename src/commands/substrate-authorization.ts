/** Shared by device provisioning and workspace index status. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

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

export type CoworkAuthorization =
  | { status: 200; userId: string; coworkId: string }
  | { status: 400 | 401 | 403 | 503 };

function acceptedTokenSubject(token: string): string | undefined {
  // The caller must first authenticate these exact token bytes with Substrate.
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) return;
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!['HS256', 'HS384', 'HS512'].includes(header?.alg)) return;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (typeof claims?.surrogate_id === 'string' && SEGMENT.test(claims.surrogate_id)
        && Number.isSafeInteger(claims.exp) && claims.exp > Date.now() / 1000) return claims.surrogate_id;
  } catch { /* Malformed or unsupported credential. */ }
}

export async function authorizeSubstrateCowork(
  base: string, authorization: string | undefined, coworkId: unknown,
  options: { expectedUser?: unknown; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<CoworkAuthorization> {
  const token = /^Bearer ([^\s,]+)$/i.exec(authorization ?? '')?.[1];
  if (!token) return { status: 401 };
  if (typeof coworkId !== 'string' || !SEGMENT.test(coworkId)) return { status: 400 };
  const request = options.fetchImpl ?? fetch;
  try {
    const grantsResponse = await request(base + '/api/me/agents', {
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    });
    if (grantsResponse.status !== 200) {
      await grantsResponse.body?.cancel();
      if (grantsResponse.status === 401 || grantsResponse.status === 403) return { status: grantsResponse.status };
      return { status: 503 };
    }
    const grants: unknown = await grantsResponse.json();
    if (!Array.isArray(grants) || !grants.every(item => typeof item?.agentId === 'string' && item.agentId.trim())) {
      return { status: 503 };
    }
    const userId = acceptedTokenSubject(token);
    if (!userId) return { status: 401 };
    if (options.expectedUser !== undefined && options.expectedUser !== userId) return { status: 403 };
    if (!grants.some(item => item.agentId === coworkId)) return { status: 403 };
    return { status: 200, userId, coworkId };
  } catch {
    return { status: 503 };
  }
}
