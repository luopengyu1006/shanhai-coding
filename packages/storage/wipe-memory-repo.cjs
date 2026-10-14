// Same as wipe-memory.cjs but targets the in-repo .shanhai/shanhai.db (CLI usage).
// 同样清空 memory + working_memory + session_file_touch。
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..', '..');
const dataDir = path.join(repoRoot, '.shanhai');
const dbPath = path.join(dataDir, 'shanhai.db');
if (!fs.existsSync(dbPath)) {
  console.error(`error: db not found at ${dbPath}`);
  process.exit(1);
}

const Database = require('better-sqlite3');
console.log(`[wipe-memory-repo] db = ${dbPath}`);
const db = new Database(dbPath);
try {
  for (const t of ['memory', 'working_memory', 'session_file_touch']) {
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(t);
    if (!exists) {
      console.log(`[wipe-memory-repo] skip ${t} (table does not exist)`);
      continue;
    }
    const before = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    db.exec(`DELETE FROM ${t}`);
    console.log(`[wipe-memory-repo] ${t}: deleted ${before} rows`);
  }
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
    console.log(
      `[wipe-memory-repo] markdown mirror: deleted ${removed} .md files under ${memoryDir}`,
    );
  }
  console.log(`[wipe-memory-repo] done.`);
} finally {
  db.close();
}