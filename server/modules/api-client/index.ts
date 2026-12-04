import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppEnv } from '../../lib/hono-env';
import type { ModuleRegisterContext, NoxyModule } from '../../../types/index';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createAgentClient, getRuntimeNodeToken } from '../../lib/node-system';
import { issueConsoleTicket, normalizeStats, upgradeConsoleSocket } from '../../lib/console-ws';
import { createPasswordService } from '../../lib/password';
import { createCryptoService } from '../../lib/crypto';
import { getNextCronDate } from '../../lib/schedule-cron';
import { executeScheduleNow } from '../../lib/schedule-worker';

export const manifest = {
  name: 'ApiClient',
  author: 'Noxy',
  targetVersion: '15.0.0',
  description: 'Client API (bearer/API key)',
  dependencies: ['Core'],
} as const;

const router = new Hono<AppEnv>();

async function resolveClientUser(c: Context<AppEnv>): Promise<string | null> {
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
    await client`UPDATE user_api_keys SET lastUsedAt = CURRENT_TIMESTAMP WHERE identifier = ${identifier}`.catch(() => {});
    return uid;
  }
  const sess = await sessions.verify(token as string);
  return sess?.userId ?? null;
}

async function canAccessServer(c: Context<AppEnv>, uid: string, serverId: string) {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`
    SELECT s.* FROM servers s
    INNER JOIN tenants t ON t.id = s.tenantId
    WHERE s.id = ${serverId} AND t.ownerUserId = ${uid}
    LIMIT 1
  `;
  if (rows?.[0]) return rows[0] as Record<string, unknown>;
  const r2 = await client`
    SELECT s.* FROM servers s
    INNER JOIN subusers su ON su.serverId = s.id AND su.userId = ${uid}
    WHERE s.id = ${serverId}
    LIMIT 1
  `;
  return (r2?.[0] as Record<string, unknown> | undefined) ?? null;
}

async function resolveAgent(c: Context<AppEnv>, srv: Record<string, unknown>) {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const nodeId = srv.nodeId as string | undefined;
  const runtimeId = srv.runtimeId as string | undefined;
  if (!nodeId || !runtimeId) throw new Error('Server not linked to node/runtime');
  const token = getRuntimeNodeToken(nodeId);
  if (!token) throw new Error('No runtime agent token for node');
  const [node] = await client`SELECT baseUrl FROM nodes WHERE id = ${nodeId} LIMIT 1`;
  if (!node) throw new Error('Node missing');
  return { agent: createAgentClient(node.baseUrl, token), runtimeId };
}

router.use('*', async (c, next) => {
  const uid = await resolveClientUser(c);
  if (!uid) return c.json({ errors: [{ code: 'Unauthorized', detail: 'Authentication required' }] }, 401);
  c.set('clientUserId' as never, uid as never);
  await next();
});

router.get('/', (c) => c.json({ meta: { apiVersion: 'v1', skeleton: false } }));

router.get('/servers', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`
    SELECT DISTINCT s.id, s.tenantId, s.name, s.nodeId, s.status, s.suspended, s.memoryMb, s.diskMb, s.cpuPercent, s.createdAt
    FROM servers s
    INNER JOIN tenants t ON t.id = s.tenantId
    LEFT JOIN subusers su ON su.serverId = s.id
    WHERE t.ownerUserId = ${uid} OR su.userId = ${uid}
    ORDER BY s.createdAt DESC
  `;
  return c.json({ data: rows, meta: { total: rows.length } });
});

router.get('/servers/:id', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const row = await canAccessServer(c, uid, id);
  if (!row) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  return c.json({ attributes: row });
});

