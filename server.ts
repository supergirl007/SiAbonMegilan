import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import dns from 'node:dns/promises';
import fs from 'fs';
import net from 'node:net';
import path from 'path';
import { Resend } from 'resend';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import {
  TableName,
  closeDatabase,
  countRows,
  createPlaybook,
  deletePlaybook,
  deleteRowByPk,
  ensureOfficeColumns,
  findRowBy,
  getActivePlaybooks,
  getAllPlaybooks,
  getAllRows,
  getDbPath,
  getOfficeColumnName,
  getOfficeColumnSlot,
  getPlaybookById,
  getRowByPk,
  getSortedOfficeColumns,
  migrateDelimitedOfficesInSqlite,
  normalizeOfficeValue,
  normalizePlaybookOpenMode,
  splitOfficeRow,
  togglePlaybook,
  updatePlaybook,
  updateRowFields,
  upsertMany,
  upsertRow,
} from './db/sqlite.js';
import {
  hydrateFromSheetsIfEmpty,
  migrateDelimitedOfficesInSheets,
  startSheetsSyncWorker,
  triggerBackgroundSync,
} from './services/sheetsSync.js';

// Password hashing & timing-safe verification (backwards compatible with legacy plaintext rows)
function hashPassword(plain: string): string {
  const clean = String(plain || '').trim();
  if (!clean) return '';
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(clean, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(input: string, stored: string): boolean {
  const cleanInput = String(input || '').trim();
  const cleanStored = String(stored || '').trim();
  if (!cleanInput || !cleanStored) return false;
  if (cleanStored.startsWith('scrypt$')) {
    const parts = cleanStored.split('$');
    if (parts.length !== 3) return false;
    const [, salt, hashHex] = parts;
    try {
      const derived = crypto.scryptSync(cleanInput, salt, 64);
      const expected = Buffer.from(hashHex, 'hex');
      if (derived.length !== expected.length) return false;
      return crypto.timingSafeEqual(derived, expected);
    } catch {
      return false;
    }
  }
  const a = Buffer.from(cleanInput, 'utf8');
  const b = Buffer.from(cleanStored, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Initialize Resend
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

async function startServer() {
  const app = express();
  const PORT = parseInt(process.env.PORT || '3000');

  app.use(cors());
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));

  // Default Settings (used only when Settings table is empty)
  const DEFAULT_SETTINGS: Record<string, any> = {
    appName: 'Si Abon Elite App',
    companyName: 'Puskesmas Sehat',
    headName: 'Dr. Budi Santoso',
    address: 'Jl. Kesehatan No. 1, Kota Sehat',
    mainLocation: '-7.250445, 112.768845',
    tolerance: 15,
    generalSettings: {
      appName: 'Si Abon Elite App',
      companyName: 'Puskesmas Sehat',
      headName: 'Dr. Budi Santoso',
      address: 'Jl. Kesehatan No. 1, Kota Sehat',
      mainLocation: '-7.250445, 112.768845',
    },
    absensiSettings: {
      tolerance: '15',
      enableCountdown: true,
      enableEarlyCheckout: true,
      enableLateCheckIn: true,
    },
  };

  function safeParseJson<T>(raw: string, fallback: T): T {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  function loadAllSettingsFromSqlite(): Record<string, any> {
    const rows = getAllRows('Settings');
    if (rows.length === 0) return {};
    const settings: Record<string, any> = {};
    for (const row of rows) {
      if (!row.key) continue;
      settings[row.key] = safeParseJson(row.value, row.value);
    }
    return settings;
  }

  function mapAttendanceRow(row: Record<string, string>) {
    return {
      id: row.id,
      nip: row.nip,
      name: row.name,
      date: row.date,
      time: row.time,
      type: row.type,
      location: safeParseJson<any>(row.location, row.location),
      status: row.status,
      photoUrl:
        row.photoUrl && row.photoUrl.startsWith('data:')
          ? `/api/attendance/${row.id}/photo`
          : (row.photoUrl || ''),
      shift: row.shift,
    };
  }

  function mapActivityRow(row: Record<string, string>, type: 'senam' | 'apel') {
    return {
      id: row.id,
      nip: row.nip,
      name: row.name,
      activityId: row.activityId || '',
      activityName: row.activityName || (type === 'apel' ? 'Upacara Apel' : 'Senam Pagi'),
      activityType: type,
      date: row.date,
      time: row.time,
      location: row.location || '',
      coordinates: row.coordinates || '',
      distance: row.distance ? Number(row.distance) : 0,
      status: row.status || 'Hadir',
      photoUrl:
        row.photoUrl && row.photoUrl.startsWith('data:')
          ? `/api/activity-attendance/${type}/${row.id}/photo`
          : (row.photoUrl || ''),
    };
  }

  /**
   * Builds normalized separate-column office fields (office, office2, office3, ...)
   * from either an `offices` array OR individual body fields (office/desa, office2, office3, ...).
   * Never joins multiple offices with '||'.
   */
  function buildOfficeFields(input: Record<string, any>): {
    fields: Record<string, string>;
    offices: string[];
    maxSlot: number;
  } {
    const fields: Record<string, string> = {};

    if (Array.isArray(input?.offices)) {
      const cleanList = input.offices.map(normalizeOfficeValue);
      while (cleanList.length > 0 && !cleanList[cleanList.length - 1]) {
        cleanList.pop();
      }
      const maxSlot = Math.max(3, cleanList.length);
      for (let slot = 1; slot <= maxSlot; slot++) {
        fields[getOfficeColumnName(slot)] = cleanList[slot - 1] ?? '';
      }
      return {
        fields,
        offices: cleanList.filter(Boolean),
        maxSlot,
      };
    }

    // Read individual office/desa/office2/office3/office4... fields
    const rawBySlot = new Map<number, string>();
    if (input?.office !== undefined || input?.desa !== undefined) {
      rawBySlot.set(1, normalizeOfficeValue(input.office ?? input.desa));
    }
    for (const key of Object.keys(input || {})) {
      const match = key.match(/^office(\d+)$/i);
      if (match) {
        const slot = parseInt(match[1], 10);
        if (slot >= 1) rawBySlot.set(slot, normalizeOfficeValue(input[key]));
      }
    }

    const tempCols = Array.from(rawBySlot.keys())
      .sort((a, b) => a - b)
      .map(getOfficeColumnName);
    const tempObj: Record<string, unknown> = {};
    for (const [slot, val] of rawBySlot.entries()) {
      tempObj[getOfficeColumnName(slot)] = val;
    }

    // Safety net: if a caller ever passes a '||' string, expand cleanly into separate columns
    const split = splitOfficeRow(tempObj, tempCols.length > 0 ? tempCols : ['office', 'office2', 'office3']);
    const maxSlot = Math.max(3, split.maxSlot);
    for (let slot = 1; slot <= maxSlot; slot++) {
      const col = getOfficeColumnName(slot);
      fields[col] = split.fields[col] ?? '';
    }
    return {
      fields,
      offices: split.offices,
      maxSlot,
    };
  }

  /**
   * Serializes separate office columns from one or two rows (primary + optional fallback)
   * into { office, office2, office3, ..., offices: string[] }.
   */
  function serializeOfficeFields(
    primaryRow: Record<string, string> | undefined,
    fallbackRow?: Record<string, string> | undefined
  ): Record<string, any> & { office: string; office2: string; office3: string; offices: string[] } {
    const allCols = new Set<string>(['office', 'office2', 'office3']);
    for (const row of [primaryRow, fallbackRow]) {
      if (!row) continue;
      for (const col of getSortedOfficeColumns(Object.keys(row))) {
        allCols.add(col);
      }
    }

    const sortedCols = Array.from(allCols).sort((a, b) => getOfficeColumnSlot(a) - getOfficeColumnSlot(b));
    const result: Record<string, any> = {
      office: '',
      office2: '',
      office3: '',
      offices: [] as string[],
    };
    const seen = new Set<string>();

    for (const col of sortedCols) {
      const primaryVal = primaryRow ? normalizeOfficeValue(primaryRow[col]) : '';
      const fallbackVal = fallbackRow ? normalizeOfficeValue(fallbackRow[col]) : '';
      const resolved = primaryVal || fallbackVal;
      result[col] = resolved;
      if (resolved) {
        const lower = resolved.toLowerCase();
        if (!seen.has(lower)) {
          seen.add(lower);
          result.offices.push(resolved);
        }
      }
    }

    return result as Record<string, any> & { office: string; office2: string; office3: string; offices: string[] };
  }

  console.log(`[SQLite] Primary persistent database ready at: ${getDbPath()}`);

  // One-time hydration from Google Sheets into SQLite ONLY for empty tables
  await hydrateFromSheetsIfEmpty();

  // One-time idempotent migrations to split any legacy '||' office strings into separate columns
  migrateDelimitedOfficesInSqlite(false);
  await migrateDelimitedOfficesInSheets(false);

  function getEnvInitialAdmin() {
    const nip = (process.env.INITIAL_ADMIN_NIP || '').trim();
    const password = (process.env.INITIAL_ADMIN_PASSWORD || '').trim();
    if (!nip || !password) return null;
    return {
      id: 'env-admin-1',
      nip,
      name: (process.env.INITIAL_ADMIN_NAME || 'Administrator').trim(),
      email: (process.env.INITIAL_ADMIN_EMAIL || '').trim(),
      phone: (process.env.INITIAL_ADMIN_PHONE || '').trim(),
      group: 'Superadmin',
      isActive: true,
      access: ['Dashboard', 'Absensi', 'Master Data', 'Sistem', 'Laporan'],
      password,
    };
  }

  function getEnvInitialUser() {
    const nip = (process.env.INITIAL_USER_NIP || '').trim();
    const password = (process.env.INITIAL_USER_PASSWORD || '').trim();
    if (!nip || !password) return null;
    return {
      id: 'env-user-1',
      nip,
      name: (process.env.INITIAL_USER_NAME || 'Pegawai Awal').trim(),
      email: (process.env.INITIAL_USER_EMAIL || '').trim(),
      role: 'user',
      office: (process.env.INITIAL_USER_OFFICE || 'Kantor Induk').trim(),
      office2: '',
      gender: '',
      cluster: '',
      unit: '',
      password,
    };
  }

  function bootstrapInitialAccounts() {
    const envAdmin = getEnvInitialAdmin();
    const envUser = getEnvInitialUser();
    let seededAny = false;

    try {
      if (envAdmin && countRows('Admins') === 0) {
        upsertRow(
          'Admins',
          {
            id: envAdmin.id,
            name: envAdmin.name,
            nip: envAdmin.nip,
            email: envAdmin.email,
            phone: envAdmin.phone,
            group: envAdmin.group,
            isActive: 'true',
            access: JSON.stringify(envAdmin.access),
            password: hashPassword(envAdmin.password),
          },
          0
        );
        seededAny = true;
        console.log('[SQLite] Initial Superadmin seeded from environment.');
      }

      if (envUser) {
        const hashedPwd = hashPassword(envUser.password);
        if (countRows('Users') === 0) {
          upsertRow(
            'Users',
            {
              id: envUser.id,
              nip: envUser.nip,
              name: envUser.name,
              email: envUser.email,
              role: 'user',
              password: hashedPwd,
              gender: '',
              cluster: '',
              unit: '',
              office: envUser.office,
              office2: '',
              office3: '',
            },
            0
          );
          seededAny = true;
          console.log('[SQLite] Initial user seeded from environment.');
        }

        if (!findRowBy('Employees', 'nip', envUser.nip)) {
          upsertRow(
            'Employees',
            {
              id: envUser.id,
              name: envUser.name,
              nip: envUser.nip,
              office: envUser.office,
              office2: '',
              office3: '',
              email: envUser.email,
              gender: '',
              cluster: '',
              unit: '',
              password: hashedPwd,
              photoUrl: '',
              photoUploadCount: '0',
            },
            0
          );
          seededAny = true;
        }
      }
    } catch (error) {
      console.error('Error bootstrapping initial accounts:', error);
    }

    if (seededAny) {
      triggerBackgroundSync();
    }
  }

  bootstrapInitialAccounts();

  // Start direct Google Sheets background sync worker
  startSheetsSyncWorker();

  // API Routes

  // --- Initial Installation Setup API ---
  app.get('/api/setup/status', (_req, res) => {
    const envAdmin = getEnvInitialAdmin();
    const hasStoredAdmin = countRows('Admins') > 0;

    res.json({
      needsSetup: !envAdmin && !hasStoredAdmin,
      hasEnvAdmin: Boolean(envAdmin),
      hasDefaultEmployeePassword: Boolean((process.env.DEFAULT_EMPLOYEE_PASSWORD || '').trim()),
    });
  });

  app.post('/api/setup/init', (req, res) => {
    const envAdmin = getEnvInitialAdmin();
    if (envAdmin) {
      return res.status(403).json({
        success: false,
        message: 'Admin awal sudah dikonfigurasi melalui environment variable.',
      });
    }

    const name = String(req.body.name || '').trim();
    const nip = String(req.body.nip || '').trim();
    const email = String(req.body.email || '').trim();
    const phone = String(req.body.phone || '').trim();
    const password = String(req.body.password || '').trim();

    if (!name || !nip || !password) {
      return res.status(400).json({ success: false, message: 'Nama, NIP/NIK, dan Kata Sandi wajib diisi.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ success: false, message: 'Kata sandi minimal 6 karakter.' });
    }

    if (countRows('Admins') > 0) {
      return res.status(403).json({ success: false, message: 'Pengaturan awal sudah selesai. Silakan login.' });
    }

    try {
      upsertRow(
        'Admins',
        {
          id: Date.now().toString(),
          name,
          nip,
          email,
          phone,
          group: 'Superadmin',
          isActive: 'true',
          access: JSON.stringify(['Dashboard', 'Absensi', 'Master Data', 'Sistem', 'Laporan']),
          password: hashPassword(password),
        },
        0
      );
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Akun Superadmin awal berhasil dibuat. Silakan masuk.' });
    } catch (error) {
      console.error('Error initializing first admin:', error);
      return res.status(500).json({ success: false, message: 'Gagal menyimpan akun Superadmin awal.' });
    }
  });

  // --- Employees API ---
  app.get('/api/employees', (_req, res) => {
    try {
      const userByNip = new Map<string, Record<string, string>>();
      for (const u of getAllRows('Users')) {
        const key = String(u.nip || '').trim();
        if (key) userByNip.set(key, u);
      }

      const employees = getAllRows('Employees').map((row) => {
        const userRow = userByNip.get(String(row.nip || '').trim());
        const officeData = serializeOfficeFields(row, userRow);

        return {
          id: row.id,
          name: row.name,
          nip: row.nip,
          ...officeData,
          email: row.email,
          gender: row.gender,
          cluster: row.cluster,
          unit: row.unit,
          photoUrl: row.photoUrl,
          photoUploadCount: row.photoUploadCount ? parseInt(row.photoUploadCount, 10) : 0,
        };
      });
      return res.json(employees);
    } catch (error) {
      console.error('Error fetching employees from SQLite:', error);
      return res.status(500).json([]);
    }
  });

  app.post('/api/employees', (req, res) => {
    const employee = req.body || {};
    const defaultPwd = (process.env.DEFAULT_EMPLOYEE_PASSWORD || '').trim();
    const rawPassword = String(employee.password || defaultPwd || '').trim();
    const hashedPassword = rawPassword ? hashPassword(rawPassword) : '';
    const { fields: officeFields, maxSlot } = buildOfficeFields(employee);
    const cleanNip = String(employee.nip || '').trim();

    try {
      ensureOfficeColumns('Employees', maxSlot);
      ensureOfficeColumns('Users', maxSlot);

      const id = employee.id ? String(employee.id) : Date.now().toString();
      upsertRow(
        'Employees',
        {
          id,
          name: employee.name || '',
          nip: cleanNip,
          ...officeFields,
          email: employee.email || '',
          gender: employee.gender || '',
          cluster: employee.cluster || '',
          unit: employee.unit || '',
          password: hashedPassword,
          photoUrl: employee.photoUrl || '',
          photoUploadCount: String(employee.photoUploadCount ?? 0),
        },
        0
      );

      // Sync separate office columns to matching Users account if it exists
      if (cleanNip) {
        const userRow = findRowBy('Users', 'nip', cleanNip);
        if (userRow) {
          const userOfficePatch: Record<string, string> = {};
          for (const [col, val] of Object.entries(officeFields)) {
            if (val) userOfficePatch[col] = val;
          }
          if (Object.keys(userOfficePatch).length > 0) {
            updateRowFields('Users', userRow.id, userOfficePatch, 0);
          }
        }
      }

      triggerBackgroundSync();

      return res.json({
        success: true,
        message: rawPassword
          ? 'Karyawan berhasil ditambahkan dengan password default dari konfigurasi server.'
          : 'Karyawan berhasil ditambahkan. Karyawan dapat membuat password melalui menu Daftar.',
      });
    } catch (error) {
      console.error('Error saving employee to SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menyimpan karyawan.' });
    }
  });

  app.post('/api/employees/bulk', (req, res) => {
    const employeesData = req.body;
    if (!Array.isArray(employeesData)) {
      return res.status(400).json({ success: false, message: 'Data harus berupa array' });
    }

    const defaultPwd = (process.env.DEFAULT_EMPLOYEE_PASSWORD || '').trim();
    const baseTime = Date.now();
    let maxSlotNeeded = 3;

    const preparedEmployees = employeesData.map((emp: any, idx: number) => {
      const rawPassword = String(emp.password || defaultPwd || '').trim();
      const { fields: officeFields, maxSlot } = buildOfficeFields(emp);
      if (maxSlot > maxSlotNeeded) maxSlotNeeded = maxSlot;
      return {
        id: emp.id ? String(emp.id) : String(baseTime + idx),
        name: emp.name || '',
        nip: emp.nip || '',
        ...officeFields,
        email: emp.email || '',
        gender: emp.gender || '',
        cluster: emp.cluster || '',
        unit: emp.unit || '',
        password: rawPassword ? hashPassword(rawPassword) : '',
        photoUrl: emp.photoUrl || '',
        photoUploadCount: String(emp.photoUploadCount ?? 0),
      };
    });

    try {
      ensureOfficeColumns('Employees', maxSlotNeeded);
      upsertMany('Employees', preparedEmployees, 0);
      triggerBackgroundSync();
      return res.json({ success: true, message: `${employeesData.length} karyawan berhasil ditambahkan` });
    } catch (error) {
      console.error('Error saving bulk employees to SQLite:', error);
      return res.status(500).json({
        success: false,
        message: `Gagal menyimpan data: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  });

  app.delete('/api/employees/:id', (req, res) => {
    const { id } = req.params;
    try {
      deleteRowByPk('Employees', id, true);
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Karyawan berhasil dihapus' });
    } catch (error) {
      console.error('Error deleting employee from SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menghapus karyawan' });
    }
  });

  app.post('/api/employees/photo', (req, res) => {
    const { nip, photoUrl } = req.body;
    if (!nip || !photoUrl) {
      return res.status(400).json({ success: false, message: 'Data tidak lengkap' });
    }

    try {
      const empRow = findRowBy('Employees', 'nip', String(nip));
      if (!empRow) {
        return res.status(404).json({ success: false, message: 'Karyawan tidak ditemukan' });
      }

      const currentCount = empRow.photoUploadCount ? parseInt(empRow.photoUploadCount, 10) : 0;
      if (currentCount >= 5) {
        return res.status(400).json({
          success: false,
          message: 'Batas unggah foto telah mencapai maksimal (5 kali).',
        });
      }

      const nextCount = currentCount + 1;
      updateRowFields('Employees', empRow.id, { photoUrl, photoUploadCount: String(nextCount) }, 0);
      triggerBackgroundSync();

      return res.json({
        success: true,
        message: `Foto berhasil disimpan. Sisa kesempatan: ${4 - currentCount} kali.`,
        photoUrl,
        photoUploadCount: nextCount,
      });
    } catch (error) {
      console.error('Error updating profile photo:', error);
      return res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem saat menyimpan foto.' });
    }
  });

  // --- Admins API ---
  app.get('/api/admins', (_req, res) => {
    try {
      const admins = getAllRows('Admins').map((row) => ({
        id: row.id,
        name: row.name,
        nip: row.nip,
        email: row.email,
        phone: row.phone,
        group: row.group,
        isActive: String(row.isActive).toLowerCase() === 'true',
        access: safeParseJson<string[]>(row.access, []),
      }));
      return res.json(admins);
    } catch (error) {
      console.error('Error fetching admins from SQLite:', error);
      return res.status(500).json([]);
    }
  });

  app.post('/api/admins', (req, res) => {
    const admin = req.body || {};
    const hashedPassword = admin.password ? hashPassword(admin.password) : '';

    try {
      upsertRow(
        'Admins',
        {
          id: admin.id ? String(admin.id) : Date.now().toString(),
          name: admin.name || '',
          nip: admin.nip || '',
          email: admin.email || '',
          phone: admin.phone || '',
          group: admin.group || '',
          isActive: Boolean(admin.isActive).toString(),
          access: JSON.stringify(admin.access || []),
          password: hashedPassword,
        },
        0
      );
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Admin berhasil ditambahkan' });
    } catch (error) {
      console.error('Error saving admin to SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menambahkan admin' });
    }
  });

  app.delete('/api/admins/:id', (req, res) => {
    const { id } = req.params;
    try {
      deleteRowByPk('Admins', id, true);
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Admin berhasil dihapus' });
    } catch (error) {
      console.error('Error deleting admin from SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menghapus admin' });
    }
  });

  app.put('/api/admins/:id', (req, res) => {
    const { id } = req.params;
    const admin = req.body || {};

    try {
      const existing = getRowByPk('Admins', id);
      if (existing) {
        const fields: Record<string, unknown> = {
          name: admin.name,
          nip: admin.nip,
          email: admin.email,
          phone: admin.phone,
          group: admin.group,
          isActive: Boolean(admin.isActive).toString(),
          access: JSON.stringify(admin.access || []),
        };
        if (admin.password) {
          fields.password = hashPassword(admin.password);
        }
        updateRowFields('Admins', id, fields, 0);
        triggerBackgroundSync();
      }
      return res.json({ success: true, message: 'Admin berhasil diperbarui' });
    } catch (error) {
      console.error('Error updating admin in SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal memperbarui admin' });
    }
  });

  // --- Auth API ---
  app.post('/api/login', (req, res) => {
    const nip = String(req.body.nip || '').trim();
    const password = String(req.body.password || '').trim();

    if (!nip || !password) {
      return res.status(401).json({ success: false, message: 'NIP dan Password wajib diisi' });
    }

    let user: any = null;
    let adminNipFound = false;

    try {
      // Check Admins first
      const adminRow = findRowBy('Admins', 'nip', nip);
      if (adminRow) {
        adminNipFound = true;
        if (
          String(adminRow.isActive).trim().toLowerCase() === 'true' &&
          verifyPassword(password, adminRow.password)
        ) {
          user = {
            id: adminRow.id,
            nip: String(adminRow.nip || '').trim(),
            name: adminRow.name,
            role: 'admin',
            group: adminRow.group,
            access: safeParseJson<string[]>(adminRow.access, []),
          };
        }
      }

      // Check Users
      if (!user) {
        const userRow = findRowBy('Users', 'nip', nip);
        if (userRow && verifyPassword(password, userRow.password)) {
          const empRow = findRowBy('Employees', 'nip', nip);
          const officeData = serializeOfficeFields(userRow, empRow);
          user = {
            id: userRow.id,
            nip: String(userRow.nip || '').trim(),
            name: userRow.name,
            role: userRow.role || 'user',
            ...officeData,
            unit: userRow.unit || empRow?.unit || '',
          };
        }
      }

      // Also allow Employees added with DEFAULT_EMPLOYEE_PASSWORD to log in directly
      if (!user) {
        const empRow = findRowBy('Employees', 'nip', nip);
        if (empRow && verifyPassword(password, empRow.password)) {
          const officeData = serializeOfficeFields(empRow);
          user = {
            id: empRow.id,
            nip: String(empRow.nip || '').trim(),
            name: empRow.name,
            role: 'user',
            ...officeData,
            unit: empRow.unit || '',
          };
        }
      }
    } catch (error) {
      console.error('Error logging in from SQLite:', error);
    }

    // Direct env admin fallback if not overridden in Admins table
    if (!user && !adminNipFound) {
      const envAdmin = getEnvInitialAdmin();
      if (envAdmin && envAdmin.nip === nip && verifyPassword(password, envAdmin.password)) {
        user = {
          id: envAdmin.id,
          nip: envAdmin.nip,
          name: envAdmin.name,
          role: 'admin',
          group: envAdmin.group,
          access: envAdmin.access,
        };
      }
    }

    if (user) {
      if (user.role !== 'admin') {
        const deviceId = req.body.deviceId;
        if (deviceId) {
          try {
            const existingDeviceRow = findRowBy('DeviceBindings', 'deviceId', String(deviceId));
            if (existingDeviceRow && existingDeviceRow.nip !== nip) {
              return res.status(403).json({
                success: false,
                message:
                  'Perangkat ini sudah digunakan oleh akun lain. Silahkan hubungi Admin untuk mereset perangkat jika fitur ini bermasalah.',
              });
            }

            const existingNipRow = getRowByPk('DeviceBindings', nip);
            if (existingNipRow && existingNipRow.deviceId !== String(deviceId)) {
              return res.status(403).json({
                success: false,
                message:
                  'Akun Anda terdaftar di perangkat lain. Untuk pengguna iOS/iPhone yang baru menginstall ke Layar Utama, layar utama dianggap sebagai perangkat baru. Silahkan minta Admin untuk mereset perangkat Anda di menu Karyawan.',
              });
            }

            if (!existingDeviceRow && !existingNipRow) {
              upsertRow('DeviceBindings', { nip, deviceId: String(deviceId) }, 0);
              triggerBackgroundSync();
            }
          } catch (error) {
            console.error('Error verifying device binding:', error);
          }
        }
      }
      return res.json({ success: true, user });
    }

    return res.status(401).json({ success: false, message: 'NIP atau Password salah' });
  });

  app.post('/api/change-password', (req, res) => {
    const { id, role, oldPassword, newPassword } = req.body;
    if (!id || !role || !oldPassword || !newPassword) {
      return res.status(400).json({ success: false, message: 'Data tidak lengkap' });
    }

    const hashedNewPassword = hashPassword(newPassword);
    let passwordUpdated = false;

    try {
      const table: TableName = role === 'admin' ? 'Admins' : 'Users';
      const userRow = getRowByPk(table, String(id));

      if (userRow && verifyPassword(oldPassword, userRow.password)) {
        updateRowFields(table, userRow.id, { password: hashedNewPassword }, 0);
        passwordUpdated = true;

        if (role !== 'admin' && userRow.nip) {
          const empRow = findRowBy('Employees', 'nip', userRow.nip);
          if (empRow) {
            updateRowFields('Employees', empRow.id, { password: hashedNewPassword }, 0);
          }
        }
      } else if (role !== 'admin') {
        const empRow = getRowByPk('Employees', String(id));
        if (empRow && verifyPassword(oldPassword, empRow.password)) {
          updateRowFields('Employees', empRow.id, { password: hashedNewPassword }, 0);
          passwordUpdated = true;
        }
      }

      if (!passwordUpdated) {
        return res.status(400).json({ success: false, message: 'Password lama salah' });
      }

      triggerBackgroundSync();
      return res.json({ success: true, message: 'Password berhasil diubah' });
    } catch (error) {
      console.error('Error changing password:', error);
      return res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem' });
    }
  });

  // --- API to Reset Device Binding ---
  app.delete('/api/device-bindings/:nip', (req, res) => {
    const { nip } = req.params;
    try {
      const deleted = deleteRowByPk('DeviceBindings', nip, true);
      if (deleted) {
        triggerBackgroundSync();
        return res.json({ success: true, message: 'Binding perangkat berhasil dihapus.' });
      }
      return res.status(404).json({ success: false, message: 'Binding perangkat tidak ditemukan.' });
    } catch (error) {
      console.error('Error resetting device binding:', error);
      return res.status(500).json({ success: false, message: 'Terjadi kesalahan pada server.' });
    }
  });

  app.post('/api/register', (req, res) => {
    const { nip, name, email, password, gender, cluster, unit } = req.body;
    const cleanNip = String(nip || '').trim();

    // 1. Validate NIP against Employees data
    const empRow = findRowBy('Employees', 'nip', cleanNip);
    if (!empRow) {
      return res.status(400).json({ success: false, message: 'NIP tidak terdaftar sebagai karyawan. Hubungi Admin.' });
    }

    // 2. Check if user already exists
    const userExists = Boolean(findRowBy('Users', 'nip', cleanNip));
    if (userExists) {
      return res.status(400).json({ success: false, message: 'NIP sudah terdaftar sebagai user' });
    }

    const { fields: officeFields, maxSlot } = buildOfficeFields(req.body || {});

    try {
      ensureOfficeColumns('Users', maxSlot);
      ensureOfficeColumns('Employees', maxSlot);

      upsertRow(
        'Users',
        {
          id: Date.now().toString(),
          nip: cleanNip,
          name: name || '',
          email: email || '',
          role: 'user',
          password: hashPassword(password),
          gender: gender || '',
          cluster: cluster || '',
          unit: unit || '',
          ...officeFields,
        },
        0
      );

      // Sync selected separate office columns (office, office2, office3, ...) to matching Employees row
      const empPatch: Record<string, string> = {};
      for (const [col, val] of Object.entries(officeFields)) {
        if (val) empPatch[col] = val;
      }
      if (Object.keys(empPatch).length > 0) {
        updateRowFields('Employees', empRow.id, empPatch, 0);
      }

      triggerBackgroundSync();
      return res.json({ success: true, message: 'Pendaftaran berhasil' });
    } catch (error) {
      console.error('Error saving user to SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal mendaftarkan user' });
    }
  });

  app.get('/api/time', (_req, res) => {
    res.json({ timestamp: Date.now() });
  });

  // --- Reverse Geocoding Proxy (OSM Nominatim with 4-decimal ~11m cache) ---
  const GEOCODE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
  const GEOCODE_CACHE_MAX = 2000;
  const geocodeCache = new Map<string, { address: string; expiresAt: number }>();
  const geocodeInFlight = new Map<string, Promise<string>>();

  function normalizeGeoCompare(value: string): string {
    return value
      .toLowerCase()
      .replace(/^(dusun|dsn\.?|kampung|kp\.?|desa|kelurahan|kel\.?|kecamatan|kec\.?|kabupaten|kab\.?|kota)\s+/i, '')
      .replace(/\bdibee\b/g, 'dibe')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function formatIndonesianGeoAddress(data: any, lat: number, lng: number): string {
    const coordFallback = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    const addr = data?.address;
    if (!addr || typeof addr !== 'object') {
      return data?.display_name
        ? String(data.display_name).replace(/\bDibe\b/g, 'Dibee').trim()
        : coordFallback;
    }

    const dusunRaw =
      addr.hamlet || addr.neighbourhood || addr.quarter || addr.isolated_dwelling || '';
    const desaRaw =
      addr.village || addr.suburb || addr.town || addr.city_district || '';
    const explicitKecamatan = addr.municipality || addr.city_district || addr.district || '';
    const hasSeparateRegency = Boolean(addr.city || addr.regency);
    const kecamatanRaw = explicitKecamatan || (hasSeparateRegency ? addr.county || '' : '');
    const kabupatenRaw =
      addr.city ||
      addr.regency ||
      (addr.county && normalizeGeoCompare(addr.county) !== normalizeGeoCompare(kecamatanRaw)
        ? addr.county
        : '');

    const seen = new Set<string>();
    const parts: string[] = [];

    const hasPrefix = (value: string, prefixes: string[]) => {
      const lower = value.toLowerCase();
      return prefixes.some((p) => lower.startsWith(p));
    };

    const pushUnique = (raw: string, formatFn?: (clean: string) => string) => {
      const clean = String(raw || '').replace(/\bDibe\b/g, 'Dibee').replace(/\s+/g, ' ').trim();
      if (!clean) return;
      const key = normalizeGeoCompare(clean);
      if (!key || seen.has(key)) return;
      seen.add(key);
      parts.push(formatFn ? formatFn(clean) : clean);
    };

    pushUnique(dusunRaw, (val) =>
      hasPrefix(val, ['dusun', 'dsn', 'kampung', 'kp']) ? val : `Dusun ${val}`
    );
    pushUnique(desaRaw, (val) =>
      hasPrefix(val, ['desa', 'kelurahan', 'kel.', 'kel ']) ? val : `Desa ${val}`
    );
    pushUnique(kecamatanRaw, (val) =>
      hasPrefix(val, ['kecamatan', 'kec.', 'kec ']) ? val : `Kec. ${val}`
    );
    pushUnique(kabupatenRaw);

    if (parts.length > 0) {
      return parts.join(', ');
    }

    return data?.display_name
      ? String(data.display_name).replace(/\bDibe\b/g, 'Dibee').trim()
      : coordFallback;
  }

  app.get('/api/reverse-geocode', async (req, res) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return res.status(400).json({ error: 'Koordinat lat/lng tidak valid' });
    }

    const coordinates = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    const cacheKey = `${lat.toFixed(4)},${lng.toFixed(4)}`; // ~11m grid
    const now = Date.now();
    const cached = geocodeCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return res.json({ address: cached.address, coordinates, source: 'cache', provider: 'nominatim-cache' });
    }

    try {
      let requestPromise = geocodeInFlight.get(cacheKey);
      if (!requestPromise) {
        requestPromise = (async () => {
          const url =
            `https://nominatim.openstreetmap.org/reverse?format=json` +
            `&lat=${encodeURIComponent(lat.toFixed(6))}` +
            `&lon=${encodeURIComponent(lng.toFixed(6))}` +
            `&zoom=18&addressdetails=1&accept-language=id`;

          const response = await fetch(url, {
            headers: {
              'User-Agent': 'SiAbonMegilan/1.0 (+https://siabonmegilan.qzz.io; contact: noreplay@siabonmegilan.qzz.io)',
              'Accept-Language': 'id',
            },
            signal: AbortSignal.timeout(8000),
          });

          if (!response.ok) {
            throw new Error(`Nominatim HTTP ${response.status}`);
          }

          const data = await response.json();
          const formatted = formatIndonesianGeoAddress(data, lat, lng);

          if (geocodeCache.size >= GEOCODE_CACHE_MAX) {
            const oldestKey = geocodeCache.keys().next().value;
            if (oldestKey) geocodeCache.delete(oldestKey);
          }
          geocodeCache.set(cacheKey, {
            address: formatted,
            expiresAt: Date.now() + GEOCODE_CACHE_TTL_MS,
          });

          return formatted;
        })().finally(() => {
          geocodeInFlight.delete(cacheKey);
        });
        geocodeInFlight.set(cacheKey, requestPromise);
      }

      const address = await requestPromise;
      return res.json({ address, coordinates, source: 'nominatim', provider: 'nominatim' });
    } catch (error) {
      console.warn('[ReverseGeocode] Nominatim fallback ke koordinat:', error instanceof Error ? error.message : error);
      return res.json({ address: coordinates, coordinates, source: 'coordinates', provider: 'coordinates-fallback' });
    }
  });

  // --- Attendance API ---
  app.get('/api/attendance', (req, res) => {
    const { startDate, endDate } = req.query;

    let allAttendance: any[] = [];
    try {
      allAttendance = getAllRows('Attendance').map(mapAttendanceRow);
    } catch (error) {
      console.error('Error fetching attendance from SQLite:', error);
    }

    const filterByDateRange = (start: string, end: string) => {
      return allAttendance.filter((a) => {
        const aStart = a.date;
        const aEnd =
          a.location && typeof a.location === 'object' && a.location.endDate
            ? a.location.endDate
            : a.date;
        return aStart <= end && aEnd >= start;
      });
    };

    let filteredAttendance = allAttendance;
    if (startDate && endDate) {
      filteredAttendance = filterByDateRange(startDate as string, endDate as string);
    } else {
      const today = new Date();
      const prevMonthObj = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      const firstDay = `${prevMonthObj.getFullYear()}-${String(prevMonthObj.getMonth() + 1).padStart(2, '0')}-01`;

      const nextMonthObj = new Date(today.getFullYear(), today.getMonth() + 1, 0);
      const nextMonthEnd = `${nextMonthObj.getFullYear()}-${String(nextMonthObj.getMonth() + 1).padStart(2, '0')}-${String(nextMonthObj.getDate()).padStart(2, '0')}`;
      filteredAttendance = filterByDateRange(firstDay, nextMonthEnd);
    }

    return res.json(filteredAttendance);
  });

  app.get('/api/attendance/:id/photo', (req, res) => {
    try {
      const targetRow = getRowByPk('Attendance', req.params.id);
      if (!targetRow) return res.status(404).send('Not found');

      const photoUrl = targetRow.photoUrl || '';
      if (!photoUrl || !photoUrl.startsWith('data:')) {
        return res.status(404).send('No attachment for this record');
      }

      const matches = photoUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (!matches || matches.length !== 3) {
        return res.status(400).send('Invalid attachment data');
      }

      const mimeType = matches[1];
      const buffer = Buffer.from(matches[2], 'base64');

      res.set('Content-Type', mimeType);
      return res.send(buffer);
    } catch (e) {
      console.error(e);
      return res.status(500).send('Internal error');
    }
  });

  app.post('/api/attendance', (req, res) => {
    const attendanceData = req.body || {};

    // Prevent overriding timezone from client. Enforce Server Time (Asia/Jakarta)
    if (attendanceData.type === 'in' || attendanceData.type === 'out') {
      const now = new Date();

      const timeFormatter = new Intl.DateTimeFormat('id-ID', {
        timeZone: 'Asia/Jakarta',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      const serverTimeStr = timeFormatter.format(now).replace('.', ':');
      attendanceData.time = serverTimeStr;

      if (attendanceData.type === 'in') {
        const dateFormatter = new Intl.DateTimeFormat('en-US', {
          timeZone: 'Asia/Jakarta',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        });
        const parts = dateFormatter.formatToParts(now);
        const year = parts.find((p) => p.type === 'year')?.value;
        const month = parts.find((p) => p.type === 'month')?.value;
        const day = parts.find((p) => p.type === 'day')?.value;
        attendanceData.date = `${year}-${month}-${day}`;
      }
    }

    const newId = Date.now().toString();

    try {
      // Full photoUrl is safely stored in SQLite; background sync sanitizes >49k chars for Google Sheets
      upsertRow(
        'Attendance',
        {
          id: newId,
          nip: attendanceData.nip || '',
          name: attendanceData.name || '',
          date: attendanceData.date || '',
          time: attendanceData.time || '',
          type: attendanceData.type || '',
          location:
            typeof attendanceData.location === 'object'
              ? JSON.stringify(attendanceData.location)
              : (attendanceData.location || ''),
          status: attendanceData.status || '',
          photoUrl: attendanceData.photoUrl || '',
          shift: attendanceData.shift || '',
        },
        0
      );

      // Respond immediately without waiting for Google Sheets API
      res.json({ success: true, id: newId, message: 'Absensi berhasil dicatat' });

      // Asynchronous non-blocking backup sync to Google Sheets
      triggerBackgroundSync();
    } catch (error) {
      console.error('Error saving attendance to SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menyimpan absensi.' });
    }
  });

  app.post('/api/attendance/bulk', (req, res) => {
    const { records } = req.body;
    if (!Array.isArray(records) || records.length === 0) {
      return res.json({ success: true, message: 'No records to add' });
    }

    try {
      const baseTime = Date.now();
      const rowsToAdd = records.map((attendanceData: any, index: number) => ({
        id: attendanceData.id ? String(attendanceData.id) : String(baseTime + index),
        nip: attendanceData.nip || '',
        name: attendanceData.name || '',
        date: attendanceData.date || '',
        time: attendanceData.time || '',
        type: attendanceData.type || '',
        location:
          typeof attendanceData.location === 'object'
            ? JSON.stringify(attendanceData.location)
            : (attendanceData.location || ''),
        status: attendanceData.status || '',
        photoUrl: attendanceData.photoUrl || '',
        shift: attendanceData.shift || '',
      }));

      upsertMany('Attendance', rowsToAdd, 0);
      res.json({ success: true, message: 'Bulk absensi berhasil dicatat' });
      triggerBackgroundSync();
    } catch (error) {
      console.error('Error saving bulk attendance:', error);
      return res.status(500).json({ success: false, message: 'Gagal menyimpan bulk absensi.' });
    }
  });

  app.post('/api/attendance/auto-checkout-check', (_req, res) => {
    try {
      const attendance = getAllRows('Attendance').map((r) => ({
        nip: r.nip,
        name: r.name,
        date: r.date,
        time: r.time,
        type: r.type,
        location: r.location,
        status: r.status,
        shift: r.shift || '',
      }));

      const employees = getAllRows('Employees').map((r) => ({ nip: r.nip, unit: r.unit }));
      const shifts = getAllRows('Shifts').map((r) => ({
        name: r.name,
        startTime: r.startTime,
        endTime: r.endTime,
        fridayEndTime: r.fridayEndTime || '',
        saturdayEndTime: r.saturdayEndTime || '',
        checkOutAfterMinutes: parseInt(r.checkOutAfterMinutes || '120', 10),
        crossesMidnight: String(r.crossesMidnight).toLowerCase() === 'true',
        isActive: String(r.isActive).toLowerCase() === 'true',
        unit: r.unit || '',
      }));

      const inRecords = attendance.filter((a) => a.type === 'in');
      const outRecords = attendance.filter((a) => a.type === 'out');
      const now = new Date();
      const missingOuts: Record<string, unknown>[] = [];

      for (const inRec of inRecords) {
        if (inRec.status === 'Ditolak') continue;
        if (outRecords.some((o) => o.nip === inRec.nip && o.date === inRec.date)) continue;

        let targetShift = shifts.find((s) => s.name === inRec.shift);
        if (!targetShift) {
          const empUnit = employees.find((e) => e.nip === inRec.nip)?.unit || '';
          const activeShifts = shifts.filter((s) => s.isActive);
          const specificShifts = activeShifts.filter((s) => s.unit && s.unit === empUnit);
          targetShift =
            specificShifts[0] ||
            activeShifts.filter((s) => !s.unit || s.unit === 'none' || s.unit === '')[0] ||
            shifts[0];
        }

        if (!targetShift) continue;

        const recDateObj = new Date(inRec.date);
        const isFriday = recDateObj.getDay() === 5;
        const isSaturday = recDateObj.getDay() === 6;
        let endTimeStr = targetShift.endTime;
        if (isFriday && targetShift.fridayEndTime) endTimeStr = targetShift.fridayEndTime;
        if (isSaturday && targetShift.saturdayEndTime) endTimeStr = targetShift.saturdayEndTime;

        if (!endTimeStr) continue;

        const [endHr, endMin] = endTimeStr.split(':').map(Number);
        const endDateTime = new Date(inRec.date);
        endDateTime.setHours(endHr, endMin, 0, 0);

        if (targetShift.crossesMidnight) {
          endDateTime.setDate(endDateTime.getDate() + 1);
        }

        endDateTime.setMinutes(endDateTime.getMinutes() + targetShift.checkOutAfterMinutes);

        if (now > endDateTime) {
          const autoCheckoutHour = (endHr - 1 + 24) % 24;
          const autoCheckoutTimeStr = `${autoCheckoutHour.toString().padStart(2, '0')}:${endMin.toString().padStart(2, '0')}`;

          missingOuts.push({
            id: (Date.now() + missingOuts.length).toString(),
            nip: inRec.nip,
            name: inRec.name,
            date: inRec.date,
            time: autoCheckoutTimeStr,
            type: 'out',
            location: inRec.location,
            status: 'Hadir (Pulang Cepat)',
            photoUrl: '',
            shift: targetShift.name,
          });
        }
      }

      if (missingOuts.length > 0) {
        upsertMany('Attendance', missingOuts, 0);
        triggerBackgroundSync();
        return res.json({ success: true, fixedCount: missingOuts.length });
      }

      return res.json({ success: true, fixedCount: 0 });
    } catch (error) {
      console.error('Error auto-checkout:', error);
      return res.status(500).json({ success: false, message: 'Gagal auto-checkout' });
    }
  });

  app.put('/api/attendance/:id', (req, res) => {
    const { id } = req.params;
    const { status } = req.body;
    try {
      const updated = updateRowFields('Attendance', id, { status }, 0);
      if (updated) {
        triggerBackgroundSync();
        return res.json({ success: true, message: 'Status berhasil diperbarui' });
      }
      return res.status(404).json({ success: false, message: 'Absensi tidak ditemukan' });
    } catch (error) {
      console.error('Error updating attendance status:', error);
      return res.status(500).json({ success: false, message: 'Terjadi kesalahan' });
    }
  });

  app.post('/api/forgot-password', async (req, res) => {
    const { email } = req.body;
    let foundUser: { id: string; name: string; email: string } | null = null;
    let userType = '';

    try {
      const admin = findRowBy('Admins', 'email', String(email || ''));
      if (admin) {
        foundUser = { id: admin.id, name: admin.name, email: admin.email };
        userType = 'admin';
      }

      if (!foundUser) {
        const emp = findRowBy('Employees', 'email', String(email || ''));
        if (emp) {
          foundUser = { id: emp.id, name: emp.name, email: emp.email };
          userType = 'employee';
        }
      }

      if (!foundUser) {
        const user = findRowBy('Users', 'email', String(email || ''));
        if (user) {
          foundUser = { id: user.id, name: user.name, email: user.email };
          userType = 'user';
        }
      }
    } catch (error) {
      console.error('Error checking email in SQLite:', error);
    }

    if (!foundUser) {
      return res.json({ success: true, message: 'Jika email terdaftar, tautan reset telah dikirim.' });
    }

    const token = Buffer.from(`${foundUser.id}:${userType}:${Date.now()}`).toString('base64');

    try {
      upsertRow(
        'PasswordResets',
        {
          token,
          userId: foundUser.id,
          userType,
          expiresAt: String(Date.now() + 3600000),
        },
        0
      );
      triggerBackgroundSync();
    } catch (error) {
      console.error('Error saving reset token:', error);
    }

    const resetLink = `${process.env.APP_URL || 'http://localhost:3000'}/reset-password?token=${token}`;

    if (resend) {
      try {
        await resend.emails.send({
          from: 'Si Abon Megilan <noreplay@siabonmegilan.qzz.io>',
          to: foundUser.email,
          subject: 'Reset Password - Si Abon Megilan',
          html: `<p>Halo ${foundUser.name},</p><p>Klik tautan berikut untuk mereset password Anda:</p><p><a href="${resetLink}">${resetLink}</a></p><p>Tautan ini akan kedaluwarsa dalam 1 jam.</p>`,
        });
      } catch (error) {
        console.error('Error sending email via Resend:', error);
        return res.status(500).json({ success: false, message: 'Gagal mengirim email. Pastikan API Key Resend valid.' });
      }
    } else {
      console.log(`[MOCK EMAIL] To: ${foundUser.email}, Subject: Reset Password, Link: ${resetLink}`);
      return res.json({ success: true, message: 'Email reset password telah dikirim (Mock Mode)', mockLink: resetLink });
    }

    return res.json({ success: true, message: 'Email reset password telah dikirim' });
  });

  app.post('/api/reset-password', (req, res) => {
    const { token, newPassword } = req.body;
    if (!token || !newPassword) {
      return res.status(400).json({ success: false, message: 'Token dan password baru wajib diisi' });
    }

    let userId = '';
    let userType = '';
    let isValidToken = false;

    try {
      const tokenRow = getRowByPk('PasswordResets', String(token));
      if (tokenRow) {
        const expiresAt = parseInt(tokenRow.expiresAt, 10);
        if (Date.now() > expiresAt) {
          deleteRowByPk('PasswordResets', String(token), true);
          triggerBackgroundSync();
          return res.status(400).json({ success: false, message: 'Token reset password telah kedaluwarsa' });
        }
        userId = tokenRow.userId;
        userType = tokenRow.userType;
        isValidToken = true;
        deleteRowByPk('PasswordResets', String(token), true);
      }
    } catch (error) {
      console.error('Error verifying token:', error);
    }

    if (!isValidToken) {
      try {
        const decoded = Buffer.from(String(token), 'base64').toString('utf-8');
        const parts = decoded.split(':');
        if (parts.length === 3) {
          userId = parts[0];
          userType = parts[1];
          const timestamp = parseInt(parts[2], 10);
          if (Date.now() - timestamp < 3600000) {
            isValidToken = true;
          } else {
            return res.status(400).json({ success: false, message: 'Token reset password telah kedaluwarsa' });
          }
        }
      } catch {
        return res.status(400).json({ success: false, message: 'Token tidak valid' });
      }
    }

    if (!isValidToken) {
      return res.status(400).json({ success: false, message: 'Token tidak valid' });
    }

    const hashedNewPassword = hashPassword(newPassword);
    let passwordUpdated = false;

    try {
      let table: TableName | null = null;
      if (userType === 'admin') table = 'Admins';
      else if (userType === 'employee') table = 'Employees';
      else if (userType === 'user') table = 'Users';

      if (table) {
        const userRow = getRowByPk(table, String(userId));
        if (userRow) {
          updateRowFields(table, userRow.id, { password: hashedNewPassword }, 0);
          passwordUpdated = true;

          if (userType === 'user' && userRow.nip) {
            const empRow = findRowBy('Employees', 'nip', userRow.nip);
            if (empRow) {
              updateRowFields('Employees', empRow.id, { password: hashedNewPassword }, 0);
            }
          }
        }
      }
    } catch (error) {
      console.error('Error updating password:', error);
      return res.status(500).json({ success: false, message: 'Gagal memperbarui password' });
    }

    if (passwordUpdated) {
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Password berhasil diperbarui' });
    }
    return res.status(404).json({ success: false, message: 'Pengguna tidak ditemukan' });
  });

  app.get('/api/users', (_req, res) => {
    try {
      const empByNip = new Map<string, Record<string, string>>();
      for (const e of getAllRows('Employees')) {
        const key = String(e.nip || '').trim();
        if (key) empByNip.set(key, e);
      }

      const users = getAllRows('Users').map((u) => {
        const empRow = empByNip.get(String(u.nip || '').trim());
        const officeData = serializeOfficeFields(u, empRow);
        return {
          id: u.id,
          nip: u.nip,
          name: u.name,
          role: u.role,
          ...officeData,
        };
      });
      return res.json(users);
    } catch (error) {
      console.error('Error fetching users from SQLite:', error);
      return res.status(500).json([]);
    }
  });

  // --- Locations API ---
  app.get('/api/locations', (_req, res) => {
    try {
      const locations = getAllRows('Locations').map((row) => ({
        id: row.id,
        desa: row.desa || row.name || '',
        kecamatan: row.kecamatan || '',
        kabupaten: row.kabupaten || '',
        coordinates: row.coordinates,
        radius: row.radius ? Number(row.radius) : 250,
      }));
      return res.json(locations);
    } catch (error) {
      console.error('Error fetching locations from SQLite:', error);
      return res.status(500).json([]);
    }
  });

  app.post('/api/locations', (req, res) => {
    const location = req.body || {};
    try {
      upsertRow(
        'Locations',
        {
          id: location.id ? String(location.id) : Date.now().toString(),
          name: location.desa || '',
          desa: location.desa || '',
          kecamatan: location.kecamatan || '',
          kabupaten: location.kabupaten || '',
          coordinates: location.coordinates || '',
          radius: String(location.radius || 250),
        },
        0
      );
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Lokasi berhasil ditambahkan' });
    } catch (error) {
      console.error('Error saving location to SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menambahkan lokasi' });
    }
  });

  app.delete('/api/locations/:id', (req, res) => {
    const { id } = req.params;
    try {
      deleteRowByPk('Locations', id, true);
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Lokasi berhasil dihapus' });
    } catch (error) {
      console.error('Error deleting location from SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menghapus lokasi' });
    }
  });

  // --- Units API ---
  app.get('/api/units', (_req, res) => {
    try {
      const units = getAllRows('Units').map((row) => ({
        id: row.id,
        name: row.name,
      }));
      return res.json(units);
    } catch (error) {
      console.error('Error fetching units from SQLite:', error);
      return res.status(500).json([]);
    }
  });

  app.post('/api/units', (req, res) => {
    const unit = req.body || {};
    try {
      const id = unit.id ? String(unit.id) : Date.now().toString();
      upsertRow('Units', { id, name: unit.name || '' }, 0);
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Unit berhasil disimpan' });
    } catch (error) {
      console.error('Error saving unit to SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menyimpan unit' });
    }
  });

  app.delete('/api/units/:id', (req, res) => {
    const { id } = req.params;
    try {
      deleteRowByPk('Units', id, true);
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Unit berhasil dihapus' });
    } catch (error) {
      console.error('Error deleting unit from SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menghapus unit' });
    }
  });

  // --- Shifts API ---
  app.get('/api/shifts', (_req, res) => {
    try {
      const shifts = getAllRows('Shifts').map((row) => ({
        id: row.id,
        name: row.name,
        startTime: row.startTime,
        endTime: row.endTime,
        fridayEndTime: row.fridayEndTime || '',
        saturdayEndTime: row.saturdayEndTime || '',
        checkInBeforeMinutes: parseInt(row.checkInBeforeMinutes || '60', 10),
        checkInAfterMinutes: parseInt(row.checkInAfterMinutes || '15', 10),
        checkOutBeforeMinutes: parseInt(row.checkOutBeforeMinutes || '10', 10),
        checkOutAfterMinutes: parseInt(row.checkOutAfterMinutes || '120', 10),
        crossesMidnight: String(row.crossesMidnight).toLowerCase() === 'true',
        isActive: String(row.isActive).toLowerCase() === 'true',
        unit: row.unit || '',
        isOffSunday: String(row.isOffSunday).toLowerCase() === 'true',
        isOffHoliday: String(row.isOffHoliday).toLowerCase() === 'true',
      }));
      return res.json(shifts);
    } catch (error) {
      console.error('Error fetching shifts from SQLite:', error);
      return res.status(500).json([]);
    }
  });

  app.post('/api/shifts', (req, res) => {
    const shift = req.body || {};
    try {
      upsertRow(
        'Shifts',
        {
          id: shift.id ? String(shift.id) : Date.now().toString(),
          name: shift.name || '',
          startTime: shift.startTime || '',
          endTime: shift.endTime || '',
          fridayEndTime: shift.fridayEndTime || '',
          saturdayEndTime: shift.saturdayEndTime || '',
          checkInBeforeMinutes: String(shift.checkInBeforeMinutes ?? 60),
          checkInAfterMinutes: String(shift.checkInAfterMinutes ?? 15),
          checkOutBeforeMinutes: String(shift.checkOutBeforeMinutes ?? 10),
          checkOutAfterMinutes: String(shift.checkOutAfterMinutes ?? 120),
          crossesMidnight: Boolean(shift.crossesMidnight).toString(),
          isActive: Boolean(shift.isActive).toString(),
          unit: shift.unit || '',
          isOffSunday: Boolean(shift.isOffSunday).toString(),
          isOffHoliday: Boolean(shift.isOffHoliday).toString(),
        },
        0
      );
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Shift berhasil ditambahkan' });
    } catch (error) {
      console.error('Error saving shift to SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menyimpan shift' });
    }
  });

  app.delete('/api/shifts/:id', (req, res) => {
    const { id } = req.params;
    try {
      deleteRowByPk('Shifts', id, true);
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Shift berhasil dihapus' });
    } catch (error) {
      console.error('Error deleting shift from SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menghapus shift' });
    }
  });

  app.put('/api/shifts/:id', (req, res) => {
    const { id } = req.params;
    const shift = req.body || {};
    try {
      const existing = getRowByPk('Shifts', id);
      if (existing) {
        updateRowFields(
          'Shifts',
          id,
          {
            name: shift.name,
            startTime: shift.startTime,
            endTime: shift.endTime,
            fridayEndTime: shift.fridayEndTime || '',
            saturdayEndTime: shift.saturdayEndTime || '',
            checkInBeforeMinutes: String(shift.checkInBeforeMinutes ?? 60),
            checkInAfterMinutes: String(shift.checkInAfterMinutes ?? 15),
            checkOutBeforeMinutes: String(shift.checkOutBeforeMinutes ?? 10),
            checkOutAfterMinutes: String(shift.checkOutAfterMinutes ?? 120),
            crossesMidnight: Boolean(shift.crossesMidnight).toString(),
            isActive: Boolean(shift.isActive).toString(),
            unit: shift.unit || '',
            isOffSunday: Boolean(shift.isOffSunday).toString(),
            isOffHoliday: Boolean(shift.isOffHoliday).toString(),
          },
          0
        );
        triggerBackgroundSync();
      }
      return res.json({ success: true, message: 'Shift berhasil diperbarui' });
    } catch (error) {
      console.error('Error updating shift in SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal memperbarui shift' });
    }
  });

  // --- Announcements API ---
  app.get('/api/announcements', (_req, res) => {
    try {
      const announcements = getAllRows('Announcements').map((row) => ({
        id: row.id,
        title: row.title,
        content: row.content,
        date: row.date,
        expiryDate: row.expiryDate,
        isActive: String(row.isActive).toLowerCase() === 'true',
      }));
      return res.json(announcements);
    } catch (error) {
      console.error('Error fetching announcements from SQLite:', error);
      return res.status(500).json([]);
    }
  });

  app.post('/api/announcements', (req, res) => {
    const announcement = req.body || {};
    try {
      upsertRow(
        'Announcements',
        {
          id: announcement.id ? String(announcement.id) : Date.now().toString(),
          title: announcement.title || '',
          content: announcement.content || '',
          date: announcement.date || new Date().toISOString().split('T')[0],
          expiryDate: announcement.expiryDate || '',
          isActive: Boolean(announcement.isActive).toString(),
        },
        0
      );
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Pengumuman berhasil ditambahkan' });
    } catch (error) {
      console.error('Error saving announcement to SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menyimpan pengumuman' });
    }
  });

  app.put('/api/announcements/:id', (req, res) => {
    const { id } = req.params;
    const { isActive } = req.body;
    try {
      updateRowFields('Announcements', id, { isActive: Boolean(isActive).toString() }, 0);
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Pengumuman diupdate' });
    } catch (error) {
      console.error('Error updating announcement:', error);
      return res.status(500).json({ success: false, message: 'Gagal update pengumuman' });
    }
  });

  app.delete('/api/announcements/:id', (req, res) => {
    const { id } = req.params;
    try {
      deleteRowByPk('Announcements', id, true);
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Pengumuman dihapus' });
    } catch (error) {
      console.error('Error deleting announcement:', error);
      return res.status(500).json({ success: false, message: 'Gagal menghapus pengumuman' });
    }
  });

  // --- Holidays API ---
  app.get('/api/holidays', (_req, res) => {
    try {
      const items = getAllRows('Holidays').map((row) => ({
        id: row.id,
        date: row.date,
        name: row.name,
      }));
      return res.json(items);
    } catch (error) {
      console.error('Error fetching holidays from SQLite:', error);
      return res.status(500).json([]);
    }
  });

  app.post('/api/holidays', (req, res) => {
    const item = req.body || {};
    try {
      upsertRow(
        'Holidays',
        {
          id: item.id ? String(item.id) : Date.now().toString(),
          date: item.date || '',
          name: item.name || '',
        },
        0
      );
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Added successfully' });
    } catch (error) {
      console.error('Error adding holiday to SQLite:', error);
      return res.status(500).json({ success: false, message: 'Failed to add item' });
    }
  });

  app.delete('/api/holidays/:id', (req, res) => {
    const { id } = req.params;
    try {
      const deleted = deleteRowByPk('Holidays', id, true);
      if (deleted) {
        triggerBackgroundSync();
        return res.json({ success: true });
      }
      return res.status(404).json({ success: false });
    } catch (error) {
      console.error('Error deleting holiday from SQLite:', error);
      return res.status(500).json({ success: false });
    }
  });

  // --- Settings API ---
  app.get('/api/settings', (_req, res) => {
    try {
      const settingsPayload = loadAllSettingsFromSqlite();
      if (Object.keys(settingsPayload).length > 0) {
        return res.json(settingsPayload);
      }
    } catch (error) {
      console.error('Error fetching settings from SQLite:', error);
    }
    return res.json(DEFAULT_SETTINGS);
  });

  app.post('/api/settings', (req, res) => {
    const { key, value } = req.body;
    if (!key) {
      return res.status(400).json({ success: false, message: 'Key pengaturan wajib diisi.' });
    }

    try {
      const stringifiedValue = typeof value === 'string' ? value : JSON.stringify(value);
      upsertRow('Settings', { key: String(key), value: stringifiedValue }, 0);
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Pengaturan berhasil disimpan' });
    } catch (error) {
      console.error('Error saving settings to SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menyimpan pengaturan.' });
    }
  });

  // --- Playbook (In-App Link Hub) API ---
  function isValidHttpUrl(rawUrl: string): boolean {
    try {
      const parsed = new URL(String(rawUrl || '').trim());
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }

  function isValidLogoUrl(rawLogo: string): boolean {
    const clean = String(rawLogo || '').trim();
    if (!clean) return true;
    if (clean.startsWith('data:image/')) return true;
    if (clean.startsWith('/')) return true;
    return isValidHttpUrl(clean);
  }

  // --- Embed Check (X-Frame-Options / CSP frame-ancestors) with SSRF Guard & Cache ---
  interface EmbedCheckResult {
    embeddable: boolean;
    reason: string;
    checkedUrl?: string;
    status?: number;
  }

  const EMBED_CHECK_TTL_MS = 10 * 60 * 1000;
  const EMBED_CHECK_MAX_CACHE = 500;
  const EMBED_CHECK_TIMEOUT_MS = 3500;
  const embedCheckCache = new Map<string, { result: EmbedCheckResult; expiresAt: number }>();

  function setEmbedCache(key: string, result: EmbedCheckResult): void {
    if (embedCheckCache.size >= EMBED_CHECK_MAX_CACHE) {
      const oldestKey = embedCheckCache.keys().next().value;
      if (oldestKey !== undefined) embedCheckCache.delete(oldestKey);
    }
    embedCheckCache.set(key, { result, expiresAt: Date.now() + EMBED_CHECK_TTL_MS });
  }

  function isPrivateIpv4(ip: string): boolean {
    const parts = ip.split('.').map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // Link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && parts[2] === 0) return true;
    if (a === 192 && b === 0 && parts[2] === 2) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }

  function isPrivateOrLocalIp(rawIp: string): boolean {
    const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!ip) return true;
    if (net.isIPv4(ip)) {
      return isPrivateIpv4(ip);
    }
    if (net.isIPv6(ip)) {
      if (ip === '::' || ip === '::1') return true;
      if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // Unique local
      if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
        return true; // Link-local
      }
      if (ip.startsWith('ff')) return true; // Multicast
      const v4Mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
      if (v4Mapped?.[1]) return isPrivateIpv4(v4Mapped[1]);
      return false;
    }
    return true;
  }

  function isKnownOfficialEmbedUrl(parsed: URL): boolean {
    const host = parsed.hostname.toLowerCase();
    const p = parsed.pathname;
    if (host === 'drive.google.com') {
      if (p === '/embeddedfolderview' && parsed.searchParams.get('id')) return true;
      if (/^\/file\/(?:u\/\d+\/)?d\/[a-zA-Z0-9_-]+\/preview/.test(p)) return true;
    }
    if (host === 'docs.google.com') {
      if (/^\/(document|spreadsheets|presentation)\/(?:u\/\d+\/)?d\/[a-zA-Z0-9_-]+\/preview/.test(p)) return true;
      if (p === '/gview' && parsed.searchParams.get('embedded') === 'true') return true;
    }
    if (host === 'www.youtube.com' && /^\/embed\/[a-zA-Z0-9_-]+/.test(p)) return true;
    return false;
  }

  async function validateExternalTargetUrl(rawUrl: string): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, reason: 'URL tidak valid.' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, reason: 'Hanya protokol http dan https yang diizinkan.' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, reason: 'URL dengan kredensial tidak diizinkan.' };
    }

    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      !hostname ||
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal') ||
      hostname === 'metadata.google.internal'
    ) {
      return { ok: false, reason: 'Alamat lokal atau internal tidak diizinkan.' };
    }

    if (net.isIP(hostname)) {
      if (isPrivateOrLocalIp(hostname)) {
        return { ok: false, reason: 'Alamat IP privat atau lokal tidak diizinkan.' };
      }
      return { ok: true, url: parsed };
    }

    try {
      const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
      if (!addresses.length) {
        return { ok: false, reason: 'Domain tidak dapat ditemukan.' };
      }
      for (const entry of addresses) {
        if (isPrivateOrLocalIp(entry.address)) {
          return { ok: false, reason: 'Domain mengarah ke alamat IP privat atau lokal.' };
        }
      }
      return { ok: true, url: parsed };
    } catch {
      return { ok: false, reason: 'Gagal menyelesaikan alamat domain.' };
    }
  }

  function inspectFrameHeaders(headers: Headers, requestOrigin: string): EmbedCheckResult {
    const xfo = (headers.get('x-frame-options') || '').trim();
    if (xfo) {
      const upper = xfo.toUpperCase();
      if (upper.includes('DENY')) {
        return { embeddable: false, reason: 'Situs memblokir tampilan bingkai (X-Frame-Options: DENY).' };
      }
      if (upper.includes('SAMEORIGIN')) {
        return { embeddable: false, reason: 'Situs hanya mengizinkan tampilan dari domainnya sendiri (SAMEORIGIN).' };
      }
      if (upper.includes('ALLOW-FROM')) {
        if (!requestOrigin || !upper.includes(requestOrigin.toUpperCase())) {
          return { embeddable: false, reason: 'Situs membatasi domain yang diizinkan menampilkan bingkai.' };
        }
      }
    }

    const csp = headers.get('content-security-policy') || '';
    if (csp) {
      const directives = csp.split(';');
      for (const rawDir of directives) {
        const dir = rawDir.trim();
        if (/^frame-ancestors\b/i.test(dir)) {
          const sources = dir
            .replace(/^frame-ancestors\s*/i, '')
            .trim()
            .split(/\s+/)
            .filter(Boolean);
          const lowerSources = sources.map((s) => s.toLowerCase());
          if (lowerSources.includes('*')) {
            continue;
          }
          if (lowerSources.includes("'none'")) {
            return { embeddable: false, reason: "Situs memblokir tampilan bingkai (CSP frame-ancestors 'none')." };
          }
          const reqHost = (() => {
            try {
              return new URL(requestOrigin).origin.toLowerCase();
            } catch {
              return '';
            }
          })();
          const allowed = reqHost && lowerSources.some((src) => src === reqHost);
          if (!allowed) {
            return { embeddable: false, reason: 'Situs membatasi embedding melalui kebijakan keamanan CSP.' };
          }
        }
      }
    }

    return { embeddable: true, reason: 'Situs mengizinkan tampilan di dalam viewer aplikasi.' };
  }

  async function probeEmbedHeaders(
    startUrl: string,
    requestOrigin: string
  ): Promise<EmbedCheckResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EMBED_CHECK_TIMEOUT_MS);
    const ua = 'Mozilla/5.0 (compatible; SiAbonMegilanEmbedCheck/1.0)';

    try {
      let currentUrl = startUrl;
      for (let hop = 0; hop < 4; hop++) {
        const validation = await validateExternalTargetUrl(currentUrl);
        if (validation.ok === false) {
          return { embeddable: false, reason: (validation as { ok: false; reason: string }).reason, checkedUrl: currentUrl };
        }

        if (isKnownOfficialEmbedUrl(validation.url)) {
          return {
            embeddable: true,
            reason: 'Tautan menggunakan mode pratinjau/embed resmi.',
            checkedUrl: validation.url.toString(),
          };
        }

        let response: Response | null = null;
        try {
          response = await fetch(validation.url.toString(), {
            method: 'HEAD',
            redirect: 'manual',
            signal: controller.signal,
            headers: { 'User-Agent': ua },
          });
        } catch (err: any) {
          if (err?.name === 'AbortError') throw err;
          response = null;
        }

        if (!response || [400, 403, 405, 501].includes(response.status)) {
          try {
            response = await fetch(validation.url.toString(), {
              method: 'GET',
              redirect: 'manual',
              signal: controller.signal,
              headers: { 'User-Agent': ua, Range: 'bytes=0-0' },
            });
            response.body?.cancel().catch(() => {});
          } catch (err: any) {
            if (err?.name === 'AbortError') throw err;
            return {
              embeddable: false,
              reason: 'Tidak dapat menghubungi situs tujuan untuk verifikasi embedding.',
              checkedUrl: validation.url.toString(),
            };
          }
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location) break;
          currentUrl = new URL(location, validation.url).toString();
          continue;
        }

        const verdict = inspectFrameHeaders(response.headers, requestOrigin);
        return {
          ...verdict,
          checkedUrl: validation.url.toString(),
          status: response.status,
        };
      }

      return {
        embeddable: false,
        reason: 'Terlalu banyak pengalihan (redirect) saat memeriksa situs.',
        checkedUrl: currentUrl,
      };
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        return {
          embeddable: false,
          reason: 'Waktu verifikasi situs habis (timeout).',
          checkedUrl: startUrl,
        };
      }
      return {
        embeddable: false,
        reason: 'Tidak dapat memverifikasi izin tampilan situs.',
        checkedUrl: startUrl,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  app.get('/api/playbooks/check-embed', async (req, res) => {
    const rawUrl = String(req.query?.url || '').trim();
    if (!rawUrl || !isValidHttpUrl(rawUrl)) {
      return res.status(400).json({ embeddable: false, reason: 'Parameter url tidak valid.' });
    }

    const requestOrigin = `${req.protocol}://${req.get('host') || ''}`;
    const cacheKey = `${rawUrl}|${requestOrigin}`;
    const cached = embedCheckCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return res.json(cached.result);
    }

    const result = await probeEmbedHeaders(rawUrl, requestOrigin);
    setEmbedCache(cacheKey, result);
    return res.json(result);
  });

  // User view: only active items, ordered by sort_order / created_at
  app.get('/api/playbooks', (_req, res) => {
    try {
      const items = getActivePlaybooks();
      return res.json(items);
    } catch (error) {
      console.error('Error fetching active playbooks from SQLite:', error);
      return res.status(500).json([]);
    }
  });

  // Admin view: all items (active and inactive)
  app.get('/api/admin/playbooks', (_req, res) => {
    try {
      const items = getAllPlaybooks();
      return res.json(items);
    } catch (error) {
      console.error('Error fetching all playbooks from SQLite:', error);
      return res.status(500).json([]);
    }
  });

  app.post('/api/admin/playbooks', (req, res) => {
    const title = String(req.body?.title || '').trim();
    const url = String(req.body?.url || '').trim();
    const logoUrl = String(req.body?.logo_url || '').trim();
    const rawActive = req.body?.is_active;
    const isActive = rawActive === undefined ? 1 : rawActive === false || rawActive === 0 || rawActive === '0' ? 0 : 1;
    const sortOrder = Number.isFinite(Number(req.body?.sort_order)) ? Number(req.body.sort_order) : 0;
    const openMode = normalizePlaybookOpenMode(req.body?.open_mode);

    if (!title) {
      return res.status(400).json({ success: false, message: 'Judul Link wajib diisi.' });
    }
    if (!isValidHttpUrl(url)) {
      return res.status(400).json({
        success: false,
        message: 'Alamat Link harus berupa URL valid yang diawali http:// atau https://.',
      });
    }
    if (!isValidLogoUrl(logoUrl)) {
      return res.status(400).json({
        success: false,
        message: 'Logo harus berupa URL gambar valid (http/https), path lokal, atau file gambar.',
      });
    }

    try {
      const id = req.body?.id ? String(req.body.id).trim() : crypto.randomUUID();
      const created = createPlaybook({
        id,
        title,
        url,
        logo_url: logoUrl,
        is_active: isActive,
        sort_order: sortOrder,
        open_mode: openMode,
      });
      triggerBackgroundSync();
      return res.status(201).json({ success: true, data: created, message: 'Playbook berhasil ditambahkan.' });
    } catch (error) {
      console.error('Error creating playbook in SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menambahkan Playbook.' });
    }
  });

  app.put('/api/admin/playbooks/:id', (req, res) => {
    const { id } = req.params;
    const existing = getPlaybookById(id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Item Playbook tidak ditemukan.' });
    }

    const patch: {
      title?: string;
      url?: string;
      logo_url?: string;
      is_active?: number;
      sort_order?: number;
      open_mode?: 'viewer' | 'external';
    } = {};

    if (req.body?.title !== undefined) {
      const title = String(req.body.title).trim();
      if (!title) {
        return res.status(400).json({ success: false, message: 'Judul Link tidak boleh kosong.' });
      }
      patch.title = title;
    }

    if (req.body?.url !== undefined) {
      const url = String(req.body.url).trim();
      if (!isValidHttpUrl(url)) {
        return res.status(400).json({
          success: false,
          message: 'Alamat Link harus berupa URL valid yang diawali http:// atau https://.',
        });
      }
      patch.url = url;
    }

    if (req.body?.logo_url !== undefined) {
      const logoUrl = String(req.body.logo_url).trim();
      if (!isValidLogoUrl(logoUrl)) {
        return res.status(400).json({
          success: false,
          message: 'Logo harus berupa URL gambar valid (http/https), path lokal, atau file gambar.',
        });
      }
      patch.logo_url = logoUrl;
    }

    if (req.body?.is_active !== undefined) {
      patch.is_active =
        req.body.is_active === false || req.body.is_active === 0 || req.body.is_active === '0' ? 0 : 1;
    }

    if (req.body?.sort_order !== undefined && Number.isFinite(Number(req.body.sort_order))) {
      patch.sort_order = Number(req.body.sort_order);
    }

    if (req.body?.open_mode !== undefined) {
      patch.open_mode = normalizePlaybookOpenMode(req.body.open_mode);
    }

    try {
      const updated = updatePlaybook(id, patch);
      triggerBackgroundSync();
      return res.json({ success: true, data: updated, message: 'Playbook berhasil diperbarui.' });
    } catch (error) {
      console.error('Error updating playbook in SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal memperbarui Playbook.' });
    }
  });

  app.patch('/api/admin/playbooks/:id/toggle', (req, res) => {
    const { id } = req.params;
    try {
      const updated = togglePlaybook(id);
      if (!updated) {
        return res.status(404).json({ success: false, message: 'Item Playbook tidak ditemukan.' });
      }
      triggerBackgroundSync();
      return res.json({
        success: true,
        data: updated,
        message: updated.is_active === 1 ? 'Playbook diaktifkan.' : 'Playbook dinonaktifkan.',
      });
    } catch (error) {
      console.error('Error toggling playbook in SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal mengubah status Playbook.' });
    }
  });

  app.delete('/api/admin/playbooks/:id', (req, res) => {
    const { id } = req.params;
    try {
      const deleted = deletePlaybook(id, true);
      if (!deleted) {
        return res.status(404).json({ success: false, message: 'Item Playbook tidak ditemukan.' });
      }
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Playbook berhasil dihapus.' });
    } catch (error) {
      console.error('Error deleting playbook from SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menghapus Playbook.' });
    }
  });

  // --- Activity Schedules (Senam & Apel) API ---
  app.get('/api/activity-schedules', (_req, res) => {
    try {
      const schedules = getAllRows('ActivitySchedules').map((row) => ({
        id: row.id,
        name: row.name || '',
        activityType: row.activityType || 'senam',
        locationName: row.locationName || 'Kantor Induk',
        coordinates: row.coordinates || '',
        radius: parseInt(row.radius || '200', 10) || 200,
        day: row.day || 'Jumat',
        time: row.time || '07:00',
        isActive: String(row.isActive).toLowerCase() === 'true',
      }));
      return res.json(schedules);
    } catch (error) {
      console.error('Error fetching activity schedules from SQLite:', error);
      return res.status(500).json([]);
    }
  });

  app.post('/api/activity-schedules', (req, res) => {
    const schedule = req.body || {};
    const newId = schedule.id ? String(schedule.id) : Date.now().toString();
    const inferredType =
      schedule.activityType === 'apel' || schedule.activityType === 'senam'
        ? schedule.activityType
        : String(schedule.name || '').toLowerCase().includes('apel')
          ? 'apel'
          : 'senam';

    const record = {
      id: newId,
      name: schedule.name || (inferredType === 'apel' ? 'Upacara Apel' : 'Senam Pagi'),
      activityType: inferredType,
      locationName: schedule.locationName || 'Kantor Induk',
      coordinates: schedule.coordinates || '',
      radius: parseInt(String(schedule.radius || 200), 10) || 200,
      day: schedule.day || 'Jumat',
      time: schedule.time || '07:00',
      isActive: schedule.isActive !== false,
    };

    try {
      upsertRow(
        'ActivitySchedules',
        {
          ...record,
          radius: record.radius.toString(),
          isActive: record.isActive.toString(),
        },
        0
      );
      triggerBackgroundSync();
      return res.json({
        success: true,
        id: newId,
        schedule: record,
        message: 'Jadwal kegiatan berhasil disimpan',
      });
    } catch (error) {
      console.error('Error saving activity schedule to SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menyimpan jadwal kegiatan' });
    }
  });

  app.put('/api/activity-schedules/:id', (req, res) => {
    const { id } = req.params;
    const updates = req.body || {};
    const inferredType =
      updates.activityType === 'apel' || updates.activityType === 'senam'
        ? updates.activityType
        : updates.name
          ? String(updates.name).toLowerCase().includes('apel')
            ? 'apel'
            : 'senam'
          : undefined;

    try {
      const existing = getRowByPk('ActivitySchedules', id);
      if (!existing) {
        return res.status(404).json({ success: false, message: 'Jadwal kegiatan tidak ditemukan' });
      }

      const fields: Record<string, unknown> = {};
      if (updates.name !== undefined) fields.name = updates.name;
      if (inferredType !== undefined) fields.activityType = inferredType;
      if (updates.locationName !== undefined) fields.locationName = updates.locationName;
      if (updates.coordinates !== undefined) fields.coordinates = updates.coordinates;
      if (updates.radius !== undefined) fields.radius = String(updates.radius || 200);
      if (updates.day !== undefined) fields.day = updates.day;
      if (updates.time !== undefined) fields.time = updates.time;
      if (updates.isActive !== undefined) fields.isActive = Boolean(updates.isActive).toString();

      updateRowFields('ActivitySchedules', id, fields, 0);
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Jadwal kegiatan berhasil diperbarui' });
    } catch (error) {
      console.error('Error updating activity schedule in SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal memperbarui jadwal kegiatan' });
    }
  });

  app.delete('/api/activity-schedules/:id', (req, res) => {
    const { id } = req.params;
    try {
      deleteRowByPk('ActivitySchedules', id, true);
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Jadwal kegiatan berhasil dihapus' });
    } catch (error) {
      console.error('Error deleting activity schedule from SQLite:', error);
      return res.status(500).json({ success: false, message: 'Gagal menghapus jadwal kegiatan' });
    }
  });

  // --- Activity Attendance API (Separate Tables & Sheets: AbsensiSenam & AbsensiApel) ---
  const getActivityTableName = (type: string): 'AbsensiApel' | 'AbsensiSenam' =>
    type === 'apel' ? 'AbsensiApel' : 'AbsensiSenam';

  const fetchActivityRowsByType = (type: 'senam' | 'apel') => {
    const tableName = getActivityTableName(type);
    return getAllRows(tableName).map((row) => mapActivityRow(row, type));
  };

  app.get('/api/activity-attendance', (req, res) => {
    const { type = 'all', startDate, endDate, nip } = req.query;
    try {
      let records: any[] = [];
      if (type === 'senam') {
        records = fetchActivityRowsByType('senam');
      } else if (type === 'apel') {
        records = fetchActivityRowsByType('apel');
      } else {
        records = [...fetchActivityRowsByType('senam'), ...fetchActivityRowsByType('apel')];
      }

      if (startDate && endDate) {
        records = records.filter((r) => r.date >= String(startDate) && r.date <= String(endDate));
      }
      if (nip) {
        records = records.filter((r) => String(r.nip) === String(nip));
      }

      records.sort((a, b) => {
        const keyA = `${a.date || ''} ${a.time || ''}`;
        const keyB = `${b.date || ''} ${b.time || ''}`;
        return keyB.localeCompare(keyA);
      });

      return res.json(records);
    } catch (error) {
      console.error('Error fetching activity attendance:', error);
      return res.status(500).json({ success: false, message: 'Gagal mengambil data absensi kegiatan' });
    }
  });

  app.get('/api/activity-attendance/:type/:id/photo', (req, res) => {
    const { type, id } = req.params;
    const normalizedType: 'senam' | 'apel' = type === 'apel' ? 'apel' : 'senam';

    try {
      const targetRow = getRowByPk(getActivityTableName(normalizedType), id);
      if (!targetRow) return res.status(404).send('Not found');

      const photoUrl = targetRow.photoUrl || '';
      if (!photoUrl || !photoUrl.startsWith('data:')) {
        return res.status(404).send('No photo for this record');
      }

      const matches = photoUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (!matches || matches.length !== 3) {
        return res.status(400).send('Invalid photo data');
      }

      const mimeType = matches[1];
      const buffer = Buffer.from(matches[2], 'base64');
      res.set('Content-Type', mimeType);
      return res.send(buffer);
    } catch (e) {
      console.error('Error serving activity attendance photo:', e);
      return res.status(500).send('Internal error');
    }
  });

  app.post('/api/activity-attendance', (req, res) => {
    const data = req.body || {};
    const normalizedType: 'senam' | 'apel' =
      data.activityType === 'apel' || String(data.activityName || '').toLowerCase().includes('apel')
        ? 'apel'
        : 'senam';

    // Enforce Server Time (Asia/Jakarta)
    const now = new Date();
    const timeFormatter = new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const serverTimeStr = timeFormatter.format(now).replace('.', ':');
    const dateFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Jakarta',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = dateFormatter.formatToParts(now);
    const serverDateStr = `${parts.find((p) => p.type === 'year')?.value}-${parts.find((p) => p.type === 'month')?.value}-${parts.find((p) => p.type === 'day')?.value}`;

    const newId = Date.now().toString();
    const rowPayload = {
      id: newId,
      nip: data.nip || 'N/A',
      name: data.name || 'N/A',
      activityId: data.activityId || '',
      activityName: data.activityName || (normalizedType === 'apel' ? 'Upacara Apel' : 'Senam Pagi'),
      date: serverDateStr,
      time: serverTimeStr,
      location: data.location || '',
      coordinates: data.coordinates || '',
      distance: data.distance !== undefined ? String(Math.round(Number(data.distance))) : '0',
      status: data.status || 'Hadir',
      photoUrl: data.photoUrl || '',
    };

    try {
      const existing = fetchActivityRowsByType(normalizedType);
      const alreadyChecked = existing.some(
        (r: any) =>
          String(r.nip) === String(rowPayload.nip) &&
          r.date === rowPayload.date &&
          ((rowPayload.activityId && String(r.activityId) === String(rowPayload.activityId)) ||
            r.activityName === rowPayload.activityName)
      );

      if (alreadyChecked) {
        return res.status(400).json({
          success: false,
          message: `Anda sudah melakukan absensi ${rowPayload.activityName} hari ini.`,
        });
      }

      upsertRow(getActivityTableName(normalizedType), rowPayload, 0);
      res.json({
        success: true,
        id: newId,
        message: `Absensi ${rowPayload.activityName} berhasil dicatat`,
      });
      triggerBackgroundSync();
    } catch (error) {
      console.error('Error saving activity attendance:', error);
      return res.status(500).json({ success: false, message: 'Gagal menyimpan absensi kegiatan' });
    }
  });

  app.delete('/api/activity-attendance/:type/:id', (req, res) => {
    const { type, id } = req.params;
    const normalizedType: 'senam' | 'apel' = type === 'apel' ? 'apel' : 'senam';
    try {
      deleteRowByPk(getActivityTableName(normalizedType), id, true);
      triggerBackgroundSync();
      return res.json({ success: true, message: 'Data absensi kegiatan berhasil dihapus' });
    } catch (error) {
      console.error('Error deleting activity attendance:', error);
      return res.status(500).json({ success: false, message: 'Gagal menghapus data absensi kegiatan' });
    }
  });

  const escapeHtml = (str: string) =>
    String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const getCurrentGeneralSettings = async (): Promise<{ appName: string; appLogo: string }> => {
    const fallbackName =
      String(DEFAULT_SETTINGS.generalSettings?.appName || DEFAULT_SETTINGS.appName || 'Absensi Digital').trim() ||
      'Absensi Digital';
    try {
      const settingsPayload = loadAllSettingsFromSqlite();
      const configuredName = String(
        settingsPayload?.generalSettings?.appName || settingsPayload?.appName || ''
      ).trim();
      const configuredLogo = String(
        settingsPayload?.generalSettings?.appLogo || ''
      ).trim();
      return {
        appName: configuredName || fallbackName,
        appLogo: configuredLogo,
      };
    } catch (error) {
      console.error('Error reading generalSettings from SQLite:', error);
    }
    return { appName: fallbackName, appLogo: '' };
  };

  const getAppLogoVersion = (appLogo: string): string => {
    if (!appLogo) return 'default';
    return crypto.createHash('sha256').update(appLogo).digest('hex').slice(0, 12);
  };

  const parseDataUrl = (value: string): { mimeType: string; buffer: Buffer } | null => {
    const match = value.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
    if (!match) return null;
    try {
      return {
        mimeType: match[1].toLowerCase(),
        buffer: Buffer.from(match[2].replace(/\s+/g, ''), 'base64')
      };
    } catch {
      return null;
    }
  };

  const isHttpUrl = (value: string): boolean => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  };

  const detectEdgeBackgroundColor = (
    width: number,
    height: number,
    data: Uint8Array | Buffer
  ): [number, number, number] => {
    const sampleCoords: [number, number][] = [
      [0, 0],
      [Math.max(0, width - 1), 0],
      [0, Math.max(0, height - 1)],
      [Math.max(0, width - 1), Math.max(0, height - 1)]
    ];
    const samples: [number, number, number][] = [];
    for (const [x, y] of sampleCoords) {
      const idx = (y * width + x) * 4;
      const a = data[idx + 3];
      if (a < 230) {
        return [255, 255, 255];
      }
      samples.push([data[idx], data[idx + 1], data[idx + 2]]);
    }
    const avgR = Math.round(samples.reduce((s, p) => s + p[0], 0) / samples.length);
    const avgG = Math.round(samples.reduce((s, p) => s + p[1], 0) / samples.length);
    const avgB = Math.round(samples.reduce((s, p) => s + p[2], 0) / samples.length);
    const isUniform = samples.every(
      ([r, g, b]) =>
        Math.abs(r - avgR) <= 28 &&
        Math.abs(g - avgG) <= 28 &&
        Math.abs(b - avgB) <= 28
    );
    return isUniform ? [avgR, avgG, avgB] : [255, 255, 255];
  };

  const renderSquarePng = (
    src: { width: number; height: number; data: Uint8Array | Buffer },
    size: number,
    maskable: boolean
  ): Buffer => {
    const [bgR, bgG, bgB] = detectEdgeBackgroundColor(src.width, src.height, src.data);
    const dst = new PNG({ width: size, height: size });
    for (let i = 0; i < size * size * 4; i += 4) {
      dst.data[i] = bgR;
      dst.data[i + 1] = bgG;
      dst.data[i + 2] = bgB;
      dst.data[i + 3] = 255;
    }

    const innerSize = maskable ? Math.round(size * 0.8) : size;
    const scale = Math.min(innerSize / src.width, innerSize / src.height);
    const drawW = Math.max(1, Math.round(src.width * scale));
    const drawH = Math.max(1, Math.round(src.height * scale));
    const offsetX = Math.floor((size - drawW) / 2);
    const offsetY = Math.floor((size - drawH) / 2);

    const sampleChannel = (sx: number, sy: number) => {
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = Math.min(src.width - 1, x0 + 1);
      const y1 = Math.min(src.height - 1, y0 + 1);
      const fx = sx - x0;
      const fy = sy - y0;

      const i00 = (y0 * src.width + x0) * 4;
      const i10 = (y0 * src.width + x1) * 4;
      const i01 = (y1 * src.width + x0) * 4;
      const i11 = (y1 * src.width + x1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const r = src.data[i00] * w00 + src.data[i10] * w10 + src.data[i01] * w01 + src.data[i11] * w11;
      const g = src.data[i00 + 1] * w00 + src.data[i10 + 1] * w10 + src.data[i01 + 1] * w01 + src.data[i11 + 1] * w11;
      const b = src.data[i00 + 2] * w00 + src.data[i10 + 2] * w10 + src.data[i01 + 2] * w01 + src.data[i11 + 2] * w11;
      const a = (src.data[i00 + 3] * w00 + src.data[i10 + 3] * w10 + src.data[i01 + 3] * w01 + src.data[i11 + 3] * w11) / 255;

      return [r, g, b, a];
    };

    for (let dy = 0; dy < drawH; dy++) {
      const sy = Math.max(0, Math.min(src.height - 1, ((dy + 0.5) / drawH) * src.height - 0.5));
      const py = offsetY + dy;
      if (py < 0 || py >= size) continue;
      for (let dx = 0; dx < drawW; dx++) {
        const sx = Math.max(0, Math.min(src.width - 1, ((dx + 0.5) / drawW) * src.width - 0.5));
        const px = offsetX + dx;
        if (px < 0 || px >= size) continue;
        const [r, g, b, a] = sampleChannel(sx, sy);
        const dstIdx = (py * size + px) * 4;
        dst.data[dstIdx] = Math.round(r * a + bgR * (1 - a));
        dst.data[dstIdx + 1] = Math.round(g * a + bgG * (1 - a));
        dst.data[dstIdx + 2] = Math.round(b * a + bgB * (1 - a));
        dst.data[dstIdx + 3] = 255;
      }
    }

    return PNG.sync.write(dst);
  };

  const renderedIconCache = new Map<string, Buffer>();
  const ALLOWED_ICON_SIZES = new Set([64, 180, 192, 512]);
  const CONVERTIBLE_MIME_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png']);

  const sendDefaultLogoFile = (res: express.Response) => {
    const candidates = [
      path.join(process.cwd(), 'public', 'logo.png'),
      path.join(process.cwd(), 'dist', 'logo.png')
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        return res.sendFile(candidate);
      }
    }
    return res.status(404).end();
  };

  app.get('/app-icon', async (req, res) => {
    const rawSize = Number(req.query.size);
    const size = ALLOWED_ICON_SIZES.has(rawSize) ? rawSize : 192;
    const maskable = req.query.maskable === '1' || req.query.maskable === 'true';

    try {
      const { appLogo } = await getCurrentGeneralSettings();
      if (!appLogo) {
        return sendDefaultLogoFile(res);
      }

      if (isHttpUrl(appLogo)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        return res.redirect(302, appLogo);
      }

      const parsed = parseDataUrl(appLogo);
      if (!parsed) {
        return sendDefaultLogoFile(res);
      }

      const version = getAppLogoVersion(appLogo);
      const etag = `"${version}-${size}-${maskable ? 1 : 0}"`;
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }

      if (!CONVERTIBLE_MIME_TYPES.has(parsed.mimeType)) {
        res.setHeader('Content-Type', parsed.mimeType);
        return res.send(parsed.buffer);
      }

      const cacheKey = `${version}:${size}:${maskable ? 1 : 0}`;
      let pngBuffer = renderedIconCache.get(cacheKey);
      if (!pngBuffer) {
        const decoded =
          parsed.mimeType === 'image/png'
            ? PNG.sync.read(parsed.buffer)
            : jpeg.decode(parsed.buffer, { useTArray: true, formatAsRGBA: true });
        pngBuffer = renderSquarePng(decoded, size, maskable);
        if (renderedIconCache.size >= 24) {
          renderedIconCache.clear();
        }
        renderedIconCache.set(cacheKey, pngBuffer);
      }

      res.setHeader('Content-Type', 'image/png');
      return res.send(pngBuffer);
    } catch (error) {
      console.error('Error serving dynamic app icon:', error);
      return sendDefaultLogoFile(res);
    }
  });

  const getManifestIcons = (appLogo: string) => {
    if (!appLogo) {
      return [
        { src: '/logo.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/logo.png', sizes: '512x512', type: 'image/png', purpose: 'any' }
      ];
    }
    if (isHttpUrl(appLogo)) {
      return [
        { src: appLogo, sizes: 'any', purpose: 'any' }
      ];
    }
    const parsed = parseDataUrl(appLogo);
    if (!parsed) {
      return [
        { src: '/logo.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/logo.png', sizes: '512x512', type: 'image/png', purpose: 'any' }
      ];
    }
    const version = getAppLogoVersion(appLogo);
    if (!CONVERTIBLE_MIME_TYPES.has(parsed.mimeType)) {
      return [
        { src: `/app-icon?v=${version}`, sizes: 'any', type: parsed.mimeType, purpose: 'any' }
      ];
    }
    return [
      {
        src: `/app-icon?size=192&v=${version}`,
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any'
      },
      {
        src: `/app-icon?size=512&v=${version}`,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any'
      },
      {
        src: `/app-icon?size=512&maskable=1&v=${version}`,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable'
      }
    ];
  };

  const serveDynamicManifest = async (_req: express.Request, res: express.Response) => {
    const { appName, appLogo } = await getCurrentGeneralSettings();
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.json({
      id: '/',
      name: appName,
      short_name: appName,
      theme_color: '#14b8a6',
      background_color: '#ffffff',
      display: 'standalone',
      start_url: '/',
      scope: '/',
      icons: getManifestIcons(appLogo)
    });
  };

  app.get('/manifest.webmanifest', serveDynamicManifest);
  app.get('/manifest.json', serveDynamicManifest);

  app.get('/healthz', (req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    const indexPath = path.join(distPath, 'index.html');
    app.use(express.static(distPath, { index: false }));
    app.get('*', async (_req, res) => {
      try {
        const { appName, appLogo } = await getCurrentGeneralSettings();
        const safeName = escapeHtml(appName);
        const logoVersion = getAppLogoVersion(appLogo);
        const faviconHref = appLogo
          ? (isHttpUrl(appLogo) ? escapeHtml(appLogo) : `/app-icon?size=192&v=${logoVersion}`)
          : '/logo.png';
        const appleTouchHref = appLogo
          ? (isHttpUrl(appLogo) ? escapeHtml(appLogo) : `/app-icon?size=180&v=${logoVersion}`)
          : '/logo.png';

        let html = fs.readFileSync(indexPath, 'utf-8');
        html = html.replace(
          /<meta\s+name=["']apple-mobile-web-app-title["']\s+content=["'][^"']*["']\s*\/?>/i,
          () => `<meta name="apple-mobile-web-app-title" content="${safeName}" />`
        );
        html = html.replace(
          /<link\s+rel=["']icon["'][^>]*\/?>/i,
          () => `<link rel="icon" type="image/png" href="${faviconHref}" />`
        );
        html = html.replace(
          /<link\s+rel=["']apple-touch-icon["'][^>]*\/?>/i,
          () => `<link rel="apple-touch-icon" sizes="180x180" href="${appleTouchHref}" />`
        );
        html = html.replace(
          /<link\s+rel=["']manifest["'][^>]*\/?>/i,
          () => `<link rel="manifest" href="/manifest.webmanifest" />`
        );
        html = html.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${safeName}</title>`);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.send(html);
      } catch {
        res.sendFile(indexPath);
      }
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });

  const handleShutdown = () => {
    server.close(() => {
      closeDatabase();
      process.exit(0);
    });
  };
  process.on('SIGTERM', handleShutdown);
  process.on('SIGINT', handleShutdown);
}

startServer();
