import { google, sheets_v4 } from 'googleapis';
import {
  PLAYBOOK_SHEET_COLUMNS,
  SHEET_SCHEMAS,
  TableName,
  clearProcessedDeletes,
  countPlaybooks,
  countRows,
  ensureOfficeColumns,
  getOfficeColumnName,
  getPendingDeletes,
  getPendingPlaybooks,
  getPendingRows,
  getRowByPk,
  getSortedOfficeColumns,
  getTableColumns,
  isOfficeColumn,
  markPlaybooksSynced,
  markRowsSynced,
  splitOfficeRow,
  updateRowFields,
  upsertMany,
  upsertPlaybooksFromSheet,
} from '../db/sqlite.js';

const PLAYBOOK_SHEET_NAME = 'Playbooks';

const SHEETS_CELL_LIMIT = 49_000;
const SYNC_INTERVAL_MS = Math.max(15_000, Number(process.env.SHEETS_SYNC_INTERVAL_MS || 90_000));

let sheetsClient: sheets_v4.Sheets | null = null;
let sheetMetaCache: Map<string, number> | null = null;
let isSyncing = false;
let needsAnotherPass = false;
let workerTimer: NodeJS.Timeout | null = null;
let debounceTimer: NodeJS.Timeout | null = null;

function getSpreadsheetId(): string {
  return (process.env.SPREADSHEET_ID || '').trim();
}

function normalizePrivateKey(raw: string): string {
  let key = raw.replace(/\\\\n/g, '\n').replace(/\\n/g, '\n');
  if (key && !key.includes('\n')) {
    key = key
      .replace(/-----BEGIN PRIVATE KEY-----/, '-----BEGIN PRIVATE KEY-----\n')
      .replace(/-----END PRIVATE KEY-----/, '\n-----END PRIVATE KEY-----\n')
      .replace(/(.{64})/g, '$1\n');
  }
  return key;
}

