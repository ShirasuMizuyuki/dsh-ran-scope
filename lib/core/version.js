import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

let version = '0.0.0';
try {
  const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'), 'utf8'));
  if (typeof pkg?.version === 'string' && pkg.version) version = pkg.version;
} catch { /* 保持兜底版本，不影响启动 */ }
export const PACKAGE_VERSION = version;
