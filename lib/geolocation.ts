export const HIGH_ACCURACY_GPS_OPTIONS: PositionOptions = {
  enableHighAccuracy: true,
  timeout: 15000,
  maximumAge: 0,
};

export const NETWORK_FALLBACK_GPS_OPTIONS: PositionOptions = {
  enableHighAccuracy: false,
  timeout: 10000,
  maximumAge: 0,
};

/** Reject cached/stale OS fixes older than 30 seconds even if maximumAge: 0 is ignored */
export const DEFAULT_MAX_POSITION_AGE_MS = 30_000;

/** Maximum horizontal accuracy (meters) allowed before requiring a re-scan */
export const MAX_ACCEPTABLE_ACCURACY_METERS = 150;

/** Accuracy considered an accurate lock (meters) */
export const TARGET_GPS_ACCURACY_METERS = 35;

/** Distance threshold (meters) flagged as a severe jump (> 5 km) for audit */
export const EXTREME_JUMP_DISTANCE_METERS = 5_000;

/** Client-side coordinate-keyed reverse geocode cache TTL (30 minutes) */
export const CLIENT_GEOCODE_CACHE_TTL_MS = 30 * 60 * 1000;
const CLIENT_GEOCODE_CACHE_MAX = 200;

export type LocationProvider = 'gps-fused' | 'network-fallback';

export type LocationMatchStatus =
  | 'within_radius'
  | 'out_of_range'
  | 'low_accuracy'
  | 'stale'
  | 'no_office_config';

export type VerificationStatus = 'verified' | 'needs_reverification';

export interface NominatimAddress {
  hamlet?: string;
  neighbourhood?: string;
  quarter?: string;
  isolated_dwelling?: string;
  village?: string;
  suburb?: string;
  town?: string;
  city_district?: string;
  municipality?: string;
  county?: string;
  city?: string;
  regency?: string;
  district?: string;
  state?: string;
  postcode?: string;
  country?: string;
}

export interface NominatimResponse {
  address?: NominatimAddress;
  display_name?: string;
}

export interface ReverseGeocodeResult {
  address: string;
  source: 'google' | 'backend-nominatim' | 'nominatim' | 'coordinates';
  provider: string;
  coordinates: string;
  cached?: boolean;
}

export interface FreshLocationResult {
  position: GeolocationPosition;
  provider: LocationProvider;
  ageMs: number;
  staleFallback: boolean;
}

export interface OfficeLocationRef {
  id?: string;
  name?: string;
  desa?: string;
  kecamatan?: string;
  kabupaten?: string;
  coordinates?: string;
  radius?: number;
}

export interface LocationAuditRecord {
  rawLat: number;
  rawLng: number;
  accuracy: number;
  timestamp: number;
  ageMs: number;
  provider: LocationProvider | 'unknown';
  geocodeSource: string;
  detectedAddress: string;
  matchedOffice: string | null;
  distanceMeters: number | null;
  allowedRadiusMeters: number | null;
  verificationStatus: VerificationStatus;
  mismatchReason: string | null;
}

export interface AttendanceLocationEvaluation {
  withinRange: boolean;
  status: LocationMatchStatus;
  distanceMeters: number | null;
  allowedRadiusMeters: number | null;
  matchedOfficeName: string | null;
  accuracyStatus: 'accurate' | 'fair' | 'poor' | 'invalid';
  verificationStatus: VerificationStatus;
  mismatchReason: string | null;
  message: string | null;
  auditLog: LocationAuditRecord;
}

interface GeocodeCacheEntry {
  result: ReverseGeocodeResult;
  expiresAt: number;
}

const clientGeocodeCache = new Map<string, GeocodeCacheEntry>();

export function clearClientGeocodeCache(): void {
  clientGeocodeCache.clear();
}

export function getGeocodeCacheKey(lat: number, lng: number): string {
  // 4 decimals ~= 11 meter grid resolution
  return `${lat.toFixed(4)},${lng.toFixed(4)}`;
}

