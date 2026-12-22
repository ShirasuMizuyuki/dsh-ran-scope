export type ProfileId = 'writing' | 'editing' | 'coding';
export type EngineMode = 'off' | 'shadow' | 'on';
export type UsageRange = 'all' | 'session' | 'today' | '7d' | '30d';
export type BalanceProviderId = 'deepseek' | 'kimi';
export type SourceKind = 'official' | 'relay' | 'unknown';

export interface RanScopeVectorConfig {
  enabled: 'off' | 'auto'; provider: string; model: string; dimensions: number;
  topK: number; minScore: number; batchSize: number; apiKeyEnv: string;
}
export interface RanScopeConfigV5 {
  version: 5;
  engine: {
    enabled: EngineMode;
    profile: 'auto' | ProfileId;
    executeThreshold: number; forceThreshold: number;
    protectTail: Record<ProfileId, number>;
    cooldownSec: number; maxInputTokens: number; maxOutputTokens: number; deadlineMs: number;
    summaryBudget: { p1: number; p2: number; p3: number; p4: number };
    summarizer: string;
  };
  memory: { autoPromote: boolean; promoteThreshold: number; searchLimit: number };
  vector: RanScopeVectorConfig;
  commands: { canonical: { status: string; wrapup: string; flush: string; recomp: string } };
  ui: { exportImage: boolean };
  usage: {
    balance: {
      enabled: boolean; keySource: 'auto' | 'manual' | 'off';
      provider: BalanceProviderId; relayName: string; refreshSec: number;
    };
  };
  sessions: { manage: boolean; allowTombstonePurge: boolean; allowWorkspaceFix: boolean };
  storage: { backupKeep: number; mirrorBackup: boolean };
}
export type RanScopeConfig = RanScopeConfigV5;
export type SettingsType = 'enum' | 'number' | 'integer' | 'boolean' | 'text';
export interface SettingsField {
  path: string; section: string; label: string; description: string; type: SettingsType;
  value: unknown; default: unknown; options?: Array<{ label: string; value: string }>;
  min?: number; max?: number; step?: number; maxLength?: number; advanced: boolean; secret: boolean; readOnly: boolean;
  writeOnly?: boolean; configured?: boolean; masked?: string;
}
export interface SettingsSection { id: string; title: string; description: string; fields: SettingsField[] }
export interface SettingsModel {
  schemaVersion: 5; sections: SettingsSection[];
  status: { vector: { enabled: boolean; mode: 'off' | 'auto'; provider: string; providerRegistered: boolean; active: boolean; providers: string[]; available: boolean; text: string } };
  sessionsManage: boolean;
  secret: { configured: boolean; masked: string; provider: BalanceProviderId | string };
}
export interface SettingsPayload { ok: true; schemaVersion: 5; config: RanScopeConfigV5; model: SettingsModel }

export interface BackupInventoryItem {
  id: string; kind: 'config-backup' | 'secrets-backup' | 'migration-backup' | 'legacy' | 'legacy-active' | 'legacy-backup' | 'legacy-pre-cleanup' | 'corrupt';
  scope: 'vault' | 'mirror' | 'legacy'; name: string; path: string; bytes: number; mtimeMs: number;
  keep: boolean; deletable: boolean; reason: string; symlink?: boolean;
}
export interface BackupInventory {
  ok: true; schemaVersion: 1; generatedAt: number; keep: number; dryRun: true;
  items: BackupInventoryItem[]; risky: Array<{ id: string; target: string; reason: string }>;
  totals: { count: number; bytes: number; deletableCount: number; deletableBytes: number; legacyCount: number; backupCount: number; backupBytes: number };
}

export interface RanScopeError { ok: false; code: string; message: string; details: unknown; errors?: string[] }
export interface Ok<T> { ok: true } & T