function getSheetsClient(): sheets_v4.Sheets | null {
  if (sheetsClient) return sheetsClient;
  const spreadsheetId = getSpreadsheetId();
  const clientEmail = (process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '').trim();
  const rawPrivateKey = process.env.GOOGLE_PRIVATE_KEY || '';

  if (!spreadsheetId || !clientEmail || !rawPrivateKey) {
    return null;
  }

  const auth = new google.auth.JWT({
    email: clientEmail,
    key: normalizePrivateKey(rawPrivateKey),
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  sheetsClient = google.sheets({ version: 'v4', auth });
  return sheetsClient;
}

function colIndexToLetter(index: number): string {
  let letter = '';
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

function sanitizeForSheet(val: unknown): string {
  const str = val === undefined || val === null ? '' : String(val);
  if (str.length > SHEETS_CELL_LIMIT) {
    return 'Image too large to save in spreadsheet';
  }
  return str;
}

function quoteSheetName(name: string): string {
  return `'${name.replace(/'/g, "''")}'`;
}

async function loadSheetMetadata(sheets: sheets_v4.Sheets): Promise<Map<string, number>> {
  const spreadsheetId = getSpreadsheetId();
  const res = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties(sheetId,title)',
  });
  const map = new Map<string, number>();
  for (const s of res.data.sheets || []) {
    const title = s.properties?.title;
    const sheetId = s.properties?.sheetId;
    if (title !== undefined && title !== null && sheetId !== undefined && sheetId !== null) {
      map.set(title, sheetId);
    }
  }
  sheetMetaCache = map;
  return map;
}

async function ensureSheetExists(sheets: sheets_v4.Sheets, table: TableName): Promise<number | null> {
  const meta = sheetMetaCache || (await loadSheetMetadata(sheets));
  const existingId = meta.get(table);
  if (existingId !== undefined) return existingId;

  const spreadsheetId = getSpreadsheetId();
  const schema = SHEET_SCHEMAS[table];
  try {
    const createRes = await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{ addSheet: { properties: { title: table } } }],
      },
    });
    const newSheetId = createRes.data.replies?.[0]?.addSheet?.properties?.sheetId;
    if (newSheetId === undefined || newSheetId === null) {
      return null;
    }

    const lastCol = colIndexToLetter(schema.columns.length - 1);
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${quoteSheetName(table)}!A1:${lastCol}1`,
      valueInputOption: 'RAW',
      requestBody: { values: [[...schema.columns]] },
    });

    meta.set(table, newSheetId);
    return newSheetId;
  } catch (err: any) {
    console.error(`[SheetsSync] Gagal membuat sheet "${table}":`, err?.message || err);
    sheetMetaCache = null;
    return null;
  }
}

async function getSheetHeaderMap(
  sheets: sheets_v4.Sheets,
  table: TableName,
  extraRequiredCols: string[] = []
): Promise<{ headers: string[]; lastCol: string; pkColIdx: number } | null> {
  const spreadsheetId = getSpreadsheetId();
  const schema = SHEET_SCHEMAS[table];
  const expectedCols = Array.from(new Set([...getTableColumns(table), ...extraRequiredCols]));

  try {
    const headerRes = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${quoteSheetName(table)}!1:1`,
    });
    const existingHeaders = (headerRes.data.values?.[0] || []).map((h) => String(h || '').trim());

    // Keep SQLite aware of any extra officeN headers already present on the sheet
    if (table === 'Users' || table === 'Employees') {
      const sheetExtraOffices = existingHeaders.filter((h) => /^office([3-9]|[1-9]\d+)$/.test(h));
      if (sheetExtraOffices.length > 0) {
        ensureOfficeColumns(table, sheetExtraOffices);
      }
    }

    const headers = existingHeaders.length > 0 ? [...existingHeaders] : [...expectedCols];
    let headerChanged = existingHeaders.length === 0;

    // Append missing columns strictly at the right edge to never shift existing columns
    for (const col of expectedCols) {
      if (!headers.includes(col)) {
        headers.push(col);
        headerChanged = true;
      }
    }

    if (headerChanged) {
      const lastCol = colIndexToLetter(headers.length - 1);
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${quoteSheetName(table)}!A1:${lastCol}1`,
        valueInputOption: 'RAW',
        requestBody: { values: [headers] },
      });
    }

    const pkColIdx = headers.indexOf(schema.pk);
    if (pkColIdx === -1) return null;

    return {
      headers,
      lastCol: colIndexToLetter(headers.length - 1),
      pkColIdx,
    };
  } catch (err: any) {
    console.error(`[SheetsSync] Gagal membaca header sheet "${table}":`, err?.message || err);
    return null;
  }
}

/**
 * One-time hydration: Pull existing data from Google Sheets into SQLite
 * ONLY for tables that are currently empty.
 */
export async function hydrateFromSheetsIfEmpty(): Promise<void> {
  const sheets = getSheetsClient();
  if (!sheets) {
    console.warn('[SheetsSync] Env Google Sheets belum lengkap — berjalan dengan SQLite lokal saja.');
    return;
  }

  let meta: Map<string, number>;
  try {
    meta = await loadSheetMetadata(sheets);
  } catch (err: any) {
    console.error('[SheetsSync] Tidak dapat terhubung ke Google Sheets saat startup:', err?.message || err);
    return;
  }

  const spreadsheetId = getSpreadsheetId();
  const tableNames = Object.keys(SHEET_SCHEMAS) as TableName[];

  for (const table of tableNames) {
    try {
      if (countRows(table) > 0) continue;
      if (!meta.has(table)) continue;

      const schema = SHEET_SCHEMAS[table];
      const res = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: quoteSheetName(table),
      });

      const rows = res.data.values || [];
      if (rows.length <= 1) continue;

      const headers = rows[0].map((h) => String(h || '').trim());
      if (table === 'Users' || table === 'Employees') {
        const sheetExtraOffices = headers.filter((h) => /^office([3-9]|[1-9]\d+)$/.test(h));
        if (sheetExtraOffices.length > 0) ensureOfficeColumns(table, sheetExtraOffices);
      }

      const tableCols = getTableColumns(table);
      const mappedRows: Record<string, unknown>[] = [];

      for (const rowValues of rows.slice(1)) {
        const obj: Record<string, unknown> = {};
        headers.forEach((header, idx) => {
          if (tableCols.includes(header) || ((table === 'Users' || table === 'Employees') && isOfficeColumn(header))) {
            obj[header] = rowValues[idx] ?? '';
          }
        });
        if (!String(obj[schema.pk] || '').trim()) continue;

        if (table === 'Users' || table === 'Employees') {
          const split = splitOfficeRow(obj, headers.filter(isOfficeColumn));
          if (split.hasDelimitedValue) {
            ensureOfficeColumns(table, split.maxSlot);
            Object.assign(obj, split.fields);
          }
        }

        mappedRows.push(obj);
      }

      if (mappedRows.length > 0) {
        const inserted = upsertMany(table, mappedRows, 1);
        console.log(`[SheetsSync] Hydrated ${inserted} baris dari sheet "${table}" ke SQLite.`);
      }
    } catch (err: any) {
      console.error(`[SheetsSync] Gagal hydrate tabel "${table}":`, err?.message || err);
    }
  }

  // One-time hydration for Playbooks tab -> SQLite playbooks table
  await hydratePlaybooksFromSheet(sheets, meta);
}

async function ensurePlaybooksSheetExists(sheets: sheets_v4.Sheets): Promise<number | null> {
  const meta = sheetMetaCache || (await loadSheetMetadata(sheets));
  const existingId = meta.get(PLAYBOOK_SHEET_NAME);
  if (existingId !== undefined) return existingId;

  const spreadsheetId = getSpreadsheetId();
  try {
    const createRes = await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{ addSheet: { properties: { title: PLAYBOOK_SHEET_NAME } } }],
      },
    });
    const newSheetId = createRes.data.replies?.[0]?.addSheet?.properties?.sheetId;
    if (newSheetId === undefined || newSheetId === null) return null;

    const lastCol = colIndexToLetter(PLAYBOOK_SHEET_COLUMNS.length - 1);
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${quoteSheetName(PLAYBOOK_SHEET_NAME)}!A1:${lastCol}1`,
      valueInputOption: 'RAW',
      requestBody: { values: [[...PLAYBOOK_SHEET_COLUMNS]] },
    });

    meta.set(PLAYBOOK_SHEET_NAME, newSheetId);
    console.log(`[SheetsSync] Tab "${PLAYBOOK_SHEET_NAME}" berhasil dibuat otomatis.`);
    return newSheetId;
  } catch (err: any) {
    console.error(`[SheetsSync] Gagal membuat sheet "${PLAYBOOK_SHEET_NAME}":`, err?.message || err);
    sheetMetaCache = null;
    return null;
  }
}

