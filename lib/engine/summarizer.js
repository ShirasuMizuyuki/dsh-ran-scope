import { safeParse } from '../core/json.js';
import { validateSummary } from '../core/validate.js';

function extractJSON(text) {
  if (typeof text !== 'string') return null;
  let s = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  return safeParse(s.slice(start, end + 1), null);
}

/** 摘要器：15s deadline、最多重试 1 次、校验失败即放弃。 */
export class Summarizer {
  constructor({ llm, profiles, logger }) { this.llm = llm; this.profiles = profiles; this.logger = logger; }
  async runOnce(prompt, info, signal) {
    if (!this.llm || typeof this.llm.run !== 'function') throw new Error('no summarizer llm');
    const deadline = Math.max(100, Number(info.config.engine.deadlineMs) || 15000);
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort(signal?.reason ?? new Error('aborted'));
    if (signal) { if (signal.aborted) controller.abort(signal.reason); else signal.addEventListener('abort', onAbort, { once: true }); }
    const timer = setTimeout(() => { timedOut = true; controller.abort(new Error('summary deadline exceeded')); }, deadline);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const result = await this.llm.run({
        system: prompt.system,
        user: prompt.user,
        profile: info.profile,
        provider: info.route?.provider,
        model: info.route?.model,
        maxOutputTokens: info.config.engine.maxOutputTokens,
        deadlineMs: deadline,
        signal: controller.signal,
      });
      const text = typeof result === 'string' ? result : result?.text;
      return { raw: typeof text === 'string' ? text : '', parsed: extractJSON(text) };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (timedOut) this.logger?.warn?.('ranscope: 摘要超时，放弃本次');
    }
  }
  async summarize({ profile, prompt, config, route, signal }) {
    const def = this.profiles.get(profile);
    let lastError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await this.runOnce(prompt, { profile, config, route }, signal);
        if (result.parsed === null) throw new Error('invalid JSON');
        const checked = validateSummary(result.parsed, profile, config.engine.summaryBudget, config.engine.maxOutputTokens);
        if (!checked.ok) throw new Error(checked.errors.join('; '));
        const ledger = this.profiles.normalizeLedger(profile, checked.value.ledger);
        return { ...checked.value, ledger, profileDef: def, raw: result.raw };
      } catch (error) {
        lastError = error;
        this.logger?.warn?.(`ranscope: 摘要校验/调用失败（第 ${attempt + 1} 次）：${error?.message ?? error}`);
      }
    }
    throw lastError ?? new Error('summary failed');
  }
}