export interface Compartment {
  schemaVersion: 1; id: string; sessionId: string; profile: ProfileId;
  seqStart: number; seqEnd: number; summary: { p1: string; p2: string; p3: string; p4: string };
  ledger: Record<string, unknown>; importance: number; coveredTokens: number; summaryTokens: number;
  originalRef: string; createdAt: number; expanded: boolean;
  status?: 'pending' | 'committed' | 'failed'; revision?: number; recompiledAt?: number; failed?: boolean;
}
export interface OriginalSnapshot {
  schemaVersion: 1; sessionId: string; compartmentId: string; seqs: number[];
  nodes: Array<{ seq: number; role: string; text: string }>;
}
export interface SummaryOutput {
  profile: ProfileId; summary: { p1: string; p2: string; p3: string; p4: string };
  importance: number; ledger: Record<string, unknown>;
  facts: Array<{ category: string; text: string; importance: number }>;
  events: unknown[]; userDirectives: unknown[]; openQuestions: unknown[];
}
export interface MemoryRecord {
  schemaVersion: 1; id: string; scope: 'session' | 'project'; category: string; text: string;
  source: string; importance: number; createdAt: number;
}
export interface UsageRecord {
  schemaVersion: 2; sessionId: string; turn: string; model: string; source: SourceKind;
  provider?: string;
  input: number; cached: number; cacheWrite: number; output: number; cost: number; seq: number; time: number;
  step?: number;
}
export interface UsageTotals { input: number; cached: number; cacheWrite: number; output: number; total: number; calls: number; cost: number; pricedCalls: number; cacheHitRate?: number | null; lastTime?: number }
export interface UsageSummary {
  ok: true; range: UsageRange; sessionId: string | null; updatedAt: number; currency: string; note: string;
  total: UsageTotals; byModel: Array<UsageTotals & { model: string }>;
  bySource: Array<UsageTotals & { source: SourceKind }>;
  byStation: Array<UsageTotals & { provider: string }>;
  byDay: Array<UsageTotals & { day: string }>; sessions: Array<UsageTotals & { sessionId: string; lastTime: number }>;
}
export interface ContextBlock { source: string; id?: string; kind?: string; title?: string; text: string }
export interface SessionSnapshot {
  sessionId: string; window: number; usedTokens: number; usedTokensEstimate?: number; reportedTokens?: number;
  usageSource?: 'ledger' | 'estimate'; nodes: Array<Record<string, unknown>>;
  tools: string[]; lastUserText: string; lastTurn: number | null; workspace: string;
  route: { provider: string; model: string }; profile?: ProfileId; profileBasis?: string;
  contextBlocks?: ContextBlock[]; breakdown?: Record<string, number>;
}
export interface SourceDef {
  id: string; scope: 'session' | 'project' | 'all';
  read(sessionId: string): SessionSnapshot | { contextBlocks?: ContextBlock[]; work?: string; chapter?: string; hints?: unknown[]; canonical?: string } | Promise<unknown>;
  priority?: number; timeoutMs?: number; capabilities?: string[];
}
export interface SummarizerDef {
  id: string; run(req: { system: string; user: string; profile: ProfileId; provider?: string; model?: string; config: RanScopeConfigV5 }): unknown;
  capabilities?: string[];
}
export interface EmbeddingProviderStatus { ready?: boolean; [key: string]: unknown }
export interface EmbeddingProvider {
  id: string; run(input: unknown): unknown | Promise<unknown>;
  configure?(config: RanScopeVectorConfig): void | Promise<void>;
  status?(): EmbeddingProviderStatus;
  test?(config: RanScopeVectorConfig): unknown | Promise<unknown>;
  rebuild?(config: RanScopeVectorConfig): unknown | Promise<unknown>;
  capabilities?: string[];
}
export interface EmbeddingProviderInfo { id: string; configured: boolean; status: EmbeddingProviderStatus | null }
export interface EmbeddingsStatus {
  ok: true; enabled: boolean; mode: 'off' | 'auto'; provider: string; vector: RanScopeVectorConfig;
  providers: EmbeddingProviderInfo[]; available: boolean; active: boolean;
}
export interface ProviderRef { ok: true; id: string; dispose(): { ok: true } }

export interface ContextStatus {
  ok: true; sessionId: string; updatedAt: number; window: number; usedTokens: number; usageSource: 'ledger' | 'estimate';
  pressure: number | null; enabled: EngineMode; profile: ProfileId; profileBasis?: string;
  compartments: number; tombstones: number; contextBlocks: number;
  memory: { total: number; session: number; project: number };
  ledger: { records: number; files: number; unavailable: number; currency: string };
}
export interface CompressResult { ok: boolean; mode: EngineMode; published: boolean; status?: 'compressed' | 'shadow' | 'skipped' | 'error'; reason?: string; message?: string; plan: Record<string, unknown> | null; failed?: string; error?: string; result?: { compartment: Compartment } }
export interface ExpandResult { ok: true; compartment: Compartment & { expanded: true }; original: OriginalSnapshot }
export interface FlushResult { ok: true; flushed: number; tasks: Array<Record<string, unknown>>; pendingFile: string; ledger: unknown; ledgerStats: Record<string, unknown> }
export interface RecompressResult { ok: true; compartment: Compartment; profile: ProfileId; profileBasis: string; updatedSurface: false }

