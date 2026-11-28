import Database from 'better-sqlite3';
import { runMigrations } from './migrate.js';

/**
 * Open a SQLite database, enable foreign keys and apply pending migrations.
 * Use ':memory:' (the default) for tests.
 */
export function openDatabase(filename = ':memory:', { migrate = true } = {}) {
  const db = new Database(filename);
  db.pragma('foreign_keys = ON');
  if (filename !== ':memory:') {
    db.pragma('journal_mode = WAL');
  }
  if (migrate) {
    runMigrations(db);
  }
  return db;
}
