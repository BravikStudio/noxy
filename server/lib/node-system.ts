import { createHash, randomBytes } from 'node:crypto';

export type NodeStatus = 'online' | 'offline' | 'draining';
export type InstanceRuntimeStatus = 'pending' | 'running' | 'stopped' | 'failed' | 'deleted';

export interface NodeRecord {
  id: string;
  name: string;
  slug: string;
  baseUrl: string;
  tokenHash: string;
  status: NodeStatus;
  lastSeenAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface InstanceRecord {
  id: string;
  tenantId: string;
  nodeId: string;
  name: string;
  image: string;
  memoryMb: number;
  diskMb: number;
  cpuPercent: number;
  locationSlug: string | null;
  runtimeId: string | null;
  status: InstanceRuntimeStatus;
  createdAt: Date;
  updatedAt: Date;
}

export function hashNodeToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateNodeToken(): string {
  return `hln_${randomBytes(24).toString('base64url')}`;
}

const runtimeNodeTokens = new Map<string, string>();

export function setRuntimeNodeToken(nodeId: string, token: string): void {
  runtimeNodeTokens.set(nodeId, token);
}

export function getRuntimeNodeToken(nodeId: string): string | null {
  const direct = runtimeNodeTokens.get(nodeId);
  if (direct) return direct;
  const envKey = `NOXY_NODE_TOKEN_${nodeId.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()}`;
  return process.env[envKey] || null;
}

export interface AgentInstanceSpec {
  name: string;
  image: string;
  memoryMb: number;
  diskMb: number;
  cpuPercent: number;
  env?: Record<string, string>;
}

export interface AgentClient {
  health(): Promise<{ ok: boolean; version?: string }>;
  createInstance(spec: AgentInstanceSpec): Promise<{ runtimeId: string; status: InstanceRuntimeStatus }>;
  deleteInstance(runtimeId: string): Promise<void>;
  getInstanceStatus(runtimeId: string): Promise<{ status: InstanceRuntimeStatus }>;
  getInstanceResources(runtimeId: string): Promise<any>;
  startInstance(runtimeId: string): Promise<{ status?: InstanceRuntimeStatus }>;
  stopInstance(runtimeId: string): Promise<{ status?: InstanceRuntimeStatus }>;
  restartInstance(runtimeId: string): Promise<{ status?: InstanceRuntimeStatus }>;
  listFiles?(runtimeId: string, path: string): Promise<any>;
  readFile?(runtimeId: string, path: string): Promise<any>;
  writeFile?(runtimeId: string, path: string, contentBase64: string): Promise<any>;
  createDirectory?(runtimeId: string, payload: { name: string; path?: string }): Promise<any>;
  deleteFiles?(runtimeId: string, payload: { root?: string; files: string[] }): Promise<any>;
  renameFiles?(runtimeId: string, payload: { root?: string; files: Array<{ from: string; to: string }> }): Promise<any>;
  copyFile?(runtimeId: string, payload: { location: string }): Promise<any>;
  chmodFiles?(runtimeId: string, payload: { root?: string; files: Array<{ file: string; mode: string }> }): Promise<any>;
  compressFiles?(runtimeId: string, payload: { root?: string; files: string[] }): Promise<any>;
  decompressFile?(runtimeId: string, payload: { root?: string; file: string }): Promise<any>;
  createBackup?(runtimeId: string, payload?: Record<string, unknown>): Promise<any>;
  deleteBackupAgent?(runtimeId: string, backupRef: string): Promise<void>;
  restoreBackup?(runtimeId: string, payload?: Record<string, unknown>): Promise<any>;
  sendCommand?(runtimeId: string, command: string): Promise<any>;
}

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

export function createAgentClient(baseUrl: string, token: string): AgentClient {
  const base = normalizeBaseUrl(baseUrl);
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
  };

