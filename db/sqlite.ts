import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';

export interface SheetSchema {
  pk: string;
  columns: readonly string[];
}

export const SHEET_SCHEMAS = {
  Admins: {
    pk: 'id',
    columns: ['id', 'name', 'nip', 'email', 'phone', 'group', 'isActive', 'access', 'password'],
  },
  Users: {
    pk: 'id',
    columns: ['id', 'nip', 'name', 'email', 'role', 'password', 'gender', 'cluster', 'unit', 'office', 'office2', 'office3'],
  },
  Employees: {
    pk: 'id',
    columns: ['id', 'name', 'nip', 'office', 'office2', 'email', 'gender', 'cluster', 'unit', 'password', 'photoUrl', 'photoUploadCount', 'office3'],
  },
  DeviceBindings: {
    pk: 'nip',
    columns: ['nip', 'deviceId'],
  },
  Attendance: {
    pk: 'id',
    columns: ['id', 'nip', 'name', 'date', 'time', 'type', 'location', 'status', 'photoUrl', 'shift'],
  },
  PasswordResets: {
    pk: 'token',
    columns: ['token', 'userId', 'userType', 'expiresAt'],
  },
  Locations: {
    pk: 'id',
    columns: ['id', 'name', 'desa', 'kecamatan', 'kabupaten', 'coordinates', 'radius'],
  },
  Units: {
    pk: 'id',
    columns: ['id', 'name'],
  },
  Shifts: {
    pk: 'id',
    columns: [
      'id',
      'name',
      'startTime',
      'endTime',
      'fridayEndTime',
      'saturdayEndTime',
      'checkInBeforeMinutes',
      'checkInAfterMinutes',
      'checkOutBeforeMinutes',
      'checkOutAfterMinutes',
      'crossesMidnight',
      'isActive',
      'unit',
      'isOffSunday',
      'isOffHoliday',
    ],
  },
  Announcements: {
    pk: 'id',
    columns: ['id', 'title', 'content', 'date', 'expiryDate', 'isActive'],
  },
  Holidays: {
    pk: 'id',
    columns: ['id', 'date', 'name'],
  },
  Settings: {
    pk: 'key',
    columns: ['key', 'value'],
  },
  ActivitySchedules: {
    pk: 'id',
    columns: ['id', 'name', 'activityType', 'locationName', 'coordinates', 'radius', 'day', 'time', 'isActive'],
  },
  AbsensiSenam: {
    pk: 'id',
    columns: ['id', 'nip', 'name', 'activityId', 'activityName', 'date', 'time', 'location', 'coordinates', 'distance', 'status', 'photoUrl'],
  },
  AbsensiApel: {
    pk: 'id',
    columns: ['id', 'nip', 'name', 'activityId', 'activityName', 'date', 'time', 'location', 'coordinates', 'distance', 'status', 'photoUrl'],
  },
} as const satisfies Record<string, SheetSchema>;

export type TableName = keyof typeof SHEET_SCHEMAS;

export interface PendingDeleteRow {
  id: number;
  table_name: string;
  pk_value: string;
  created_at: string;
}

const DB_PATH = path.resolve(process.env.SQLITE_DB_PATH || './data/database.sqlite');
const dbDir = path.dirname(DB_PATH);

if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

export const sqliteDb = new Database(DB_PATH);

// Enable WAL mode and reasonable durability/concurrency defaults
sqliteDb.pragma('journal_mode = WAL');
sqliteDb.pragma('synchronous = NORMAL');
sqliteDb.pragma('busy_timeout = 5000');

export function getDbPath(): string {
  return DB_PATH;
}

/**
 * Safely quote SQLite identifiers (e.g. "group" in Admins is a reserved keyword).
 */
