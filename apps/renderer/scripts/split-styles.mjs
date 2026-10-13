// 一次性脚本：把 apps/renderer/src/styles.css 按行号切分为多个子文件
// 按字节 offset 切，规避行尾差异；输出统一为 LF。
// 用法：node apps/renderer/scripts/split-styles.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..'); // apps/renderer
const repoRoot = resolve(root, '../..');
const relPath = 'apps/renderer/src/styles.css';

// 从 git HEAD 读原始 bytes（可能含 CRLF），然后做行尾规范化得到我们自己的行号体系
const buf = execSync(`git -C "${repoRoot}" show HEAD:${relPath}`, { stdio: ['ignore', 'pipe', 'ignore'] });
const text = buf.toString('utf8').replace(/\r\n?/g, '\n');
const lines = text.split('\n');
// lines[i] 对应原 1-based 行号 i+1
const n = lines.length;
console.log(`git HEAD ${relPath} normalized to ${n} lines (LF)`);

const slices = [
  { file: 'src/styles/reset.css', from: 12, to: 110, label: 'reset' },
  { file: 'src/styles/shell.css', from: 111, to: 225, label: 'app shell' },
  { file: 'src/styles/panels.css', from: 226, to: 693, label: 'panels' },
  { file: 'src/styles/banners.css', from: 694, to: 773, label: 'banners & overlays + selection' },
  { file: 'src/styles/legacy-compat.css', from: 775, to: 1084, label: 'legacy className 兼容层' },
  { file: 'src/styles/dialogs.css', from: 1085, to: 1123, label: 'permission dialog' },
  { file: 'src/styles/uncommitted.css', from: 1125, to: 1206, label: 'uncommitted snapshot banner' },
];

for (const { file, from, to, label } of slices) {
  const block = lines.slice(from - 1, to).join('\n');
  const banner = `/* ============================================================================
 * ${file.split('/').pop()} — ${label}
 * 切分自原 styles.css 行 ${from}-${to}（阶段 A.2）
 * 行尾已统一为 LF。
 * ========================================================================== */

`;
  const out = resolve(root, file);
  writeFileSync(out, banner + block + '\n', 'utf8');
  console.log(`wrote ${file}  (${to - from + 1} source lines)`);
}
