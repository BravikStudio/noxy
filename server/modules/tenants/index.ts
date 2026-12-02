/**
 * Tenants Router
 * Tenant lifecycle, membership, resources, and Pterodactyl account management.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppEnv } from '../../lib/hono-env';
import type { TenantRecord } from '../../../types/index';
import { randomUUID } from 'node:crypto';
import { getPackageResources, remainingResources, sumUsedResources } from '../../lib/resources';
import { parsePageParams, buildPageMeta } from '../../lib/pagination';

const router = new Hono<AppEnv>();

// [manifest] Metadata for the Tenants module.
export const manifest = {
  name: 'Tenants',
  author: 'Noxy',
  targetVersion: '15.0.0',
  description: 'Tenant management routes (includes egg catalog)',
} as const;

/**
 * Verify bearer session and return the session record or null.
 */
/**
 * Verify bearer session and return the session record or null.
 */
async function requireAuth(c: Context<AppEnv>) {
  const sessions = c.get('sessions');
  const auth = c.req.header('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const sess = await sessions.verify(token as string);
  return sess;
}

// [GET /tenants] Lists tenants for the current user.
router.get('/', async (c: Context<AppEnv>) => {
  const sess = await requireAuth(c);
  if (!sess) return c.json({ error: 'Unauthorized' }, 401);
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT t.* , tm.role FROM tenants t JOIN tenant_members tm ON tm.tenantId = t.id WHERE tm.userId = ${sess.userId} ORDER BY t.createdAt DESC`;
  return c.json({ items: rows });
});

// [POST /tenants] Creates a tenant (no external panel account).
router.post('/', async (c) => {
  const cfg = c.get('config') as AppEnv['Variables']['config'];
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const { client } = (c.get('db') as AppEnv['Variables']['db']);
  const sess = await requireAuth(c);
  if (!sess) return c.json({ error: 'Unauthorized' }, 401);
  const body = await c.req.json().catch(() => ({}));
  const name = String(body?.name || 'New Tenant').slice(0, 64);
  const packageId = String(body?.packageId || cfg.packages?.defaultPackage || 'default');

  const maxTenants = cfg.packages?.maxTenantsDefault ?? 2;
  const [{ count }] = await client`SELECT COUNT(*) as count FROM tenant_members WHERE userId = ${sess.userId}` as any;
  if (Number(count) >= maxTenants) return c.json({ error: 'Tenant limit reached' }, 403);

  const id = randomUUID();
  await client`INSERT INTO tenants ${client([{ id, name, ownerUserId: sess.userId, packageId, extraMemoryMb: 0, extraDiskMb: 0, extraCpuPercent: 0, extraServerSlots: 0 }])}`;
  await client`INSERT INTO tenant_members ${client([{ tenantId: id, userId: sess.userId, role: 'owner' }])}`;

  const mqtt = c.get('mqtt') as AppEnv['Variables']['mqtt'];
  if (mqtt && typeof (mqtt as any).publishLiveUpdate === 'function') {
    try {
      await (mqtt as any).publishLiveUpdate({
        type: 'tenant_created',
        tenantId: id,
        data: { id, name, packageId, ownerUserId: sess.userId },
        userId: sess.userId,
      });
    } catch { /* ignore */ }
  }

  await audit.log(sess.userId, 'account:update', 'user', { tenantId: id, metadata: { tenantCreated: id } });
  return c.json({ id, name, packageId });
});

// [POST /:tenantId/members] Adds a member (userId) to the tenant as role 'user'. Owner only.
router.post('/:tenantId/members', async (c) => {
  const { client } = (c.get('db') as AppEnv['Variables']['db']);
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const cfg = c.get('config') as AppEnv['Variables']['config'];
  const sess = await requireAuth(c);
  if (!sess) return c.json({ error: 'Unauthorized' }, 401);
  const tenantId = c.req.param('tenantId');
  const body = await c.req.json().catch(() => ({}));
  const userId = String(body?.userId || '');
  const [m] = await client`SELECT role FROM tenant_members WHERE tenantId = ${tenantId} AND userId = ${sess.userId} LIMIT 1`;
  if (!m || m.role !== 'owner') return c.json({ error: 'Forbidden' }, 403);
  // Add member as user
  await client`INSERT OR IGNORE INTO tenant_members ${client([{ tenantId, userId, role: 'user' }])}`;
  
  // Publish live update
  const mqtt = c.get('mqtt') as AppEnv['Variables']['mqtt'];
  if (mqtt) {
    await mqtt.publishLiveUpdate({
      type: 'member_added',
      tenantId,
      data: { userId, role: 'user' },
      userId: sess.userId
    });
  }
  
  await audit.log(sess.userId, 'account:update', 'user', { tenantId, metadata: { tenantMemberAdded: userId } });
  return c.json({ ok: true });
});

// [GET /:tenantId/members] Lists members and roles for a tenant.
router.get('/:tenantId/members', async (c) => {
  const { client } = (c.get('db') as AppEnv['Variables']['db']);
  const sess = await requireAuth(c);
  if (!sess) return c.json({ error: 'Unauthorized' }, 401);
  const tenantId = c.req.param('tenantId');
  const [m] = await client`SELECT role FROM tenant_members WHERE tenantId = ${tenantId} AND userId = ${sess.userId} LIMIT 1`;
  if (!m) return c.json({ error: 'Forbidden' }, 403);
  const rows = await client`SELECT tm.userId, tm.role, u.email, u.username FROM tenant_members tm JOIN users u ON u.id = tm.userId WHERE tm.tenantId = ${tenantId}`;
  return c.json({ items: rows });
});

router.get('/:tenantId/audit', async (c) => {
  const { client } = (c.get('db') as AppEnv['Variables']['db']);
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const sessions = c.get('sessions') as AppEnv['Variables']['sessions'];
  const tenantId = c.req.param('tenantId');
  const auth = c.req.header('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return c.json({ error: 'Unauthorized' }, 401);
  const sess = await sessions.verify(token as string);
  if (!sess) return c.json({ error: 'Unauthorized' }, 401);
  const [member] = await client`SELECT role FROM tenant_members WHERE tenantId = ${tenantId} AND userId = ${sess.userId} LIMIT 1`;
  if (!member) return c.json({ error: 'Forbidden' }, 403);

  const { page, pageSize } = parsePageParams(new URL(c.req.url).searchParams);
  const result = await audit.listForTenant(tenantId, page, pageSize);
  const items = result.items.map((item) => ({
    id: item.id,
    action: item.action,
    actorType: item.actorType,
    ip: item.ip,
    userAgent: item.userAgent,
    metadata: item.metadata,
    createdAt: item.createdAt,
    tenantId: item.tenantId,
    actorEmail: item.actorEmail,
    actorUsername: item.actorUsername,
  }));
  return c.json({ items, meta: buildPageMeta(items, page, pageSize, result.total) });
});

router.post('/:tenantId/members/by-email', async (c) => {
  const { client } = (c.get('db') as AppEnv['Variables']['db']);
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const sess = await requireAuth(c);
  if (!sess) return c.json({ error: 'Unauthorized' }, 401);
  const tenantId = c.req.param('tenantId');
  const [m] = await client`SELECT role FROM tenant_members WHERE tenantId = ${tenantId} AND userId = ${sess.userId} LIMIT 1`;
  if (!m || m.role !== 'owner') return c.json({ error: 'Forbidden' }, 403);
  const body = await c.req.json().catch(() => ({}));
  const email = String(body?.email || '').toLowerCase();
  const [u] = await client`SELECT id FROM users WHERE email = ${email} LIMIT 1`;
  if (!u) return c.json({ error: 'User not found' }, 404);
  await client`INSERT OR IGNORE INTO tenant_members ${client([{ tenantId, userId: u.id, role: 'user' }])}`;
  await audit.log(sess.userId, 'account:update', 'user', { tenantId, metadata: { tenantMemberAdded: u.id } });
  return c.json({ ok: true });
});

// [GET /:tenantId/resources] Returns package, extra, used, and remaining resources for a tenant.
router.get('/:tenantId/resources', async (c) => {
  const cfg = c.get('config') as AppEnv['Variables']['config'];
  const { client } = (c.get('db') as AppEnv['Variables']['db']);
  const sess = await requireAuth(c);
  if (!sess) return c.json({ error: 'Unauthorized' }, 401);
  const tenantId = c.req.param('tenantId');
  const [m] = await client`SELECT 1 FROM tenant_members WHERE tenantId = ${tenantId} AND userId = ${sess.userId} LIMIT 1`;
  if (!m) return c.json({ error: 'Forbidden' }, 403);
  const [t] = await client`SELECT id, name, ownerUserId, packageId, extraMemoryMb, extraDiskMb, extraCpuPercent, extraServerSlots, createdAt, updatedAt FROM tenants WHERE id = ${tenantId} LIMIT 1` as any as TenantRecord[];
  const pkg = getPackageResources(cfg, t.packageId);
  const current = await client`SELECT memoryMb, diskMb, cpuPercent FROM servers WHERE tenantId = ${tenantId}`;
  const used = sumUsedResources(current);
  const rem = remainingResources(pkg, { memoryMb: t.extraMemoryMb, diskMb: t.extraDiskMb, cpuPercent: t.extraCpuPercent, serverSlots: t.extraServerSlots }, { memoryMb: used.memoryMb, diskMb: used.diskMb, cpuPercent: used.cpuPercent, servers: current.length });
  return c.json({ package: pkg, extra: { memoryMb: t.extraMemoryMb, diskMb: t.extraDiskMb, cpuPercent: t.extraCpuPercent, serverSlots: t.extraServerSlots }, used: { ...used, servers: current.length }, remaining: rem });
});

router.get('/:tenantId/nests', async (c) => {
  const { client } = (c.get('db') as AppEnv['Variables']['db']);
  const sess = await requireAuth(c);
  if (!sess) return c.json({ error: 'Unauthorized' }, 401);
  const tenantId = c.req.param('tenantId');
  const [m] = await client`SELECT 1 FROM tenant_members WHERE tenantId = ${tenantId} AND userId = ${sess.userId} LIMIT 1`;
  if (!m) return c.json({ error: 'Forbidden' }, 403);
  const nests = await client`SELECT id, uuid, name, description FROM nests ORDER BY name ASC`;
  const eggs = await client`SELECT id, uuid, nestId, name, description, dockerImage FROM eggs ORDER BY name ASC`;
  const byNest: Record<string, any[]> = {};
  for (const e of eggs as any[]) {
    const nid = String(e.nestId);
    if (!byNest[nid]) byNest[nid] = [];
    byNest[nid].push(e);
  }
  const items = (nests as any[]).map((n) => ({ ...n, eggs: byNest[String(n.id)] || [] }));
  return c.json({ items });
});

router.delete('/:tenantId/members/:userId', async (c) => {
  const { client } = (c.get('db') as AppEnv['Variables']['db']);
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const sess = await requireAuth(c);
  if (!sess) return c.json({ error: 'Unauthorized' }, 401);
  const tenantId = c.req.param('tenantId');
  const userId = c.req.param('userId');
  const [m] = await client`SELECT role FROM tenant_members WHERE tenantId = ${tenantId} AND userId = ${sess.userId} LIMIT 1`;
  if (!m || m.role !== 'owner') return c.json({ error: 'Forbidden' }, 403);
  await client`DELETE FROM tenant_members WHERE tenantId = ${tenantId} AND userId = ${userId}`;
  
  // Publish live update
  const mqtt = c.get('mqtt') as AppEnv['Variables']['mqtt'];
  if (mqtt) {
    await mqtt.publishLiveUpdate({
      type: 'member_removed',
      tenantId,
      data: { userId },
      userId: sess.userId
    });
  }
  
  await audit.log(sess.userId, 'account:update', 'user', { tenantId, metadata: { tenantMemberRemoved: userId } });
  return c.json({ ok: true });
});

router.post('/:tenantId/transfer', async (c) => {
  const { client } = (c.get('db') as AppEnv['Variables']['db']);
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const sess = await requireAuth(c);
  if (!sess) return c.json({ error: 'Unauthorized' }, 401);
  const tenantId = c.req.param('tenantId');
  const body = await c.req.json().catch(() => ({}));
  const newOwnerUserId = String(body?.userId || '');
  const [m] = await client`SELECT role FROM tenant_members WHERE tenantId = ${tenantId} AND userId = ${sess.userId} LIMIT 1`;
  if (!m || m.role !== 'owner') return c.json({ error: 'Forbidden' }, 403);
  const [exists] = await client`SELECT 1 FROM tenant_members WHERE tenantId = ${tenantId} AND userId = ${newOwnerUserId} LIMIT 1`;
  if (!exists) return c.json({ error: 'New owner must be a member' }, 400);
  await client`UPDATE tenants SET ownerUserId = ${newOwnerUserId} WHERE id = ${tenantId}`;
  await client`UPDATE tenant_members SET role = 'user' WHERE tenantId = ${tenantId} AND userId = ${sess.userId}`;
  await client`UPDATE tenant_members SET role = 'owner' WHERE tenantId = ${tenantId} AND userId = ${newOwnerUserId}`;
  await audit.log(sess.userId, 'account:update', 'user', { tenantId, metadata: { tenantOwnerTransferredTo: newOwnerUserId } });
  return c.json({ ok: true });
});

router.delete('/:tenantId', async (c) => {
  const { client } = (c.get('db') as AppEnv['Variables']['db']);
  const audit = c.get('audit') as AppEnv['Variables']['audit'];
  const sess = await requireAuth(c);
  if (!sess) return c.json({ error: 'Unauthorized' }, 401);
  const tenantId = c.req.param('tenantId');
  const [m] = await client`SELECT role FROM tenant_members WHERE tenantId = ${tenantId} AND userId = ${sess.userId} LIMIT 1`;
  if (!m || m.role !== 'owner') return c.json({ error: 'Forbidden' }, 403);
  await client`DELETE FROM servers WHERE tenantId = ${tenantId}`;
  await client`DELETE FROM tenants WHERE id = ${tenantId}`;
  const mqtt = c.get('mqtt') as AppEnv['Variables']['mqtt'];
  if (mqtt && typeof (mqtt as any).publishLiveUpdate === 'function') {
    try {
      await (mqtt as any).publishLiveUpdate({
        type: 'tenant_deleted',
        tenantId,
        data: { tenantId },
        userId: sess.userId,
      });
    } catch { /* ignore */ }
  }
  await audit.log(sess.userId, 'account:update', 'user', { tenantId, metadata: { tenantDeleted: tenantId } });
  return c.json({ ok: true });
});

export default router;