export function q(identifier: string): string {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function serializeValue(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

const OFFICE_COL_REGEX = /^office([2-9]|[1-9]\d+)?$/i;
const EXTRA_OFFICE_COL_REGEX = /^office([3-9]|[1-9]\d+)$/;
const MULTI_OFFICE_TABLES: readonly TableName[] = ['Users', 'Employees'];

export function isOfficeColumn(colName: string): boolean {
  return OFFICE_COL_REGEX.test(colName.trim());
}

export function getOfficeColumnName(slot1Based: number): string {
  return slot1Based <= 1 ? 'office' : `office${slot1Based}`;
}

export function getOfficeColumnSlot(colName: string): number {
  const clean = colName.trim().toLowerCase();
  if (clean === 'office') return 1;
  const match = clean.match(/^office(\d+)$/);
  return match ? parseInt(match[1], 10) : Number.MAX_SAFE_INTEGER;
}

export function getSortedOfficeColumns(columns: readonly string[]): string[] {
  return columns
    .filter((c) => isOfficeColumn(c))
    .sort((a, b) => getOfficeColumnSlot(a) - getOfficeColumnSlot(b));
}

export function normalizeOfficeValue(val: unknown): string {
  const clean = String(val ?? '').trim();
  return clean.toLowerCase() === 'none' ? '' : clean;
}

export interface SplitOfficeResult {
  fields: Record<string, string>;
  offices: string[];
  hasDelimitedValue: boolean;
  maxSlot: number;
}

/**
 * Splits any legacy '||' delimited office strings (in office, office2, etc.)
 * into individual sequential columns: office, office2, office3, office4, ...
 * Rows without '||' preserve their exact existing column positions.
 */
export function splitOfficeRow(row: Record<string, unknown>, columns: readonly string[]): SplitOfficeResult {
  const officeCols = getSortedOfficeColumns(columns);
  const fields: Record<string, string> = {};
  let hasDelimitedValue = false;

  // First check whether any cell actually contains '||'
  for (const col of officeCols) {
    const raw = String(row[col] ?? '');
    if (raw.includes('||')) {
      hasDelimitedValue = true;
      break;
    }
  }

  if (!hasDelimitedValue) {
    let maxSlot = Math.max(3, ...officeCols.map(getOfficeColumnSlot).filter((n) => Number.isFinite(n)));
    const offices: string[] = [];
    for (const col of officeCols) {
      const val = normalizeOfficeValue(row[col]);
      fields[col] = val;
      if (val) offices.push(val);
    }
    return { fields, offices, hasDelimitedValue: false, maxSlot };
  }

  // Build ordered slot array by expanding any '||' values in place
  const expanded: string[] = [];
  for (const col of officeCols) {
    const raw = String(row[col] ?? '');
    if (raw.includes('||')) {
      const parts = raw.split(/\s*\|\|\s*/).map(normalizeOfficeValue);
      // Preserve intentional leading empty slot when e.g. office2 = " || Sidomukti"
      expanded.push(...parts);
    } else {
      const clean = normalizeOfficeValue(raw);
      expanded.push(clean);
    }
  }

  // Trim trailing empty slots only (keep internal empty slots intact)
  while (expanded.length > 0 && !expanded[expanded.length - 1]) {
    expanded.pop();
  }

  const maxSlot = Math.max(3, expanded.length, ...officeCols.map(getOfficeColumnSlot).filter((n) => Number.isFinite(n)));
  for (let slot = 1; slot <= maxSlot; slot++) {
    const colName = getOfficeColumnName(slot);
    fields[colName] = expanded[slot - 1] ?? '';
  }

  const offices = expanded.filter(Boolean);
  return { fields, offices, hasDelimitedValue: true, maxSlot };
}

function getLiveTableColumns(table: TableName): string[] {
  try {
    const info = sqliteDb.prepare(`PRAGMA table_info(${q(table)})`).all() as { name: string }[];
    return info.map((c) => c.name).filter((n) => n !== 'sync_status' && n !== 'updated_at');
  } catch {
    return [];
  }
}

/**
 * Returns live column names for a table (excluding sync_status & updated_at),
 * preserving schema order and appending any dynamically added officeN columns.
 */
export function getTableColumns(table: TableName): string[] {
  const schemaCols: string[] = [...SHEET_SCHEMAS[table].columns];
  const liveCols = getLiveTableColumns(table);
  if (liveCols.length === 0) return schemaCols;
  const liveSet = new Set(liveCols);
  const merged = schemaCols.filter((c) => liveSet.has(c));
  for (const col of liveCols) {
    if (!merged.includes(col)) merged.push(col);
  }
  return merged;
}

/**
 * Safely adds missing office3, office4, ... columns to Users or Employees
 * using ALTER TABLE ADD COLUMN without modifying any existing columns or data.
 */
export function ensureOfficeColumns(table: TableName, upToSlotOrNames: number | string[]): string[] {
  if (!MULTI_OFFICE_TABLES.includes(table)) return [];

  const targetNames: string[] = Array.isArray(upToSlotOrNames)
    ? upToSlotOrNames.filter((n) => EXTRA_OFFICE_COL_REGEX.test(n))
    : Array.from(
        { length: Math.max(0, upToSlotOrNames - 2) },
        (_, i) => getOfficeColumnName(i + 3)
      ).filter((n) => EXTRA_OFFICE_COL_REGEX.test(n));

  if (targetNames.length === 0) return [];

  const existing = new Set(getLiveTableColumns(table));
  const added: string[] = [];

  for (const col of targetNames) {
    if (!existing.has(col)) {
      sqliteDb.exec(`ALTER TABLE ${q(table)} ADD COLUMN ${q(col)} TEXT NOT NULL DEFAULT '';`);
      existing.add(col);
      added.push(col);
    }
  }

  return added;
}

function assertAllowedColumn(table: TableName, column: string): void {
  const allowed = getTableColumns(table);
  if (!allowed.includes(column)) {
    throw new Error(`Invalid column "${column}" for table "${table}"`);
  }
}

export function initSchema(): void {
  for (const [table, schema] of Object.entries(SHEET_SCHEMAS)) {
    const colDefs = schema.columns.map((col) =>
      col === schema.pk ? `${q(col)} TEXT PRIMARY KEY` : `${q(col)} TEXT NOT NULL DEFAULT ''`
    );
    colDefs.push('sync_status INTEGER NOT NULL DEFAULT 0');
    colDefs.push("updated_at TEXT NOT NULL DEFAULT (datetime('now'))");

    sqliteDb.exec(`CREATE TABLE IF NOT EXISTS ${q(table)} (${colDefs.join(', ')});`);
    sqliteDb.exec(
      `CREATE INDEX IF NOT EXISTS ${q(`idx_${table}_sync`)} ON ${q(table)} (sync_status);`
    );
  }

  // Deletion sync queue so DELETE operations replicate to Google Sheets in background
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS sync_deletes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      pk_value TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Safely upgrade existing SQLite tables to include office3 without altering existing data
  ensureOfficeColumns('Users', 3);
  ensureOfficeColumns('Employees', 3);

  // Playbook (Linktree-style in-app hub) table — synced to Google Sheets tab "Playbooks"
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS "playbooks" (
      "id" TEXT PRIMARY KEY,
      "title" TEXT NOT NULL DEFAULT '',
      "url" TEXT NOT NULL DEFAULT '',
      "logo_url" TEXT NOT NULL DEFAULT '',
      "is_active" INTEGER NOT NULL DEFAULT 1,
      "sort_order" INTEGER NOT NULL DEFAULT 0,
      "open_mode" TEXT NOT NULL DEFAULT 'viewer',
      "sync_status" INTEGER NOT NULL DEFAULT 0,
      "created_at" TEXT NOT NULL DEFAULT (datetime('now')),
      "updated_at" TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  // Safely add open_mode column to pre-existing playbooks tables without losing data
  const playbookCols = sqliteDb.prepare('PRAGMA table_info("playbooks")').all() as { name: string }[];
  if (!playbookCols.some((c) => c.name === 'open_mode')) {
    sqliteDb.exec(`ALTER TABLE "playbooks" ADD COLUMN "open_mode" TEXT NOT NULL DEFAULT 'viewer';`);
  }
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_playbooks_sync ON "playbooks" (sync_status);`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_playbooks_active_order ON "playbooks" (is_active, sort_order, created_at);`);

  // Indexes for hot query paths
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_Admins_nip ON "Admins" ("nip");`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_Users_nip ON "Users" ("nip");`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_Employees_nip ON "Employees" ("nip");`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_Attendance_date ON "Attendance" ("date");`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_Attendance_nip_date ON "Attendance" ("nip", "date");`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_AbsensiSenam_date ON "AbsensiSenam" ("date");`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_AbsensiApel_date ON "AbsensiApel" ("date");`);
}

export interface OfficeMigrationStats {
  table: TableName;
  scanned: number;
  migrated: number;
  columnsAdded: string[];
}

/**
 * One-time idempotent migration for SQLite:
 * Scans Users & Employees for legacy '||' delimiters in office columns and splits
 * them into separate columns (office, office2, office3, office4, ...).
 * Rows without '||' are left completely untouched.
 */
export function migrateDelimitedOfficesInSqlite(dryRun = false): OfficeMigrationStats[] {
  const results: OfficeMigrationStats[] = [];

  for (const table of MULTI_OFFICE_TABLES) {
    const schema = SHEET_SCHEMAS[table];
    const currentCols = getTableColumns(table);
    const officeCols = getSortedOfficeColumns(currentCols);
    const rows = getAllRows(table);

    let maxNeededSlot = 3;
    const pendingUpdates: { pk: string; fields: Record<string, string> }[] = [];

    for (const row of rows) {
      const split = splitOfficeRow(row, officeCols);
      if (!split.hasDelimitedValue) continue;
      if (split.maxSlot > maxNeededSlot) maxNeededSlot = split.maxSlot;
      const pkVal = String(row[schema.pk] ?? '').trim();
      if (!pkVal) continue;
      pendingUpdates.push({ pk: pkVal, fields: split.fields });
    }

    let columnsAdded: string[] = [];
    if (!dryRun) {
      columnsAdded = ensureOfficeColumns(table, maxNeededSlot);
      if (pendingUpdates.length > 0) {
        const tx = sqliteDb.transaction((items: { pk: string; fields: Record<string, string> }[]) => {
          for (const item of items) {
            updateRowFields(table, item.pk, item.fields, 0);
          }
        });
        tx(pendingUpdates);
        console.log(
          `[SQLiteMigration] Split '||' pada ${pendingUpdates.length} baris di tabel "${table}"` +
            (columnsAdded.length > 0 ? ` (kolom baru: ${columnsAdded.join(', ')})` : '')
        );
      }
    } else if (maxNeededSlot > 3) {
      const existing = new Set(currentCols);
      for (let s = 3; s <= maxNeededSlot; s++) {
        const name = getOfficeColumnName(s);
        if (!existing.has(name)) columnsAdded.push(name);
      }
    }

    results.push({
      table,
      scanned: rows.length,
      migrated: pendingUpdates.length,
      columnsAdded,
    });
  }

  return results;
}

export function countRows(table: TableName): number {
  const row = sqliteDb.prepare(`SELECT COUNT(*) AS cnt FROM ${q(table)}`).get() as { cnt: number };
  return row ? row.cnt : 0;
}

export function getAllRows(table: TableName): Record<string, string>[] {
  return sqliteDb.prepare(`SELECT * FROM ${q(table)}`).all() as Record<string, string>[];
}

export function getRowByPk(table: TableName, pkValue: string): Record<string, string> | undefined {
  const { pk } = SHEET_SCHEMAS[table];
  return sqliteDb
    .prepare(`SELECT * FROM ${q(table)} WHERE ${q(pk)} = ? LIMIT 1`)
    .get(String(pkValue)) as Record<string, string> | undefined;
}

export function findRowBy(
  table: TableName,
  column: string,
  value: string
): Record<string, string> | undefined {
  assertAllowedColumn(table, column);
  return sqliteDb
    .prepare(`SELECT * FROM ${q(table)} WHERE TRIM(${q(column)}) = TRIM(?) LIMIT 1`)
    .get(String(value)) as Record<string, string> | undefined;
}

export function findRowsBy(
  table: TableName,
  column: string,
  value: string
): Record<string, string>[] {
  assertAllowedColumn(table, column);
  return sqliteDb
    .prepare(`SELECT * FROM ${q(table)} WHERE TRIM(${q(column)}) = TRIM(?)`)
    .all(String(value)) as Record<string, string>[];
}

function buildUpsertStatement(table: TableName) {
  const schema = SHEET_SCHEMAS[table];
  const tableCols = getTableColumns(table);
  const cols = [...tableCols, 'sync_status', 'updated_at'];
  const placeholders = cols.map(() => '?').join(', ');
  const updates = tableCols
    .filter((c) => c !== schema.pk)
    .map((c) => `${q(c)} = excluded.${q(c)}`)
    .concat(['sync_status = excluded.sync_status', 'updated_at = excluded.updated_at'])
    .join(', ');

  return {
    tableCols,
    stmt: sqliteDb.prepare(`
      INSERT INTO ${q(table)} (${cols.map(q).join(', ')})
      VALUES (${placeholders})
      ON CONFLICT(${q(schema.pk)}) DO UPDATE SET ${updates}
    `),
  };
}

export function upsertRow(
  table: TableName,
  rowObj: Record<string, unknown>,
  syncStatus: 0 | 1 = 0
): void {
  const schema = SHEET_SCHEMAS[table];
  const pkVal = serializeValue(rowObj[schema.pk]).trim();
  if (!pkVal) {
    throw new Error(`Missing primary key "${schema.pk}" for table "${table}"`);
  }

  // Dynamically add extra officeN columns if present in payload
  if (MULTI_OFFICE_TABLES.includes(table)) {
    const extraOfficeCols = Object.keys(rowObj).filter((k) => EXTRA_OFFICE_COL_REGEX.test(k));
    if (extraOfficeCols.length > 0) ensureOfficeColumns(table, extraOfficeCols);
  }

  const { tableCols, stmt } = buildUpsertStatement(table);
  const nowIso = new Date().toISOString();
  const params: (string | number)[] = tableCols.map((col) =>
    col === schema.pk ? pkVal : serializeValue(rowObj[col])
  );
  params.push(syncStatus, nowIso);
  stmt.run(...params);

  // If a record with the same PK is re-inserted/updated, drop stale queued deletes for it
  if (syncStatus === 0) {
    sqliteDb
      .prepare('DELETE FROM sync_deletes WHERE table_name = ? AND pk_value = ?')
      .run(table, pkVal);
  }
}

export function upsertMany(
  table: TableName,
  rowObjs: Record<string, unknown>[],
  syncStatus: 0 | 1 = 0
): number {
  if (rowObjs.length === 0) return 0;
  const schema = SHEET_SCHEMAS[table];

  if (MULTI_OFFICE_TABLES.includes(table)) {
    const extraOfficeCols = new Set<string>();
    for (const rowObj of rowObjs) {
      for (const k of Object.keys(rowObj)) {
        if (EXTRA_OFFICE_COL_REGEX.test(k)) extraOfficeCols.add(k);
      }
    }
    if (extraOfficeCols.size > 0) ensureOfficeColumns(table, Array.from(extraOfficeCols));
  }

  const { tableCols, stmt } = buildUpsertStatement(table);
  const clearDeleteStmt = sqliteDb.prepare(
    'DELETE FROM sync_deletes WHERE table_name = ? AND pk_value = ?'
  );

  let inserted = 0;
  const runTx = sqliteDb.transaction((items: Record<string, unknown>[]) => {
    const nowIso = new Date().toISOString();
    for (const rowObj of items) {
      const pkVal = serializeValue(rowObj[schema.pk]).trim();
      if (!pkVal) continue;
      const params: (string | number)[] = tableCols.map((col) =>
        col === schema.pk ? pkVal : serializeValue(rowObj[col])
      );
      params.push(syncStatus, nowIso);
      stmt.run(...params);
      if (syncStatus === 0) {
        clearDeleteStmt.run(table, pkVal);
      }
      inserted++;
    }
  });

  runTx(rowObjs);
  return inserted;
}

export function updateRowFields(
  table: TableName,
  pkValue: string,
  partial: Record<string, unknown>,
  syncStatus: 0 | 1 = 0
): boolean {
  const schema = SHEET_SCHEMAS[table];

  if (MULTI_OFFICE_TABLES.includes(table)) {
    const extraOfficeCols = Object.keys(partial).filter((k) => EXTRA_OFFICE_COL_REGEX.test(k));
    if (extraOfficeCols.length > 0) ensureOfficeColumns(table, extraOfficeCols);
  }

  const tableCols = getTableColumns(table);
  const entries = Object.entries(partial).filter(
    ([col, val]) => col !== schema.pk && tableCols.includes(col) && val !== undefined
  );
  if (entries.length === 0) return false;

  const setClauses = entries.map(([col]) => `${q(col)} = ?`);
  setClauses.push('sync_status = ?');
  setClauses.push('updated_at = ?');

  const params: (string | number)[] = entries.map(([, val]) => serializeValue(val));
  params.push(syncStatus, new Date().toISOString(), String(pkValue));

  const info = sqliteDb
    .prepare(`UPDATE ${q(table)} SET ${setClauses.join(', ')} WHERE ${q(schema.pk)} = ?`)
    .run(...params);

  return info.changes > 0;
}

export function deleteRowByPk(
  table: TableName,
  pkValue: string,
  queueSheetDelete = true
): boolean {
  const { pk } = SHEET_SCHEMAS[table];
  const cleanPk = String(pkValue).trim();
  if (!cleanPk) return false;

  const runTx = sqliteDb.transaction(() => {
    const info = sqliteDb
      .prepare(`DELETE FROM ${q(table)} WHERE ${q(pk)} = ?`)
      .run(cleanPk);
    if (info.changes > 0 && queueSheetDelete) {
      sqliteDb
        .prepare('INSERT INTO sync_deletes (table_name, pk_value, created_at) VALUES (?, ?, ?)')
        .run(table, cleanPk, new Date().toISOString());
    }
    return info.changes > 0;
  });

  return runTx();
}

export function getPendingRows(table: TableName, limit = 200): Record<string, unknown>[] {
  return sqliteDb
    .prepare(`SELECT * FROM ${q(table)} WHERE sync_status = 0 ORDER BY updated_at ASC LIMIT ?`)
    .all(limit) as Record<string, unknown>[];
}

export function markRowsSynced(
  table: TableName,
  items: { pk: string; updatedAt: string }[]
): void {
  if (items.length === 0) return;
  const { pk } = SHEET_SCHEMAS[table];
  const stmt = sqliteDb.prepare(
    `UPDATE ${q(table)} SET sync_status = 1 WHERE ${q(pk)} = ? AND updated_at = ?`
  );
  const tx = sqliteDb.transaction((rows: { pk: string; updatedAt: string }[]) => {
    for (const item of rows) {
      stmt.run(item.pk, item.updatedAt);
    }
  });
  tx(items);
}

export function getPendingDeletes(limit = 200): PendingDeleteRow[] {
  return sqliteDb
    .prepare('SELECT id, table_name, pk_value, created_at FROM sync_deletes ORDER BY id ASC LIMIT ?')
    .all(limit) as PendingDeleteRow[];
}

export function clearProcessedDeletes(ids: number[]): void {
  if (ids.length === 0) return;
  const stmt = sqliteDb.prepare('DELETE FROM sync_deletes WHERE id = ?');
  const tx = sqliteDb.transaction((delIds: number[]) => {
    for (const id of delIds) stmt.run(id);
  });
  tx(ids);
}

export const PLAYBOOK_SHEET_COLUMNS = [
  'id',
  'title',
  'url',
  'logo_url',
  'is_active',
  'sort_order',
  'created_at',
  'updated_at',
  'open_mode',
] as const;

export type PlaybookOpenMode = 'viewer' | 'external';

export function normalizePlaybookOpenMode(raw: unknown): PlaybookOpenMode {
  return String(raw ?? '').trim().toLowerCase() === 'external' ? 'external' : 'viewer';
}

export interface PlaybookRecord {
  id: string;
  title: string;
  url: string;
  logo_url: string;
  is_active: number;
  sort_order: number;
  open_mode: PlaybookOpenMode;
  sync_status: number;
  created_at: string;
  updated_at: string;
}

export function countPlaybooks(): number {
  const row = sqliteDb.prepare('SELECT COUNT(*) AS cnt FROM "playbooks"').get() as { cnt: number };
  return row ? row.cnt : 0;
}

export function getActivePlaybooks(): PlaybookRecord[] {
  return sqliteDb
    .prepare(
      'SELECT * FROM "playbooks" WHERE is_active = 1 ORDER BY sort_order ASC, created_at ASC'
    )
    .all() as PlaybookRecord[];
}

export function getAllPlaybooks(): PlaybookRecord[] {
  return sqliteDb
    .prepare('SELECT * FROM "playbooks" ORDER BY sort_order ASC, created_at ASC')
    .all() as PlaybookRecord[];
}

export function getPlaybookById(id: string): PlaybookRecord | undefined {
  return sqliteDb
    .prepare('SELECT * FROM "playbooks" WHERE id = ? LIMIT 1')
    .get(String(id).trim()) as PlaybookRecord | undefined;
}

export function createPlaybook(input: {
  id: string;
  title: string;
  url: string;
  logo_url?: string;
  is_active?: number | boolean;
  sort_order?: number;
  open_mode?: PlaybookOpenMode | string;
}): PlaybookRecord {
  const nowIso = new Date().toISOString();
  const isActive = input.is_active === false || input.is_active === 0 ? 0 : 1;
  const sortOrder = Number.isFinite(Number(input.sort_order)) ? Number(input.sort_order) : 0;
  const openMode = normalizePlaybookOpenMode(input.open_mode);
  const cleanId = String(input.id).trim();
  const cleanTitle = String(input.title).trim();
  const cleanUrl = String(input.url).trim();
  const cleanLogo = String(input.logo_url || '').trim();

  sqliteDb
    .prepare(
      `INSERT INTO "playbooks" (id, title, url, logo_url, is_active, sort_order, open_mode, sync_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    )
    .run(cleanId, cleanTitle, cleanUrl, cleanLogo, isActive, sortOrder, openMode, nowIso, nowIso);

  sqliteDb
    .prepare('DELETE FROM sync_deletes WHERE table_name = ? AND pk_value = ?')
    .run('playbooks', cleanId);

  return getPlaybookById(cleanId)!;
}

export function updatePlaybook(
  id: string,
  patch: {
    title?: string;
    url?: string;
    logo_url?: string;
    is_active?: number | boolean;
    sort_order?: number;
    open_mode?: PlaybookOpenMode | string;
  }
): PlaybookRecord | undefined {
  const existing = getPlaybookById(id);
  if (!existing) return undefined;

  const nextTitle = patch.title !== undefined ? String(patch.title).trim() : existing.title;
  const nextUrl = patch.url !== undefined ? String(patch.url).trim() : existing.url;
  const nextLogo = patch.logo_url !== undefined ? String(patch.logo_url).trim() : existing.logo_url;
  const nextActive =
    patch.is_active !== undefined
      ? patch.is_active === false || patch.is_active === 0
        ? 0
        : 1
      : existing.is_active;
  const nextSort =
    patch.sort_order !== undefined && Number.isFinite(Number(patch.sort_order))
      ? Number(patch.sort_order)
      : existing.sort_order;
  const nextOpenMode =
    patch.open_mode !== undefined
      ? normalizePlaybookOpenMode(patch.open_mode)
      : normalizePlaybookOpenMode(existing.open_mode);
  const nowIso = new Date().toISOString();

  sqliteDb
    .prepare(
      `UPDATE "playbooks"
       SET title = ?, url = ?, logo_url = ?, is_active = ?, sort_order = ?, open_mode = ?, sync_status = 0, updated_at = ?
       WHERE id = ?`
    )
    .run(nextTitle, nextUrl, nextLogo, nextActive, nextSort, nextOpenMode, nowIso, existing.id);

  return getPlaybookById(existing.id);
}

export function togglePlaybook(id: string): PlaybookRecord | undefined {
  const existing = getPlaybookById(id);
  if (!existing) return undefined;
  const nextActive = existing.is_active === 1 ? 0 : 1;
  const nowIso = new Date().toISOString();

  sqliteDb
    .prepare('UPDATE "playbooks" SET is_active = ?, sync_status = 0, updated_at = ? WHERE id = ?')
    .run(nextActive, nowIso, existing.id);

  return getPlaybookById(existing.id);
}

export function deletePlaybook(id: string, queueSheetDelete = true): boolean {
  const cleanId = String(id).trim();
  if (!cleanId) return false;

  const tx = sqliteDb.transaction(() => {
    const info = sqliteDb.prepare('DELETE FROM "playbooks" WHERE id = ?').run(cleanId);
    if (info.changes > 0 && queueSheetDelete) {
      sqliteDb
        .prepare('INSERT INTO sync_deletes (table_name, pk_value, created_at) VALUES (?, ?, ?)')
        .run('playbooks', cleanId, new Date().toISOString());
    }
    return info.changes > 0;
  });

  return tx();
}

export function getPendingPlaybooks(limit = 200): PlaybookRecord[] {
  return sqliteDb
    .prepare('SELECT * FROM "playbooks" WHERE sync_status = 0 ORDER BY updated_at ASC LIMIT ?')
    .all(limit) as PlaybookRecord[];
}

export function markPlaybooksSynced(items: { id: string; updatedAt: string }[]): void {
  if (items.length === 0) return;
  const stmt = sqliteDb.prepare(
    'UPDATE "playbooks" SET sync_status = 1 WHERE id = ? AND updated_at = ?'
  );
  const tx = sqliteDb.transaction((rows: { id: string; updatedAt: string }[]) => {
    for (const row of rows) stmt.run(row.id, row.updatedAt);
  });
  tx(items);
}

export function upsertPlaybooksFromSheet(rows: Record<string, unknown>[]): number {
  if (rows.length === 0) return 0;
  const stmt = sqliteDb.prepare(`
    INSERT INTO "playbooks" (id, title, url, logo_url, is_active, sort_order, open_mode, sync_status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      url = excluded.url,
      logo_url = excluded.logo_url,
      is_active = excluded.is_active,
      sort_order = excluded.sort_order,
      open_mode = excluded.open_mode,
      sync_status = 1,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at
  `);

  let count = 0;
  const nowIso = new Date().toISOString();
  const tx = sqliteDb.transaction((items: Record<string, unknown>[]) => {
    for (const row of items) {
      const id = String(row.id ?? '').trim();
      const title = String(row.title ?? '').trim();
      const url = String(row.url ?? '').trim();
      if (!id || !title || !url) continue;
      const logoUrl = String(row.logo_url ?? '').trim();
      const rawActive = String(row.is_active ?? '1').trim().toLowerCase();
      const isActive = rawActive === '0' || rawActive === 'false' ? 0 : 1;
      const sortOrder = Number.isFinite(Number(row.sort_order)) ? Number(row.sort_order) : 0;
      const openMode = normalizePlaybookOpenMode(row.open_mode);
      const createdAt = String(row.created_at ?? '').trim() || nowIso;
      const updatedAt = String(row.updated_at ?? '').trim() || nowIso;
      stmt.run(id, title, url, logoUrl, isActive, sortOrder, openMode, createdAt, updatedAt);
      count++;
    }
  });
  tx(rows);
  return count;
}

export function closeDatabase(): void {
  try {
    sqliteDb.close();
  } catch (err) {
    console.error('[SQLite] Error closing database:', err);
  }
}

initSchema();
