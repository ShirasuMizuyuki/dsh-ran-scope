import { SCHEMA } from '../stores/schema.js';
import { MEMORY_CATEGORIES } from '../memory/categories.js';
import { PRIORITY } from '../profiles/index.js';

export const API_VERSION = '1';
export const ENGINE_VERSION = '2.4.2';
export function capabilitiesOf({ profiles, commands, tools, embedding, features } = {}) {
  return {
    apiVersion: API_VERSION,
    engineVersion: ENGINE_VERSION,
    features: features ?? [
      'context', 'compression', 'memory', 'usage', 'ledger', 'export', 'web-dashboard',
      'emergency-reclaim', 'tool-tagging', 'context-blocks', 'unified-settings',
      'usage-balance', 'relay-balance', 'settings-vault', 'backup-cleanup',
      'session-delete', 'session-residues',
      ...(embedding && embedding !== 'off' ? ['vector-provider'] : []),
    ],
    profiles: profiles?.map?.((p) => p.id) ?? [...PRIORITY],
    commands: commands ?? ['ctx-status', 'ctx-wrapup', 'ctx-flush', 'ctx-recomp'],
    tools: tools ?? ['ctx_expand', 'ctx_reduce', 'ctx_memory'],
    schemas: {
      config: SCHEMA.config, settings: SCHEMA.settings, compartment: SCHEMA.compartment, summary: SCHEMA.summary,
      memory: SCHEMA.memory, usage: SCHEMA.usage, pricing: SCHEMA.pricing, dashboard: SCHEMA.dashboard,
      usageBalance: SCHEMA.usageBalance, secrets: SCHEMA.secrets,
      settingsVault: SCHEMA.settingsVault,
      sessionSummary: SCHEMA.sessionSummary, residuePlan: SCHEMA.residuePlan,
      deleteResult: SCHEMA.deleteResult, cleanResult: SCHEMA.cleanResult,
      factCategories: MEMORY_CATEGORIES,
    },
  };
}
