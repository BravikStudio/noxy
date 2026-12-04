import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppEnv } from '../../lib/hono-env';
import { getPackageResources, remainingResources, sumUsedResources } from '../../lib/resources';
import { createCryptoService } from '../../lib/crypto';
import { createAgentClient, getRuntimeNodeToken } from '../../lib/node-system';
import { issueConsoleTicket, normalizeStats, upgradeConsoleSocket } from '../../lib/console-ws';
import { getNextCronDate } from '../../lib/schedule-cron';
import { executeScheduleNow } from '../../lib/schedule-worker';
import { randomUUID } from 'node:crypto';

const router = new Hono<AppEnv>();

export const manifest = {
  name: 'Servers',
  author: 'Noxy',
  targetVersion: '15.0.0',
  description: 'Tenant-scoped instance management routes (self-hosted nodes)',
} as const;

async function requireMember(c: Context<AppEnv>, tenantId: string) {
  const sessions = c.get('sessions') as AppEnv['Variables']['sessions'];
  const auth = c.req.header('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const sess = await sessions.verify(token as string);
  if (!sess) return null;
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [m] = await client`SELECT 1 FROM tenant_members WHERE tenantId = ${tenantId} AND userId = ${sess.userId} LIMIT 1`;
  if (!m) return null;
  return { sess };
}

router.get('/:tenantId/servers', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const rows = await client`SELECT id, tenantId, nodeId, allocationId, eggId, runtimeId, name, image, memoryMb, diskMb, cpuPercent, locationId, status, suspended, createdAt FROM servers WHERE tenantId = ${tenantIdParam} ORDER BY createdAt DESC`;
  return c.json({ items: rows, servers: rows });
});

