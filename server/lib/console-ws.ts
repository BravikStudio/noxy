import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import { upgradeWebSocket } from 'hono/bun';
import type { AppEnv } from './hono-env';
import type { ServerConfig } from '../../types/index';
import { createAgentClient, getRuntimeNodeToken } from './node-system';

function signingKey(config: ServerConfig): string {
  const key = config.security.encryptionKey;
  if (!key) throw new Error('security.encryptionKey is required for console tickets');
  return key;
}

interface ConsoleTokenPayload {
  serverId: string;
  userId: string;
  exp: number;
}

const TOKEN_TTL_MS = 5 * 60 * 1000;

/** Short-lived ticket used by the browser to open the console WebSocket. */
export function createConsoleToken(payload: ConsoleTokenPayload, key: string): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', key).update(body).digest('base64url');
  return `${body}.${signature}`;
}

export function verifyConsoleToken(token: string, key: string): ConsoleTokenPayload | null {
  if (!token) return null;
  const separator = token.indexOf('.');
  if (separator < 1) return null;
  const body = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  const expected = createHmac('sha256', key).update(body).digest('base64url');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ConsoleTokenPayload;
    if (!payload || typeof payload.serverId !== 'string' || typeof payload.userId !== 'string') return null;
    if (typeof payload.exp !== 'number' || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Ticket + absolute socket URL for the Wings-style console protocol. */
export function issueConsoleTicket(
  c: Context<AppEnv>,
  ids: { serverId: string; tenantId?: string; userId: string; socketPath: string }
) {
  const config = c.get('config') as AppEnv['Variables']['config'];
  const token = createConsoleToken(
    { serverId: ids.serverId, userId: ids.userId, exp: Date.now() + TOKEN_TTL_MS },
    signingKey(config)
  );
  const origin = new URL(c.req.url).origin;
  return { token, socket: `${origin}${ids.socketPath}?token=${encodeURIComponent(token)}` };
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Normalize agent resource payload to the stats shape consumed by Console.tsx. */
export function normalizeStats(raw: any, srv: Record<string, unknown>) {
  const usage = raw?.usage ?? {};
  const limits = raw?.limits ?? {};
  const memoryLimit = num(
    limits.memoryBytes ?? limits.memory_bytes ?? (srv.memoryMb != null ? num(srv.memoryMb) * 1024 * 1024 : 0)
  );
  return {
    state: String(raw?.state ?? raw?.status ?? srv.status ?? 'stopped'),
    memory_bytes: num(raw?.memory_bytes ?? usage.memoryBytes ?? usage.memory ?? 0),
    memory_limit_bytes: memoryLimit,
    cpu_absolute: num(raw?.cpu_absolute ?? usage.cpuPercent ?? usage.cpu ?? raw?.cpu ?? 0),
    network: {
      rx_bytes: num(raw?.network?.rx_bytes ?? usage.networkRxBytes ?? 0),
      tx_bytes: num(raw?.network?.tx_bytes ?? usage.networkTxBytes ?? 0),
    },
    disk_bytes: num(raw?.disk_bytes ?? usage.diskBytes ?? usage.disk ?? 0),
  };
}

function agentConsoleUrl(baseUrl: string, runtimeId: string, agentToken: string): string {
  const wsBase = baseUrl.replace(/^http/, 'ws').replace(/\/+$/, '');
  return `${wsBase}/v1/instances/${encodeURIComponent(runtimeId)}/console?token=${encodeURIComponent(agentToken)}`;
}

/**
 * Upgrade a browser connection and bridge it to the node agent's console socket.
 * The browser token is verified locally; the agent token never leaves the server.
 */
export async function upgradeConsoleSocket(
  c: Context<AppEnv>,
  serverId: string,
  srv: Record<string, unknown>
) {
  const config = c.get('config') as AppEnv['Variables']['config'];
  const { client } = c.get('db') as AppEnv['Variables']['db'];
  const token = String(c.req.query('token') ?? '');
  const payload = verifyConsoleToken(token, signingKey(config));
  if (!payload || payload.serverId !== serverId) {
    return c.json({ errors: [{ code: 'Unauthorized', detail: 'Invalid or expired console token' }] }, 401);
  }

  const nodeId = srv.nodeId as string | undefined;
  const runtimeId = srv.runtimeId as string | undefined;
  if (!nodeId || !runtimeId || typeof nodeId !== 'string' || typeof runtimeId !== 'string') {
    return c.json({ errors: [{ code: 'BadRequest', detail: 'Server not linked to node/runtime' }] }, 400);
  }
  const agentToken = getRuntimeNodeToken(nodeId);
  if (!agentToken) {
    return c.json({ errors: [{ code: 'BadRequest', detail: 'No runtime agent token for node' }] }, 400);
  }
  const [node] = await client`SELECT baseUrl FROM nodes WHERE id = ${nodeId} LIMIT 1`;
  if (!node) return c.json({ errors: [{ code: 'BadRequest', detail: 'Node missing' }] }, 400);

  const agent = createAgentClient(String(node.baseUrl), agentToken);
  let upstream: WebSocket | null = null;
  try {
    upstream = new WebSocket(agentConsoleUrl(String(node.baseUrl), runtimeId, agentToken));
  } catch {
    upstream = null;
  }

  let downstream: { send: (data: string) => void } | null = null;
  if (upstream) {
    upstream.onmessage = (event) => {
      try {
        downstream?.send(String(event.data));
      } catch {
        /* downstream closed */
      }
    };
    upstream.onclose = () => {
      upstream = null;
    };
    upstream.onerror = () => {
      upstream = null;
    };
  }

  const events = {
    onOpen(_event: Event, ws: { send: (data: string) => void }) {
      downstream = ws;
      // The URL token was already verified; acknowledge so the UI enables input.
      downstream.send(JSON.stringify({ event: 'auth success', args: [null] }));
      downstream.send(JSON.stringify({ event: 'status', args: [String(srv.status ?? 'stopped')] }));
    },
    async onMessage(event: MessageEvent) {
      let msg: any;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const name = String(msg?.event ?? '');
      if (name === 'auth') {
        downstream?.send(JSON.stringify({ event: 'auth success', args: [null] }));
        return;
      }
      if (name === 'send stats') {
        if (upstream?.readyState === WebSocket.OPEN) upstream.send(JSON.stringify(msg));
        try {
          const raw = await agent.getInstanceResources(runtimeId);
          downstream?.send(
            JSON.stringify({ event: 'stats', args: [JSON.stringify(normalizeStats(raw, srv))] })
          );
        } catch {
          /* agent did not answer; keep previous stats */
        }
        return;
      }
      if (upstream?.readyState === WebSocket.OPEN) {
        upstream.send(JSON.stringify(msg));
        return;
      }
      if (name === 'send command' && agent.sendCommand) {
        const command = String(msg?.args?.[0] ?? '').trim();
        if (command) await agent.sendCommand(runtimeId, command).catch(() => {});
        return;
      }
      if (name === 'set state') {
        const action = String(msg?.args?.[0] ?? '').trim().toLowerCase();
        try {
          if (action === 'start') await agent.startInstance(runtimeId);
          else if (action === 'kill' || action === 'stop') await agent.stopInstance(runtimeId);
          else if (action === 'restart') await agent.restartInstance(runtimeId);
        } catch {
          /* power action failed upstream */
        }
      }
    },
    onClose(_event: CloseEvent) {
      downstream = null;
      try {
        upstream?.close();
      } catch {
        /* already closed */
      }
      upstream = null;
    },
  };

  return (upgradeWebSocket as any)(c, events);
}
