#!/usr/bin/env node
// 独立离线脚本：仅手动执行，不随插件运行时加载、不被依赖链引用。
// 用法：node scripts/import-legacy.mjs [--source <旧缓存目录>] [--dry-run]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const home = process.env.DSH_HOME || join(homedir(), '.dsh');
const sourceIdx = args.indexOf('--source');
const legacyRoot = sourceIdx >= 0 ? args[sourceIdx + 1] : join(home, 'cache', 'local-context-cost-usage');
const target = join(home, 'cache', 'dsh-ran-scope', 'v2');
if (!existsSync(legacyRoot)) { console.error(`未找到旧数据目录：${legacyRoot}`); process.exit(1); }
const files = [];
const walk = (dir, depth) => {
  if (depth > 4) return;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, depth + 1);
    else if (name.endsWith('.json') || name.endsWith('.jsonl')) files.push(full);
  }
};
walk(legacyRoot, 0);
console.log(`发现旧数据文件 ${files.length} 个；目标 ${target}`);
if (dryRun) { for (const f of files) console.log(`[dry-run] ${f}`); process.exit(0); }
mkdirSync(join(target, 'legacy-import'), { recursive: true });
const manifest = { importedAt: Date.now(), source: legacyRoot, files: [] };
for (const file of files) {
  const dest = join(target, 'legacy-import', file.replace(/^[A-Za-z]:[\\/]|\//g, '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(-120));
  copyFileSync(file, dest);
  manifest.files.push({ from: file, to: dest });
}
writeFileSync(join(target, 'legacy-import', 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(`已复制 ${manifest.files.length} 个旧文件到 legacy-import/（仅作历史留档，运行时不读取）。`);
