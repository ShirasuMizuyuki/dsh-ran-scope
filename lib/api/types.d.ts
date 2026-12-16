export type ProfileId = 'writing' | 'editing' | 'coding';
export type EngineMode = 'off' | 'shadow' | 'on';
export type UsageRange = 'all' | 'session' | 'today' | '7d' | '30d';

export interface RanScopeConfigV3 {
  version: 3;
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
  vector: {
    enabled: 'off' | 'auto'; provider: string; model: string; dimensions: number;
    topK: number; minScore: number; batchSize: number; apiKeyEnv: string;
  };
  commands: { canonical: { status: string; wrapup: string; flush: string; recomp: string } };
  ui: { exportImage: boolean };
}
export type RanScopeConfig = RanScopeConfigV3;
export type SettingsType = 'enum' | 'number' | 'integer' | 'boolean' | 'text';
export interface SettingsField {
  path: string; section: string; label: string; description: string; type: SettingsType;
  value: unknown; default: unknown; options?: Array<{ label: string; value: string }>;
  min?: number; max?: number; step?: number; maxLength?: number; advanced: boolean; secret: false; readOnly: boolean;
}
export interface SettingsSection { id: string; title: string; description: string; fields: SettingsField[] }
export interface SettingsModel {
  schemaVersion: 3; sections: SettingsSection[];
  status: { vector: { enabled: boolean; mode: 'off' | 'auto'; provider: string; providerRegistered: boolean; active: boolean; providers: string[]; available: boolean; text: string } };
}
export interface SettingsPayload { ok: true; schemaVersion: 3; config: RanScopeConfigV3; model: SettingsModel }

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
  schemaVersion: 1; sessionId: string; turn: string; model: string; source: 'official' | 'relay';
  input: number; cached: number; cacheWrite: number; output: number; cost: number; seq: number; time: number;
  provider?: string; step?: number;
}
export interface UsageTotals { input: number; cached: number; cacheWrite: number; output: number; total: number; calls: number; cost: number; pricedCalls: number; cacheHitRate?: number | null }
export interface UsageSummary {
  ok: true; range: UsageRange; sessionId: string | null; updatedAt: number; currency: string; note: string;
  total: UsageTotals; byModel: Array<UsageTotals & { model: string }>; bySource: Array<UsageTotals & { source: 'official' | 'relay' }>;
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
  id: string; run(req: { system: string; user: string; profile: ProfileId; provider?: string; model?: string; config: RanScopeConfigV3 }): unknown;
  capabilities?: string[];
}
export interface EmbeddingProviderStatus { ready?: boolean; [key: string]: unknown }
export interface EmbeddingProvider {
  id: string; run(input: unknown): unknown | Promise<unknown>;
  /** 可选：接收 vector 配置（注册时和每次设置保存时调用） */
  configure?(config: RanScopeConfigV3['vector']): void | Promise<void>;
  status?(): EmbeddingProviderStatus;
  test?(config: RanScopeConfigV3['vector']): unknown | Promise<unknown>;
  rebuild?(config: RanScopeConfigV3['vector']): unknown | Promise<unknown>;
  capabilities?: string[];
}
export interface EmbeddingProviderInfo { id: string; configured: boolean; status: EmbeddingProviderStatus | null }
export interface EmbeddingsStatus {
  ok: true; enabled: boolean; mode: 'off' | 'auto'; provider: string; vector: RanScopeConfigV3['vector'];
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
  'config:changed': { config: RanScopeConfigV3 };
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
  };
  config: { get(): RanScopeConfigV3; update(patch: Record<string, unknown>): Ok<{ config: RanScopeConfigV3 }> | RanScopeError; reset(confirm: boolean): Ok<{ config: RanScopeConfigV3 }> | RanScopeError };
}
export function create(options: { storage: string | { appendSession(id: string, entry: unknown): void }; clock?: { now(): number }; llm?: { run(req: unknown): unknown }; sessionsRoot?: string; logger?: { info(...a: unknown[]): void; warn(...a: unknown[]): void } }): RanScopeAPI;
export function capabilitiesOf(input?: Record<string, unknown>): Record<string, unknown>;
export const API_VERSION: string;
export const ENGINE_VERSION: string;
