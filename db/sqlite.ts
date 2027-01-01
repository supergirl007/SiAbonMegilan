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
    columns: ['id', 'nip', 'name', 'email', 'role', 'password', 'gender', 'cluster', 'unit', 'office', 'office2'],
  },
  Employees: {
    pk: 'id',
    columns: ['id', 'name', 'nip', 'office', 'office2', 'email', 'gender', 'cluster', 'unit', 'password', 'photoUrl', 'photoUploadCount'],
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

function assertAllowedColumn(table: TableName, column: string): void {
  const schema = SHEET_SCHEMAS[table];
  if (!(schema.columns as readonly string[]).includes(column)) {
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

  // Indexes for hot query paths
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_Admins_nip ON "Admins" ("nip");`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_Users_nip ON "Users" ("nip");`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_Employees_nip ON "Employees" ("nip");`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_Attendance_date ON "Attendance" ("date");`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_Attendance_nip_date ON "Attendance" ("nip", "date");`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_AbsensiSenam_date ON "AbsensiSenam" ("date");`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_AbsensiApel_date ON "AbsensiApel" ("date");`);

  // Playbook hub table (Linktree-style app grid)
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS "playbooks" (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      logo_url TEXT NOT NULL DEFAULT '',
      open_mode TEXT NOT NULL DEFAULT 'viewer',
      is_active INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      sync_status INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  // Non-destructive migration for existing databases created before open_mode existed
  const pbCols = sqliteDb.prepare('PRAGMA table_info("playbooks")').all() as { name: string }[];
  if (!pbCols.some((c) => c.name === 'open_mode')) {
    sqliteDb.exec(`ALTER TABLE "playbooks" ADD COLUMN open_mode TEXT NOT NULL DEFAULT 'viewer';`);
  }
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_playbooks_sync ON "playbooks" (sync_status);`);
  sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_playbooks_active_order ON "playbooks" (is_active, sort_order, created_at);`);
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
  const cols = [...schema.columns, 'sync_status', 'updated_at'];
  const placeholders = cols.map(() => '?').join(', ');
  const updates = schema.columns
    .filter((c) => c !== schema.pk)
    .map((c) => `${q(c)} = excluded.${q(c)}`)
    .concat(['sync_status = excluded.sync_status', 'updated_at = excluded.updated_at'])
    .join(', ');

  return sqliteDb.prepare(`
    INSERT INTO ${q(table)} (${cols.map(q).join(', ')})
    VALUES (${placeholders})
    ON CONFLICT(${q(schema.pk)}) DO UPDATE SET ${updates}
  `);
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

  const stmt = buildUpsertStatement(table);
  const nowIso = new Date().toISOString();
  const params: (string | number)[] = schema.columns.map((col) =>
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
  const stmt = buildUpsertStatement(table);
  const clearDeleteStmt = sqliteDb.prepare(
    'DELETE FROM sync_deletes WHERE table_name = ? AND pk_value = ?'
  );

  let inserted = 0;
  const runTx = sqliteDb.transaction((items: Record<string, unknown>[]) => {
    const nowIso = new Date().toISOString();
    for (const rowObj of items) {
      const pkVal = serializeValue(rowObj[schema.pk]).trim();
      if (!pkVal) continue;
      const params: (string | number)[] = schema.columns.map((col) =>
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
  const entries = Object.entries(partial).filter(
    ([col, val]) => col !== schema.pk && (schema.columns as readonly string[]).includes(col) && val !== undefined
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
  'open_mode',
  'is_active',
  'sort_order',
  'created_at',
  'updated_at',
] as const;

export type PlaybookOpenMode = 'viewer' | 'external';

export interface PlaybookRecord {
  id: string;
  title: string;
  url: string;
  logo_url: string;
  open_mode: PlaybookOpenMode;
  is_active: number;
  sort_order: number;
  sync_status: number;
  created_at: string;
  updated_at: string;
}

function normalizeOpenMode(raw: unknown): PlaybookOpenMode {
  return String(raw ?? '').trim().toLowerCase() === 'external' ? 'external' : 'viewer';
}

function normalizePlaybookRow(row: Record<string, unknown>): PlaybookRecord {
  return {
    id: String(row.id ?? ''),
    title: String(row.title ?? ''),
    url: String(row.url ?? ''),
    logo_url: String(row.logo_url ?? ''),
    open_mode: normalizeOpenMode(row.open_mode),
    is_active: Number(row.is_active) === 1 ? 1 : 0,
    sort_order: Number.isFinite(Number(row.sort_order)) ? Math.trunc(Number(row.sort_order)) : 0,
    sync_status: Number(row.sync_status) === 1 ? 1 : 0,
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
  };
}

export function countPlaybooks(): number {
  const row = sqliteDb.prepare('SELECT COUNT(*) AS cnt FROM "playbooks"').get() as { cnt: number };
  return row ? row.cnt : 0;
}

export function getActivePlaybooks(): PlaybookRecord[] {
  const rows = sqliteDb
    .prepare(
      'SELECT * FROM "playbooks" WHERE is_active = 1 ORDER BY sort_order ASC, created_at ASC'
    )
    .all() as Record<string, unknown>[];
  return rows.map(normalizePlaybookRow);
}

export function getAllPlaybooks(): PlaybookRecord[] {
  const rows = sqliteDb
    .prepare('SELECT * FROM "playbooks" ORDER BY sort_order ASC, created_at ASC')
    .all() as Record<string, unknown>[];
  return rows.map(normalizePlaybookRow);
}

export function getPlaybookById(id: string): PlaybookRecord | undefined {
  const row = sqliteDb
    .prepare('SELECT * FROM "playbooks" WHERE id = ? LIMIT 1')
    .get(String(id).trim()) as Record<string, unknown> | undefined;
  return row ? normalizePlaybookRow(row) : undefined;
}

export function createPlaybook(input: {
  id: string;
  title: string;
  url: string;
  logo_url?: string;
  open_mode?: PlaybookOpenMode | string;
  is_active?: number | boolean;
  sort_order?: number;
}): PlaybookRecord {
  const nowIso = new Date().toISOString();
  const cleanId = String(input.id).trim();
  const isActive = input.is_active === false || input.is_active === 0 ? 0 : 1;
  const sortOrder = Number.isFinite(Number(input.sort_order)) ? Math.trunc(Number(input.sort_order)) : 0;
  const openMode = normalizeOpenMode(input.open_mode);

  const runTx = sqliteDb.transaction(() => {
    sqliteDb
      .prepare(
        `INSERT INTO "playbooks" (id, title, url, logo_url, open_mode, is_active, sort_order, sync_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        cleanId,
        String(input.title).trim(),
        String(input.url).trim(),
        String(input.logo_url ?? '').trim(),
        openMode,
        isActive,
        sortOrder,
        nowIso,
        nowIso
      );

    sqliteDb
      .prepare('DELETE FROM sync_deletes WHERE table_name = ? AND pk_value = ?')
      .run('playbooks', cleanId);
  });

  runTx();
  return getPlaybookById(cleanId)!;
}

