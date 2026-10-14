// scripts/wipe-memory.cjs — v1.84 §B 清空 memory/working_memory 表
//   一次性工具：通过 ELECTRON_RUN_AS_NODE 用 Electron 的 ABI 130 加载 better-sqlite3，
//   避免 Node 22 (ABI 127) 与 Electron (ABI 130) 不兼容的问题。
//
// 用法：
//   $env:ELECTRON_RUN_AS_NODE = "1"
//   & node_modules\.pnpm\electron@33.0.0_supports-color@7.1.0\node_modules\electron\dist\electron.exe scripts/wipe-memory.cjs
//
//   默认清空 `$APPDATA\@shanhai\desktop\shanhai.db` 的 memory + working_memory 表。
//   可传 --data-dir 覆盖。
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
let dataDir = process.env.APPDATA
  ? path.join(process.env.APPDATA, '@shanhai', 'desktop')
  : null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--data-dir' && args[i + 1]) {
    dataDir = args[i + 1];
    i += 1;
  }
}
if (!dataDir) {
  console.error('error: cannot determine dataDir; pass --data-dir <path>');
  process.exit(1);
}
const dbPath = path.join(dataDir, 'shanhai.db');
if (!fs.existsSync(dbPath)) {
  console.error(`error: db not found at ${dbPath}`);
  process.exit(1);
}

let Database;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  Database = require('better-sqlite3');
} catch (e) {
  console.error('error: failed to load better-sqlite3:', e.message);
  console.error(
    'hint: run with $env:ELECTRON_RUN_AS_NODE = "1" using Electron binary (ABI 130).',
  );
  process.exit(1);
}

console.log(`[wipe-memory] db = ${dbPath}`);
const db = new Database(dbPath);
try {
  const tables = ['memory', 'working_memory', 'session_file_touch'];
  for (const t of tables) {
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(t);
    if (!exists) {
      console.log(`[wipe-memory] skip ${t} (table does not exist)`);
      continue;
    }
    const before = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    db.exec(`DELETE FROM ${t}`);
    console.log(`[wipe-memory] ${t}: deleted ${before} rows`);
  }
  // 清掉 markdown 双写镜像
  const memoryDir = path.join(dataDir, 'memory');
  if (fs.existsSync(memoryDir)) {
    let removed = 0;
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (ent.isFile() && p.endsWith('.md')) {
          fs.unlinkSync(p);
          removed += 1;
        }
      }
    };
    walk(memoryDir);
    console.log(`[wipe-memory] markdown mirror: deleted ${removed} .md files under ${memoryDir}`);
  } else {
    console.log(`[wipe-memory] no markdown mirror at ${memoryDir}`);
  }
  console.log('[wipe-memory] done.');
} finally {
  db.close();
}