async function getPlaybooksHeaderMap(
  sheets: sheets_v4.Sheets
): Promise<{ headers: string[]; lastCol: string; pkColIdx: number } | null> {
  const spreadsheetId = getSpreadsheetId();
  const expectedCols = [...PLAYBOOK_SHEET_COLUMNS];

  try {
    const headerRes = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${quoteSheetName(PLAYBOOK_SHEET_NAME)}!1:1`,
    });
    const existingHeaders = (headerRes.data.values?.[0] || []).map((h) => String(h || '').trim());
    const headers = existingHeaders.length > 0 ? [...existingHeaders] : [...expectedCols];
    let headerChanged = existingHeaders.length === 0;

    for (const col of expectedCols) {
      if (!headers.includes(col)) {
        headers.push(col);
        headerChanged = true;
      }
    }

    if (headerChanged) {
      const lastCol = colIndexToLetter(headers.length - 1);
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${quoteSheetName(PLAYBOOK_SHEET_NAME)}!A1:${lastCol}1`,
        valueInputOption: 'RAW',
        requestBody: { values: [headers] },
      });
    }

    const pkColIdx = headers.indexOf('id');
    if (pkColIdx === -1) return null;

    return {
      headers,
      lastCol: colIndexToLetter(headers.length - 1),
      pkColIdx,
    };
  } catch (err: any) {
    console.error(`[SheetsSync] Gagal membaca header sheet "${PLAYBOOK_SHEET_NAME}":`, err?.message || err);
    return null;
  }
}

