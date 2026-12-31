import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_POSITION_AGE_MS,
  EXTREME_JUMP_DISTANCE_METERS,
  MAX_ACCEPTABLE_ACCURACY_METERS,
  calculateHaversineDistanceMeters,
  clearClientGeocodeCache,
  evaluateAttendanceLocation,
  getFreshLocation,
  isPositionFresh,
  reverseGeocodeIndonesian,
  validateHorizontalAccuracy,
  type OfficeLocationRef,
} from '../lib/geolocation.ts';

// Reference office coordinates (Desa Dibee, Kec. Kalitengah, Lamongan)
const DIBEE_LAT = -7.0241;
const DIBEE_LNG = 112.4032;

// Offset helper along latitude (~111,195 m per degree)
function offsetNorthMeters(lat: number, meters: number): number {
  return lat + meters / 111_194.9266;
}

const SAMPLE_LOCATIONS: OfficeLocationRef[] = [
  {
    id: 'loc-dibee',
    name: 'Puskesmas Pembantu Dibee',
    desa: 'Dibee',
    kecamatan: 'Kalitengah',
    kabupaten: 'Lamongan',
    coordinates: `${DIBEE_LAT}, ${DIBEE_LNG}`,
    radius: 200,
  },
];

// Point roughly 20.3 km away (similar to Dibee -> Sugihwaras jump in screenshot)
const SUGIHWARAS_LAT = -7.1255;
const SUGIHWARAS_LNG = 112.2495;

test('1. Di dalam radius: koordinat segar & desa cocok -> withinRange=true, verified', () => {
  const now = 1_700_000_000_000;
  const userLat = offsetNorthMeters(DIBEE_LAT, 50);

  const result = evaluateAttendanceLocation({
    lat: userLat,
    lng: DIBEE_LNG,
    accuracy: 20,
    timestamp: now - 3_000,
    provider: 'gps-fused',
    detectedAddress: 'Desa Dibee, Kec. Kalitengah, Lamongan',
    geocodeSource: 'nominatim',
    assignedOffices: ['Dibee', 'Lamongan'],
    locations: SAMPLE_LOCATIONS,
    nowMs: now,
  });

  assert.equal(result.withinRange, true);
  assert.equal(result.status, 'within_radius');
  assert.equal(result.verificationStatus, 'verified');
  assert.equal(result.matchedOfficeName, 'Dibee');
  assert.ok(result.distanceMeters !== null && result.distanceMeters >= 45 && result.distanceMeters <= 55);
  assert.equal(result.auditLog.provider, 'gps-fused');
});

test('2. Tepat di batas radius: 200m diizinkan, 202m ditolak', () => {
  const now = 1_700_000_000_000;
  // Find exact latitude delta for ~199.9m and ~202m using Haversine formula
  const exactDelta = (targetMeters: number) => {
    let lo = 0;
    let hi = 0.01;
    for (let i = 0; i < 40; i++) {
      const mid = (lo + hi) / 2;
      const d = calculateHaversineDistanceMeters(DIBEE_LAT, DIBEE_LNG, DIBEE_LAT + mid, DIBEE_LNG);
      if (d < targetMeters) lo = mid;
      else hi = mid;
    }
    return lo;
  };

  const atBoundary = evaluateAttendanceLocation({
    lat: DIBEE_LAT + exactDelta(199.9),
    lng: DIBEE_LNG,
    accuracy: 15,
    timestamp: now - 1_000,
    provider: 'gps-fused',
    detectedAddress: 'Desa Dibee, Kec. Kalitengah, Lamongan',
    assignedOffices: ['Dibee'],
    locations: SAMPLE_LOCATIONS,
    nowMs: now,
  });
  assert.equal(atBoundary.withinRange, true);
  assert.equal(atBoundary.status, 'within_radius');

  const justOutside = evaluateAttendanceLocation({
    lat: DIBEE_LAT + exactDelta(202),
    lng: DIBEE_LNG,
    accuracy: 15,
    timestamp: now - 1_000,
    provider: 'gps-fused',
    detectedAddress: 'Desa Dibee, Kec. Kalitengah, Lamongan',
    assignedOffices: ['Dibee'],
    locations: SAMPLE_LOCATIONS,
    nowMs: now,
  });
  assert.equal(justOutside.withinRange, false);
  assert.equal(justOutside.status, 'out_of_range');
});