router.post('/servers/:id/power', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  if (srv.suspended) return c.json({ errors: [{ code: 'Forbidden', detail: 'Server is suspended' }] }, 403);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const signal = String(body['signal'] ?? body['action'] ?? '').trim().toLowerCase();
  const action = signal === 'kill' ? 'stop' : signal;
  if (!['start', 'stop', 'restart'].includes(action)) {
    return c.json({ errors: [{ code: 'BadRequest', detail: 'signal/action must be start|stop|restart|kill' }] }, 400);
  }
  const nodeId = srv.nodeId as string | undefined;
  const runtimeId = srv.runtimeId as string | undefined;
  if (!nodeId || !runtimeId) return c.json({ errors: [{ code: 'BadRequest', detail: 'Server not linked to node/runtime' }] }, 400);
  const agentToken = String(body['agentToken'] ?? c.req.query('agentToken') ?? '').trim();
  if (!agentToken) return c.json({ errors: [{ code: 'BadRequest', detail: 'agentToken required in body or query' }] }, 400);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${nodeId} LIMIT 1`;
  if (!node) return c.json({ errors: [{ code: 'BadRequest', detail: 'Node missing' }] }, 400);
  const hashNodeToken = c.get('hashNodeToken');
  if (hashNodeToken(agentToken) !== node.tokenHash) return c.json({ errors: [{ code: 'Forbidden', detail: 'Invalid agent token' }] }, 403);
  try {
    const agent = createAgentClient(node.baseUrl, agentToken);
    if (action === 'start') await agent.startInstance(runtimeId);
    else if (action === 'stop') await agent.stopInstance(runtimeId);
    else await agent.restartInstance(runtimeId);
    const st = await agent.getInstanceStatus(runtimeId);
    await client`UPDATE servers SET status = ${st.status}, updatedAt = CURRENT_TIMESTAMP WHERE id = ${id}`;
    return c.json({ attributes: { status: st.status } });
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'power failed' }] }, 502);
  }
});

router.get('/servers/:id/resources', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const nodeId = srv.nodeId as string | undefined;
  const runtimeId = srv.runtimeId as string | undefined;
  if (!nodeId || !runtimeId) return c.json({ errors: [{ code: 'BadRequest', detail: 'Server not linked to node/runtime' }] }, 400);
  const token = getRuntimeNodeToken(nodeId);
  if (!token) return c.json({ errors: [{ code: 'BadRequest', detail: 'No runtime agent token for node' }] }, 400);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [node] = await client`SELECT baseUrl FROM nodes WHERE id = ${nodeId} LIMIT 1`;
  if (!node) return c.json({ errors: [{ code: 'BadRequest', detail: 'Node missing' }] }, 400);
  try {
    const raw = await createAgentClient(String(node.baseUrl), token).getInstanceResources(runtimeId);
    return c.json(normalizeStats(raw, srv));
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'resources failed' }] }, 502);
  }
});

router.get('/servers/:id/websocket', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  return c.json(
    issueConsoleTicket(c, { serverId: id, userId: uid, socketPath: `/api/client/servers/${id}/ws` })
  );
});

router.get('/servers/:id/ws', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  return (await upgradeConsoleSocket(c, id, srv)) as any;
});

router.get('/servers/:id/backups', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT id, serverId, name, uuid, disk, checksum, bytes, completedAt, isSuccessful, createdAt FROM backups WHERE serverId = ${id} ORDER BY createdAt DESC`;
  return c.json({ data: rows });
});

router.post('/servers/:id/backups', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const name = String(body['name'] ?? 'Backup').trim().slice(0, 191) || 'Backup';
  const ignoredFiles = Array.isArray(body['ignoredFiles']) ? body['ignoredFiles'] : null;
  const agentToken = String(body['agentToken'] ?? c.req.query('agentToken') ?? '').trim();
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const { randomUUID } = await import('node:crypto');
  const bid = randomUUID();
  const uuid = randomUUID();
  try {
    let disk = 'local';
    let isSuccessful = 0;
    let bytes: number | null = null;
    let checksum: string | null = null;
    let completedAt: Date | null = null;
    const nodeId = srv.nodeId as string | undefined;
    const runtimeId = srv.runtimeId as string | undefined;
    if (nodeId && runtimeId && agentToken) {
      const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${nodeId} LIMIT 1`;
      if (!node) return c.json({ errors: [{ code: 'BadRequest', detail: 'Node missing' }] }, 400);
      const hashNodeToken = c.get('hashNodeToken');
      if (hashNodeToken(agentToken) !== node.tokenHash) return c.json({ errors: [{ code: 'Forbidden', detail: 'Invalid agent token' }] }, 403);
      const agent = createAgentClient(node.baseUrl, agentToken);
      if (!agent.createBackup) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support backups' }] }, 501);
      const res = await agent.createBackup(runtimeId, { uuid, name, ignored: ignoredFiles });
      disk = String(res?.disk ?? 'agent');
      isSuccessful = res?.isSuccessful === false ? 0 : 1;
      bytes = typeof res?.bytes === 'number' ? res.bytes : (typeof res?.size === 'number' ? res.size : null);
      checksum = res?.checksum != null ? String(res.checksum) : null;
      if (res?.completedAt) completedAt = new Date(res.completedAt);
    }
    await client`INSERT INTO backups (id, serverId, name, uuid, ignoredFiles, disk, checksum, bytes, completedAt, isSuccessful) VALUES (${bid}, ${id}, ${name}, ${uuid}, ${ignoredFiles ? JSON.stringify(ignoredFiles) : null}::json, ${disk}, ${checksum}, ${bytes}, ${completedAt}, ${isSuccessful})`;
    return c.json({ attributes: { id: bid, uuid, name, disk, isSuccessful: !!isSuccessful, bytes, checksum } }, 201);
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'backup failed' }] }, 502);
  }
});

router.post('/servers/:id/backups/:backupId/restore', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const backupId = c.req.param('backupId');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const agentToken = String(body['agentToken'] ?? c.req.query('agentToken') ?? '').trim();
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [bk] = await client`SELECT b.*, s.nodeId, s.runtimeId FROM backups b JOIN servers s ON s.id = b.serverId WHERE b.id = ${backupId} AND b.serverId = ${id} LIMIT 1`;
  if (!bk) return c.json({ errors: [{ code: 'NotFound', detail: 'Backup not found' }] }, 404);
  const nodeId = srv.nodeId as string | undefined;
  const runtimeId = srv.runtimeId as string | undefined;
  if (!nodeId || !runtimeId || !agentToken) return c.json({ errors: [{ code: 'BadRequest', detail: 'agentToken required' }] }, 400);
  const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${nodeId} LIMIT 1`;
  if (!node) return c.json({ errors: [{ code: 'BadRequest', detail: 'Node missing' }] }, 400);
  const hashNodeToken = c.get('hashNodeToken');
  if (hashNodeToken(agentToken) !== node.tokenHash) return c.json({ errors: [{ code: 'Forbidden', detail: 'Invalid agent token' }] }, 403);
  try {
    const agent = createAgentClient(node.baseUrl, agentToken);
    if (!agent.restoreBackup) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support restoreBackup' }] }, 501);
    await agent.restoreBackup(runtimeId, {
      backupUuid: bk.uuid,
      truncateDirectory: body['truncateDirectory'] === true,
      downloadUrl: body['downloadUrl'] ? String(body['downloadUrl']) : undefined,
      adapter: body['adapter'] ? String(body['adapter']) : undefined,
    });
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'restore failed' }] }, 502);
  }
});