export interface RanScopeEventMap {
  'compartment:created': { sessionId: string; compartment: Compartment; recomp?: boolean };
  'compartment:expanded': { sessionId: string; compartmentId: string };
  'memory:promoted': { sessionId: string; compartmentId: string; records: MemoryRecord[] };
  'compression:failed': { sessionId: string; stage: 'summarize' | 'publish'; code: string; message: string };
  'usage:recorded': UsageRecord;
  'emergency:reclaimed': { sessionId: string; seqs: number[]; turn?: number; step?: number };
  'config:changed': { config: RanScopeConfigV5 };
  'usage:refreshed': { records: number };
  'balance:updated': UsageBalance;
  'session:deleted': { results: Array<{ sessionId: string; ok: boolean }> };
  'sessions:residues-cleaned': { freedBytes: number; logFile: string };
}

/** UsageBalance v2：多 Provider 条目，不含密钥，只用于展示。 */
export interface UsageBalance {
  schemaVersion: 2; provider: string; keySource: 'auto' | 'manual' | 'off';
  status: 'ok' | 'no-key' | 'error' | 'unsupported';
  checkedAt: number; lastSuccessAt?: number; currency: string;
  total: number | null; granted: number | null; toppedUp: number | null;
  available: boolean; error: string | null;
}
export interface BalanceDisplayModel extends UsageBalance {
  enabled: boolean; keySourceText: string; updatedText: string; valueText: string; caption: string; detailText: string;
  note: string; canRefresh: boolean; providerName: string; providerLabel: string; titleText: string;
}
export interface SessionSummaryV1 {
  schemaVersion: 1; sessionId: string; title: string; workspace: string; updatedAt: number; sizeBytes: number;
  live: true; running: boolean; deletable: boolean; reason: string;
}
export interface DeleteResultV1 {
  schemaVersion: 1; results: Array<{ sessionId: string; ok: boolean; code: string; message: string }>;
}
export interface ResidueItemV1 {
  schemaVersion: 1; id: string; kind: 'empty-dir' | 'token-cache' | 'projcache' | 'ranscope-cache' | 'tombstone' | 'workspace-id';
  level: 'L1' | 'L2' | 'L3'; bytes: number; count: number; safe: boolean; target: string; detail: string;
}
export interface ResiduePlanV1 {
  schemaVersion: 1; generatedAt: number; dshRunning: boolean; liveSessions: number; tombstones: number;
  items: ResidueItemV1[];
  risky: Array<{ id: string; target: string; reason: string; entries?: string[] }>;
  totals: { L1: number; L2: number; L3: number; bytes: number };
}
export interface CleanResultV1 {
  schemaVersion: 1; ok: true; freedBytes: number; removedDirs: number; tokenStaleRemoved: number;
  projcacheRemoved: number; ranscopeCacheRemoved: number; tombstonesRemoved: number; workspaceFixed: number;
  risky: Array<{ id: string; target: string; reason: string; entries?: string[] }>;
  logFile: string; backups: string[]; items: Array<{ kind: string; ok: boolean; message: string }>;
}

