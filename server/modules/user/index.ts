import { Hono } from 'hono';
import type { Context } from 'hono';
import type { NoxyModule, ModuleRegisterContext } from '../../../types/index';
import type { AppEnv } from '../../lib/hono-env';
import { createHash, randomBytes } from 'node:crypto';

const manifest = {
  name: 'User',
  author: 'Noxy',
  targetVersion: '15.0.0',
  description: 'User profile and API keys',
  dependencies: ['Core'] as string[],
};

const router = new Hono<AppEnv>();

async function resolveUserId(c: Context<AppEnv>): Promise<string | null> {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const sessions = c.get('sessions') as AppEnv['Variables']['sessions'];
  const auth = c.req.header('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  if (token.startsWith('nx_')) {
    const i = token.indexOf('.');
    if (i < 1) return null;
    const identifier = token.slice(0, i);
    const secret = token.slice(i + 1);
    if (!identifier || !secret) return null;
    const tokenHash = createHash('sha256').update(`${identifier}.${secret}`, 'utf8').digest('hex');
    const rows = await client`SELECT userId FROM user_api_keys WHERE identifier = ${identifier} AND tokenHash = ${tokenHash} LIMIT 1`;
    const uid = rows?.[0]?.userId as string | undefined;
    if (!uid) return null;
    await client`UPDATE user_api_keys SET lastUsedAt = NOW() WHERE identifier = ${identifier}`.catch(() => {});
    return uid;
  }
  const sess = await sessions.verify(token as string);
  return sess?.userId ?? null;
}

router.get('/me', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const uid = await resolveUserId(c);
  if (!uid) return c.json({ user: null }, 401);
  const [user] = await client`SELECT id, email, username, discordId, isAdmin, useTotp, createdAt, updatedAt FROM users WHERE id = ${uid} LIMIT 1`;
  if (!user) return c.json({ user: null }, 404);
  return c.json({ user: { id: user.id, email: user.email, username: user.username, discordId: user.discordId, isAdmin: !!user.isAdmin, useTotp: !!user.useTotp, createdAt: user.createdAt, updatedAt: user.updatedAt } });
});

router.get('/api-keys', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const uid = await resolveUserId(c);
  if (!uid) return c.json({ error: 'Unauthorized' }, 401);
  const rows = await client`SELECT id, identifier, memo, lastUsedAt, createdAt FROM user_api_keys WHERE userId = ${uid} ORDER BY createdAt DESC`;
  return c.json({ items: rows });
});

router.post('/api-keys', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const uid = await resolveUserId(c);
  if (!uid) return c.json({ error: 'Unauthorized' }, 401);
  const body = await c.req.json().catch(() => ({}));
  const memo = body?.memo != null ? String(body.memo).slice(0, 191) : null;
  const identifier = `nx_${randomBytes(8).toString('hex')}`;
  const secret = randomBytes(24).toString('base64url');
  const tokenHash = createHash('sha256').update(`${identifier}.${secret}`, 'utf8').digest('hex');
  const id = randomBytes(16).toString('hex');
  await client`INSERT INTO user_api_keys (id, userId, identifier, tokenHash, memo) VALUES (${id}, ${uid}, ${identifier}, ${tokenHash}, ${memo})`;
  return c.json({ id, identifier, memo, token: `${identifier}.${secret}` }, 201);
});

router.delete('/api-keys/:id', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const uid = await resolveUserId(c);
  if (!uid) return c.json({ error: 'Unauthorized' }, 401);
  const id = c.req.param('id');
  await client`DELETE FROM user_api_keys WHERE id = ${id} AND userId = ${uid}`;
  return c.json({ ok: true });
});

const mod: NoxyModule = {
  manifest: manifest as any,
  register: ({ app }: ModuleRegisterContext) => {
    (app as any).route('/user', router);
  },
};

export default mod;