router.delete('/servers/:id/backups/:backupId', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const backupId = c.req.param('backupId');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const agentToken = String(c.req.query('agentToken') ?? '').trim();
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [bk] = await client`SELECT b.uuid, s.nodeId, s.runtimeId FROM backups b JOIN servers s ON s.id = b.serverId WHERE b.id = ${backupId} AND b.serverId = ${id} LIMIT 1`;
  if (bk?.nodeId && bk?.runtimeId && agentToken) {
    const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${bk.nodeId} LIMIT 1`;
    if (node) {
      const hashNodeToken = c.get('hashNodeToken');
      if (hashNodeToken(agentToken) === node.tokenHash) {
        const agent = createAgentClient(node.baseUrl, agentToken);
        if (agent.deleteBackupAgent) await agent.deleteBackupAgent(bk.runtimeId as string, String(bk.uuid)).catch(() => {});
      }
    }
  }
  await client`DELETE FROM backups WHERE id = ${backupId} AND serverId = ${id}`;
  return c.json({ ok: true });
});

router.get('/servers/:id/files', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const nodeId = srv.nodeId as string | undefined;
  const runtimeId = srv.runtimeId as string | undefined;
  if (!nodeId || !runtimeId) return c.json({ errors: [{ code: 'BadRequest', detail: 'Server not linked' }] }, 400);
  const agentToken = String(c.req.query('agentToken') ?? '').trim();
  if (!agentToken) return c.json({ errors: [{ code: 'BadRequest', detail: 'agentToken query required' }] }, 400);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${nodeId} LIMIT 1`;
  if (!node) return c.json({ errors: [{ code: 'BadRequest', detail: 'Node missing' }] }, 400);
  const hashNodeToken = c.get('hashNodeToken');
  if (hashNodeToken(agentToken) !== node.tokenHash) return c.json({ errors: [{ code: 'Forbidden', detail: 'Invalid agent token' }] }, 403);
  const path = String(c.req.query('path') ?? '/');
  try {
    const agent = createAgentClient(node.baseUrl, agentToken);
    if (!agent.listFiles) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support listFiles' }] }, 501);
    const data = await agent.listFiles(runtimeId, path);
    return c.json(data);
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'listFiles failed' }] }, 502);
  }
});