export function updatePlaybook(
  id: string,
  input: {
    title?: string;
    url?: string;
    logo_url?: string;
    open_mode?: PlaybookOpenMode | string;
    is_active?: number | boolean;
    sort_order?: number;
  }
): PlaybookRecord | undefined {
  const cleanId = String(id).trim();
  const existing = getPlaybookById(cleanId);
  if (!existing) return undefined;

  const nextTitle = input.title !== undefined ? String(input.title).trim() : existing.title;
  const nextUrl = input.url !== undefined ? String(input.url).trim() : existing.url;
  const nextLogoUrl = input.logo_url !== undefined ? String(input.logo_url).trim() : existing.logo_url;
  const nextOpenMode = input.open_mode !== undefined ? normalizeOpenMode(input.open_mode) : existing.open_mode;
  const nextIsActive =
    input.is_active !== undefined
      ? input.is_active === true || input.is_active === 1
        ? 1
        : 0
      : existing.is_active;
  const nextSortOrder =
    input.sort_order !== undefined && Number.isFinite(Number(input.sort_order))
      ? Math.trunc(Number(input.sort_order))
      : existing.sort_order;
  const nowIso = new Date().toISOString();

  sqliteDb
    .prepare(
      `UPDATE "playbooks"
       SET title = ?, url = ?, logo_url = ?, open_mode = ?, is_active = ?, sort_order = ?, sync_status = 0, updated_at = ?
       WHERE id = ?`
    )
    .run(nextTitle, nextUrl, nextLogoUrl, nextOpenMode, nextIsActive, nextSortOrder, nowIso, cleanId);

  return getPlaybookById(cleanId);
}