export interface RanScopeAPI {
  apiVersion: '1'; engineVersion: string;
  capabilities(): { apiVersion: string; engineVersion: string; features: string[]; profiles: ProfileId[]; commands: string[]; tools: string[]; schemas: Record<string, unknown> };
  profiles: { register(def: { id: string; label?: string; [key: string]: unknown }): Ok<{ id: string; dispose: (() => { ok: true }) | null }> | RanScopeError; list(): unknown[] };
  sources: { register(def: SourceDef): ProviderRef | RanScopeError; list(): Array<{ id: string; scope: string; capabilities: string[]; priority: number }> };
  summarizers: { register(def: SummarizerDef): ProviderRef | RanScopeError; list(): Array<{ id: string; capabilities: string[] }> };
  embeddings: {
    register(provider: EmbeddingProvider): ProviderRef | RanScopeError;
    list(): EmbeddingProviderInfo[];
    status(): EmbeddingsStatus;
    test(): Promise<Ok<{ result: unknown }> | RanScopeError>;
    rebuild(): Promise<Ok<{ result: unknown }> | RanScopeError>;
  };
  settings: {
    get(): SettingsPayload;
    update(patch: Record<string, unknown>): SettingsPayload | RanScopeError;
    reset(confirm: boolean): SettingsPayload | RanScopeError;
    vectorStatus(): EmbeddingsStatus | RanScopeError;
    vectorTest(): Promise<Ok<{ result: unknown }> | RanScopeError>;
    vectorRebuild(): Promise<Ok<{ result: unknown }> | RanScopeError>;
    backups(): BackupInventory | RanScopeError;
    backupNow(): Promise<Ok<{ created: Array<{ kind: string; name: string; bytes: number }>; createdCount: number }> | RanScopeError>;
    cleanBackups(opts?: { keep?: number; apply?: boolean; confirm?: boolean }): Promise<Ok<{ applied: boolean; dryRun: boolean; removed: Array<Record<string, unknown>>; freedBytes: number; logFile?: string; keep: number }> | RanScopeError>;
    restoreBackup(backupId: string, opts: { confirm: true; includeSecrets?: boolean }): Promise<Ok<{ restored: { kind: string; name: string; source: string } }> | RanScopeError>;
  };
  events: { on<K extends keyof RanScopeEventMap>(name: K, fn: (payload: RanScopeEventMap[K]) => void): () => void };
  context: {
    status(sessionId: string): Promise<ContextStatus | RanScopeError>;
    compartments(sessionId: string): Promise<Ok<{ sessionId: string; compartments: Compartment[] }> | RanScopeError>;
    expand(compartmentId: string): Promise<ExpandResult | RanScopeError>;
    original(compartmentId: string): Promise<Ok<{ compartment: Compartment; original: OriginalSnapshot }> | RanScopeError>;
    reduce(ref: { sessionId: string; seq: number; tag?: string }): Promise<Ok<{ result: unknown }> | RanScopeError>;
    compressNow(sessionId: string, opts?: { sourceCommandId?: string; signal?: AbortSignal }): Promise<CompressResult | RanScopeError>;
    recompress(sessionId: string, opts?: { sourceCommandId?: string; signal?: AbortSignal }): Promise<RecompressResult | RanScopeError>;
    flush(sessionId?: string): Promise<FlushResult | RanScopeError>;
  };
  memory: {
    search(query: string, opts?: { limit?: number; category?: string; scope?: 'session' | 'project' }): Ok<{ records: Array<MemoryRecord & { score: number }>; limit: number }> | RanScopeError;
    propose(record: Partial<MemoryRecord> & { category: string; text: string; sessionId?: string }): Promise<Ok<{ record: MemoryRecord }> | RanScopeError>;
  };
  usage: {
    summary(range?: UsageRange, sessionId?: string): UsageSummary;
    records(range?: UsageRange, opts?: { sessionId?: string; limit?: number; offset?: number }): Ok<{ total: number; offset: number; limit: number; records: UsageRecord[] }>;
    balance(opts?: { refresh?: boolean; provider?: BalanceProviderId | string }): Promise<UsageBalance | RanScopeError>;
    refreshBalance(opts?: { provider?: BalanceProviderId | string }): Promise<Ok<{ balance: UsageBalance }> | RanScopeError>;
  };
  sessions: {
    list(opts?: { offset?: number; limit?: number }): Ok<{ schemaVersion: 1; total: number; offset: number; limit: number; sessions: SessionSummaryV1[] }> | RanScopeError;
    delete(sessionIdOrIds: string | string[], opts: { confirm: true }): Promise<Ok<DeleteResultV1> | RanScopeError>;
    residues(): ResiduePlanV1 | RanScopeError;
    cleanResidues(opts: { itemIds?: string[]; kinds?: string[]; level?: 'L1' | 'L2' | 'L3'; apply: true; confirm: true; force?: boolean }): Promise<CleanResultV1 | RanScopeError>;
  };
  config: { get(): RanScopeConfigV5; update(patch: Record<string, unknown>): Ok<{ config: RanScopeConfigV5 }> | RanScopeError; reset(confirm: boolean): Ok<{ config: RanScopeConfigV5 }> | RanScopeError };
}
export function create(options: {
  storage: string | { appendSession(id: string, entry: unknown): void; root?: string; vault?: unknown };
  clock?: { now(): number }; llm?: { run(req: unknown): unknown }; sessionsRoot?: string;
  dshHome?: string; homeDir?: string;
  resolveHostKey?: (provider: string) => Promise<string> | string;
  deleteSession?: (sessionId: string) => Promise<{ ok: boolean; code?: string; message?: string }>;
  dshRunning?: () => boolean; isRunningSession?: (sessionId: string) => boolean; fetchImpl?: typeof fetch;
  secretStore?: unknown; logger?: { info(...a: unknown[]): void; warn(...a: unknown[]): void };
}): RanScopeAPI;
export function capabilitiesOf(input?: Record<string, unknown>): Record<string, unknown>;
export const API_VERSION: string;
export const ENGINE_VERSION: string;