function normalizeForCompare(value: string): string {
  return value
    .toLowerCase()
    .replace(/^(dusun|dsn\.?|kampung|kp\.?|desa|kelurahan|kel\.?|kecamatan|kec\.?|kabupaten|kab\.?|kota)\s+/i, '')
    .replace(/\bdibee\b/g, 'dibe')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeDisplayText(value: string): string {
  return value.replace(/\bDibe\b/g, 'Dibee').replace(/\s+/g, ' ').trim();
}

function hasPrefix(value: string, prefixes: string[]): boolean {
  const lower = value.toLowerCase();
  return prefixes.some((p) => lower.startsWith(p));
}

const GENERIC_ADMIN_WORDS = new Set([
  'desa',
  'dusun',
  'dsn',
  'kampung',
  'kp',
  'kelurahan',
  'kel',
  'kecamatan',
  'kec',
  'kabupaten',
  'kab',
  'provinsi',
  'jawa',
  'timur',
  'barat',
  'tengah',
  'selatan',
  'utara',
  'kota',
  'jalan',
  'jl',
  'raya',
  'indonesia',
  'puskesmas',
  'pustu',
  'polindes',
  'ponkesdes',
  'kantor',
]);

/**
 * Extracts significant locality tokens (e.g., village names) while ignoring
 * generic administrative words like "desa", "kecamatan", "jawa timur", etc.
 */
function extractLocalityTokens(value: string): string[] {
  return normalizeForCompare(value)
    .split(/\s+/)
    .filter((token) => token.length > 2 && !GENERIC_ADMIN_WORDS.has(token));
}

/**
 * Checks whether an office name matches a location label or reverse-geocoded address.
 * Note: Used ONLY for matching office records & secondary verification/display —
 * NEVER as a substitute for Haversine coordinate distance validation.
 */
export function isVillageNameMatch(officeName: string, locationText: string): boolean {
  const cleanOffice = String(officeName || '').trim();
  const cleanLoc = String(locationText || '').trim();
  if (!cleanOffice || !cleanLoc) return false;

  const normOffice = normalizeForCompare(cleanOffice);
  const normLoc = normalizeForCompare(cleanLoc);
  if (!normOffice || !normLoc) return false;

  if (normOffice === normLoc) return true;

  const officeTokens = extractLocalityTokens(cleanOffice);
  const locTokens = new Set(extractLocalityTokens(cleanLoc));
  if (officeTokens.length === 0) return false;

  return officeTokens.some((tok) => locTokens.has(tok));
}

function isRawCoordinateString(text: string): boolean {
  return /^\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*$/.test(text || '');
}

/**
 * Calculates geodesic distance between two WGS-84 coordinates in meters
 * using the Haversine formula (single source of truth for geofence checks).
 */
export function calculateHaversineDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6_371_000; // Earth mean radius in meters
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return R * c;
}

export function parseCoordinates(coordString?: string | null): { lat: number; lng: number } | null {
  if (!coordString || typeof coordString !== 'string') return null;
  const parts = coordString.split(',').map((s) => Number(s.trim()));
  if (parts.length !== 2) return null;
  const [lat, lng] = parts;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

export function isPositionFresh(
  timestamp: number | undefined | null,
  nowMs: number = Date.now(),
  maxAgeMs: number = DEFAULT_MAX_POSITION_AGE_MS
): boolean {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) {
    return false;
  }
  const ageMs = nowMs - timestamp;
  // Allow tiny positive clock skew (-5s) between device monotonic/GPS clock and Date.now()
  return ageMs >= -5_000 && ageMs <= maxAgeMs;
}

