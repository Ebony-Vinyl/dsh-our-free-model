import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { loadConfig, SCHEMA_VERSION } from './config.js';

export async function migrate(pool, rootDir) {
  const dir = path.join(rootDir, 'migrations');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`ofm_leaderboard_migration:${rootDir}`]);
    await client.query('CREATE TABLE IF NOT EXISTS lb_schema_version (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const { rows } = await client.query('SELECT COALESCE(MAX(version), 0) AS version FROM lb_schema_version');
    let current = Number(rows[0].version);
    const files = (await fs.readdir(dir)).filter((name) => /^\d+_.*\.sql$/.test(name)).sort();
    for (const file of files) {
      const version = Number(file.split('_')[0]);
      if (version <= current) continue;
      const sql = await fs.readFile(path.join(dir, file), 'utf8');
      await client.query(sql);
      await client.query('INSERT INTO lb_schema_version (version) VALUES ($1) ON CONFLICT DO NOTHING', [version]);
      current = version;
    }
    await client.query('COMMIT');
    return current;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
  const config = loadConfig();
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  try {
    const version = await migrate(pool, config.rootDir);
    console.log(JSON.stringify({ ok: true, schema: version, expected: SCHEMA_VERSION }));
  } finally {
    await pool.end();
  }
}