router.post('/:tenantId/servers', async (c: Context<AppEnv>) => {
  const cfg = c.get('config') as AppEnv['Variables']['config'];
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const tenantId = c.req.param('tenantId')!;
  const r = await requireMember(c, tenantId);
  if (!r) return c.json({ error: 'Forbidden' }, 403);

  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const name = String(body['name'] ?? '').trim().slice(0, 128);
  let image = String(body['image'] ?? body['dockerImage'] ?? '').trim();
  const memoryMb = Number(body['memoryMb']);
  const diskMb = Number(body['diskMb']);
  const cpuPercent = Number(body['cpuPercent']);
  const nodeIdRaw = String(body['nodeId'] ?? '').trim();
  const eggIdRaw = body['eggId'] != null ? String(body['eggId']).trim() : '';
  if (!name || !Number.isFinite(memoryMb) || !Number.isFinite(diskMb) || !Number.isFinite(cpuPercent) || !nodeIdRaw) {
    return c.json({ error: 'Invalid payload (name, memoryMb, diskMb, cpuPercent, nodeId required)' }, 400);
  }
  let eggId: string | null = null;
  if (eggIdRaw) {
    const [egg] = await client`SELECT id, dockerImage FROM eggs WHERE id = ${eggIdRaw} LIMIT 1`;
    if (!egg) return c.json({ error: 'Egg not found' }, 404);
    eggId = egg.id as string;
    if (!image) image = String(egg.dockerImage || '').trim();
  }
  if (!image) return c.json({ error: 'image or eggId (with dockerImage) required' }, 400);

  const [tenant] = await client`SELECT * FROM tenants WHERE id = ${tenantId} LIMIT 1`;
  if (!tenant) return c.json({ error: 'Tenant not found' }, 404);
  const pkg = getPackageResources(cfg, tenant.packageId);
  const current = await client`SELECT memoryMb, diskMb, cpuPercent FROM servers WHERE tenantId = ${tenantId} AND status != 'deleted'`;
  const used = sumUsedResources(current as any[]);
  const rem = remainingResources(
    pkg,
    {
      memoryMb: tenant.extraMemoryMb,
      diskMb: tenant.extraDiskMb,
      cpuPercent: tenant.extraCpuPercent,
      serverSlots: tenant.extraServerSlots,
    },
    { memoryMb: used.memoryMb, diskMb: used.diskMb, cpuPercent: used.cpuPercent, servers: current.length }
  );
  if (memoryMb > rem.memoryMb || diskMb > rem.diskMb || cpuPercent > rem.cpuPercent || rem.serverSlots < 1) {
    return c.json({ error: 'Insufficient resources' }, 400);
  }

  const [node] = await client`SELECT id, baseUrl, tokenHash, status FROM nodes WHERE id = ${nodeIdRaw} LIMIT 1`;
  if (!node) return c.json({ error: 'Node not found' }, 404);
  if (node.status === 'draining' || node.status === 'offline') {
    return c.json({ error: 'Node is not available' }, 400);
  }

  const agentToken = String(body['agentToken'] ?? '').trim();
  if (!agentToken) {
    return c.json({ error: 'agentToken is required (node bearer token for this call)' }, 400);
  }
  const hashNodeToken = c.get('hashNodeToken');
  if (hashNodeToken(agentToken) !== node.tokenHash) {
    return c.json({ error: 'Invalid agent token for node' }, 403);
  }

  const agent = createAgentClient(node.baseUrl, agentToken);
  const id = randomUUID();
  const locationIdRaw = body['locationId'] != null ? String(body['locationId']).trim() : null;
  const allocationIdRaw = body['allocationId'] != null ? String(body['allocationId']).trim() : null;
  let allocationId: string | null = null;
  if (allocationIdRaw) {
    const [alloc] = await client`SELECT id, nodeId, serverId FROM allocations WHERE id = ${allocationIdRaw} LIMIT 1`;
    if (!alloc) return c.json({ error: 'Allocation not found' }, 404);
    if (alloc.nodeId !== node.id) return c.json({ error: 'Allocation does not belong to selected node' }, 400);
    if (alloc.serverId) return c.json({ error: 'Allocation already in use' }, 400);
    allocationId = alloc.id as string;
  }

  try {
    const created = await agent.createInstance({
      name,
      image,
      memoryMb,
      diskMb,
      cpuPercent,
    });
    if (!created.runtimeId) {
      return c.json({ error: 'Agent did not return runtimeId' }, 502);
    }
    await client`INSERT INTO servers ${client([
      {
        id,
        tenantId,
        nodeId: node.id,
        allocationId,
        eggId,
        runtimeId: created.runtimeId,
        name,
        image,
        memoryMb,
        diskMb,
        cpuPercent,
        locationId: locationIdRaw || null,
        status: created.status || 'pending',
      },
    ])}`;
    if (allocationId) {
      await client`UPDATE allocations SET serverId = ${id} WHERE id = ${allocationId}`;
    }
    const mqtt = c.get('mqtt') as AppEnv['Variables']['mqtt'];
    if (mqtt && typeof (mqtt as any).publishLiveUpdate === 'function') {
      try {
        await (mqtt as any).publishLiveUpdate({
          type: 'instance_created',
          tenantId,
          data: { id, nodeId: node.id, runtimeId: created.runtimeId, name },
          userId: r.sess.userId,
        });
      } catch { /* ignore */ }
    }
    await audit.log(r.sess.userId, 'account:update', 'user', { tenantId, metadata: { instanceCreated: id } });
    return c.json({ id, nodeId: node.id, runtimeId: created.runtimeId, name, status: created.status || 'pending' }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Agent error';
    return c.json({ error: msg }, 502);
  }
});

router.patch('/:tenantId/servers/:id', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const [srv] = await client`SELECT * FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const updates: Record<string, unknown> = {};
  if (body['name'] != null) {
    const name = String(body['name']).trim().slice(0, 128);
    if (!name) return c.json({ error: 'name cannot be empty' }, 400);
    updates.name = name;
  }
  if (body['locationId'] !== undefined) {
    updates.locationId = body['locationId'] ? String(body['locationId']).trim() : null;
  }
  if (body['eggId'] !== undefined) {
    const eid = body['eggId'] ? String(body['eggId']).trim() : null;
    if (eid) {
      const [egg] = await client`SELECT id, dockerImage FROM eggs WHERE id = ${eid} LIMIT 1`;
      if (!egg) return c.json({ error: 'Egg not found' }, 404);
      updates.eggId = egg.id;
      if (body['image'] == null && egg.dockerImage) updates.image = String(egg.dockerImage);
    } else {
      updates.eggId = null;
    }
  }
  if (body['image'] != null) updates.image = String(body['image']).trim().slice(0, 512);
  if (body['suspended'] !== undefined) updates.suspended = body['suspended'] ? 1 : 0;
  if (Object.keys(updates).length === 0) return c.json({ ok: true });
  updates.updatedAt = new Date();
  await client`UPDATE servers SET ${client(updates as any)} WHERE id = ${idParam}`;
  await audit.log(r.sess.userId, 'account:update', 'user', { tenantId: tenantIdParam, metadata: { serverUpdated: idParam, fields: Object.keys(updates) } });
  return c.json({ ok: true });
});

async function resolveNodeAgent(c: Context<AppEnv>, srv: Record<string, unknown>) {
  const nodeId = srv.nodeId as string | undefined;
  const runtimeId = srv.runtimeId as string | undefined;
  if (!nodeId || !runtimeId) return null;
  const token = getRuntimeNodeToken(nodeId);
  if (!token) return null;
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [node] = await client`SELECT baseUrl FROM nodes WHERE id = ${nodeId} LIMIT 1`;
  if (!node) return null;
  return { agent: createAgentClient(String(node.baseUrl), token), runtimeId };
}

router.get('/:tenantId/servers/:id/websocket', async (c: Context<AppEnv>) => {
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [srv] = await client`SELECT id FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  return c.json(
    issueConsoleTicket(c, {
      serverId: idParam,
      tenantId: tenantIdParam,
      userId: r.sess.userId,
      socketPath: `/api/tenants/${tenantIdParam}/servers/${idParam}/ws`,
    })
  );
});