export function validateHorizontalAccuracy(
  accuracy: number | undefined | null,
  maxAcceptableMeters: number = MAX_ACCEPTABLE_ACCURACY_METERS
): { valid: boolean; level: 'accurate' | 'fair' | 'poor' | 'invalid'; message?: string } {
  if (typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy <= 0) {
    return {
      valid: false,
      level: 'invalid',
      message: 'Nilai akurasi GPS tidak valid. Silakan tekan Refresh untuk memindai ulang lokasi.',
    };
  }
  if (accuracy <= TARGET_GPS_ACCURACY_METERS) {
    return { valid: true, level: 'accurate' };
  }
  if (accuracy <= 100) {
    return { valid: true, level: 'fair' };
  }
  if (accuracy <= maxAcceptableMeters) {
    return { valid: true, level: 'poor' };
  }
  return {
    valid: false,
    level: 'poor',
    message: `Akurasi GPS terlalu rendah (±${Math.round(accuracy)}m, batas wajar ±${maxAcceptableMeters}m). Pindah ke area terbuka lalu tekan Refresh.`,
  };
}

/**
 * Formats an OpenStreetMap Nominatim reverse-geocode response into a clean,
 * deduplicated Indonesian administrative address (Dusun, Desa, Kecamatan, Kabupaten/Kota).
 * Falls back to raw coordinates if no usable address component is returned.
 */