router.get('/servers/:id/files/contents', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const nodeId = srv.nodeId as string | undefined;
  const runtimeId = srv.runtimeId as string | undefined;
  if (!nodeId || !runtimeId) return c.json({ errors: [{ code: 'BadRequest', detail: 'Server not linked' }] }, 400);
  const agentToken = String(c.req.query('agentToken') ?? '').trim();
  if (!agentToken) return c.json({ errors: [{ code: 'BadRequest', detail: 'agentToken query required' }] }, 400);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${nodeId} LIMIT 1`;
  if (!node) return c.json({ errors: [{ code: 'BadRequest', detail: 'Node missing' }] }, 400);
  const hashNodeToken = c.get('hashNodeToken');
  if (hashNodeToken(agentToken) !== node.tokenHash) return c.json({ errors: [{ code: 'Forbidden', detail: 'Invalid agent token' }] }, 403);
  const path = String(c.req.query('file') ?? c.req.query('path') ?? '');
  if (!path) return c.json({ errors: [{ code: 'BadRequest', detail: 'file/path query required' }] }, 400);
  try {
    const agent = createAgentClient(node.baseUrl, agentToken);
    if (!agent.readFile) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support readFile' }] }, 501);
    const data = await agent.readFile(runtimeId, path);
    return c.json(data);
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'readFile failed' }] }, 502);
  }
});

router.put('/servers/:id/files/contents', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const nodeId = srv.nodeId as string | undefined;
  const runtimeId = srv.runtimeId as string | undefined;
  if (!nodeId || !runtimeId) return c.json({ errors: [{ code: 'BadRequest', detail: 'Server not linked' }] }, 400);
  const agentToken = String(c.req.query('agentToken') ?? c.req.header('x-agent-token') ?? '').trim();
  if (!agentToken) return c.json({ errors: [{ code: 'BadRequest', detail: 'agentToken required' }] }, 400);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${nodeId} LIMIT 1`;
  if (!node) return c.json({ errors: [{ code: 'BadRequest', detail: 'Node missing' }] }, 400);
  const hashNodeToken = c.get('hashNodeToken');
  if (hashNodeToken(agentToken) !== node.tokenHash) return c.json({ errors: [{ code: 'Forbidden', detail: 'Invalid agent token' }] }, 403);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const filePath = String(body['path'] ?? c.req.query('path') ?? '').trim();
  const contentBase64 = String(body['contentBase64'] ?? '');
  if (!filePath) return c.json({ errors: [{ code: 'BadRequest', detail: 'path required' }] }, 400);
  try {
    const agent = createAgentClient(node.baseUrl, agentToken);
    if (!agent.writeFile) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support writeFile' }] }, 501);
    const data = await agent.writeFile(runtimeId, filePath, contentBase64);
    return c.json(data || { ok: true });
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'writeFile failed' }] }, 502);
  }
});

router.get('/servers/:id/files/list-directory', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  try {
    const { agent, runtimeId } = await resolveAgent(c, srv);
    if (!agent.listFiles) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support listFiles' }] }, 501);
    const data = await agent.listFiles(runtimeId, String(c.req.query('directory') ?? '/'));
    return c.json(data);
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'listFiles failed' }] }, 502);
  }
});

router.post('/servers/:id/files/create-directory', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const srv = await canAccessServer(c, uid, c.req.param('id'));
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>);
  const name = String(body['name'] ?? '').trim();
  if (!name) return c.json({ errors: [{ code: 'BadRequest', detail: 'name required' }] }, 400);
  try {
    const { agent, runtimeId } = await resolveAgent(c, srv);
    if (!agent.createDirectory) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support createDirectory' }] }, 501);
    await agent.createDirectory(runtimeId, { name, path: String(body['root'] ?? '') });
    return c.body(null, 204);
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'createDirectory failed' }] }, 502);
  }
});

router.post('/servers/:id/files/delete', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const srv = await canAccessServer(c, uid, c.req.param('id'));
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>);
  const files = Array.isArray(body['files']) ? body['files'].map(String) : [];
  if (!files.length) return c.json({ errors: [{ code: 'UnprocessableEntity', detail: 'No files were specified for deletion.' }] }, 422);
  try {
    const { agent, runtimeId } = await resolveAgent(c, srv);
    if (!agent.deleteFiles) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support deleteFiles' }] }, 501);
    await agent.deleteFiles(runtimeId, { root: String(body['root'] ?? ''), files });
    return c.body(null, 204);
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'deleteFiles failed' }] }, 502);
  }
});

router.put('/servers/:id/files/rename', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const srv = await canAccessServer(c, uid, c.req.param('id'));
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>);
  const raw = Array.isArray(body['files']) ? body['files'] : [];
  const files = raw.flatMap((item: any) => {
    const from = String(item?.from ?? '').trim();
    const to = String(item?.to ?? '').trim();
    return from && to ? [{ from, to }] : [];
  });
  if (!files.length) return c.json({ errors: [{ code: 'UnprocessableEntity', detail: 'No files to move or rename were provided.' }] }, 422);
  try {
    const { agent, runtimeId } = await resolveAgent(c, srv);
    if (!agent.renameFiles) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support renameFiles' }] }, 501);
    await agent.renameFiles(runtimeId, { root: String(body['root'] ?? ''), files });
    return c.body(null, 204);
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'renameFiles failed' }] }, 502);
  }
});

router.post('/servers/:id/files/copy', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const srv = await canAccessServer(c, uid, c.req.param('id'));
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>);
  const location = String(body['location'] ?? '').trim();
  if (!location) return c.json({ errors: [{ code: 'BadRequest', detail: 'location required' }] }, 400);
  try {
    const { agent, runtimeId } = await resolveAgent(c, srv);
    if (!agent.copyFile) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support copyFile' }] }, 501);
    await agent.copyFile(runtimeId, { location });
    return c.body(null, 204);
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'copyFile failed' }] }, 502);
  }
});

