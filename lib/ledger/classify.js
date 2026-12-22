import { BALANCE_PROVIDER_IDS } from '../stores/schema.js';

/** 统一来源分类与 Provider 展示名（ledger 实时入账与文件扫描共用，纯函数）。 */

export const BALANCE_PROVIDERS = [...BALANCE_PROVIDER_IDS];

const RELAY_HINT = /relay|proxy|openrouter|siliconflow|中转/i;

export function classifySource(provider, source) {
  const raw = typeof provider === 'string' ? provider.trim() : '';
  const kind = source && typeof source === 'object' ? source.kind : undefined;
  if (kind === 'relay') return 'relay';
  if (raw === '') return 'unknown';
  if (raw === 'deepseek-account' || raw === 'deepseek-api-key') return 'official';
  if (/^custom-/i.test(raw) || RELAY_HINT.test(raw)) return 'relay';
  if (/^deepseek/i.test(raw)) return 'official';
  return 'unknown';
}

export function providerDisplayName(provider, overrides = {}) {
  const raw = typeof provider === 'string' ? provider.trim() : '';
  if (raw === '') return '未知中转站';
  if (raw === 'unknown') return '未知中转站';
  if (overrides && typeof overrides === 'object') {
    const custom = overrides[raw];
    if (typeof custom === 'string' && custom.trim() !== '') return custom.trim();
  }
  const low = raw.toLowerCase();
  if (low === 'custom-siliconflow' || low === 'siliconflow') return '硅基流动';
  if (low === 'kimi') return 'Kimi（Moonshot）';
  if (low === '302ai') return '302.AI';
  if (low === 'ohmygpt') return 'OhMyGPT';
  if (low === 'codaapi') return 'CodaAPI';
  if (low === 'aihubmix') return 'AIHubMix';
  if (low === 'openrouter') return 'OpenRouter';
  if (low === 'deepseek' || low === 'deepseek-account' || low === 'deepseek-api-key') return 'DeepSeek';
  if (low.startsWith('custom-') && raw.length > 7) return raw.slice(7);
  return raw;
}

export function sourceLabel(source, provider, overrides = {}) {
  if (source === 'official') return '官方账号';
  if (source === 'relay') return `中转站 · ${providerDisplayName(provider, overrides)}`;
  return '未知来源';
}
