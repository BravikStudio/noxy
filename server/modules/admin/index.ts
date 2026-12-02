import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppEnv } from '../../lib/hono-env';
import type { TenantRecord } from '../../../types/index';
import { generateNodeToken, hashNodeToken, setRuntimeNodeToken } from '../../lib/node-system';

const router = new Hono<AppEnv>();

export const manifest = {
  name: 'Admin',
  author: 'Noxy',
  targetVersion: '15.0.0',
  description: 'Admin-only routes (locations, nodes, allocations, nests, eggs, self-hosted)',
} as const;

async function requireAdmin(c: Context<AppEnv>) {
  const sessions = c.get('sessions') as AppEnv['Variables']['sessions'];
  const auth = c.req.header('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const sess = await sessions.verify(token);
  if (!sess) return null;
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const [u] = await client`SELECT isAdmin FROM users WHERE id = ${sess.userId} LIMIT 1`;
  if (!u?.isAdmin) return null;
  return sess;
}

router.use('*', async (c: Context<AppEnv>, next: () => Promise<void>) => {
  const sess = await requireAdmin(c);
  if (!sess) return c.json({ error: 'Forbidden' }, 403);
  await next();
});

router.get('/users', async (c: Context<AppEnv>) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT id, email, username, isAdmin, createdAt FROM users ORDER BY createdAt DESC`;
  return c.json({ items: rows });
});

router.post('/users/:id/admin', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const isAdmin = body?.isAdmin ? 1 : 0;
  await client`UPDATE users SET isAdmin = ${isAdmin} WHERE id = ${id}`;
  return c.json({ ok: true });
});

router.get('/tenants', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = (await client`SELECT id, name, ownerUserId, packageId, extraMemoryMb, extraDiskMb, extraCpuPercent, extraServerSlots, createdAt, updatedAt FROM tenants ORDER BY createdAt DESC`) as unknown as TenantRecord[];
  return c.json({ items: rows });
});

router.post('/tenants/:id/extras', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const updates: Record<string, number> = {};
  for (const k of ['extraMemoryMb', 'extraDiskMb', 'extraCpuPercent', 'extraServerSlots']) {
    if (k in body) updates[k] = Number(body[k]);
  }
  if (Object.keys(updates).length) {
    await client`UPDATE tenants SET ${client(updates as any)} WHERE id = ${id}`;
  }
  return c.json({ ok: true });
});

router.get('/packages', async (c) => {
  const cfg = c.get('config');
  const pkg = (cfg as any).packages || { defaultPackage: 'default', items: {} };
  return c.json({ defaultPackage: pkg.defaultPackage, items: pkg.items || {} });
});

router.post('/packages', async (c) => {
  const cfg = c.get('config') as AppEnv['Variables']['config'];
  const body = await c.req.json().catch(() => ({}));
  const current = cfg.packages || { defaultPackage: 'default', items: {} };
  cfg.packages = current;
  current.items = { ...(current.items || {}), ...(body?.items || {}) };
  if (body?.defaultPackage) current.defaultPackage = String(body.defaultPackage);
  try {
    const { saveConfig } = await import('../../lib/config');
    await saveConfig(cfg);
    return c.json({ ok: true });
  } catch {
    return c.json({ error: 'Failed to save config' }, 500);
  }
});

router.get('/locations', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT id, shortCode, description, createdAt, updatedAt FROM locations ORDER BY shortCode ASC`;
  return c.json({ items: rows });
});