router.get('/:tenantId/servers/:id/ws', async (c: Context<AppEnv>) => {
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [srv] = await client`SELECT * FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  return (await upgradeConsoleSocket(c, idParam, srv as Record<string, unknown>)) as any;
});

router.get('/:tenantId/servers/:id/resources', async (c: Context<AppEnv>) => {
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [srv] = await client`SELECT * FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  const linked = await resolveNodeAgent(c, srv as Record<string, unknown>);
  if (!linked) return c.json({ error: 'Server not linked to node/agent token' }, 400);
  try {
    const raw = await linked.agent.getInstanceResources(linked.runtimeId);
    return c.json(normalizeStats(raw, srv as Record<string, unknown>));
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'resources failed' }, 502);
  }
});

router.get('/:tenantId/servers/:id/status', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const [srv] = await client`SELECT * FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  const nodeId = srv.nodeId;
  const runtimeId = srv.runtimeId;
  if (typeof nodeId !== 'string' || typeof runtimeId !== 'string') {
    return c.json({ status: srv.status });
  }
  const nodeIdStr: string = nodeId;
  const runtimeIdStr: string = runtimeId;
  const agentToken = String(c.req.query('agentToken') ?? '').trim();
  if (!agentToken) return c.json({ error: 'agentToken query required' }, 400);
  const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${nodeIdStr} LIMIT 1`;
  if (!node) return c.json({ error: 'Node missing' }, 404);
  const hashNodeToken = c.get('hashNodeToken');
  if (hashNodeToken(agentToken) !== node.tokenHash) return c.json({ error: 'Invalid agent token' }, 403);
  try {
    const agent = createAgentClient(node.baseUrl, agentToken);
    const st = await agent.getInstanceStatus(runtimeIdStr);
    await client`UPDATE servers SET status = ${st.status}, updatedAt = NOW() WHERE id = ${idParam}`;
    return c.json({ status: st.status });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'status failed' }, 502);
  }
});

router.post('/:tenantId/servers/:id/power', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const action = String(body['action'] ?? '').trim().toLowerCase();
  if (!['start', 'stop', 'restart'].includes(action)) return c.json({ error: 'action must be start|stop|restart' }, 400);
  const [srv] = await client`SELECT * FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  if (srv.suspended) return c.json({ error: 'Server is suspended' }, 403);
  const nodeId = srv.nodeId;
  const runtimeId = srv.runtimeId;
  if (typeof nodeId !== 'string' || typeof runtimeId !== 'string') return c.json({ error: 'Server not linked to node/runtime' }, 400);
  const agentToken = String(body['agentToken'] ?? c.req.query('agentToken') ?? '').trim();
  if (!agentToken) return c.json({ error: 'agentToken required' }, 400);
  const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${nodeId} LIMIT 1`;
  if (!node) return c.json({ error: 'Node missing' }, 404);
  const hashNodeToken = c.get('hashNodeToken');
  if (hashNodeToken(agentToken) !== node.tokenHash) return c.json({ error: 'Invalid agent token' }, 403);
  try {
    const agent = createAgentClient(node.baseUrl, agentToken);
    if (action === 'start') await agent.startInstance(runtimeId);
    else if (action === 'stop') await agent.stopInstance(runtimeId);
    else await agent.restartInstance(runtimeId);
    const st = await agent.getInstanceStatus(runtimeId);
    await client`UPDATE servers SET status = ${st.status}, updatedAt = NOW() WHERE id = ${idParam}`;
    return c.json({ status: st.status });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'power action failed' }, 502);
  }
});