router.post('/servers/:id/files/chmod', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const srv = await canAccessServer(c, uid, c.req.param('id'));
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>);
  const raw = Array.isArray(body['files']) ? body['files'] : [];
  const files = raw.flatMap((item: any) => {
    const file = String(item?.file ?? '').trim();
    const mode = String(item?.mode ?? '').trim();
    return file && mode ? [{ file, mode }] : [];
  });
  if (!files.length) return c.json({ errors: [{ code: 'UnprocessableEntity', detail: 'No files to chmod were provided.' }] }, 422);
  try {
    const { agent, runtimeId } = await resolveAgent(c, srv);
    if (!agent.chmodFiles) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support chmodFiles' }] }, 501);
    await agent.chmodFiles(runtimeId, { root: String(body['root'] ?? ''), files });
    return c.body(null, 204);
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'chmodFiles failed' }] }, 502);
  }
});

router.post('/servers/:id/files/compress', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const srv = await canAccessServer(c, uid, c.req.param('id'));
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>);
  const files = Array.isArray(body['files']) ? body['files'].map(String) : [];
  if (!files.length) return c.json({ errors: [{ code: 'UnprocessableEntity', detail: 'No files were passed through to be compressed.' }] }, 422);
  try {
    const { agent, runtimeId } = await resolveAgent(c, srv);
    if (!agent.compressFiles) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support compressFiles' }] }, 501);
    const data = await agent.compressFiles(runtimeId, { root: String(body['root'] ?? ''), files });
    return c.json(data);
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'compressFiles failed' }] }, 502);
  }
});

router.post('/servers/:id/files/decompress', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const srv = await canAccessServer(c, uid, c.req.param('id'));
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>);
  const file = String(body['file'] ?? '').trim();
  if (!file) return c.json({ errors: [{ code: 'BadRequest', detail: 'file required' }] }, 400);
  try {
    const { agent, runtimeId } = await resolveAgent(c, srv);
    if (!agent.decompressFile) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support decompressFile' }] }, 501);
    await agent.decompressFile(runtimeId, { root: String(body['root'] ?? ''), file });
    return c.body(null, 204);
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'decompressFile failed' }] }, 502);
  }
});

router.post('/servers/:id/files/write', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const srv = await canAccessServer(c, uid, c.req.param('id'));
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const file = String(c.req.query('file') ?? c.req.query('path') ?? '').trim();
  if (!file) return c.json({ errors: [{ code: 'BadRequest', detail: 'file query required' }] }, 400);
  try {
    const { agent, runtimeId } = await resolveAgent(c, srv);
    if (!agent.writeFile) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support writeFile' }] }, 501);
    const contentBase64 = Buffer.from(await c.req.text(), 'utf8').toString('base64');
    const data = await agent.writeFile(runtimeId, file, contentBase64);
    return c.json(data || { ok: true });
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'writeFile failed' }] }, 502);
  }
});

// P-001: Account
router.put('/account/email', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const email = String(body['email'] ?? '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return c.json({ errors: [{ code: 'BadRequest', detail: 'Valid email required' }] }, 400);
  }
  const [existing] = await client`SELECT id FROM users WHERE email = ${email} AND id <> ${uid} LIMIT 1`;
  if (existing) return c.json({ errors: [{ code: 'Conflict', detail: 'Email already in use' }] }, 409);
  await client`UPDATE users SET email = ${email}, updatedAt = CURRENT_TIMESTAMP WHERE id = ${uid}`;
  await audit.log(uid, 'account:update', 'user', { metadata: { changed: ['email'] } });
  return c.json({ ok: true });
});

router.put('/account/password', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const cfg = c.get('config') as AppEnv['Variables']['config'];
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const currentPassword = String(body['current_password'] ?? body['currentPassword'] ?? '');
  const newPassword = String(body['password'] ?? body['newPassword'] ?? '');
  const confirm = body['password_confirmation'] != null ? String(body['password_confirmation']) : null;
  if (confirm !== null && confirm !== newPassword) {
    return c.json({ errors: [{ code: 'BadRequest', detail: 'Password confirmation does not match' }] }, 400);
  }
  if (currentPassword.length < 8 || newPassword.length < 8) {
    return c.json({ errors: [{ code: 'BadRequest', detail: 'Password must be at least 8 characters' }] }, 400);
  }
  const [u] = await client`SELECT passwordHash FROM users WHERE id = ${uid} LIMIT 1`;
  if (!u?.passwordHash) return c.json({ errors: [{ code: 'BadRequest', detail: 'Not allowed' }] }, 400);
  const passwords = createPasswordService(cfg);
  const ok = await passwords.verifyPassword(currentPassword, u.passwordHash as string);
  if (!ok) return c.json({ errors: [{ code: 'Unauthorized', detail: 'Invalid current password' }] }, 401);
  const newHash = await passwords.hashPassword(newPassword);
  await client`UPDATE users SET passwordHash = ${newHash}, updatedAt = CURRENT_TIMESTAMP WHERE id = ${uid}`;
  await audit.log(uid, 'account:update', 'user', { metadata: { changed: ['password'] } });
  return c.json({ ok: true });
});