export function formatIndonesianNominatimAddress(
  data: NominatimResponse | null | undefined,
  lat: number,
  lng: number
): string {
  const coordFallback = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  const addr = data?.address;

  if (!addr) {
    return data?.display_name ? normalizeDisplayText(data.display_name) : coordFallback;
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
    (addr.county && normalizeForCompare(addr.county) !== normalizeForCompare(kecamatanRaw)
      ? addr.county
      : '');

  const seen = new Set<string>();
  const parts: string[] = [];

  const pushUnique = (raw: string, formatFn?: (clean: string) => string) => {
    const clean = normalizeDisplayText(raw);
    if (!clean) return;
    const key = normalizeForCompare(clean);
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

  return data?.display_name ? normalizeDisplayText(data.display_name) : coordFallback;
}

/**
 * Evaluates attendance eligibility strictly using office coordinates (latitude, longitude)
 * and Haversine distance as the single source of truth.
 * Reverse-geocoded village/address names are used ONLY for display & secondary mismatch checks.
 */
export function evaluateAttendanceLocation(params: {
  lat: number;
  lng: number;
  accuracy: number;
  timestamp: number;
  provider?: LocationProvider | 'unknown';
  detectedAddress?: string;
  geocodeSource?: string;
  assignedOffices: string[];
  locations: OfficeLocationRef[];
  mainLocation?: string;
  mainRadiusMeters?: number;
  maxAcceptableAccuracyMeters?: number;
  maxPositionAgeMs?: number;
  nowMs?: number;
}): AttendanceLocationEvaluation {
  const {
    lat,
    lng,
    accuracy,
    timestamp,
    provider = 'unknown',
    detectedAddress = '',
    geocodeSource = 'unknown',
    assignedOffices,
    locations,
    mainLocation,
    mainRadiusMeters = 100,
    maxAcceptableAccuracyMeters = MAX_ACCEPTABLE_ACCURACY_METERS,
    maxPositionAgeMs = DEFAULT_MAX_POSITION_AGE_MS,
    nowMs = Date.now(),
  } = params;

  const ageMs = typeof timestamp === 'number' && Number.isFinite(timestamp) ? Math.max(0, nowMs - timestamp) : Infinity;
  const accuracyCheck = validateHorizontalAccuracy(accuracy, maxAcceptableAccuracyMeters);

  const buildAudit = (
    overrides: Partial<LocationAuditRecord>
  ): LocationAuditRecord => ({
    rawLat: lat,
    rawLng: lng,
    accuracy,
    timestamp,
    ageMs,
    provider,
    geocodeSource,
    detectedAddress,
    matchedOffice: null,
    distanceMeters: null,
    allowedRadiusMeters: null,
    verificationStatus: 'verified',
    mismatchReason: null,
    ...overrides,
  });

  // 1. Validate coordinate numbers
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    const msg = 'Koordinat lokasi tidak valid. Silakan tekan Refresh.';
    return {
      withinRange: false,
      status: 'low_accuracy',
      distanceMeters: null,
      allowedRadiusMeters: null,
      matchedOfficeName: null,
      accuracyStatus: 'invalid',
      verificationStatus: 'needs_reverification',
      mismatchReason: 'Koordinat mentah berada di luar rentang valid.',
      message: msg,
      auditLog: buildAudit({
        verificationStatus: 'needs_reverification',
        mismatchReason: 'Koordinat mentah berada di luar rentang valid.',
      }),
    };
  }

  // 2. Reject stale/cached readings before distance evaluation
  if (!isPositionFresh(timestamp, nowMs, maxPositionAgeMs)) {
    const staleSec = Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : null;
    const reason =
      staleSec !== null
        ? `Data lokasi berasal dari cache lama (${staleSec} detik lalu).`
        : 'Timestamp lokasi tidak tersedia atau tidak valid.';
    const msg = `${reason} Silakan tekan Refresh untuk mendapatkan titik GPS terbaru.`;
    return {
      withinRange: false,
      status: 'stale',
      distanceMeters: null,
      allowedRadiusMeters: null,
      matchedOfficeName: null,
      accuracyStatus: accuracyCheck.level,
      verificationStatus: 'needs_reverification',
      mismatchReason: reason,
      message: msg,
      auditLog: buildAudit({
        verificationStatus: 'needs_reverification',
        mismatchReason: reason,
      }),
    };
  }

  // 3. Reject unacceptable horizontal accuracy before calculating geofence
  if (!accuracyCheck.valid) {
    const reason = accuracyCheck.message || 'Akurasi GPS di luar batas wajar.';
    return {
      withinRange: false,
      status: 'low_accuracy',
      distanceMeters: null,
      allowedRadiusMeters: null,
      matchedOfficeName: null,
      accuracyStatus: accuracyCheck.level,
      verificationStatus: 'needs_reverification',
      mismatchReason: reason,
      message: reason,
      auditLog: buildAudit({
        verificationStatus: 'needs_reverification',
        mismatchReason: reason,
      }),
    };
  }

  // 4. Coordinates as SINGLE SOURCE OF TRUTH: evaluate Haversine distance against
  //    every assigned office record that has valid coordinates (plus optional mainLocation).
  const normalizedAssigned = assignedOffices.map((o) => String(o || '').trim()).filter(Boolean);

  interface CandidateMatch {
    name: string;
    desaLabel: string;
    distance: number;
    radius: number;
    within: boolean;
  }

  const candidates: CandidateMatch[] = [];

  for (const loc of locations) {
    const parsed = parseCoordinates(loc.coordinates);
    if (!parsed) continue;
    const locLabel = String(loc.desa || loc.name || '').trim();
    const isAssigned = normalizedAssigned.some((off) => isVillageNameMatch(off, locLabel));
    if (!isAssigned) continue;

    const distance = calculateHaversineDistanceMeters(lat, lng, parsed.lat, parsed.lng);
    const radius = Number(loc.radius) > 0 ? Number(loc.radius) : 100;
    candidates.push({
      name: locLabel || 'Kantor Terdaftar',
      desaLabel: String(loc.desa || loc.name || '').trim(),
      distance,
      radius,
      within: distance <= radius,
    });
  }

  // Optional main office (Kantor Induk) fallback coordinate check
  const parsedMain = parseCoordinates(mainLocation);
  if (parsedMain) {
    const distance = calculateHaversineDistanceMeters(lat, lng, parsedMain.lat, parsedMain.lng);
    const radius = Number(mainRadiusMeters) > 0 ? Number(mainRadiusMeters) : 100;
    candidates.push({
      name: 'Kantor Induk',
      desaLabel: normalizedAssigned[0] || '',
      distance,
      radius,
      within: distance <= radius,
    });
  }

  if (candidates.length === 0) {
    return {
      withinRange: false,
      status: 'no_office_config',
      distanceMeters: null,
      allowedRadiusMeters: null,
      matchedOfficeName: null,
      accuracyStatus: accuracyCheck.level,
      verificationStatus: 'needs_reverification',
      mismatchReason: 'Koordinat kantor belum dikonfigurasi.',
      message: 'Lokasi kerja tidak ditemukan di sistem atau pengaturan koordinat tidak valid.',
      auditLog: buildAudit({
        verificationStatus: 'needs_reverification',
        mismatchReason: 'Koordinat kantor belum dikonfigurasi.',
      }),
    };
  }

  // Prefer the closest candidate that is inside its radius; otherwise overall closest candidate.
  const sortedWithin = candidates.filter((c) => c.within).sort((a, b) => a.distance - b.distance);
  const sortedAll = [...candidates].sort((a, b) => a.distance - b.distance);
  const best = sortedWithin[0] || sortedAll[0];

  // 5. Secondary verification layer: compare reverse-geocoded village/address name against matched office.
  //    NEVER overrides coordinate-based distance verdict.
  let verificationStatus: VerificationStatus = 'verified';
  let mismatchReason: string | null = null;
  const hasReadableAddress = Boolean(detectedAddress && !isRawCoordinateString(detectedAddress));

  if (hasReadableAddress && best.desaLabel) {
    // Only compare specific village name (avoid false positives from regency-wide names like "Lamongan")
    const villageMatches = isVillageNameMatch(best.desaLabel, detectedAddress);

    if (best.within && !villageMatches && best.name !== 'Kantor Induk') {
      verificationStatus = 'needs_reverification';
      mismatchReason = `Koordinat dalam radius kantor (${best.name}, ${Math.round(best.distance)}m), namun nama wilayah terdeteksi berbeda (${detectedAddress}). Perlu verifikasi ulang.`;
    } else if (!best.within && villageMatches) {
      verificationStatus = 'needs_reverification';
      mismatchReason = `Alamat terdeteksi memuat "${best.desaLabel}", tetapi koordinat berada ${Math.round(best.distance)}m dari titik kantor (batas ${best.radius}m). Perlu verifikasi ulang.`;
    } else if (!best.within && best.distance >= EXTREME_JUMP_DISTANCE_METERS) {
      mismatchReason = `Lonjakan jarak terdeteksi (${Math.round(best.distance)}m dari ${best.name}) meskipun akurasi ±${Math.round(accuracy)}m.`;
      verificationStatus = 'needs_reverification';
    }
  } else if (!best.within && best.distance >= EXTREME_JUMP_DISTANCE_METERS) {
    mismatchReason = `Lonjakan jarak terdeteksi (${Math.round(best.distance)}m dari ${best.name}) meskipun akurasi ±${Math.round(accuracy)}m.`;
    verificationStatus = 'needs_reverification';
  }

  let message: string | null = null;
  if (!best.within) {
    message = `Berada di luar jangkauan radius (Jarak: ${Math.round(best.distance)}m, Radius diizinkan: ${best.radius}m). Akurasi GPS Anda: ±${Math.round(accuracy)}m.`;
    if (best.distance >= EXTREME_JUMP_DISTANCE_METERS) {
      message += ' Titik GPS melenceng jauh (>5 km), silakan pindah ke area terbuka dan tekan Refresh.';
    }
  }

  return {
    withinRange: best.within,
    status: best.within ? 'within_radius' : 'out_of_range',
    distanceMeters: best.distance,
    allowedRadiusMeters: best.radius,
    matchedOfficeName: best.name,
    accuracyStatus: accuracyCheck.level,
    verificationStatus,
    mismatchReason,
    message,
    auditLog: buildAudit({
      matchedOffice: best.name,
      distanceMeters: best.distance,
      allowedRadiusMeters: best.radius,
      verificationStatus,
      mismatchReason,
    }),
  };
}

export interface HighAccuracyOptions {
  /** Accuracy considered immediately locked (meters). Default: 35m */
  targetAccuracy?: number;
  /** Maximum acceptable accuracy before waiting longer (meters). Default: 100m */
  acceptableAccuracy?: number;
  /** Reject stale/cached readings older than this (ms). Default: 30000ms */
  maxAgeMs?: number;
  /** Extra wait window after first acceptable reading (<=100m) to capture a tighter lock (ms). Default: 2500ms */
  settleWindowMs?: number;
  /** Total wait time while trying to improve poor GPS accuracy (>100m) (ms). Default: 12000ms */
  maxWaitMs?: number;
  /** Enable safe fallback to network positioning if GPS/Fused yields no fresh fix. Default: true */
  allowNetworkFallback?: boolean;
  /** Timeout for network fallback attempt (ms). Default: 8000ms */
  networkTimeoutMs?: number;
  /** Callback invoked each time a better (lower accuracy) fresh reading is captured */
  onProgress?: (position: GeolocationPosition, provider: LocationProvider) => void;
}

/**
 * Forces a fresh (non-cached) location fix via GPS/Fused watchPosition, rejecting
 * stale OS-cached timestamps and falling back safely to Network positioning if needed.
 */
export function getFreshLocation(
  options: HighAccuracyOptions = {}
): Promise<FreshLocationResult> {
  const {
    targetAccuracy = TARGET_GPS_ACCURACY_METERS,
    acceptableAccuracy = 100,
    maxAgeMs = DEFAULT_MAX_POSITION_AGE_MS,
    settleWindowMs = 2500,
    maxWaitMs = 12000,
    allowNetworkFallback = true,
    networkTimeoutMs = 8000,
    onProgress,
  } = options;

  const tryNetworkFallback = (
    staleCandidate: GeolocationPosition | null
  ): Promise<FreshLocationResult> => {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) {
        reject(new Error('Geolocation tidak didukung oleh browser ini.'));
        return;
      }

      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const ageMs = Math.max(0, Date.now() - pos.timestamp);
          const fresh = isPositionFresh(pos.timestamp, Date.now(), maxAgeMs);
          if (fresh) {
            onProgress?.(pos, 'network-fallback');
            resolve({
              position: pos,
              provider: 'network-fallback',
              ageMs,
              staleFallback: false,
            });
            return;
          }
          // Prefer whichever candidate is fresher
          const chosen =
            staleCandidate && staleCandidate.timestamp > pos.timestamp ? staleCandidate : pos;
          resolve({
            position: chosen,
            provider: chosen === staleCandidate ? 'gps-fused' : 'network-fallback',
            ageMs: Math.max(0, Date.now() - chosen.timestamp),
            staleFallback: true,
          });
        },
        (err) => {
          if (staleCandidate) {
            resolve({
              position: staleCandidate,
              provider: 'gps-fused',
              ageMs: Math.max(0, Date.now() - staleCandidate.timestamp),
              staleFallback: true,
            });
            return;
          }
          reject(
            new Error(
              `Gagal mendapatkan lokasi (${err.message}). Pastikan GPS aktif dan izin diberikan.`
            )
          );
        },
        { ...NETWORK_FALLBACK_GPS_OPTIONS, timeout: networkTimeoutMs, maximumAge: 0 }
      );
    });
  };

  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('Geolocation tidak didukung oleh browser ini.'));
      return;
    }

    let watchId: number | null = null;
    let settled = false;
    let bestFreshPos: GeolocationPosition | null = null;
    let latestStalePos: GeolocationPosition | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let maxTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (watchId !== null) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
      }
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (maxTimer) {
        clearTimeout(maxTimer);
        maxTimer = null;
      }
    };

    const finishFromGps = () => {
      if (settled) return;
      settled = true;
      cleanup();

      if (bestFreshPos) {
        resolve({
          position: bestFreshPos,
          provider: 'gps-fused',
          ageMs: Math.max(0, Date.now() - bestFreshPos.timestamp),
          staleFallback: false,
        });
        return;
      }

      if (allowNetworkFallback) {
        tryNetworkFallback(latestStalePos).then(resolve).catch(reject);
        return;
      }

      if (latestStalePos) {
        resolve({
          position: latestStalePos,
          provider: 'gps-fused',
          ageMs: Math.max(0, Date.now() - latestStalePos.timestamp),
          staleFallback: true,
        });
        return;
      }

      reject(
        new Error(
          'Waktu pencarian lokasi terlalu lama. Akurasi belum memadai atau GPS terganggu. Silahkan refresh dan pastikan GPS Anda aktif.'
        )
      );
    };

    watchId = navigator.geolocation.watchPosition(
      (position) => {
        if (settled) return;

        // Filter out stale/cached positions returned despite maximumAge: 0
        if (!isPositionFresh(position.timestamp, Date.now(), maxAgeMs)) {
          if (!latestStalePos || position.timestamp > latestStalePos.timestamp) {
            latestStalePos = position;
          }
          return;
        }

        if (!bestFreshPos || position.coords.accuracy < bestFreshPos.coords.accuracy) {
          bestFreshPos = position;
          onProgress?.(position, 'gps-fused');
        }

        const currentAcc = bestFreshPos.coords.accuracy;

        // Strong fresh GPS lock — wait zero extra time
        if (currentAcc > 0 && currentAcc <= targetAccuracy) {
          finishFromGps();
          return;
        }

        // Decent fresh GPS reading (<= 100m) — allow a brief window for a tighter lock
        if (currentAcc > 0 && currentAcc <= acceptableAccuracy && !settleTimer) {
          settleTimer = setTimeout(() => {
            finishFromGps();
          }, settleWindowMs);
        }
      },
      (err) => {
        if (settled) return;
        if (bestFreshPos) {
          finishFromGps();
          return;
        }
        settled = true;
        cleanup();
        if (allowNetworkFallback) {
          tryNetworkFallback(latestStalePos).then(resolve).catch(reject);
        } else {
          reject(
            new Error(
              `Gagal mendapatkan lokasi (${err.message}). Pastikan GPS aktif dan izin diberikan.`
            )
          );
        }
      },
      HIGH_ACCURACY_GPS_OPTIONS
    );

    maxTimer = setTimeout(() => {
      finishFromGps();
    }, maxWaitMs);
  });
}

