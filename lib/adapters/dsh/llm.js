/** DSH LLM 适配器：通过 ctx.llm.stream 做一次性摘要调用。 */
export function createLlm(ctx, logger) {
  return {
    async run({ system, user, provider, model, maxOutputTokens, signal }) {
      const llm = (() => { try { return ctx.llm ?? (typeof ctx.get === 'function' ? ctx.get('llm') : undefined); } catch { return undefined; } })();
      if (!llm || typeof llm.stream !== 'function') throw new Error('llm service unavailable');
      if (!provider || !model) throw new Error('summarizer route unavailable');
      let text = '';
      const stream = llm.stream({
        provider, model,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
        maxTokens: maxOutputTokens,
        signal,
      });
      for await (const chunk of stream) {
        if (!chunk) continue;
        if (chunk.type === 'text-delta') text += chunk.text ?? '';
        else if (chunk.type === 'finish') {
          const reason = chunk.reason;
          if (reason && typeof reason === 'object' && (reason.kind === 'error' || reason.kind === 'aborted')) {
            throw new Error(reason.failure?.message ?? reason.kind);
          }
        }
      }
      return { text };
    },
  };
}