router.get('/account/activity', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const page = Math.max(1, Number(c.req.query('page') ?? 1) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(c.req.query('per_page') ?? c.req.query('pageSize') ?? 25) || 25));
  const res = await audit.listForUser(uid, page, pageSize);
  return c.json({ data: res.items, meta: { page, pageSize, total: res.total } });
});

// P-002: server activity
router.get('/servers/:id/activity', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const page = Math.max(1, Number(c.req.query('page') ?? 1) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(c.req.query('per_page') ?? c.req.query('pageSize') ?? 25) || 25));
  const res = await audit.listForServer(id, page, pageSize);
  return c.json({ data: res.items, meta: { page, pageSize, total: res.total } });
});

// P-003: command over HTTP
router.post('/servers/:id/command', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  if (srv.suspended) return c.json({ errors: [{ code: 'Forbidden', detail: 'Server is suspended' }] }, 403);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const command = String(body['command'] ?? '').trim();
  if (!command) return c.json({ errors: [{ code: 'BadRequest', detail: 'command required' }] }, 400);
  try {
    const { agent, runtimeId } = await resolveAgent(c, srv);
    if (!agent.sendCommand) return c.json({ errors: [{ code: 'NotImplemented', detail: 'Agent does not support sendCommand' }] }, 501);
    await agent.sendCommand(runtimeId, command);
    const audit = c.get('audit') as AppEnv['Variables']['audit'];
    await audit.log(uid, 'account:update', 'user', { tenantId: (srv as any).tenantId ?? null, serverId: id, metadata: { action: 'server.command', serverId: id } });
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'command failed' }] }, 502);
  }
});

// P-007: subusers (client API)
router.get('/servers/:id/subusers', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT s.id, s.serverId, s.userId, s.permissions, s.createdAt, u.email, u.username FROM subusers s JOIN users u ON u.id = s.userId WHERE s.serverId = ${id} ORDER BY s.createdAt DESC`;
  return c.json({ data: rows });
});
router.get('/servers/:id/subusers/:subuserId', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const subuserId = c.req.param('subuserId');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [row] = await client`SELECT s.id, s.serverId, s.userId, s.permissions, s.createdAt, u.email, u.username FROM subusers s JOIN users u ON u.id = s.userId WHERE s.id = ${subuserId} AND s.serverId = ${id} LIMIT 1`;
  if (!row) return c.json({ errors: [{ code: 'NotFound', detail: 'Subuser not found' }] }, 404);
  return c.json({ attributes: row });
});
router.put('/servers/:id/subusers/:subuserId', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const subuserId = c.req.param('subuserId');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  // owner only
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [own] = await client`SELECT s.id FROM servers s INNER JOIN tenants t ON t.id = s.tenantId WHERE s.id = ${id} AND t.ownerUserId = ${uid} LIMIT 1`;
  if (!own) return c.json({ errors: [{ code: 'Forbidden', detail: 'Only server owner can manage subusers' }] }, 403);
  const [row] = await client`SELECT id FROM subusers WHERE id = ${subuserId} AND serverId = ${id} LIMIT 1`;
  if (!row) return c.json({ errors: [{ code: 'NotFound', detail: 'Subuser not found' }] }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const perms = Array.isArray(body['permissions']) ? body['permissions'].map((p: any) => String(p)) : [];
  await client`UPDATE subusers SET permissions = ${JSON.stringify(perms)}::json, updatedAt = CURRENT_TIMESTAMP WHERE id = ${subuserId} AND serverId = ${id}`;
  return c.json({ ok: true });
});

// P-006: allocations (client API)
router.get('/servers/:id/allocations', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT id, nodeId, ip, port, ipAlias, notes, serverId, createdAt, updatedAt FROM allocations WHERE serverId = ${id} ORDER BY port ASC`;
  const primaryId = (srv as any).allocationId ?? null;
  return c.json({ data: rows.map((r: any) => ({ ...r, isPrimary: primaryId === r.id })) });
});

