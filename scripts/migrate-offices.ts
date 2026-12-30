/**
 * One-time safe migration script to split legacy '||'-concatenated office columns
 * into individual columns (office, office2, office3, office4, ...) across BOTH:
 *   1. SQLite primary database (Users & Employees tables)
 *   2. Google Sheets (Users & Employees tabs via official googleapis SDK)
 *
 * Usage:
 *   npx tsx scripts/migrate-offices.ts --dry-run   # preview without writing
 *   npx tsx scripts/migrate-offices.ts             # execute migration safely
 */
import 'dotenv/config';
import { closeDatabase, getDbPath, migrateDelimitedOfficesInSqlite } from '../db/sqlite.js';
import { migrateDelimitedOfficesInSheets } from '../services/sheetsSync.js';

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  console.log(`[Migration] Mode: ${dryRun ? 'DRY-RUN (no writes)' : 'LIVE'}`);
  console.log(`[Migration] SQLite path: ${getDbPath()}`);

  const sqliteStats = migrateDelimitedOfficesInSqlite(dryRun);
  console.log('[Migration] SQLite result:', JSON.stringify(sqliteStats, null, 2));

  const sheetStats = await migrateDelimitedOfficesInSheets(dryRun);
  console.log('[Migration] Google Sheets result:', JSON.stringify(sheetStats, null, 2));

  closeDatabase();
  console.log('[Migration] Done.');
}

main().catch((err) => {
  console.error('[Migration] Failed:', err);
  closeDatabase();
  process.exit(1);
});
