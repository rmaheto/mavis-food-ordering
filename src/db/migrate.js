import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MIGRATIONS_DIR = path.resolve(here, '..', '..', 'db', 'migrations');

/**
 * Apply SQL migration files (*.sql) in filename order. Applied files are
 * recorded in schema_migrations, so repeated runs are no-ops.
 * Returns the names of migrations applied by this call.
 */
export function runMigrations(db, dir = DEFAULT_MIGRATIONS_DIR) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name       TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`);

  const done = new Set(
    db.prepare('SELECT name FROM schema_migrations').all().map((r) => r.name)
  );
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const record = db.prepare('INSERT INTO schema_migrations (name) VALUES (?)');
  const applied = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      record.run(file);
    })();
    applied.push(file);
  }
  return applied;
}

// CLI: node src/db/migrate.js [database-file]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { openDatabase } = await import('./connection.js');
  const file = process.argv[2] || process.env.DATABASE_PATH || 'app.sqlite';
  const db = openDatabase(file, { migrate: false });
  const applied = runMigrations(db);
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'No pending migrations');
  db.close();
}