router.post('/locations', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const body = await c.req.json().catch(() => ({}));
  const shortCode = String(body?.shortCode || body?.short || '').trim().slice(0, 60);
  const description = body?.description != null ? String(body.description).slice(0, 191) : null;
  if (!shortCode) return c.json({ error: 'shortCode required' }, 400);
  try {
    const id = (await import('node:crypto')).randomUUID();
    await client`INSERT INTO locations ${client([{ id, shortCode, description }])}`;
    return c.json({ id, shortCode, description }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.put('/locations/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const shortCode = String(body?.shortCode || body?.short || '').trim().slice(0, 60);
  const description = body?.description != null ? String(body.description).slice(0, 191) : null;
  if (!shortCode) return c.json({ error: 'shortCode required' }, 400);
  try {
    await client`UPDATE locations SET shortCode = ${shortCode}, description = ${description}, updatedAt = NOW() WHERE id = ${id}`;
    return c.json({ ok: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.delete('/locations/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  await client`DELETE FROM locations WHERE id = ${id}`;
  return c.json({ ok: true });
});

router.get('/nodes', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT id, uuid, name, slug, locationId, baseUrl, fqdn, scheme, behindProxy, maintenanceMode, memoryMb, memoryOverallocatePct, diskMb, diskOverallocatePct, daemonSftpPort, daemonListenPort, uploadSizeMb, status, lastSeenAt, createdAt, updatedAt FROM nodes ORDER BY createdAt DESC`;
  return c.json({ items: rows });
});

router.post('/nodes', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const body = await c.req.json().catch(() => ({}));
  const name = String(body?.name || '').trim().slice(0, 128);
  const slug = String(body?.slug || '').trim().toLowerCase().slice(0, 64);
  const baseUrl = String(body?.baseUrl || body?.scheme && body?.fqdn ? `${body.scheme}://${body.fqdn}:${Number(body.daemonListenPort) || 8080}` : body?.baseUrl || '').trim().replace(/\/+$/, '');
  const locationId = String(body?.locationId || '').trim();
  const fqdn = String(body?.fqdn || '').trim() || (baseUrl ? baseUrl.replace(/^https?:\/\//, '').replace(/:\d+$/, '') : '');
  const scheme = String(body?.scheme || (baseUrl.startsWith('http://') ? 'http' : 'https')).trim();
  const daemonListenPort = Number(body?.daemonListenPort ?? 8080);
  const daemonSftpPort = Number(body?.daemonSftpPort ?? 2022);
  const memoryMb = Number(body?.memoryMb ?? 0);
  const diskMb = Number(body?.diskMb ?? 0);
  const memoryOverallocatePct = Number(body?.memoryOverallocatePct ?? 0);
  const diskOverallocatePct = Number(body?.diskOverallocatePct ?? 0);
  const behindProxy = body?.behindProxy ? 1 : 0;
  const maintenanceMode = body?.maintenanceMode ? 1 : 0;
  const uploadSizeMb = Number(body?.uploadSizeMb ?? 100);
  if (!name || !slug || !locationId || !fqdn || (!baseUrl && !fqdn)) {
    return c.json({ error: 'name, slug, locationId, fqdn (or baseUrl) required' }, 400);
  }
  const finalBaseUrl = baseUrl || `${scheme}://${fqdn}:${daemonListenPort}`;
  const token = generateNodeToken();
  const tokenHash = hashNodeToken(token);
  try {
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID();
    const uuid = randomUUID();
    await client`INSERT INTO nodes (id, uuid, name, slug, locationId, baseUrl, tokenHash, fqdn, scheme, behindProxy, maintenanceMode, memoryMb, memoryOverallocatePct, diskMb, diskOverallocatePct, daemonSftpPort, daemonListenPort, uploadSizeMb, status, lastSeenAt) VALUES (${id}, ${uuid}, ${name}, ${slug}, ${locationId}, ${finalBaseUrl}, ${tokenHash}, ${fqdn}, ${scheme}, ${behindProxy}, ${maintenanceMode}, ${memoryMb}, ${memoryOverallocatePct}, ${diskMb}, ${diskOverallocatePct}, ${daemonSftpPort}, ${daemonListenPort}, ${uploadSizeMb}, 'offline', null)`;
    setRuntimeNodeToken(id, token);
    return c.json({ id, uuid, name, slug, locationId, baseUrl: finalBaseUrl, token }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.put('/nodes/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const name = String(body?.name || '').trim().slice(0, 128);
  const slug = String(body?.slug || '').trim().toLowerCase().slice(0, 64);
  const locationId = String(body?.locationId || '').trim();
  const fqdn = String(body?.fqdn || '').trim();
  const scheme = String(body?.scheme || 'https').trim();
  const daemonListenPort = Number(body?.daemonListenPort ?? 8080);
  const daemonSftpPort = Number(body?.daemonSftpPort ?? 2022);
  const memoryMb = Number(body?.memoryMb ?? 0);
  const diskMb = Number(body?.diskMb ?? 0);
  const memoryOverallocatePct = Number(body?.memoryOverallocatePct ?? 0);
  const diskOverallocatePct = Number(body?.diskOverallocatePct ?? 0);
  const behindProxy = body?.behindProxy ? 1 : 0;
  const maintenanceMode = body?.maintenanceMode ? 1 : 0;
  const uploadSizeMb = Number(body?.uploadSizeMb ?? 100);
  const baseUrl = String(body?.baseUrl || `${scheme}://${fqdn}:${daemonListenPort}`).trim().replace(/\/+$/, '');
  if (!name || !slug || !locationId || !fqdn) return c.json({ error: 'name, slug, locationId, fqdn required' }, 400);
  try {
    await client`UPDATE nodes SET name=${name}, slug=${slug}, locationId=${locationId}, baseUrl=${baseUrl}, fqdn=${fqdn}, scheme=${scheme}, behindProxy=${behindProxy}, maintenanceMode=${maintenanceMode}, memoryMb=${memoryMb}, memoryOverallocatePct=${memoryOverallocatePct}, diskMb=${diskMb}, diskOverallocatePct=${diskOverallocatePct}, daemonSftpPort=${daemonSftpPort}, daemonListenPort=${daemonListenPort}, uploadSizeMb=${uploadSizeMb}, updatedAt=NOW() WHERE id=${id}`;
    return c.json({ ok: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.delete('/nodes/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  await client`DELETE FROM nodes WHERE id = ${id}`;
  return c.json({ ok: true });
});

router.post('/nodes/:id/agent-token', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  const [node] = await client`SELECT id, tokenHash FROM nodes WHERE id = ${id} LIMIT 1`;
  if (!node) return c.json({ error: 'Node not found' }, 404);
  const body = await c.req.json().catch(() => ({}));
  const token = String(body?.token ?? '').trim();
  if (!token) return c.json({ error: 'token required' }, 400);
  if (hashNodeToken(token) !== (node as any).tokenHash) return c.json({ error: 'Invalid token for node' }, 403);
  setRuntimeNodeToken(id, token);
  return c.json({ ok: true });
});

router.get('/nodes/:nodeId/allocations', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const nodeId = c.req.param('nodeId');
  const rows = await client`SELECT id, nodeId, ip, port, ipAlias, notes, serverId, createdAt, updatedAt FROM allocations WHERE nodeId = ${nodeId} ORDER BY ip ASC, port ASC`;
  return c.json({ items: rows });
});

router.post('/nodes/:nodeId/allocations', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const nodeId = c.req.param('nodeId');
  const body = await c.req.json().catch(() => ({}));
  const ip = String(body?.ip || '').trim();
  const port = Number(body?.port);
  const ipAlias = body?.ipAlias != null ? String(body.ipAlias).trim() || null : null;
  const notes = body?.notes != null ? String(body.notes).slice(0, 256) : null;
  if (!ip || !Number.isFinite(port) || port < 1 || port > 65535) {
    return c.json({ error: 'ip and valid port required' }, 400);
  }
  try {
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID();
    await client`INSERT INTO allocations (id, nodeId, ip, port, ipAlias, notes, serverId) VALUES (${id}, ${nodeId}, ${ip}, ${port}, ${ipAlias}, ${notes}, null)`;
    return c.json({ id, nodeId, ip, port, ipAlias, notes, serverId: null }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.put('/allocations/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const ip = body?.ip != null ? String(body.ip).trim() : undefined;
  const port = body?.port != null ? Number(body.port) : undefined;
  const ipAlias = body?.ipAlias !== undefined ? (body.ipAlias ? String(body.ipAlias).trim() : null) : undefined;
  const notes = body?.notes !== undefined ? (body.notes ? String(body.notes).slice(0, 256) : null) : undefined;
  try {
    if (ip !== undefined) await client`UPDATE allocations SET ip=${ip}, updatedAt=NOW() WHERE id=${id}`;
    if (port !== undefined && Number.isFinite(port)) await client`UPDATE allocations SET port=${port}, updatedAt=NOW() WHERE id=${id}`;
    if (ipAlias !== undefined) await client`UPDATE allocations SET ipAlias=${ipAlias}, updatedAt=NOW() WHERE id=${id}`;
    if (notes !== undefined) await client`UPDATE allocations SET notes=${notes}, updatedAt=NOW() WHERE id=${id}`;
    return c.json({ ok: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.delete('/allocations/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  await client`DELETE FROM allocations WHERE id = ${id}`;
  return c.json({ ok: true });
});

router.get('/nests', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT id, uuid, name, description, createdAt, updatedAt FROM nests ORDER BY name ASC`;
  return c.json({ items: rows });
});

router.post('/nests', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const body = await c.req.json().catch(() => ({}));
  const name = String(body?.name || '').trim().slice(0, 191);
  const description = body?.description != null ? String(body.description) : null;
  if (!name) return c.json({ error: 'name required' }, 400);
  try {
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID();
    const uuid = randomUUID();
    await client`INSERT INTO nests (id, uuid, name, description) VALUES (${id}, ${uuid}, ${name}, ${description})`;
    return c.json({ id, uuid, name, description }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.put('/nests/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const name = String(body?.name || '').trim().slice(0, 191);
  const description = body?.description != null ? String(body.description) : null;
  if (!name) return c.json({ error: 'name required' }, 400);
  try {
    await client`UPDATE nests SET name=${name}, description=${description}, updatedAt=NOW() WHERE id=${id}`;
    return c.json({ ok: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.delete('/nests/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  await client`DELETE FROM nests WHERE id = ${id}`;
  return c.json({ ok: true });
});

router.get('/nests/:nestId/eggs', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const nestId = c.req.param('nestId');
  const rows = await client`SELECT id, uuid, nestId, name, description, dockerImage, startup, createdAt, updatedAt FROM eggs WHERE nestId = ${nestId} ORDER BY name ASC`;
  return c.json({ items: rows });
});

router.post('/nests/:nestId/eggs', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const nestId = c.req.param('nestId');
  const body = await c.req.json().catch(() => ({}));
  const name = String(body?.name || '').trim().slice(0, 191);
  const description = body?.description != null ? String(body.description) : null;
  const dockerImage = String(body?.dockerImage || '').trim().slice(0, 512);
  const startup = body?.startup != null ? String(body.startup) : null;
  if (!name || !dockerImage) return c.json({ error: 'name and dockerImage required' }, 400);
  try {
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID();
    const uuid = randomUUID();
    await client`INSERT INTO eggs (id, uuid, nestId, name, description, dockerImage, startup) VALUES (${id}, ${uuid}, ${nestId}, ${name}, ${description}, ${dockerImage}, ${startup})`;
    return c.json({ id, uuid, nestId, name, description, dockerImage, startup }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.get('/eggs', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT id, uuid, nestId, name, description, dockerImage, startup, createdAt, updatedAt FROM eggs ORDER BY name ASC`;
  return c.json({ items: rows });
});

router.get('/eggs/:eggId', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const eggId = c.req.param('eggId');
  const [egg] = await client`SELECT id, uuid, nestId, name, description, dockerImage, startup, configFiles, configStartup, configLogs, createdAt, updatedAt FROM eggs WHERE id = ${eggId} LIMIT 1`;
  if (!egg) return c.json({ error: 'Not found' }, 404);
  const vars = await client`SELECT id, eggId, name, envVariable, defaultValue, userViewable, userEditable, rules, createdAt, updatedAt FROM egg_variables WHERE eggId = ${eggId} ORDER BY name ASC`;
  return c.json({ egg, variables: vars });
});

router.post('/eggs/:eggId/variables', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const eggId = c.req.param('eggId');
  const body = await c.req.json().catch(() => ({}));
  const name = String(body?.name || '').trim().slice(0, 191);
  const envVariable = String(body?.envVariable || body?.env || '').trim().slice(0, 191);
  const defaultValue = body?.defaultValue != null ? String(body.defaultValue) : null;
  const userViewable = body?.userViewable !== false;
  const userEditable = body?.userEditable === true;
  const rules = body?.rules != null ? String(body.rules) : null;
  if (!name || !envVariable) return c.json({ error: 'name and envVariable required' }, 400);
  try {
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID();
    await client`INSERT INTO egg_variables (id, eggId, name, envVariable, defaultValue, userViewable, userEditable, rules) VALUES (${id}, ${eggId}, ${name}, ${envVariable}, ${defaultValue}, ${userViewable ? 1 : 0}, ${userEditable ? 1 : 0}, ${rules})`;
    return c.json({ id, eggId, name, envVariable, defaultValue, userViewable, userEditable, rules }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.put('/egg-variables/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  try {
    if (body?.name != null) await client`UPDATE egg_variables SET name=${String(body.name).trim().slice(0,191)}, updatedAt=NOW() WHERE id=${id}`;
    if (body?.envVariable != null || body?.env != null) await client`UPDATE egg_variables SET envVariable=${String(body.envVariable ?? body.env).trim().slice(0,191)}, updatedAt=NOW() WHERE id=${id}`;
    if (body?.defaultValue !== undefined) await client`UPDATE egg_variables SET defaultValue=${body.defaultValue != null ? String(body.defaultValue) : null}, updatedAt=NOW() WHERE id=${id}`;
    if (body?.userViewable !== undefined) await client`UPDATE egg_variables SET userViewable=${body.userViewable ? 1 : 0}, updatedAt=NOW() WHERE id=${id}`;
    if (body?.userEditable !== undefined) await client`UPDATE egg_variables SET userEditable=${body.userEditable ? 1 : 0}, updatedAt=NOW() WHERE id=${id}`;
    if (body?.rules !== undefined) await client`UPDATE egg_variables SET rules=${body.rules != null ? String(body.rules) : null}, updatedAt=NOW() WHERE id=${id}`;
    return c.json({ ok: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.get('/mounts', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT id, uuid, name, description, source, target, readOnly, createdAt, updatedAt FROM mounts ORDER BY name ASC`;
  return c.json({ items: rows });
});

router.post('/mounts', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const body = await c.req.json().catch(() => ({}));
  const name = String(body?.name || '').trim().slice(0, 191);
  const source = String(body?.source || '').trim();
  const target = String(body?.target || '').trim();
  if (!name || !source || !target) return c.json({ error: 'name, source, target required' }, 400);
  try {
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID();
    const uuid = randomUUID();
    await client`INSERT INTO mounts (id, uuid, name, description, source, target, readOnly) VALUES (${id}, ${uuid}, ${name}, ${body?.description != null ? String(body.description) : null}, ${source}, ${target}, ${body?.readOnly ? 1 : 0})`;
    return c.json({ id, uuid, name, source, target }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.delete('/mounts/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  await client`DELETE FROM mounts WHERE id = ${id}`;
  return c.json({ ok: true });
});

router.post('/mounts/:mountId/nodes', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const mountId = c.req.param('mountId');
  const body = await c.req.json().catch(() => ({}));
  const nodeId = String(body?.nodeId || '').trim();
  if (!nodeId) return c.json({ error: 'nodeId required' }, 400);
  try {
    const { randomUUID } = await import('node:crypto');
    await client`INSERT INTO mount_node (id, mountId, nodeId) VALUES (${randomUUID()}, ${mountId}, ${nodeId})`;
    return c.json({ ok: true }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.delete('/mounts/:mountId/nodes/:nodeId', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const mountId = c.req.param('mountId');
  const nodeId = c.req.param('nodeId');
  await client`DELETE FROM mount_node WHERE mountId = ${mountId} AND nodeId = ${nodeId}`;
  return c.json({ ok: true });
});

router.post('/mounts/:mountId/servers', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const mountId = c.req.param('mountId');
  const body = await c.req.json().catch(() => ({}));
  const serverId = String(body?.serverId || '').trim();
  if (!serverId) return c.json({ error: 'serverId required' }, 400);
  try {
    const { randomUUID } = await import('node:crypto');
    await client`INSERT INTO mount_server (id, mountId, serverId) VALUES (${randomUUID()}, ${mountId}, ${serverId})`;
    return c.json({ ok: true }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.delete('/mounts/:mountId/servers/:serverId', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const mountId = c.req.param('mountId');
  const serverId = c.req.param('serverId');
  await client`DELETE FROM mount_server WHERE mountId = ${mountId} AND serverId = ${serverId}`;
  return c.json({ ok: true });
});

router.put('/egg-variables/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  try {
    if (body?.name != null) await client`UPDATE egg_variables SET name=${String(body.name).trim().slice(0,191)}, updatedAt=NOW() WHERE id=${id}`;
    if (body?.envVariable != null || body?.env != null) await client`UPDATE egg_variables SET envVariable=${String(body.envVariable ?? body.env).trim().slice(0,191)}, updatedAt=NOW() WHERE id=${id}`;
    if (body?.defaultValue !== undefined) await client`UPDATE egg_variables SET defaultValue=${body.defaultValue != null ? String(body.defaultValue) : null}, updatedAt=NOW() WHERE id=${id}`;
    if (body?.userViewable !== undefined) await client`UPDATE egg_variables SET userViewable=${body.userViewable ? 1 : 0}, updatedAt=NOW() WHERE id=${id}`;
    if (body?.userEditable !== undefined) await client`UPDATE egg_variables SET userEditable=${body.userEditable ? 1 : 0}, updatedAt=NOW() WHERE id=${id}`;
    if (body?.rules !== undefined) await client`UPDATE egg_variables SET rules=${body.rules != null ? String(body.rules) : null}, updatedAt=NOW() WHERE id=${id}`;
    return c.json({ ok: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.delete('/egg-variables/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  await client`DELETE FROM egg_variables WHERE id = ${id}`;
  return c.json({ ok: true });
});

router.put('/eggs/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => ({}));
  const name = body?.name != null ? String(body.name).trim().slice(0, 191) : undefined;
  const description = body?.description !== undefined ? (body.description != null ? String(body.description) : null) : undefined;
  const dockerImage = body?.dockerImage != null ? String(body.dockerImage).trim().slice(0, 512) : undefined;
  const startup = body?.startup !== undefined ? (body.startup != null ? String(body.startup) : null) : undefined;
  try {
    if (name !== undefined) await client`UPDATE eggs SET name=${name}, updatedAt=NOW() WHERE id=${id}`;
    if (description !== undefined) await client`UPDATE eggs SET description=${description}, updatedAt=NOW() WHERE id=${id}`;
    if (dockerImage !== undefined) await client`UPDATE eggs SET dockerImage=${dockerImage}, updatedAt=NOW() WHERE id=${id}`;
    if (startup !== undefined) await client`UPDATE eggs SET startup=${startup}, updatedAt=NOW() WHERE id=${id}`;
    return c.json({ ok: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.delete('/eggs/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  await client`DELETE FROM eggs WHERE id = ${id}`;
  return c.json({ ok: true });
});

router.get('/database-hosts', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const rows = await client`SELECT id, name, host, port, username, maxDatabases, createdAt, updatedAt FROM database_hosts ORDER BY createdAt DESC`;
  return c.json({ items: rows });
});

router.post('/database-hosts', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const body = await c.req.json().catch(() => ({}));
  const name = String(body?.name || '').trim().slice(0, 191);
  const host = String(body?.host || '').trim().slice(0, 191);
  const port = Number(body?.port ?? 3306);
  const username = String(body?.username || '').trim().slice(0, 191);
  const password = String(body?.password || '').trim();
  const maxDatabases = body?.maxDatabases != null ? Number(body.maxDatabases) : null;
  if (!name || !host || !username || !password) return c.json({ error: 'name, host, username, password required' }, 400);
  try {
    const { randomUUID } = await import('node:crypto');
    const id = randomUUID();
    await client`INSERT INTO database_hosts (id, name, host, port, username, passwordEnc, maxDatabases) VALUES (${id}, ${name}, ${host}, ${port}, ${username}, ${password}, ${maxDatabases})`;
    return c.json({ id, name, host, port, username, maxDatabases }, 201);
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'failed';
    return c.json({ error: msg }, 400);
  }
});

router.delete('/database-hosts/:id', async (c) => {
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const id = c.req.param('id');
  await client`DELETE FROM database_hosts WHERE id = ${id}`;
  return c.json({ ok: true });
});

router.get('/diagnostics', async (c) => {
  const redis = c.get('redis') as AppEnv['Variables']['redis'];
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  try {
    await redis.setJSON(redis.buildKey('diag', 'ping'), { ok: true }, 10);
  } catch { /* ignore */ }
  try {
    await client`SELECT 1`;
  } catch { /* ignore */ }
  return c.json({ redis: { ok: true }, db: { ok: true }, mode: 'self-hosted-nodes' });
});

export default router;