router.get('/:tenantId/servers/:id/subusers', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const [srv] = await client`SELECT id FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  const rows = await client`SELECT s.id, s.serverId, s.userId, s.permissions, s.createdAt, u.email, u.username FROM subusers s JOIN users u ON u.id = s.userId WHERE s.serverId = ${idParam} ORDER BY s.createdAt DESC`;
  return c.json({ items: rows });
});

router.post('/:tenantId/servers/:id/subusers', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const [srv] = await client`SELECT id FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const email = String(body['email'] ?? '').trim().toLowerCase();
  if (!email) return c.json({ error: 'email required' }, 400);
  const [u] = await client`SELECT id FROM users WHERE email = ${email} LIMIT 1`;
  if (!u) return c.json({ error: 'User not found' }, 404);
  const perms = Array.isArray(body['permissions']) ? body['permissions'].map((p: any) => String(p)) : [];
  try {
    const { randomUUID } = await import('node:crypto');
    const sid = randomUUID();
    await client`INSERT INTO subusers (id, serverId, userId, permissions) VALUES (${sid}, ${idParam}, ${u.id}, ${JSON.stringify(perms)}::json)`;
    await audit.log(r.sess.userId, 'account:update', 'user', { tenantId: tenantIdParam, metadata: { subuserAdded: u.id, serverId: idParam } });
    return c.json({ id: sid, serverId: idParam, userId: u.id, permissions: perms }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.get('/:tenantId/servers/:id/subusers/:subuserId', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  const subuserId = c.req.param('subuserId');
  const [row] = await client`SELECT s.id, s.serverId, s.userId, s.permissions, s.createdAt, u.email, u.username FROM subusers s JOIN users u ON u.id = s.userId WHERE s.id = ${subuserId} AND s.serverId = ${idParam} LIMIT 1`;
  if (!row) return c.json({ error: 'Not found' }, 404);
  return c.json({ attributes: row });
});

router.put('/:tenantId/servers/:id/subusers/:subuserId', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  const subuserId = c.req.param('subuserId');
  const [row] = await client`SELECT id FROM subusers WHERE id = ${subuserId} AND serverId = ${idParam} LIMIT 1`;
  if (!row) return c.json({ error: 'Not found' }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const perms = Array.isArray(body['permissions']) ? body['permissions'].map((p: any) => String(p)) : [];
  await client`UPDATE subusers SET permissions = ${JSON.stringify(perms)}::json, updatedAt = CURRENT_TIMESTAMP WHERE id = ${subuserId} AND serverId = ${idParam}`;
  await audit.log(r.sess.userId, 'account:update', 'user', { tenantId: tenantIdParam, serverId: idParam, metadata: { subuserUpdated: subuserId, serverId: idParam, permissions: perms } });
  return c.json({ ok: true });
});

router.get('/:tenantId/servers/:id/databases', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const [srv] = await client`SELECT id FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  const rows = await client`SELECT d.id, d.serverId, d.databaseHostId, d.databaseName, d.remote, d.username, d.maxConnections, d.createdAt, h.name as hostName, h.host, h.port FROM databases d JOIN database_hosts h ON h.id = d.databaseHostId WHERE d.serverId = ${idParam} ORDER BY d.createdAt DESC`;
  // Never expose the stored credential (encrypted or not) in list responses.
  const items = (rows as Array<Record<string, unknown>>).map(({ passwordEnc: _passwordEnc, ...row }) => row);
  return c.json({ items });
});

router.post('/:tenantId/servers/:id/databases', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const [srv] = await client`SELECT id FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const databaseHostId = String(body['databaseHostId'] ?? '').trim();
  const databaseName = String(body['databaseName'] ?? '').trim().slice(0, 64);
  const remote = String(body['remote'] ?? '%').trim().slice(0, 191) || '%';
  const username = String(body['username'] ?? '').trim().slice(0, 32);
  const password = String(body['password'] ?? '').trim();
  if (!databaseHostId || !databaseName || !username || !password) return c.json({ error: 'databaseHostId, databaseName, username, password required' }, 400);
  const cfg = c.get('config') as AppEnv['Variables']['config'];
  const passwordEnc = createCryptoService(cfg.security.encryptionKey).encrypt(password);
  const [host] = await client`SELECT id FROM database_hosts WHERE id = ${databaseHostId} LIMIT 1`;
  if (!host) return c.json({ error: 'Database host not found' }, 404);
  try {
    const { randomUUID } = await import('node:crypto');
    const did = randomUUID();
    await client`INSERT INTO databases (id, serverId, databaseHostId, databaseName, remote, username, passwordEnc) VALUES (${did}, ${idParam}, ${databaseHostId}, ${databaseName}, ${remote}, ${username}, ${passwordEnc})`;
    await audit.log(r.sess.userId, 'account:update', 'user', { tenantId: tenantIdParam, metadata: { databaseCreated: did, serverId: idParam } });
    return c.json({ id: did, serverId: idParam, databaseHostId, databaseName, remote, username }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.get('/:tenantId/servers/:id/backups', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const [srv] = await client`SELECT id FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  const rows = await client`SELECT id, serverId, name, uuid, disk, checksum, bytes, completedAt, isSuccessful, createdAt, updatedAt FROM backups WHERE serverId = ${idParam} ORDER BY createdAt DESC`;
  return c.json({ items: rows });
});

router.post('/:tenantId/servers/:id/backups', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const [srv] = await client`SELECT * FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const name = String(body['name'] ?? 'Backup').trim().slice(0, 191) || 'Backup';
  const ignoredFiles = Array.isArray(body['ignoredFiles']) ? body['ignoredFiles'] : null;
  const agentToken = String(body['agentToken'] ?? c.req.query('agentToken') ?? '').trim();
  try {
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID();
    const uuid = randomUUID();
    let disk = 'local';
    let isSuccessful = 0;
    let bytes: number | null = null;
    let checksum: string | null = null;
    let completedAt: Date | null = null;
    if (srv.nodeId && srv.runtimeId && agentToken) {
      const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${srv.nodeId} LIMIT 1`;
      if (!node) return c.json({ error: 'Node missing' }, 404);
      const hashNodeToken = c.get('hashNodeToken');
      if (hashNodeToken(agentToken) !== node.tokenHash) return c.json({ error: 'Invalid agent token' }, 403);
      const agent = createAgentClient(node.baseUrl, agentToken);
      if (!agent.createBackup) return c.json({ error: 'Agent does not support backups' }, 501);
      const res = await agent.createBackup(srv.runtimeId as string, { uuid, name, ignored: ignoredFiles });
      disk = String(res?.disk ?? 'agent');
      isSuccessful = res?.isSuccessful === false ? 0 : 1;
      bytes = typeof res?.bytes === 'number' ? res.bytes : (typeof res?.size === 'number' ? res.size : null);
      checksum = res?.checksum != null ? String(res.checksum) : null;
      if (res?.completedAt) completedAt = new Date(res.completedAt);
    }
    await client`INSERT INTO backups (id, serverId, name, uuid, ignoredFiles, disk, checksum, bytes, completedAt, isSuccessful) VALUES (${id}, ${idParam}, ${name}, ${uuid}, ${ignoredFiles ? JSON.stringify(ignoredFiles) : null}::json, ${disk}, ${checksum}, ${bytes}, ${completedAt}, ${isSuccessful})`;
    await audit.log(r.sess.userId, 'account:update', 'user', { tenantId: tenantIdParam, metadata: { backupCreated: id, serverId: idParam } });
    return c.json({ id, serverId: idParam, name, uuid, isSuccessful: !!isSuccessful, disk, checksum, bytes }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 502);
  }
});

router.get('/:tenantId/servers/:id/schedules', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const [srv] = await client`SELECT id FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  const rows = await client`SELECT id, serverId, name, cronMinute, cronHour, cronDayOfMonth, cronMonth, cronDayOfWeek, isActive, onlyWhenOnline, lastRunAt, nextRunAt, createdAt, updatedAt FROM schedules WHERE serverId = ${idParam} ORDER BY createdAt DESC`;
  return c.json({ items: rows });
});

router.post('/:tenantId/servers/:id/schedules', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const [srv] = await client`SELECT id FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const name = String(body['name'] ?? 'Schedule').trim().slice(0, 191) || 'Schedule';
  const cronMinute = String(body['cronMinute'] ?? '*');
  const cronHour = String(body['cronHour'] ?? '*');
  const cronDayOfMonth = String(body['cronDayOfMonth'] ?? '*');
  const cronMonth = String(body['cronMonth'] ?? '*');
  const cronDayOfWeek = String(body['cronDayOfWeek'] ?? '*');
  const nextRunAt = getNextCronDate({ minute: cronMinute, hour: cronHour, dayOfMonth: cronDayOfMonth, month: cronMonth, dayOfWeek: cronDayOfWeek });
  try {
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID();
    await client`INSERT INTO schedules (id, serverId, name, cronMinute, cronHour, cronDayOfMonth, cronMonth, cronDayOfWeek, isActive, onlyWhenOnline, nextRunAt) VALUES (${id}, ${idParam}, ${name}, ${cronMinute}, ${cronHour}, ${cronDayOfMonth}, ${cronMonth}, ${cronDayOfWeek}, ${body['isActive'] === false ? 0 : 1}, ${body['onlyWhenOnline'] ? 1 : 0}, ${nextRunAt})`;
    await audit.log(r.sess.userId, 'account:update', 'user', { tenantId: tenantIdParam, metadata: { scheduleCreated: id, serverId: idParam } });
    return c.json({ id, serverId: idParam, name }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.delete('/:tenantId/servers/:id/schedules/:scheduleId', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  const scheduleId = c.req.param('scheduleId');
  if (!idParam || !scheduleId) return c.json({ ok: true });
  await client`DELETE FROM schedules WHERE id = ${scheduleId} AND serverId = ${idParam}`;
  await audit.log(r.sess.userId, 'account:update', 'user', { tenantId: tenantIdParam, metadata: { scheduleDeleted: scheduleId, serverId: idParam } });
  return c.json({ ok: true });
});

router.get('/:tenantId/servers/:id/schedules/:scheduleId/tasks', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  const scheduleId = c.req.param('scheduleId');
  const [s] = await client`SELECT id FROM schedules WHERE id = ${scheduleId} AND serverId = ${idParam} LIMIT 1`;
  if (!s) return c.json({ error: 'Not found' }, 404);
  const rows = await client`SELECT id, scheduleId, sequenceId, action, payload, timeOffsetSeconds, continueOnFailure FROM schedule_tasks WHERE scheduleId = ${scheduleId} ORDER BY sequenceId ASC`;
  return c.json({ items: rows });
});

router.post('/:tenantId/servers/:id/schedules/:scheduleId/tasks', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  const scheduleId = c.req.param('scheduleId');
  const [s] = await client`SELECT id FROM schedules WHERE id = ${scheduleId} AND serverId = ${idParam} LIMIT 1`;
  if (!s) return c.json({ error: 'Not found' }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const action = String(body['action'] ?? '').trim().slice(0, 64);
  if (!action) return c.json({ error: 'action required' }, 400);
  const seq = Number(body['sequenceId'] ?? 1);
  try {
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID();
    await client`INSERT INTO schedule_tasks (id, scheduleId, sequenceId, action, payload, timeOffsetSeconds, continueOnFailure) VALUES (${id}, ${scheduleId}, ${seq}, ${action}, ${body['payload'] != null ? String(body['payload']) : null}, ${Number(body['timeOffsetSeconds'] ?? 0)}, ${body['continueOnFailure'] ? 1 : 0})`;
    return c.json({ id, scheduleId, action, sequenceId: seq }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.get('/:tenantId/servers/:id/schedules/:scheduleId', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  const scheduleId = c.req.param('scheduleId');
  const [row] = await client`SELECT id, serverId, name, cronMinute, cronHour, cronDayOfMonth, cronMonth, cronDayOfWeek, isActive, onlyWhenOnline, lastRunAt, nextRunAt, createdAt, updatedAt FROM schedules WHERE id = ${scheduleId} AND serverId = ${idParam} LIMIT 1`;
  if (!row) return c.json({ error: 'Not found' }, 404);
  return c.json({ attributes: row });
});

router.patch('/:tenantId/servers/:id/schedules/:scheduleId', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  const scheduleId = c.req.param('scheduleId');
  const [row] = await client`SELECT * FROM schedules WHERE id = ${scheduleId} AND serverId = ${idParam} LIMIT 1`;
  if (!row) return c.json({ error: 'Not found' }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const name = body['name'] != null ? String(body['name']).trim().slice(0, 191) : String(row.name);
  const cronMinute = body['cronMinute'] != null ? String(body['cronMinute']) : String(row.cronMinute);
  const cronHour = body['cronHour'] != null ? String(body['cronHour']) : String(row.cronHour);
  const cronDayOfMonth = body['cronDayOfMonth'] != null ? String(body['cronDayOfMonth']) : String(row.cronDayOfMonth);
  const cronMonth = body['cronMonth'] != null ? String(body['cronMonth']) : String(row.cronMonth);
  const cronDayOfWeek = body['cronDayOfWeek'] != null ? String(body['cronDayOfWeek']) : String(row.cronDayOfWeek);
  const isActive = body['isActive'] != null ? (body['isActive'] ? 1 : 0) : (row.isActive ? 1 : 0);
  const onlyWhenOnline = body['onlyWhenOnline'] != null ? (body['onlyWhenOnline'] ? 1 : 0) : (row.onlyWhenOnline ? 1 : 0);
  const nextRunAt = getNextCronDate({ minute: cronMinute, hour: cronHour, dayOfMonth: cronDayOfMonth, month: cronMonth, dayOfWeek: cronDayOfWeek });
  await client`UPDATE schedules SET name = ${name}, cronMinute = ${cronMinute}, cronHour = ${cronHour}, cronDayOfMonth = ${cronDayOfMonth}, cronMonth = ${cronMonth}, cronDayOfWeek = ${cronDayOfWeek}, isActive = ${isActive}, onlyWhenOnline = ${onlyWhenOnline}, nextRunAt = ${nextRunAt}, updatedAt = CURRENT_TIMESTAMP WHERE id = ${scheduleId} AND serverId = ${idParam}`;
  return c.json({ ok: true });
});

router.post('/:tenantId/servers/:id/schedules/:scheduleId/execute', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  const scheduleId = c.req.param('scheduleId');
  const [s] = await client`SELECT id FROM schedules WHERE id = ${scheduleId} AND serverId = ${idParam} LIMIT 1`;
  if (!s) return c.json({ error: 'Not found' }, 404);
  try {
    await executeScheduleNow(client as any, String(scheduleId));
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'execute failed' }, 502);
  }
});

router.get('/:tenantId/servers/:id/schedules/:scheduleId/tasks/:taskId', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const scheduleId = c.req.param('scheduleId');
  const taskId = c.req.param('taskId');
  const [row] = await client`SELECT * FROM schedule_tasks WHERE id = ${taskId} AND scheduleId = ${scheduleId} LIMIT 1`;
  if (!row) return c.json({ error: 'Not found' }, 404);
  return c.json({ attributes: row });
});

router.patch('/:tenantId/servers/:id/schedules/:scheduleId/tasks/:taskId', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const scheduleId = c.req.param('scheduleId');
  const taskId = c.req.param('taskId');
  const [row] = await client`SELECT * FROM schedule_tasks WHERE id = ${taskId} AND scheduleId = ${scheduleId} LIMIT 1`;
  if (!row) return c.json({ error: 'Not found' }, 404);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const action = body['action'] != null ? String(body['action']).trim().slice(0, 64) : String(row.action);
  const sequenceId = body['sequenceId'] != null ? Number(body['sequenceId']) : Number(row.sequenceId);
  const payload = body['payload'] != null ? String(body['payload']) : (row.payload as any);
  const timeOffsetSeconds = body['timeOffsetSeconds'] != null ? Number(body['timeOffsetSeconds']) : Number(row.timeOffsetSeconds ?? 0);
  const continueOnFailure = body['continueOnFailure'] != null ? (body['continueOnFailure'] ? 1 : 0) : (row.continueOnFailure ? 1 : 0);
  await client`UPDATE schedule_tasks SET action = ${action}, sequenceId = ${sequenceId}, payload = ${payload}, timeOffsetSeconds = ${timeOffsetSeconds}, continueOnFailure = ${continueOnFailure}, updatedAt = CURRENT_TIMESTAMP WHERE id = ${taskId} AND scheduleId = ${scheduleId}`;
  return c.json({ ok: true });
});

router.delete('/:tenantId/servers/:id/schedules/:scheduleId/tasks/:taskId', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const scheduleId = c.req.param('scheduleId');
  const taskId = c.req.param('taskId');
  await client`DELETE FROM schedule_tasks WHERE id = ${taskId} AND scheduleId = ${scheduleId}`;
  return c.json({ ok: true });
});

router.get('/:tenantId/servers/:id/files', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ error: 'Invalid id' }, 400);
  const [srv] = await client`SELECT * FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ error: 'Not found' }, 404);
  const agentToken = String(c.req.query('agentToken') ?? '').trim();
  if (!agentToken) return c.json({ error: 'agentToken query required' }, 400);
  if (typeof srv.nodeId !== 'string' || typeof srv.runtimeId !== 'string') return c.json({ error: 'Server not linked' }, 400);
  const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${srv.nodeId} LIMIT 1`;
  if (!node) return c.json({ error: 'Node missing' }, 404);
  const hashNodeToken = c.get('hashNodeToken');
  if (hashNodeToken(agentToken) !== node.tokenHash) return c.json({ error: 'Invalid agent token' }, 403);
  const path = String(c.req.query('path') ?? '/');
  try {
    const agent = createAgentClient(node.baseUrl, agentToken);
    if (!agent.listFiles) return c.json({ error: 'Agent does not support listFiles' }, 501);
    const data = await agent.listFiles(srv.runtimeId, path);
    return c.json(data);
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'listFiles failed' }, 502);
  }
});

router.post('/:tenantId/servers/:id/backups/:backupId/restore', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  const backupId = c.req.param('backupId');
  if (!idParam || !backupId) return c.json({ error: 'Invalid id' }, 400);
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const agentToken = String(body['agentToken'] ?? c.req.query('agentToken') ?? '').trim();
  const [bk] = await client`SELECT b.*, s.nodeId, s.runtimeId FROM backups b JOIN servers s ON s.id = b.serverId WHERE b.id = ${backupId} AND b.serverId = ${idParam} LIMIT 1`;
  if (!bk) return c.json({ error: 'Backup not found' }, 404);
  if (!bk.nodeId || !bk.runtimeId || !agentToken) return c.json({ error: 'agentToken and linked node required for restore' }, 400);
  const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${bk.nodeId} LIMIT 1`;
  if (!node) return c.json({ error: 'Node missing' }, 404);
  const hashNodeToken = c.get('hashNodeToken');
  if (hashNodeToken(agentToken) !== node.tokenHash) return c.json({ error: 'Invalid agent token' }, 403);
  try {
    const agent = createAgentClient(node.baseUrl, agentToken);
    if (!agent.restoreBackup) return c.json({ error: 'Agent does not support restoreBackup' }, 501);
    await agent.restoreBackup(bk.runtimeId as string, {
      backupUuid: bk.uuid,
      truncateDirectory: body['truncateDirectory'] === true,
      downloadUrl: body['downloadUrl'] ? String(body['downloadUrl']) : undefined,
      adapter: body['adapter'] ? String(body['adapter']) : undefined,
    });
    await audit.log(r.sess.userId, 'account:update', 'user', { tenantId: tenantIdParam, metadata: { backupRestored: backupId, serverId: idParam } });
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'restore failed' }, 502);
  }
});

router.delete('/:tenantId/servers/:id/backups/:backupId', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  const backupId = c.req.param('backupId');
  if (!idParam || !backupId) return c.json({ ok: true });
  const [bk] = await client`SELECT b.uuid, s.nodeId, s.runtimeId FROM backups b JOIN servers s ON s.id = b.serverId WHERE b.id = ${backupId} AND b.serverId = ${idParam} LIMIT 1`;
  const agentToken = String(c.req.query('agentToken') ?? '').trim();
  if (bk?.nodeId && bk?.runtimeId && agentToken) {
    const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${bk.nodeId} LIMIT 1`;
    if (node) {
      const hashNodeToken = c.get('hashNodeToken');
      if (hashNodeToken(agentToken) === node.tokenHash) {
        const agent = createAgentClient(node.baseUrl, agentToken);
        if (agent.deleteBackupAgent) {
          await agent.deleteBackupAgent(bk.runtimeId as string, String(bk.uuid)).catch(() => {});
        }
      }
    }
  }
  await client`DELETE FROM backups WHERE id = ${backupId} AND serverId = ${idParam}`;
  await audit.log(r.sess.userId, 'account:update', 'user', { tenantId: tenantIdParam, metadata: { backupDeleted: backupId, serverId: idParam } });
  return c.json({ ok: true });
});

router.delete('/:tenantId/servers/:id/databases/:dbId', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  const dbId = c.req.param('dbId');
  if (!idParam || !dbId) return c.json({ ok: true });
  await client`DELETE FROM databases WHERE id = ${dbId} AND serverId = ${idParam}`;
  await audit.log(r.sess.userId, 'account:update', 'user', { tenantId: tenantIdParam, metadata: { databaseDeleted: dbId, serverId: idParam } });
  return c.json({ ok: true });
});

router.delete('/:tenantId/servers/:id/subusers/:subuserId', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ error: 'Invalid tenantId' }, 400);
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  const subuserId = c.req.param('subuserId');
  if (!idParam || !subuserId) return c.json({ ok: true });
  await client`DELETE FROM subusers WHERE id = ${subuserId} AND serverId = ${idParam}`;
  await audit.log(r.sess.userId, 'account:update', 'user', { tenantId: tenantIdParam, metadata: { subuserRemoved: subuserId, serverId: idParam } });
  return c.json({ ok: true });
});

router.delete('/:tenantId/servers/:id', async (c) => {
  const { client } = c.get('db') as any;
  const audit = c.get('audit');
  const tenantIdParam = c.req.param('tenantId');
  if (!tenantIdParam) return c.json({ ok: true });
  const r = await requireMember(c, tenantIdParam);
  if (!r) return c.json({ error: 'Forbidden' }, 403);
  const idParam = c.req.param('id');
  if (!idParam) return c.json({ ok: true });
  const [srv] = await client`SELECT * FROM servers WHERE id = ${idParam} AND tenantId = ${tenantIdParam} LIMIT 1`;
  if (!srv) return c.json({ ok: true });
  const nodeId = srv.nodeId as string | null | undefined;
  const runtimeId = srv.runtimeId as string | null | undefined;
  if (nodeId && runtimeId) {
    const agentToken = String(c.req.query('agentToken') ?? '').trim();
    if (!agentToken) return c.json({ error: 'agentToken query required to delete on node' }, 400);
    const [node] = await client`SELECT baseUrl, tokenHash FROM nodes WHERE id = ${nodeId} LIMIT 1`;
    if (node) {
      const hashNodeToken = c.get('hashNodeToken');
      if (hashNodeToken(agentToken) !== node.tokenHash) return c.json({ error: 'Invalid agent token' }, 403);
      try {
        const agent = createAgentClient(node.baseUrl, agentToken);
        await agent.deleteInstance(runtimeId);
      } catch (e) {
        return c.json({ error: e instanceof Error ? e.message : 'agent delete failed' }, 502);
      }
    }
  }
  if (srv.allocationId) {
    await client`UPDATE allocations SET serverId = null WHERE id = ${srv.allocationId}`;
  }
  await client`DELETE FROM servers WHERE id = ${idParam}`;
  const mqtt = c.get('mqtt') as AppEnv['Variables']['mqtt'];
  if (mqtt && typeof (mqtt as any).publishLiveUpdate === 'function') {
    try {
      await (mqtt as any).publishLiveUpdate({
        type: 'instance_deleted',
        tenantId: tenantIdParam,
        data: { id: idParam, runtimeId: srv.runtimeId },
        userId: r.sess.userId,
      });
    } catch { /* ignore */ }
  }
  await audit.log(r.sess.userId, 'account:update', 'user', { tenantId: tenantIdParam, metadata: { instanceDeleted: idParam } });
  return c.json({ ok: true });
});

export default router;
