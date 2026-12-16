/** Static SSH enrollment. Substrate is consulted at enrollment, not on Git traffic. */
import { createHash, randomBytes } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express, { type Express, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { acceptedTokenSubject } from './substrate-authorization.ts';
import type { ProvisionRouteDeps } from './provision-endpoint.ts';

type Options = Pick<ProvisionRouteDeps, 'substrateBaseUrl' | 'substrateTLS' | 'fetchImpl' | 'adminUrl'
  | 'gitEnv' | 'hostLabel' | 'gitPort' | 'hostKeyPath' | 'rateLimit'>;
type Repository = 'general' | `cowork/${string}`;
type Enrollment = { subject: string; repository: Repository; pubkey: string; expires: number };
const execute = promisify(execFile);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

class Denied extends Error {
  constructor(readonly status: number) { super('enrollment denied'); }
}

function ed25519(value: unknown): string {
  if (typeof value !== 'string' || !/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(value)) throw new Denied(400);
  const bytes = Buffer.from(value.slice(12), 'base64');
  if (bytes.length !== 51 || bytes.subarray(0, 19).toString('hex') !== '0000000b7373682d6564323535313900000020') {
    throw new Denied(400);
  }
  return value;
}

async function admin(deps: Options, repository: Repository, auth?: string): Promise<string> {
  const token = /^Bearer ([^\s,]+)$/i.exec(auth ?? '')?.[1];
  if (!token) throw new Denied(401);
  const response = await (deps.fetchImpl ?? fetch)(deps.substrateBaseUrl + '/api/admin/session/me', {
    headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000), redirect: 'error',
    tls: deps.substrateTLS,
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Denied(response.status === 401 ? 401 : [403, 404].includes(response.status) ? 403 : 503);
  }
  const result = await response.json() as Record<string, unknown>;
  if (typeof result?.subject !== 'string' || !result.subject.trim()
      || result.subject !== result.subject.trim() || result.subject.includes('\0')) throw new Denied(403);
  if (repository === 'general') {
    if (result.isAdmin !== true) throw new Denied(403);
  } else {
    const cowork = repository.slice('cowork/'.length);
    if (!Array.isArray(result.coworkAdminOf) || !result.coworkAdminOf.includes(cowork)
        || !Array.isArray(result.activeCoworkAdminOf) || !result.activeCoworkAdminOf.includes(cowork)) {
      throw new Denied(403);
    }
  }
  return result.subject;
}

function verify(dir: string, entry: Enrollment, challenge: string, signature: unknown) {
  if (typeof signature !== 'string' || signature.length > 2048) throw new Denied(400);
  const allowed = join(dir, 'allowed');
  const sig = join(dir, 'signature');
  const namespace = entry.repository === 'general' ? 'gbrain-general' : 'gbrain-cowork';
  writeFileSync(allowed, 'applicant ' + entry.pubkey + '\n');
  writeFileSync(sig, signature);
  try {
    execFileSync('ssh-keygen', ['-Y', 'verify', '-f', allowed, '-I', 'applicant', '-n', namespace, '-s', sig],
      { input: challenge, timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch { throw new Denied(403); }
}

// One file per grant. A concurrent admin push fails fast-forward checks, never overwrites another writer.
async function publish(dir: string, deps: Options, entry: Enrollment, auth: string) {
  const { subject, repository, pubkey } = entry;
  const general = repository === 'general';
  // Preserve existing ckey names. Permissions and challenge identity come exclusively from session/me.
  const keyOwner = general ? subject : acceptedTokenSubject(auth.slice('Bearer '.length)) ?? subject;
  const principal = (general ? 'gkey-' : 'ckey-') + hash(keyOwner + '\0' + pubkey).slice(0, 32);
  const scope = general ? 'general' : 'cowork';
  const work = join(dir, 'admin');
  const git = (args: string[], cwd = work) => execute('git', args, {
    cwd, timeout: 15000, env: { ...process.env, ...deps.gitEnv, GIT_TERMINAL_PROMPT: '0' },
  });
  await git(['clone', '--quiet', '--depth=1', '--', deps.adminUrl, work], dir);
  const seed = readFileSync(join(work, 'conf', 'gitolite.conf'), 'utf8');
  if (!seed.includes(`include "${scope}.d/*.conf"`) || !seed.includes('option deny-rules = 1')
      || (general && !/^\s*-\s*=\s*@cowork-keys\s+@general-keys\s*$/m.test(seed))) {
    throw new Denied(503);
  }
  const filename = principal + '.pub';
  const keydir = join(work, 'keydir');
  // Never rebind a personal, service or another user's key to a new principal.
  for (const name of readdirSync(keydir, { recursive: true, encoding: 'utf8' })) {
    if (!name.endsWith('.pub')) continue;
    const key = readFileSync(join(keydir, name), 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
    if ((key === pubkey) !== (name === filename)) throw new Denied(409);
  }
  const prefix = general ? '' : repository.slice('cowork/'.length) + '--';
  const conf = `conf/${scope}.d/${prefix}${principal}.conf`;
  const content = `@${scope}-keys = ${principal}\nrepo ${repository}\n    RW = ${principal}\n`;
  const keyFile = 'keydir/' + filename;
  mkdirSync(join(work, 'conf', scope + '.d'), {recursive: true});
  if (existsSync(join(work, conf)) && readFileSync(join(work, conf), 'utf8').replaceAll('\r\n', '\n') !== content) {
    throw new Denied(409);
  }
  // Check again just before making the grant, including on retry.
  if (await admin(deps, repository, auth) !== subject || Date.now() >= entry.expires) throw new Denied(403);
  if (!existsSync(join(work, keyFile))) writeFileSync(join(work, keyFile), pubkey + '\n', {flag:'wx'});
  if (!existsSync(join(work, conf))) writeFileSync(join(work, conf), content, {flag:'wx'});
  await git(['add', '--', keyFile, conf]);
  if ((await git(['diff', '--cached', '--name-only'])).stdout.trim()) {
    await git(['-c', 'user.email=gbrain@localhost', '-c', 'user.name=gbrain-enrollment',
      'commit', '-qm', 'grant ' + repository + ' to ' + principal]);
    await git(['push', '--quiet', 'origin', 'HEAD']);
  }
  return principal;
}

export function mountCoworkEnrollment(app: Express, deps: Options) {
  const pending = new Map<string, Enrollment>();
  const limit = rateLimit({windowMs: deps.rateLimit?.windowMs ?? 900000, max: deps.rateLimit?.max ?? 50,
    standardHeaders: true, legacyHeaders: false});
  const handle = (scope: 'cowork' | 'general') => async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const cowork = req.body?.cowork_id;
      const action = req.params.action;
      if (typeof action !== 'string' || !['preview','challenge','grant'].includes(action)) throw new Denied(400);
      let repository: Repository;
      if (scope === 'general') {
        if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)
            || Object.keys(req.body).some(k => !['pubkey', 'challenge', 'signature'].includes(k))) throw new Denied(400);
        repository = 'general';
      } else {
        if (typeof cowork !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(cowork)) throw new Denied(400);
        repository = `cowork/${cowork}`;
      }
      const auth = req.headers.authorization;
      const subject = await admin(deps, repository, auth);
      const info = { repository, git_host: deps.hostLabel, git_port: deps.gitPort,
        server_host_key: ed25519(readFileSync(deps.hostKeyPath!, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ')) };
      if (action === 'preview') { res.json(info); return; }
      const pubkey = ed25519(req.body.pubkey);
      for (const [id, entry] of pending) if (entry.expires <= Date.now()) pending.delete(id);
      if (action === 'challenge') {
        if (pending.size >= 512) throw new Denied(429);
        const challenge = randomBytes(32).toString('hex');
        pending.set(challenge, { subject, repository, pubkey, expires: Date.now() + 120000 });
        res.json({challenge});
        return;
      }
      const challenge = req.body.challenge;
      const entry = pending.get(challenge);
      if (!entry || entry.subject !== subject || entry.repository !== repository || entry.pubkey !== pubkey) {
        throw new Denied(403);
      }
      pending.delete(challenge);
      const tmp = mkdtempSync(join(tmpdir(), 'gbrain-cowork-'));
      try {
        verify(tmp, entry, challenge, req.body.signature);
        const principal = await publish(tmp, deps, entry, auth!);
        res.json({...info, principal});
      } finally {
        rmSync(tmp, {recursive:true, force:true});
      }
    } catch (e) {
      const status = e instanceof Denied ? e.status : 503;
      const error = scope + '_enrollment_failed';
      console.warn(JSON.stringify({event: error, status}));
      if (!res.headersSent) res.status(status).json({error});
    }
  };
  const body = express.json({limit: '8kb'});
  app.post('/api/provision/cowork/:action', limit, body, handle('cowork'));
  app.post('/api/provision/general/:action', limit, body, handle('general'));
}
