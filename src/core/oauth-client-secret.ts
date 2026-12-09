import type { SqlQuery } from './sql-query.ts';
import { generateToken, hashToken } from './utils.ts';

/** Atomically rotate only a live confidential client. Never convert a public client. */
export async function replaceConfidentialSecret(sql: SqlQuery, clientId: string) {
  const clientSecret = generateToken('gbrain_cs_');
  const [row] = await sql`
    UPDATE oauth_clients SET client_secret_hash = ${hashToken(clientSecret)}
    WHERE client_id = ${clientId} AND client_secret_hash IS NOT NULL AND deleted_at IS NULL
    RETURNING client_id, client_name
  `;
  return row ? { clientId, clientName: String(row.client_name ?? ''), clientSecret } : null;
}