/**
 * Backwards-compatible wrapper returning GeolocationPosition directly.
 */
export async function getHighAccuracyPosition(
  options: HighAccuracyOptions = {}
): Promise<GeolocationPosition> {
  const result = await getFreshLocation(options);
  return result.position;
}

export interface ReverseGeocodeOptions {
  /** Skip client-side cache when explicitly forcing a fresh lookup */
  forceRefresh?: boolean;
  /** Override cache TTL in milliseconds (default: 30 minutes) */
  cacheTtlMs?: number;
  /** Injectable fetch for unit testing */
  fetchFn?: typeof fetch;
}

/**
 * Reverse-geocodes exact GPS coordinates using a coordinate-keyed TTL cache,
 * falling back cleanly through Google Maps (if configured), Express Nominatim proxy,
 * direct OSM Nominatim (zoom=18, Indonesian language), and raw coordinates.
 */
export async function reverseGeocodeIndonesian(
  lat: number,
  lng: number,
  options: ReverseGeocodeOptions = {}
): Promise<ReverseGeocodeResult> {
  const {
    forceRefresh = false,
    cacheTtlMs = CLIENT_GEOCODE_CACHE_TTL_MS,
    fetchFn = fetch,
  } = options;
  const coordinates = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  const cacheKey = getGeocodeCacheKey(lat, lng);

  if (!forceRefresh) {
    const cached = clientGeocodeCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { ...cached.result, cached: true };
    }
  }

  const storeCache = (result: ReverseGeocodeResult) => {
    if (result.source === 'coordinates') return result;
    if (clientGeocodeCache.size >= CLIENT_GEOCODE_CACHE_MAX) {
      const oldestKey = clientGeocodeCache.keys().next().value;
      if (oldestKey !== undefined) clientGeocodeCache.delete(oldestKey);
    }
    clientGeocodeCache.set(cacheKey, {
      result,
      expiresAt: Date.now() + cacheTtlMs,
    });
    return result;
  };

  // 1. Optional Google Maps Geocoding when VITE_GOOGLE_MAPS_API_KEY is configured
  const googleMapsApiKey =
    typeof import.meta !== 'undefined' ? (import.meta as any).env?.VITE_GOOGLE_MAPS_API_KEY : undefined;
  if (googleMapsApiKey) {
    try {
      const res = await fetchFn(
        `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&language=id&key=${googleMapsApiKey}`
      );
      if (res.ok) {
        const data = await res.json();
        if (data.results && data.results.length > 0) {
          const result = data.results[0];
          const components = result.address_components || [];
          const getComp = (type: string) =>
            components.find((c: any) => c.types?.includes(type))?.long_name || '';

          const dusun = getComp('neighborhood') || getComp('sublocality_level_2') || '';
          const desa =
            getComp('administrative_area_level_4') ||
            getComp('sublocality_level_1') ||
            getComp('locality') ||
            '';
          const kecamatan = getComp('administrative_area_level_3') || '';
          const kabupaten = getComp('administrative_area_level_2') || '';

          const formatted = formatIndonesianNominatimAddress(
            {
              address: {
                hamlet: dusun,
                village: desa,
                municipality: kecamatan,
                county: kabupaten,
              },
              display_name: result.formatted_address,
            },
            lat,
            lng
          );

          return storeCache({
            address: formatted,
            source: 'google',
            provider: 'google-maps',
            coordinates,
            cached: false,
          });
        }
      }
    } catch (err) {
      console.warn('Google Maps Geocoding failed, falling back to Nominatim proxy:', err);
    }
  }

  // 2. Backend cached Nominatim proxy (respects User-Agent & 4-decimal grid cache)
  try {
    const res = await fetchFn(
      `/api/reverse-geocode?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`
    );
    if (res.ok) {
      const data = await res.json();
      if (data?.address) {
        const result: ReverseGeocodeResult = {
          address: String(data.address),
          source: data.source === 'coordinates' ? 'coordinates' : 'backend-nominatim',
          provider: String(data.provider || data.source || 'backend-nominatim'),
          coordinates,
          cached: data.source === 'cache',
        };
        return storeCache(result);
      }
    }
  } catch (err) {
    console.warn('Backend reverse-geocode failed, trying direct Nominatim:', err);
  }

  // 3. Direct OSM Nominatim fallback (zoom=18, Indonesian language)
  try {
    const res = await fetchFn(
      `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1&accept-language=id`
    );
    if (res.ok) {
      const data: NominatimResponse = await res.json();
      return storeCache({
        address: formatIndonesianNominatimAddress(data, lat, lng),
        source: 'nominatim',
        provider: 'nominatim-direct',
        coordinates,
        cached: false,
      });
    }
  } catch (err) {
    console.warn('Direct Nominatim request failed:', err);
  }

  // 4. Raw coordinate fallback so address is never empty
  return {
    address: coordinates,
    source: 'coordinates',
    provider: 'coordinates-fallback',
    coordinates,
    cached: false,
  };
}