export function togglePlaybook(id: string): PlaybookRecord | undefined {
  const cleanId = String(id).trim();
  const existing = getPlaybookById(cleanId);
  if (!existing) return undefined;

  const nextIsActive = existing.is_active === 1 ? 0 : 1;
  const nowIso = new Date().toISOString();

  sqliteDb
    .prepare('UPDATE "playbooks" SET is_active = ?, sync_status = 0, updated_at = ? WHERE id = ?')
    .run(nextIsActive, nowIso, cleanId);

  return getPlaybookById(cleanId);
}

export function deletePlaybook(id: string, queueSheetDelete = true): boolean {
  const cleanId = String(id).trim();
  if (!cleanId) return false;

  const runTx = sqliteDb.transaction(() => {
    const info = sqliteDb.prepare('DELETE FROM "playbooks" WHERE id = ?').run(cleanId);
    if (info.changes > 0 && queueSheetDelete) {
      sqliteDb
        .prepare('INSERT INTO sync_deletes (table_name, pk_value, created_at) VALUES (?, ?, ?)')
        .run('playbooks', cleanId, new Date().toISOString());
    }
    return info.changes > 0;
  });

  return runTx();
}

export function getPendingPlaybooks(limit = 200): PlaybookRecord[] {
  const rows = sqliteDb
    .prepare('SELECT * FROM "playbooks" WHERE sync_status = 0 ORDER BY updated_at ASC LIMIT ?')
    .all(limit) as Record<string, unknown>[];
  return rows.map(normalizePlaybookRow);
}

export function markPlaybooksSynced(items: { id: string; updatedAt: string }[]): void {
  if (items.length === 0) return;
  const stmt = sqliteDb.prepare(
    'UPDATE "playbooks" SET sync_status = 1 WHERE id = ? AND updated_at = ?'
  );
  const tx = sqliteDb.transaction((rows: { id: string; updatedAt: string }[]) => {
    for (const item of rows) {
      stmt.run(item.id, item.updatedAt);
    }
  });
  tx(items);
}

export function upsertPlaybooksFromSheet(rows: Record<string, unknown>[]): number {
  if (rows.length === 0) return 0;
  const stmt = sqliteDb.prepare(`
    INSERT INTO "playbooks" (id, title, url, logo_url, open_mode, is_active, sort_order, sync_status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      url = excluded.url,
      logo_url = excluded.logo_url,
      open_mode = excluded.open_mode,
      is_active = excluded.is_active,
      sort_order = excluded.sort_order,
      sync_status = 1,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at
  `);

  let inserted = 0;
  const runTx = sqliteDb.transaction((items: Record<string, unknown>[]) => {
    const nowIso = new Date().toISOString();
    for (const row of items) {
      const id = String(row.id ?? '').trim();
      if (!id) continue;
      const rawActive = String(row.is_active ?? '1').trim().toLowerCase();
      const isActive = rawActive === '0' || rawActive === 'false' || rawActive === 'nonaktif' ? 0 : 1;
      const parsedOrder = Number(row.sort_order);
      const sortOrder = Number.isFinite(parsedOrder) ? Math.trunc(parsedOrder) : 0;
      const createdAt = String(row.created_at ?? '').trim() || nowIso;
      const updatedAt = String(row.updated_at ?? '').trim() || createdAt;
      stmt.run(
        id,
        String(row.title ?? '').trim(),
        String(row.url ?? '').trim(),
        String(row.logo_url ?? '').trim(),
        normalizeOpenMode(row.open_mode),
        isActive,
        sortOrder,
        createdAt,
        updatedAt
      );
      inserted++;
    }
  });

  runTx(rows);
  return inserted;
}

export function closeDatabase(): void {
  try {
    sqliteDb.close();
  } catch (err) {
    console.error('[SQLite] Error closing database:', err);
  }
}

initSchema();