async function hydratePlaybooksFromSheet(
  sheets: sheets_v4.Sheets,
  meta: Map<string, number>
): Promise<void> {
  try {
    if (countPlaybooks() > 0) return;
    if (!meta.has(PLAYBOOK_SHEET_NAME)) return;

    const spreadsheetId = getSpreadsheetId();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: quoteSheetName(PLAYBOOK_SHEET_NAME),
    });

    const rows = res.data.values || [];
    if (rows.length <= 1) return;

    const headers = rows[0].map((h) => String(h || '').trim());
    const mappedRows: Record<string, unknown>[] = [];
    for (const rowVals of rows.slice(1)) {
      const obj: Record<string, unknown> = {};
      headers.forEach((h, idx) => {
        if ((PLAYBOOK_SHEET_COLUMNS as readonly string[]).includes(h)) {
          obj[h] = rowVals[idx] ?? '';
        }
      });
      if (String(obj.id || '').trim()) {
        mappedRows.push(obj);
      }
    }

    if (mappedRows.length > 0) {
      const inserted = upsertPlaybooksFromSheet(mappedRows);
      console.log(`[SheetsSync] Hydrated ${inserted} baris dari sheet "${PLAYBOOK_SHEET_NAME}" ke SQLite.`);
    }
  } catch (err: any) {
    console.error(`[SheetsSync] Gagal hydrate "${PLAYBOOK_SHEET_NAME}":`, err?.message || err);
  }
}

