export const HIGH_ACCURACY_GPS_OPTIONS: PositionOptions = {
  enableHighAccuracy: true,
  timeout: 15000,
  maximumAge: 0,
};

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
  coordinates: string;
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

export interface HighAccuracyOptions {
  /** Accuracy considered immediately locked (meters). Default: 35m */
  targetAccuracy?: number;
  /** Maximum acceptable accuracy before waiting longer (meters). Default: 100m */
  acceptableAccuracy?: number;
  /** Extra wait window after first acceptable reading (<=100m) to capture a tighter lock (ms). Default: 2500ms */
  settleWindowMs?: number;
  /** Total wait time while trying to improve poor GPS accuracy (>100m) (ms). Default: 12000ms */
  maxWaitMs?: number;
  /** Callback invoked each time a better (lower accuracy) reading is captured */
  onProgress?: (position: GeolocationPosition) => void;
}

/**
 * Acquires the highest-accuracy GPS coordinates via watchPosition using
 * { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }.
 * Waits briefly when accuracy is poor (> 100m) and always returns the reading
 * with the lowest `coords.accuracy` value.
 */
export function getHighAccuracyPosition(
  options: HighAccuracyOptions = {}
): Promise<GeolocationPosition> {
  const {
    targetAccuracy = 35,
    acceptableAccuracy = 100,
    settleWindowMs = 2500,
    maxWaitMs = 12000,
    onProgress,
  } = options;

  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('Geolocation tidak didukung oleh browser ini.'));
      return;
    }

    let watchId: number | null = null;
    let settled = false;
    let bestPos: GeolocationPosition | null = null;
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

    const finishWithBest = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (bestPos) {
        resolve(bestPos);
      } else {
        reject(
          new Error(
            'Waktu pencarian lokasi terlalu lama. Akurasi belum memadai atau GPS terganggu. Silahkan refresh dan pastikan GPS Anda aktif.'
          )
        );
      }
    };

    watchId = navigator.geolocation.watchPosition(
      (position) => {
        if (settled) return;

        if (!bestPos || position.coords.accuracy < bestPos.coords.accuracy) {
          bestPos = position;
          onProgress?.(position);
        }

        const currentAcc = bestPos.coords.accuracy;

        // Strong GPS lock — stop immediately
        if (currentAcc <= targetAccuracy) {
          finishWithBest();
          return;
        }

        // Decent GPS reading (<= 100m) — allow a brief window for an even tighter lock
        if (currentAcc <= acceptableAccuracy && !settleTimer) {
          settleTimer = setTimeout(() => {
            finishWithBest();
          }, settleWindowMs);
        }
      },
      (err) => {
        if (settled) return;
        if (bestPos) {
          finishWithBest();
        } else {
          settled = true;
          cleanup();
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
      finishWithBest();
    }, maxWaitMs);
  });
}

/**
 * Reverse-geocodes exact GPS coordinates using the cached Express backend proxy
 * (/api/reverse-geocode -> OSM Nominatim zoom=18, accept-language=id, User-Agent).
 * Falls back cleanly to direct Nominatim and finally to raw coordinates.
 */
export async function reverseGeocodeIndonesian(
  lat: number,
  lng: number
): Promise<ReverseGeocodeResult> {
  const coordinates = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;

  // 1. Optional Google Maps Geocoding when VITE_GOOGLE_MAPS_API_KEY is configured
  const googleMapsApiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY;
  if (googleMapsApiKey) {
    try {
      const res = await fetch(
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

          return {
            address: formatted,
            source: 'google',
            coordinates,
          };
        }
      }
    } catch (err) {
      console.warn('Google Maps Geocoding failed, falling back to Nominatim proxy:', err);
    }
  }

  // 2. Backend cached Nominatim proxy (respects User-Agent & 4-decimal grid cache)
  try {
    const res = await fetch(
      `/api/reverse-geocode?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`
    );
    if (res.ok) {
      const data = await res.json();
      if (data?.address) {
        return {
          address: String(data.address),
          source: data.source === 'coordinates' ? 'coordinates' : 'backend-nominatim',
          coordinates,
        };
      }
    }
  } catch (err) {
    console.warn('Backend reverse-geocode failed, trying direct Nominatim:', err);
  }

  // 3. Direct OSM Nominatim fallback (zoom=18, Indonesian language)
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1&accept-language=id`
    );
    if (res.ok) {
      const data: NominatimResponse = await res.json();
      return {
        address: formatIndonesianNominatimAddress(data, lat, lng),
        source: 'nominatim',
        coordinates,
      };
    }
  } catch (err) {
    console.warn('Direct Nominatim request failed:', err);
  }

  // 4. Raw coordinate fallback so address is never empty
  return {
    address: coordinates,
    source: 'coordinates',
    coordinates,
  };
}
