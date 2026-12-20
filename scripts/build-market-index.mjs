// 生成 DSH 插件市场索引（format 1）到 market/index.json。
// 用法：node scripts/build-market-index.mjs [--timestamp <unix秒>]
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'ShirasuMizuyuki/dsh-ran-scope';
const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));

const argi = process.argv.indexOf('--timestamp');
const timestamp = argi !== -1
  ? Number(process.argv[argi + 1])
  : Number(process.env.RANSCOPE_PUBLISH_TIMESTAMP || Math.floor(Date.now() / 1000));
if (!Number.isInteger(timestamp) || timestamp < 0) throw new Error('publishTimestamp 必须是 Unix 秒整数');

const index = {
  format: 1,
  title: { en: 'Ran Scope', zh: '蓝镜插件' },
  description: {
    en: 'Context and usage dashboard for DSH / DSH Go: context breakdown chart, three compression profiles, memory hooks, balance, and session management.',
    zh: '蓝镜 Ran Scope：DSH / DSH Go 的上下文与用量看板插件，带构成饼图、三档压缩、记忆、余额与会话管理。',
  },
  metadata: {
    categories: {
      context: { title: { en: 'Context & Memory', zh: '记忆与上下文' } },
    },
    labels: {},
    sortKeys: {},
  },
  plugins: [
    {
      name: pkg.name,
      title: pkg.dshGo?.title ?? { en: 'Ran Scope', zh: '蓝镜' },
      description: {
        en: 'Ran Scope for DSH / DSH Go: context breakdown donut, cache hits, three compression profiles, memory, usage and balance, safe session management, and a unified settings center.',
        zh: pkg.description,
      },
      icon: `https://raw.githubusercontent.com/${REPO}/main/icon.png`,
      author: 'ShirasuMizuyuki',
      homepage: `https://github.com/${REPO}#readme`,
      repository: { url: `https://github.com/${REPO}` },
      metadata: {
        category: 'context',
        keywords: ['context', 'compaction', 'memory', 'usage', 'balance', 'sessions', 'dsh-go', '上下文'],
      },
      versions: [
        {
          version: pkg.version,
          publishTimestamp: timestamp,
          source: { type: 'npm' },
          engines: { dsh: pkg.engines?.dsh ?? '>=0.3.0' },
        },
      ],
    },
  ],
};

await mkdir(join(ROOT, 'market'), { recursive: true });
await writeFile(join(ROOT, 'market', 'index.json'), JSON.stringify(index, null, 2) + '\n');
console.log(`market/index.json 已生成：${pkg.name}@${pkg.version}（timestamp ${timestamp}）`);