async function syncPlaybooksToSheet(sheets: sheets_v4.Sheets): Promise<void> {
  const pending = getPendingPlaybooks(200);
  if (pending.length === 0) return;

  const sheetId = await ensurePlaybooksSheetExists(sheets);
  if (sheetId === null) return;

  const headerInfo = await getPlaybooksHeaderMap(sheets);
  if (!headerInfo) return;

  const { headers, lastCol, pkColIdx } = headerInfo;
  const spreadsheetId = getSpreadsheetId();
  const pkColLetter = colIndexToLetter(pkColIdx);

  const existingPkToRowNum = new Map<string, number>();
  try {
    const pkRes = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${quoteSheetName(PLAYBOOK_SHEET_NAME)}!${pkColLetter}2:${pkColLetter}`,
    });
    const pkValues = pkRes.data.values || [];
    pkValues.forEach((cell, i) => {
      const val = String(cell?.[0] || '').trim();
      if (val) existingPkToRowNum.set(val, i + 2);
    });
  } catch (err: any) {
    console.error(`[SheetsSync] Gagal membaca PK sheet "${PLAYBOOK_SHEET_NAME}":`, err?.message || err);
    return;
  }

  const updateData: sheets_v4.Schema$ValueRange[] = [];
  const appendValues: string[][] = [];
  const syncedItems: { id: string; updatedAt: string }[] = [];

  for (const row of pending) {
    const rowRecord: Record<string, unknown> = {
      id: row.id,
      title: row.title,
      url: row.url,
      logo_url: row.logo_url,
      is_active: row.is_active,
      sort_order: row.sort_order,
      created_at: row.created_at,
      updated_at: row.updated_at,
      open_mode: row.open_mode === 'external' ? 'external' : 'viewer',
    };
    const rowValues = headers.map((colName) =>
      (PLAYBOOK_SHEET_COLUMNS as readonly string[]).includes(colName)
        ? sanitizeForSheet(rowRecord[colName])
        : ''
    );

    const existingRowNum = existingPkToRowNum.get(row.id);
    if (existingRowNum) {
      updateData.push({
        range: `${quoteSheetName(PLAYBOOK_SHEET_NAME)}!A${existingRowNum}:${lastCol}${existingRowNum}`,
        values: [rowValues],
      });
    } else {
      appendValues.push(rowValues);
    }
    syncedItems.push({ id: row.id, updatedAt: row.updated_at });
  }

  try {
    if (updateData.length > 0) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: {
          valueInputOption: 'USER_ENTERED',
          data: updateData,
        },
      });
    }
    if (appendValues.length > 0) {
      await sheets.spreadsheets.values.append({
        spreadsheetId,
        range: `${quoteSheetName(PLAYBOOK_SHEET_NAME)}!A1:${lastCol}`,
        valueInputOption: 'USER_ENTERED',
        insertDataOption: 'INSERT_ROWS',
        requestBody: { values: appendValues },
      });
    }

    markPlaybooksSynced(syncedItems);
    console.log(`[SheetsSync] Synced ${syncedItems.length} baris dari "playbooks" ke "${PLAYBOOK_SHEET_NAME}".`);
  } catch (err: any) {
    console.error(`[SheetsSync] Gagal push "${PLAYBOOK_SHEET_NAME}" (akan di-retry):`, err?.message || err);
  }
}

export interface SheetOfficeMigrationStats {
  sheet: 'Users' | 'Employees';
  scanned: number;
  migrated: number;
  headersAdded: string[];
  skipped?: boolean;
}

/**
 * One-time idempotent migration for Google Sheets (Users & Employees):
 * - Maps columns dynamically by header name (never hardcoded index).
 * - Preserves all existing columns and their order intact.
 * - Appends new office columns (office3, office4, ...) strictly at the right end.
 * - Updates ONLY the office cells of rows containing '||', leaving all other
 *   columns and rows completely untouched.
 */
export async function migrateDelimitedOfficesInSheets(dryRun = false): Promise<SheetOfficeMigrationStats[]> {
  const sheets = getSheetsClient();
  if (!sheets) return [];

  const spreadsheetId = getSpreadsheetId();
  let meta: Map<string, number>;
  try {
    meta = sheetMetaCache || (await loadSheetMetadata(sheets));
  } catch (err: any) {
    console.error('[SheetsMigration] Tidak dapat terhubung ke Google Sheets:', err?.message || err);
    return [];
  }

  const results: SheetOfficeMigrationStats[] = [];

  for (const sheetName of ['Users', 'Employees'] as const) {
    if (!meta.has(sheetName)) {
      results.push({ sheet: sheetName, scanned: 0, migrated: 0, headersAdded: [], skipped: true });
      continue;
    }

    try {
      const res = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: quoteSheetName(sheetName),
      });
      const rows = res.data.values || [];
      if (rows.length <= 1) {
        results.push({ sheet: sheetName, scanned: 0, migrated: 0, headersAdded: [] });
        continue;
      }

      const headers = rows[0].map((h) => String(h || '').trim());
      const pkColIdx = headers.indexOf('id');
      if (pkColIdx === -1) {
        results.push({ sheet: sheetName, scanned: rows.length - 1, migrated: 0, headersAdded: [], skipped: true });
        continue;
      }

      const existingOfficeCols = getSortedOfficeColumns(headers);
      let maxNeededSlot = 3;
      const pendingRows: {
        sheetRowNum: number;
        pkVal: string;
        fields: Record<string, string>;
      }[] = [];

      for (let i = 1; i < rows.length; i++) {
        const rowVals = rows[i] || [];
        const obj: Record<string, unknown> = {};
        for (const col of existingOfficeCols) {
          const idx = headers.indexOf(col);
          obj[col] = idx >= 0 ? rowVals[idx] ?? '' : '';
        }

        const split = splitOfficeRow(obj, existingOfficeCols);
        if (!split.hasDelimitedValue) continue;

        if (split.maxSlot > maxNeededSlot) maxNeededSlot = split.maxSlot;
        const pkVal = String(rowVals[pkColIdx] || '').trim();
        pendingRows.push({
          sheetRowNum: i + 1, // 1-based sheet row (row 2 = index 1)
          pkVal,
          fields: split.fields,
        });
      }

      // Compute any missing office3, office4, ... columns to append at the right edge
      const updatedHeaders = [...headers];
      const headersAdded: string[] = [];
      for (let slot = 3; slot <= maxNeededSlot; slot++) {
        const colName = getOfficeColumnName(slot);
        if (!updatedHeaders.includes(colName)) {
          updatedHeaders.push(colName);
          headersAdded.push(colName);
        }
      }

      if (!dryRun) {
        if (headersAdded.length > 0) {
          const lastCol = colIndexToLetter(updatedHeaders.length - 1);
          await sheets.spreadsheets.values.update({
            spreadsheetId,
            range: `${quoteSheetName(sheetName)}!A1:${lastCol}1`,
            valueInputOption: 'RAW',
            requestBody: { values: [updatedHeaders] },
          });
          ensureOfficeColumns(sheetName, maxNeededSlot);
        }

        if (pendingRows.length > 0) {
          const dataUpdates: sheets_v4.Schema$ValueRange[] = [];

          for (const item of pendingRows) {
            // Update ONLY the office* cells of this row (never touch email, gender, cluster, unit, password, etc.)
            for (const [colName, val] of Object.entries(item.fields)) {
              const colIdx = updatedHeaders.indexOf(colName);
              if (colIdx === -1) continue;
              const colLetter = colIndexToLetter(colIdx);
              dataUpdates.push({
                range: `${quoteSheetName(sheetName)}!${colLetter}${item.sheetRowNum}`,
                values: [[val]],
              });
            }
          }

          await sheets.spreadsheets.values.batchUpdate({
            spreadsheetId,
            requestBody: {
              valueInputOption: 'RAW',
              data: dataUpdates,
            },
          });

          // Mirror the clean split columns into SQLite so both remain synchronized
          for (const item of pendingRows) {
            if (item.pkVal && getRowByPk(sheetName, item.pkVal)) {
              updateRowFields(sheetName, item.pkVal, item.fields, 1);
            }
          }

          console.log(
            `[SheetsMigration] Split '||' pada ${pendingRows.length} baris di sheet "${sheetName}"` +
              (headersAdded.length > 0 ? ` (header baru: ${headersAdded.join(', ')})` : '')
          );
        }
      }

      results.push({
        sheet: sheetName,
        scanned: rows.length - 1,
        migrated: pendingRows.length,
        headersAdded,
      });
    } catch (err: any) {
      console.error(`[SheetsMigration] Gagal migrate sheet "${sheetName}":`, err?.message || err);
      results.push({ sheet: sheetName, scanned: 0, migrated: 0, headersAdded: [], skipped: true });
    }
  }

  return results;
}

async function processPendingDeletes(sheets: sheets_v4.Sheets): Promise<void> {
  const pendingDeletes = getPendingDeletes(200);
  if (pendingDeletes.length === 0) return;

  const spreadsheetId = getSpreadsheetId();
  const byTable = new Map<TableName, { id: number; pkValue: string }[]>();

  const playbookDeletes: { id: number; pkValue: string }[] = [];

  for (const del of pendingDeletes) {
    if (del.table_name === 'playbooks') {
      playbookDeletes.push({ id: del.id, pkValue: del.pk_value });
      continue;
    }
    if (!(del.table_name in SHEET_SCHEMAS)) {
      clearProcessedDeletes([del.id]);
      continue;
    }
    const table = del.table_name as TableName;
    const list = byTable.get(table) || [];
    list.push({ id: del.id, pkValue: del.pk_value });
    byTable.set(table, list);
  }

  if (playbookDeletes.length > 0) {
    const meta = sheetMetaCache || (await loadSheetMetadata(sheets));
    const sheetId = meta.get(PLAYBOOK_SHEET_NAME);
    if (sheetId === undefined) {
      clearProcessedDeletes(playbookDeletes.map((i) => i.id));
    } else {
      const headerInfo = await getPlaybooksHeaderMap(sheets);
      if (headerInfo) {
        const pkColLetter = colIndexToLetter(headerInfo.pkColIdx);
        try {
          const pkRes = await sheets.spreadsheets.values.get({
            spreadsheetId,
            range: `${quoteSheetName(PLAYBOOK_SHEET_NAME)}!${pkColLetter}2:${pkColLetter}`,
          });
          const pkValues = pkRes.data.values || [];
          const rowIndexesToDelete = new Set<number>();
          const targetPks = new Set(playbookDeletes.map((i) => String(i.pkValue).trim()));

          pkValues.forEach((cell, idx) => {
            const val = String(cell?.[0] || '').trim();
            if (val && targetPks.has(val)) rowIndexesToDelete.add(idx + 1);
          });

          if (rowIndexesToDelete.size > 0) {
            const sortedDesc = Array.from(rowIndexesToDelete).sort((a, b) => b - a);
            await sheets.spreadsheets.batchUpdate({
              spreadsheetId,
              requestBody: {
                requests: sortedDesc.map((rowIdx) => ({
                  deleteDimension: {
                    range: { sheetId, dimension: 'ROWS', startIndex: rowIdx, endIndex: rowIdx + 1 },
                  },
                })),
              },
            });
          }

          clearProcessedDeletes(playbookDeletes.map((i) => i.id));
        } catch (err: any) {
          console.error(`[SheetsSync] Gagal sync delete "${PLAYBOOK_SHEET_NAME}" (akan di-retry):`, err?.message || err);
        }
      }
    }
  }

  for (const [table, items] of byTable.entries()) {
    const meta = sheetMetaCache || (await loadSheetMetadata(sheets));
    const sheetId = meta.get(table);
    if (sheetId === undefined) {
      // Sheet does not exist, nothing to delete remotely
      clearProcessedDeletes(items.map((i) => i.id));
      continue;
    }

    const headerInfo = await getSheetHeaderMap(sheets, table);
    if (!headerInfo) continue;

    const pkColLetter = colIndexToLetter(headerInfo.pkColIdx);
    try {
      const pkRes = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `${quoteSheetName(table)}!${pkColLetter}2:${pkColLetter}`,
      });
      const pkValues = pkRes.data.values || [];
      const rowIndexesToDelete = new Set<number>();

      const targetPks = new Set(items.map((i) => String(i.pkValue).trim()));
      pkValues.forEach((cell, idx) => {
        const val = String(cell?.[0] || '').trim();
        if (val && targetPks.has(val)) {
          rowIndexesToDelete.add(idx + 1); // 0-based index in sheet (row 2 = index 1)
        }
      });

      if (rowIndexesToDelete.size > 0) {
        const sortedDesc = Array.from(rowIndexesToDelete).sort((a, b) => b - a);
        const requests = sortedDesc.map((rowIdx) => ({
          deleteDimension: {
            range: {
              sheetId,
              dimension: 'ROWS',
              startIndex: rowIdx,
              endIndex: rowIdx + 1,
            },
          },
        }));

        await sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: { requests },
        });
      }

      clearProcessedDeletes(items.map((i) => i.id));
    } catch (err: any) {
      console.error(`[SheetsSync] Gagal sync delete tabel "${table}" (akan di-retry):`, err?.message || err);
    }
  }
}

/**
 * Push all SQLite rows with sync_status = 0 and queued deletes to Google Sheets.
 * Preserves existing column orders and sheet names.
 */
export async function syncPendingToSheets(): Promise<void> {
  if (isSyncing) {
    needsAnotherPass = true;
    return;
  }

  const sheets = getSheetsClient();
  if (!sheets) return;

  isSyncing = true;
  try {
    do {
      needsAnotherPass = false;

      await processPendingDeletes(sheets);

      const tableNames = Object.keys(SHEET_SCHEMAS) as TableName[];
      const spreadsheetId = getSpreadsheetId();

      for (const table of tableNames) {
        const pendingRows = getPendingRows(table, 200);
        if (pendingRows.length === 0) continue;

        const sheetId = await ensureSheetExists(sheets, table);
        if (sheetId === null) continue;

        const headerInfo = await getSheetHeaderMap(sheets, table);
        if (!headerInfo) continue;

        const { headers, lastCol, pkColIdx } = headerInfo;
        const schema = SHEET_SCHEMAS[table];
        const pkColLetter = colIndexToLetter(pkColIdx);

        const existingPkToRowNum = new Map<string, number>();
        try {
          const pkRes = await sheets.spreadsheets.values.get({
            spreadsheetId,
            range: `${quoteSheetName(table)}!${pkColLetter}2:${pkColLetter}`,
          });
          const pkValues = pkRes.data.values || [];
          pkValues.forEach((cell, i) => {
            const val = String(cell?.[0] || '').trim();
            if (val) existingPkToRowNum.set(val, i + 2);
          });
        } catch (err: any) {
          console.error(`[SheetsSync] Gagal membaca PK sheet "${table}":`, err?.message || err);
          continue;
        }

        const updateData: sheets_v4.Schema$ValueRange[] = [];
        const appendValues: string[][] = [];
        const syncedItems: { pk: string; updatedAt: string }[] = [];

        for (const row of pendingRows) {
          const pkVal = String(row[schema.pk] || '').trim();
          const updatedAt = String(row.updated_at || '');
          if (!pkVal) continue;

          const tableCols = getTableColumns(table);
          // Map strictly by existing sheet header order to preserve existing columns
          const rowValues = headers.map((colName) => {
            if (tableCols.includes(colName)) {
              return sanitizeForSheet(row[colName]);
            }
            return '';
          });

          const existingRowNum = existingPkToRowNum.get(pkVal);
          if (existingRowNum) {
            updateData.push({
              range: `${quoteSheetName(table)}!A${existingRowNum}:${lastCol}${existingRowNum}`,
              values: [rowValues],
            });
          } else {
            appendValues.push(rowValues);
          }

          syncedItems.push({ pk: pkVal, updatedAt });
        }

        try {
          if (updateData.length > 0) {
            await sheets.spreadsheets.values.batchUpdate({
              spreadsheetId,
              requestBody: {
                valueInputOption: 'USER_ENTERED',
                data: updateData,
              },
            });
          }
          if (appendValues.length > 0) {
            await sheets.spreadsheets.values.append({
              spreadsheetId,
              range: `${quoteSheetName(table)}!A1:${lastCol}`,
              valueInputOption: 'USER_ENTERED',
              insertDataOption: 'INSERT_ROWS',
              requestBody: { values: appendValues },
            });
          }

          markRowsSynced(table, syncedItems);
          console.log(`[SheetsSync] Synced ${syncedItems.length} baris dari "${table}" ke Sheets.`);
        } catch (err: any) {
          // Leave sync_status = 0 so the interval worker retries automatically
          console.error(`[SheetsSync] Gagal push tabel "${table}" (akan di-retry):`, err?.message || err);
        }
      }

      // Sync pending Playbooks rows to the "Playbooks" tab
      await syncPlaybooksToSheet(sheets);
    } while (needsAnotherPass);
  } finally {
    isSyncing = false;
  }
}

/**
 * Trigger a non-blocking background sync shortly after a SQLite write.
 * Debounces bursts (150ms) so bulk updates coalesce into a single Sheets sync cycle.
 */
export function triggerBackgroundSync(): void {
  if (!getSheetsClient()) return;
  if (debounceTimer) return;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    syncPendingToSheets().catch((err) => {
      console.error('[SheetsSync] Background sync error:', err?.message || err);
    });
  }, 150);
  debounceTimer.unref();
}

/**
 * Start periodic retry worker (default every 90 seconds).
 */
export function startSheetsSyncWorker(): void {
  if (workerTimer) return;
  if (!getSheetsClient()) return;
  workerTimer = setInterval(() => {
    syncPendingToSheets().catch((err) => {
      console.error('[SheetsSync] Periodic sync error:', err?.message || err);
    });
  }, SYNC_INTERVAL_MS);
  workerTimer.unref();
  console.log(`[SheetsSync] Worker aktif (interval ${Math.round(SYNC_INTERVAL_MS / 1000)} detik).`);
}