router.patch('/servers/:id/allocations/:allocationId', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const allocationId = c.req.param('allocationId');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [alloc] = await client`SELECT id, serverId FROM allocations WHERE id = ${allocationId} AND serverId = ${id} LIMIT 1`;
  if (!alloc) return c.json({ errors: [{ code: 'NotFound', detail: 'Allocation not found' }] }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const notes = body['notes'] !== undefined ? (body['notes'] ? String(body['notes']).slice(0, 256) : null) : undefined;
  const ipAlias = body['ip_alias'] !== undefined || body['ipAlias'] !== undefined ? ((body['ip_alias'] ?? body['ipAlias']) ? String(body['ip_alias'] ?? body['ipAlias']).trim() : null) : undefined;
  if (notes !== undefined) await client`UPDATE allocations SET notes=${notes}, updatedAt=CURRENT_TIMESTAMP WHERE id=${allocationId}`;
  if (ipAlias !== undefined) await client`UPDATE allocations SET ipAlias=${ipAlias}, updatedAt=CURRENT_TIMESTAMP WHERE id=${allocationId}`;
  return c.json({ ok: true });
});

router.post('/servers/:id/allocations/:allocationId/primary', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const allocationId = c.req.param('allocationId');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [alloc] = await client`SELECT id, serverId, nodeId FROM allocations WHERE id = ${allocationId} LIMIT 1`;
  if (!alloc || String(alloc.serverId) !== id) return c.json({ errors: [{ code: 'NotFound', detail: 'Allocation not assigned to this server' }] }, 404);
  await client`UPDATE servers SET allocationId = ${allocationId}, updatedAt = CURRENT_TIMESTAMP WHERE id = ${id}`;
  return c.json({ ok: true });
});

router.delete('/servers/:id/allocations/:allocationId', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const allocationId = c.req.param('allocationId');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [alloc] = await client`SELECT id, serverId FROM allocations WHERE id = ${allocationId} AND serverId = ${id} LIMIT 1`;
  if (!alloc) return c.json({ errors: [{ code: 'NotFound', detail: 'Allocation not found' }] }, 404);
  if ((srv as any).allocationId === allocationId) {
    return c.json({ errors: [{ code: 'BadRequest', detail: 'Cannot delete primary allocation' }] }, 400);
  }
  await client`UPDATE allocations SET serverId = null, updatedAt = CURRENT_TIMESTAMP WHERE id = ${allocationId}`;
  return c.json({ ok: true });
});

// P-005: schedules (client API)
router.get('/servers/:id/schedules', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT * FROM schedules WHERE serverId = ${id} ORDER BY createdAt DESC`;
  return c.json({ data: rows });
});
router.post('/servers/:id/schedules', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const name = String(body['name'] ?? 'Schedule').trim().slice(0, 191) || 'Schedule';
  const cronMinute = String(body['cron_minute'] ?? body['cronMinute'] ?? '*');
  const cronHour = String(body['cron_hour'] ?? body['cronHour'] ?? '*');
  const cronDayOfMonth = String(body['cron_day_of_month'] ?? body['cronDayOfMonth'] ?? '*');
  const cronMonth = String(body['cron_month'] ?? body['cronMonth'] ?? '*');
  const cronDayOfWeek = String(body['cron_day_of_week'] ?? body['cronDayOfWeek'] ?? '*');
  const nextRunAt = getNextCronDate({ minute: cronMinute, hour: cronHour, dayOfMonth: cronDayOfMonth, month: cronMonth, dayOfWeek: cronDayOfWeek });
  const sid = randomUUID();
  await client`INSERT INTO schedules (id, serverId, name, cronMinute, cronHour, cronDayOfMonth, cronMonth, cronDayOfWeek, isActive, onlyWhenOnline, nextRunAt) VALUES (${sid}, ${id}, ${name}, ${cronMinute}, ${cronHour}, ${cronDayOfMonth}, ${cronMonth}, ${cronDayOfWeek}, ${body['is_active'] === false || body['isActive'] === false ? 0 : 1}, ${body['only_when_online'] || body['onlyWhenOnline'] ? 1 : 0}, ${nextRunAt})`;
  return c.json({ attributes: { id: sid } }, 201);
});
router.post('/servers/:id/schedules/:scheduleId/execute', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const scheduleId = c.req.param('scheduleId');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [s] = await client`SELECT id FROM schedules WHERE id = ${scheduleId} AND serverId = ${id} LIMIT 1`;
  if (!s) return c.json({ errors: [{ code: 'NotFound', detail: 'Schedule not found' }] }, 404);
  try {
    await executeScheduleNow(client as any, String(scheduleId));
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ errors: [{ code: 'BadGateway', detail: e instanceof Error ? e.message : 'execute failed' }] }, 502);
  }
});
router.delete('/servers/:id/schedules/:scheduleId', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const scheduleId = c.req.param('scheduleId');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  await client`DELETE FROM schedules WHERE id = ${scheduleId} AND serverId = ${id}`;
  return c.json({ ok: true });
});

// P-004: databases (client API)
router.get('/servers/:id/databases', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT d.id, d.serverId, d.databaseHostId, d.databaseName, d.remote, d.username, d.maxConnections, d.createdAt, d.updatedAt, h.name as hostName, h.host, h.port FROM databases d JOIN database_hosts h ON h.id = d.databaseHostId WHERE d.serverId = ${id} ORDER BY d.createdAt DESC`;
  return c.json({ data: rows });
});

