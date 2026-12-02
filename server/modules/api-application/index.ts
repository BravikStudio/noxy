import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppEnv } from '../../lib/hono-env';
import type { ModuleRegisterContext, NoxyModule } from '../../../types/index';
import { randomUUID } from 'node:crypto';
import { generateNodeToken, hashNodeToken, setRuntimeNodeToken } from '../../lib/node-system';

export const manifest = {
  name: 'ApiApplication',
  author: 'Noxy',
  targetVersion: '15.0.0',
  description: 'Application API (API key based)',
  dependencies: ['Core'],
} as const;

const router = new Hono<AppEnv>();

function hasAppKey(c: Context<AppEnv>) {
  const expected = (c.get('config') as any)?.api?.applicationKey as string | undefined;
  if (!expected) return false;
  const auth = c.req.header('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return token.length > 0 && token === expected;
}

router.use('*', async (c, next) => {
  if (!hasAppKey(c)) return c.json({ errors: [{ code: 'Unauthorized', detail: 'Invalid or missing Application API key' }] }, 401);
  await next();
});

router.get('/', (c) => c.json({ meta: { apiVersion: 'v1', skeleton: false } }));

router.get('/users', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT id, email, username, isAdmin, createdAt, updatedAt FROM users ORDER BY createdAt DESC LIMIT 200`;
  return c.json({ data: rows });
});

router.get('/nodes', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT id, uuid, name, slug, locationId, baseUrl, fqdn, scheme, status, memoryMb, diskMb, daemonListenPort, createdAt FROM nodes ORDER BY createdAt DESC`;
  return c.json({ data: rows });
});

router.post('/nodes', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const body = await c.req.json().catch(() => ({}));
  const name = String(body?.name ?? '').trim().slice(0, 191);
  const slug = String(body?.slug ?? '').trim().slice(0, 191);
  const locationId = String(body?.locationId ?? '').trim();
  const daemonListenPort = Number(body?.daemonListenPort ?? body?.port ?? 8080) || 8080;
  const scheme = body?.scheme === 'http' ? 'http' : 'https';
  const fqdn = String(body?.fqdn ?? '').trim().slice(0, 191);
  const baseUrl = String(body?.baseUrl ?? (fqdn ? `${scheme}://${fqdn}:${daemonListenPort}` : '')).trim().replace(/\/+$/, '');
  if (!name || !slug || !locationId || !baseUrl) return c.json({ errors: [{ code: 'BadRequest', detail: 'name, slug, locationId and fqdn/baseUrl are required' }] }, 400);
  const memoryMb = Number(body?.memoryMb ?? 0) || 0;
  const diskMb = Number(body?.diskMb ?? 0) || 0;
  const token = generateNodeToken();
  const tokenHash = hashNodeToken(token);
  const id = randomUUID();
  const uuid = randomUUID();
  await client`INSERT INTO nodes (id, uuid, name, slug, locationId, baseUrl, tokenHash, fqdn, scheme, behindProxy, maintenanceMode, memoryMb, memoryOverallocatePct, diskMb, diskOverallocatePct, daemonSftpPort, daemonListenPort, uploadSizeMb, status, lastSeenAt) VALUES (${id}, ${uuid}, ${name}, ${slug}, ${locationId}, ${baseUrl}, ${tokenHash}, ${fqdn || baseUrl.replace(/^https?:\/\//, '').replace(/:\d+$/, '')}, ${scheme}, ${0}, ${0}, ${memoryMb}, ${0}, ${diskMb}, ${0}, ${2022}, ${daemonListenPort}, ${100}, 'offline', null)`;
  setRuntimeNodeToken(id, token);
  return c.json({ attributes: { id, uuid, name, slug, locationId, baseUrl, fqdn, scheme, daemonListenPort, memoryMb, diskMb }, token }, 201);
});

router.get('/servers', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT id, tenantId, name, externalId, nodeId, status, suspended, memoryMb, diskMb, cpuPercent, createdAt FROM servers ORDER BY createdAt DESC LIMIT 500`;
  return c.json({ data: rows });
});

const mod: NoxyModule = {
  manifest: manifest as unknown as NoxyModule['manifest'],
  register: ({ app }: ModuleRegisterContext) => {
    (app as any).route('/application', router);
  },
};

export default mod;