test('3. Di luar radius (> 5 km): ditolak meski akurasi kecil (±20m) dan kantor kedua "Lamongan"', () => {
  const now = 1_700_000_000_000;

  const result = evaluateAttendanceLocation({
    lat: SUGIHWARAS_LAT,
    lng: SUGIHWARAS_LNG,
    accuracy: 20,
    timestamp: now - 2_000,
    provider: 'gps-fused',
    detectedAddress: 'Desa Sugihwaras, Lamongan',
    geocodeSource: 'nominatim',
    assignedOffices: ['Dibee', 'Lamongan'],
    locations: SAMPLE_LOCATIONS,
    nowMs: now,
  });

  assert.equal(result.withinRange, false);
  assert.equal(result.status, 'out_of_range');
  assert.ok(result.distanceMeters !== null && result.distanceMeters > EXTREME_JUMP_DISTANCE_METERS);
  assert.equal(result.verificationStatus, 'needs_reverification');
  assert.ok(result.message?.includes('>5 km'));
  assert.equal(result.auditLog.rawLat, SUGIHWARAS_LAT);
  assert.equal(result.auditLog.rawLng, SUGIHWARAS_LNG);
});

test('4a. Data lokasi stale/cache: timestamp > maxAgeMs ditolak dan diminta scan ulang', () => {
  const now = 1_700_000_000_000;
  const staleTimestamp = now - (DEFAULT_MAX_POSITION_AGE_MS + 90_000); // 2 menit lalu

  assert.equal(isPositionFresh(staleTimestamp, now), false);
  assert.equal(isPositionFresh(now - 5_000, now), true);

  const result = evaluateAttendanceLocation({
    lat: DIBEE_LAT,
    lng: DIBEE_LNG,
    accuracy: 15,
    timestamp: staleTimestamp,
    provider: 'gps-fused',
    detectedAddress: 'Desa Dibee, Lamongan',
    assignedOffices: ['Dibee'],
    locations: SAMPLE_LOCATIONS,
    nowMs: now,
  });

  assert.equal(result.withinRange, false);
  assert.equal(result.status, 'stale');
  assert.equal(result.verificationStatus, 'needs_reverification');
  assert.ok(result.message?.toLowerCase().includes('cache lama'));
});

test('4b. getFreshLocation mengabaikan posisi stale dari OS lalu menerima fix segar', async () => {
  const originalNavigator = globalThis.navigator;
  const now = Date.now();
  const stalePos = {
    coords: { latitude: SUGIHWARAS_LAT, longitude: SUGIHWARAS_LNG, accuracy: 20 },
    timestamp: now - 120_000,
  } as GeolocationPosition;
  const freshPos = {
    coords: { latitude: DIBEE_LAT, longitude: DIBEE_LNG, accuracy: 18 },
    timestamp: now,
  } as GeolocationPosition;

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      geolocation: {
        watchPosition: (success: PositionCallback) => {
          setTimeout(() => success(stalePos), 5);
          setTimeout(() => success(freshPos), 25);
          return 1;
        },
        clearWatch: () => {},
        getCurrentPosition: () => {},
      },
    },
  });

  try {
    const result = await getFreshLocation({
      targetAccuracy: 35,
      maxAgeMs: 30_000,
      maxWaitMs: 500,
      allowNetworkFallback: false,
    });
    assert.equal(result.provider, 'gps-fused');
    assert.equal(result.staleFallback, false);
    assert.equal(result.position.coords.latitude, DIBEE_LAT);
    assert.equal(result.position.coords.longitude, DIBEE_LNG);
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: originalNavigator });
  }
});

test('4c. getFreshLocation fallback aman ke Network saat GPS high-accuracy timeout/error', async () => {
  const originalNavigator = globalThis.navigator;
  const freshNetPos = {
    coords: { latitude: DIBEE_LAT, longitude: DIBEE_LNG, accuracy: 45 },
    timestamp: Date.now(),
  } as GeolocationPosition;

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      geolocation: {
        watchPosition: (_success: PositionCallback, error: PositionErrorCallback) => {
          setTimeout(() => error({ code: 3, message: 'Timeout' } as GeolocationPositionError), 10);
          return 2;
        },
        clearWatch: () => {},
        getCurrentPosition: (success: PositionCallback) => {
          setTimeout(() => success(freshNetPos), 10);
        },
      },
    },
  });

  try {
    const result = await getFreshLocation({
      maxWaitMs: 200,
      allowNetworkFallback: true,
      networkTimeoutMs: 500,
    });
    assert.equal(result.provider, 'network-fallback');
    assert.equal(result.staleFallback, false);
    assert.equal(result.position.coords.latitude, DIBEE_LAT);
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: originalNavigator });
  }
});

