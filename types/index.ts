// Noxy unified types (version 15)

export interface AppMetadata {
  name: string; // e.g., "Noxy Next 15"
  version: string; // e.g., "15.0.0"
}

export interface ServerConfig {
  app: AppMetadata;
  server: {
    host: string;
    port: number;
    basePath?: string;
    cors?: {
      origins: string[];
      allowCredentials?: boolean;
      allowHeaders?: string[];
      allowMethods?: string[];
    };
  };
  security: {
    sessionTtlSeconds: number; // TTL for bearer sessions in Redis
    passwordHashing: {
      algorithm: 'bcrypt';
      bcryptRounds: number; // cost factor
    };
    encryptionKey?: string; // AES-256 key for reversible encryption
  };
  database: {
    url: string; // e.g., sqlite://./server/data/noxy.db
  };
  redis: {
    url: string; // e.g., redis://localhost:6379
    namespace?: string; // key prefix, e.g., "noxy:v15"
    // Allow runtime option to fall back to in-memory store (dev/test).
    allowInMemoryFallback?: boolean;
  };
  jobs?: {
    enabled: boolean;
    startupRun?: boolean;
  };
  packages?: {
    defaultPackage: string;
    items: Record<string, PackageResources>;
    maxTenantsDefault?: number; // default 2
  };
  locations?: Array<{ id: number; slug: string; name: string; lockedPackage?: string }>;
  oauth?: {
    discord?: OAuthProviderConfig;
    [provider: string]: OAuthProviderConfig | undefined;
  };
}

export interface OAuthProviderConfig {
  enabled: boolean;
  clientId: string;
  clientSecret: string;
  redirectUri: string; // absolute URL back to our server
  scopes?: string[];
}

export interface ModuleManifest {
  name: string; // e.g., "Auth"
  author: string; // e.g., "Your Name"
  targetVersion: string; // e.g., "15.0.0"
  description?: string;
  dependencies?: string[]; // other module names this depends on
}

export interface NoxyModule {
  manifest: ModuleManifest;
  register: (ctx: ModuleRegisterContext) => Promise<void> | void;
}

export interface ModuleRegisterContext {
  // Deliberately narrow surface shared with modules
  app: unknown; // Hono<AppEnv>
  config: ServerConfig;
  db: unknown; // Bun SQL client
  redis: unknown; // Redis client
}

export interface UserRecord {
  id: string;
  email: string | null;
  username: string | null;
  passwordHash: string | null;
  discordId: string | null;
  isAdmin?: boolean;
  useTotp?: boolean;
  totpSecretEnc?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SessionRecord {
  id: string; // session id (uuid)
  token: string; // opaque bearer
  userId: string;
  createdAt: number; // epoch seconds
  expiresAt: number; // epoch seconds
}

export type AuditActorType = 'user' | 'system';
export type AuditAction =
  | 'auth:success'
  | 'auth:fail'
  | 'auth:logout'
  | 'auth:register'
  | 'account:update'
  | 'session:revoke'
  | 'session:issue';

export interface AuditLogRecord {
  id: string;
  userId: string;
  tenantId: string | null;
  action: AuditAction;
  actorType: AuditActorType;
  ip: string | null;
  userAgent: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
  actorEmail?: string | null;
  actorUsername?: string | null;
}

// ===== Noxy / Own node system types =====

export interface PackageResources {
  memoryMb: number; // MB
  diskMb: number; // MB
  cpuPercent: number; // 100 = 1 vCPU
  serverSlots: number;
}

export type TenantRole = 'owner' | 'user';

export interface TenantRecord {
  id: string;
  name: string;
  ownerUserId: string;
  packageId: string;
  extraMemoryMb: number;
  extraDiskMb: number;
  extraCpuPercent: number;
  extraServerSlots: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface TenantMemberRecord {
  tenantId: string;
  userId: string;
  role: TenantRole; // 'owner' | 'user'
}

/** @deprecated Legacy Pterodactyl link; kept for type compatibility during migration. */
export interface TenantPteroAccountRecord {
  tenantId: string;
  pteroUserId: number;
  email: string;
  encryptedPassword: string;
}

export type NodeStatus = 'online' | 'offline' | 'draining';

export interface LocationRecord {
  id: string;
  shortCode: string;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface NodeRecord {
  id: string;
  uuid: string;
  name: string;
  slug: string;
  locationId: string;
  baseUrl: string;
  tokenHash: string;
  fqdn: string;
  scheme: string;
  behindProxy: boolean;
  maintenanceMode: boolean;
  memoryMb: number;
  memoryOverallocatePct: number;
  diskMb: number;
  diskOverallocatePct: number;
  daemonSftpPort: number;
  daemonListenPort: number;
  uploadSizeMb: number;
  status: NodeStatus;
  lastSeenAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type InstanceRuntimeStatus = 'pending' | 'running' | 'stopped' | 'failed' | 'deleted';

export interface AllocationRecord {
  id: string;
  nodeId: string;
  ip: string;
  port: number;
  ipAlias: string | null;
  notes: string | null;
  serverId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface NestRecord {
  id: string;
  uuid: string;
  name: string;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EggRecord {
  id: string;
  uuid: string;
  nestId: string;
  name: string;
  description: string | null;
  dockerImage: string;
  startup: string | null;
  configFiles: unknown;
  configStartup: unknown;
  configLogs: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export interface EggVariableRecord {
  id: string;
  eggId: string;
  name: string;
  envVariable: string;
  defaultValue: string | null;
  userViewable: boolean;
  userEditable: boolean;
  rules: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface InstanceRecord {
  id: string;
  tenantId: string;
  nodeId: string;
  allocationId?: string | null;
  name: string;
  image: string;
  memoryMb: number;
  diskMb: number;
  cpuPercent: number;
  locationId: string | null;
  runtimeId: string | null;
  status: InstanceRuntimeStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface ServerModelRecord {
  id: string;
  tenantId: string;
  nodeId: string | null;
  allocationId: string | null;
  eggId: string | null;
  runtimeId: string | null;
  name: string;
  image: string;
  memoryMb: number;
  diskMb: number;
  cpuPercent: number;
  locationId: string | null;
  status: InstanceRuntimeStatus;
  suspended: boolean;
  createdAt: Date;
}

export interface SubuserRecord {
  id: string;
  serverId: string;
  userId: string;
  permissions: string[] | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DatabaseHostRecord {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  passwordEnc: string;
  maxDatabases: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DatabaseRecord {
  id: string;
  serverId: string;
  databaseHostId: string;
  databaseName: string;
  remote: string;
  username: string;
  passwordEnc: string;
  maxConnections: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface BackupRecord {
  id: string;
  serverId: string;
  name: string;
  uuid: string;
  ignoredFiles: unknown;
  disk: string | null;
  checksum: string | null;
  bytes: number | null;
  completedAt: Date | null;
  isSuccessful: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScheduleRecord {
  id: string;
  serverId: string;
  name: string;
  cronMinute: string;
  cronHour: string;
  cronDayOfMonth: string;
  cronMonth: string;
  cronDayOfWeek: string;
  isActive: boolean;
  onlyWhenOnline: boolean;
  lastRunAt: Date | null;
  nextRunAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScheduleTaskRecord {
  id: string;
  scheduleId: string;
  sequenceId: number;
  action: string;
  payload: string | null;
  timeOffsetSeconds: number;
  continueOnFailure: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface MountRecord {
  id: string;
  uuid: string;
  name: string;
  description: string | null;
  source: string;
  target: string;
  readOnly: boolean;
  createdAt: Date;
  updatedAt: Date;
}