router.get('/servers/:id/databases/:databaseId', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const databaseId = c.req.param('databaseId');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT d.id, d.serverId, d.databaseHostId, d.databaseName, d.remote, d.username, d.maxConnections, d.createdAt, d.updatedAt, h.name as hostName, h.host, h.port FROM databases d JOIN database_hosts h ON h.id = d.databaseHostId WHERE d.serverId = ${id} AND d.id = ${databaseId} LIMIT 1`;
  if (!rows?.[0]) return c.json({ errors: [{ code: 'NotFound', detail: 'Database not found' }] }, 404);
  return c.json({ attributes: rows[0] });
});

router.post('/servers/:id/databases', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const cfg = c.get('config') as AppEnv['Variables']['config'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const databaseHostId = String(body['databaseHostId'] ?? '');
  const databaseName = String(body['databaseName'] ?? '').trim();
  const remote = String(body['remote'] ?? '%').trim() || '%';
  const username = String(body['username'] ?? '').trim();
  const password = String(body['password'] ?? '').trim() || randomBytes(18).toString('base64url');
  if (!databaseHostId || !databaseName || !username) {
    return c.json({ errors: [{ code: 'BadRequest', detail: 'databaseHostId, databaseName and username are required' }] }, 400);
  }
  const [host] = await client`SELECT id FROM database_hosts WHERE id = ${databaseHostId} LIMIT 1`;
  if (!host) return c.json({ errors: [{ code: 'BadRequest', detail: 'Invalid databaseHostId' }] }, 400);
  const crypto = createCryptoService(cfg.security.encryptionKey);
  const dbId = randomUUID();
  await client`INSERT INTO databases (id, serverId, databaseHostId, databaseName, remote, username, passwordEnc) VALUES (${dbId}, ${id}, ${databaseHostId}, ${databaseName}, ${remote}, ${username}, ${crypto.encrypt(password)})`;
  await audit.log(uid, 'account:update', 'user', { tenantId: (srv as any).tenantId ?? null, serverId: id, metadata: { action: 'db.create', databaseId: dbId, serverId: id } });
  return c.json({ attributes: { id: dbId, serverId: id, databaseHostId, databaseName, remote, username }, password }, 201);
});

router.post('/servers/:id/databases/:databaseId/rotate-password', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const databaseId = c.req.param('databaseId');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const cfg = c.get('config') as AppEnv['Variables']['config'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const [row] = await client`SELECT id FROM databases WHERE id = ${databaseId} AND serverId = ${id} LIMIT 1`;
  if (!row) return c.json({ errors: [{ code: 'NotFound', detail: 'Database not found' }] }, 404);
  const password = randomBytes(18).toString('base64url');
  const crypto = createCryptoService(cfg.security.encryptionKey);
  await client`UPDATE databases SET passwordEnc = ${crypto.encrypt(password)}, updatedAt = CURRENT_TIMESTAMP WHERE id = ${databaseId} AND serverId = ${id}`;
  await audit.log(uid, 'account:update', 'user', { tenantId: (srv as any).tenantId ?? null, serverId: id, metadata: { action: 'db.rotate_password', databaseId, serverId: id } });
  return c.json({ ok: true, password });
});

router.delete('/servers/:id/databases/:databaseId', async (c) => {
  const uid = c.get('clientUserId' as never) as string;
  const id = c.req.param('id');
  const databaseId = c.req.param('databaseId');
  const srv = await canAccessServer(c, uid, id);
  if (!srv) return c.json({ errors: [{ code: 'NotFound', detail: 'Server not found' }] }, 404);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const [row] = await client`SELECT id FROM databases WHERE id = ${databaseId} AND serverId = ${id} LIMIT 1`;
  if (!row) return c.json({ errors: [{ code: 'NotFound', detail: 'Database not found' }] }, 404);
  await client`DELETE FROM databases WHERE id = ${databaseId} AND serverId = ${id}`;
  await audit.log(uid, 'account:update', 'user', { tenantId: (srv as any).tenantId ?? null, serverId: id, metadata: { action: 'db.delete', databaseId, serverId: id } });
  return c.json({ ok: true });
});

const mod: NoxyModule = {
  manifest: manifest as unknown as NoxyModule['manifest'],
  register: ({ app }: ModuleRegisterContext) => {
    (app as any).route('/client', router);
  },
};

export default mod;