test('5. Akurasi horizontal buruk (> 150m): ditolak sebelum menghitung jarak', () => {
  const now = 1_700_000_000_000;
  const check = validateHorizontalAccuracy(MAX_ACCEPTABLE_ACCURACY_METERS + 130);
  assert.equal(check.valid, false);

  const result = evaluateAttendanceLocation({
    lat: DIBEE_LAT,
    lng: DIBEE_LNG,
    accuracy: 280,
    timestamp: now - 1_000,
    provider: 'network-fallback',
    detectedAddress: 'Desa Dibee, Lamongan',
    assignedOffices: ['Dibee'],
    locations: SAMPLE_LOCATIONS,
    nowMs: now,
  });

  assert.equal(result.withinRange, false);
  assert.equal(result.status, 'low_accuracy');
  assert.equal(result.verificationStatus, 'needs_reverification');
  assert.equal(result.distanceMeters, null);
});

test('6a. Mismatch koordinat dalam radius vs nama desa berbeda -> tetap ikut koordinat & flag perlu verifikasi ulang', () => {
  const now = 1_700_000_000_000;
  const userLat = offsetNorthMeters(DIBEE_LAT, 40);

  const result = evaluateAttendanceLocation({
    lat: userLat,
    lng: DIBEE_LNG,
    accuracy: 22,
    timestamp: now - 1_500,
    provider: 'gps-fused',
    detectedAddress: 'Desa Sugihwaras, Kec. Kalitengah, Lamongan',
    geocodeSource: 'nominatim',
    assignedOffices: ['Dibee'],
    locations: SAMPLE_LOCATIONS,
    nowMs: now,
  });

  // Single source of truth: coordinates determine withinRange
  assert.equal(result.withinRange, true);
  assert.equal(result.status, 'within_radius');
  // Secondary name mismatch flagged for audit/re-verification
  assert.equal(result.verificationStatus, 'needs_reverification');
  assert.ok(result.mismatchReason?.includes('Perlu verifikasi ulang'));
  assert.equal(result.auditLog.rawLat, userLat);
  assert.equal(result.auditLog.geocodeSource, 'nominatim');
});

test('6b. Mismatch nama desa cocok ("Dibee") tetapi koordinat > 5 km -> ditolak & flag perlu verifikasi ulang', () => {
  const now = 1_700_000_000_000;

  const result = evaluateAttendanceLocation({
    lat: SUGIHWARAS_LAT,
    lng: SUGIHWARAS_LNG,
    accuracy: 20,
    timestamp: now - 1_000,
    provider: 'gps-fused',
    detectedAddress: 'Desa Dibee, Lamongan',
    geocodeSource: 'nominatim-cache',
    assignedOffices: ['Dibee'],
    locations: SAMPLE_LOCATIONS,
    nowMs: now,
  });

  // Name match must NEVER override coordinates
  assert.equal(result.withinRange, false);
  assert.equal(result.status, 'out_of_range');
  assert.equal(result.verificationStatus, 'needs_reverification');
  assert.ok(result.mismatchReason?.includes('Dibee'));
  assert.equal(result.auditLog.geocodeSource, 'nominatim-cache');
});

test('7. Reverse geocode cache berbasis koordinat + TTL & forceRefresh', async () => {
  clearClientGeocodeCache();
  let calls = 0;

  const mockFetch = (async () => {
    calls++;
    return new Response(
      JSON.stringify({
        address: 'Desa Dibee, Kec. Kalitengah, Lamongan',
        source: 'nominatim',
        provider: 'nominatim',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const r1 = await reverseGeocodeIndonesian(DIBEE_LAT, DIBEE_LNG, {
    fetchFn: mockFetch,
    cacheTtlMs: 500,
  });
  assert.equal(r1.cached, false);
  assert.equal(calls, 1);

  const r2 = await reverseGeocodeIndonesian(DIBEE_LAT + 0.00001, DIBEE_LNG, {
    fetchFn: mockFetch,
    cacheTtlMs: 500,
  });
  assert.equal(r2.cached, true);
  assert.equal(calls, 1);

  const r3 = await reverseGeocodeIndonesian(DIBEE_LAT, DIBEE_LNG, {
    fetchFn: mockFetch,
    forceRefresh: true,
    cacheTtlMs: 500,
  });
  assert.equal(r3.cached, false);
  assert.equal(calls, 2);

  clearClientGeocodeCache();
});