  return {
    async health() {
      const res = await fetch(`${base}/health`, { headers: { Accept: 'application/json' } });
      if (!res.ok) return { ok: false };
      try {
        const j = (await res.json()) as any;
        return { ok: j?.ok !== false, version: j?.version };
      } catch {
        return { ok: true };
      }
    },
    async createInstance(spec) {
      const res = await fetch(`${base}/v1/instances`, {
        method: 'POST',
        headers,
        body: JSON.stringify(spec),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Agent create failed: ${res.status} ${text}`);
      }
      const j = (await res.json()) as any;
      return {
        runtimeId: String(j?.runtimeId ?? j?.id ?? ''),
        status: (j?.status as InstanceRuntimeStatus) ?? 'pending',
      };
    },
    async deleteInstance(runtimeId) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}`, {
        method: 'DELETE',
        headers,
      });
      if (!res.ok && res.status !== 404) {
        const text = await res.text();
        throw new Error(`Agent delete failed: ${res.status} ${text}`);
      }
    },
    async getInstanceStatus(runtimeId) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/status`, { headers });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Agent status failed: ${res.status} ${text}`);
      }
      const j = (await res.json()) as any;
      return { status: (j?.status as InstanceRuntimeStatus) ?? ('unknown' as InstanceRuntimeStatus) };
    },
    async getInstanceResources(runtimeId) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/resources`, { headers });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Agent resources failed: ${res.status} ${text}`);
      }
      return res.json().catch(() => ({}));
    },
    async startInstance(runtimeId) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/start`, { method: 'POST', headers });
      if (!res.ok) throw new Error(`Agent start failed: ${res.status} ${await res.text()}`);
      try {
        const j = (await res.json()) as any;
        return { status: j?.status as InstanceRuntimeStatus | undefined };
      } catch {
        return {};
      }
    },
    async stopInstance(runtimeId) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/stop`, { method: 'POST', headers });
      if (!res.ok) throw new Error(`Agent stop failed: ${res.status} ${await res.text()}`);
      try {
        const j = (await res.json()) as any;
        return { status: j?.status as InstanceRuntimeStatus | undefined };
      } catch {
        return {};
      }
    },
    async restartInstance(runtimeId) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/restart`, { method: 'POST', headers });
      if (!res.ok) throw new Error(`Agent restart failed: ${res.status} ${await res.text()}`);
      try {
        const j = (await res.json()) as any;
        return { status: j?.status as InstanceRuntimeStatus | undefined };
      } catch {
        return {};
      }
    },
    async listFiles(runtimeId, path) {
      const q = new URLSearchParams({ path: path || '/' });
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/files?${q.toString()}`, { headers });
      if (!res.ok) throw new Error(`Agent listFiles failed: ${res.status} ${await res.text()}`);
      return res.json();
    },
    async readFile(runtimeId, path) {
      const q = new URLSearchParams({ path: path || '/' });
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/files/content?${q.toString()}`, { headers });
      if (!res.ok) throw new Error(`Agent readFile failed: ${res.status} ${await res.text()}`);
      return res.json();
    },
    async writeFile(runtimeId, path, contentBase64) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/files/content`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ path, contentBase64 }),
      });
      if (!res.ok) throw new Error(`Agent writeFile failed: ${res.status} ${await res.text()}`);
      return res.json().catch(() => ({}));
    },
    async createDirectory(runtimeId, payload) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/files/create-directory`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`Agent createDirectory failed: ${res.status} ${await res.text()}`);
      return res.json().catch(() => ({}));
    },
    async deleteFiles(runtimeId, payload) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/files/delete`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`Agent deleteFiles failed: ${res.status} ${await res.text()}`);
      return res.json().catch(() => ({}));
    },
    async renameFiles(runtimeId, payload) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/files/rename`, {
        method: 'PUT',
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`Agent renameFiles failed: ${res.status} ${await res.text()}`);
      return res.json().catch(() => ({}));
    },
    async copyFile(runtimeId, payload) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/files/copy`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`Agent copyFile failed: ${res.status} ${await res.text()}`);
      return res.json().catch(() => ({}));
    },
    async chmodFiles(runtimeId, payload) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/files/chmod`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`Agent chmodFiles failed: ${res.status} ${await res.text()}`);
      return res.json().catch(() => ({}));
    },
    async compressFiles(runtimeId, payload) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/files/compress`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`Agent compressFiles failed: ${res.status} ${await res.text()}`);
      return res.json().catch(() => ({}));
    },
    async decompressFile(runtimeId, payload) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/files/decompress`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`Agent decompressFile failed: ${res.status} ${await res.text()}`);
      return res.json().catch(() => ({}));
    },
    async createBackup(runtimeId, payload) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/backups`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload ?? {}),
      });
      if (!res.ok) throw new Error(`Agent createBackup failed: ${res.status} ${await res.text()}`);
      return res.json();
    },
    async deleteBackupAgent(runtimeId, backupRef) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/backups/${encodeURIComponent(backupRef)}`, {
        method: 'DELETE',
        headers,
      });
      if (!res.ok && res.status !== 404) throw new Error(`Agent deleteBackup failed: ${res.status} ${await res.text()}`);
    },
    async restoreBackup(runtimeId, payload) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/backups/restore`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload ?? {}),
      });
      if (!res.ok) throw new Error(`Agent restoreBackup failed: ${res.status} ${await res.text()}`);
      return res.json().catch(() => ({}));
    },
    async sendCommand(runtimeId, command) {
      const res = await fetch(`${base}/v1/instances/${encodeURIComponent(runtimeId)}/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ command }),
      });
      if (!res.ok) throw new Error(`Agent sendCommand failed: ${res.status} ${await res.text()}`);
      return res.json().catch(() => ({}));
    },
  };
}
