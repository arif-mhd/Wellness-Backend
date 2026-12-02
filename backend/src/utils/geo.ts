export interface LatLng {
  lat: number;
  lng: number;
}

export function isLatLng(v: any): v is LatLng {
  return (
    !!v &&
    typeof v.lat === "number" &&
    typeof v.lng === "number" &&
    Number.isFinite(v.lat) &&
    Number.isFinite(v.lng) &&
    Math.abs(v.lat) <= 90 &&
    Math.abs(v.lng) <= 180
  );
}

// Great-circle distance in kilometres.
export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Demo patient locations — the patient app sends one of these instead of real
// GPS while DEMO_MODE is on. Coordinates are approximate Dubai areas.
export const DEMO_LOCATIONS: Record<string, LatLng & { label: string }> = {
  marina:   { label: "Dubai Marina",   lat: 25.0805, lng: 55.1403 },
  deira:    { label: "Deira",          lat: 25.2697, lng: 55.3095 },
  jumeirah: { label: "Jumeirah",       lat: 25.2048, lng: 55.2330 },
  sharjah:  { label: "Sharjah",        lat: 25.3463, lng: 55.4209 },
};

// Reads a client-supplied coordinates value. null/"" clears it; anything that
// isn't a valid lat/lng is rejected (undefined means "not provided").
export function parseCoordinates(v: any): { ok: true; value: LatLng | null } | { ok: false } {
  if (v === null || v === "") return { ok: true, value: null };
  const lat = typeof v?.lat === "string" ? Number(v.lat) : v?.lat;
  const lng = typeof v?.lng === "string" ? Number(v.lng) : v?.lng;
  const candidate = { lat, lng };
  return isLatLng(candidate) ? { ok: true, value: candidate } : { ok: false };
}

// Where the patient is, from a request body: real coordinates, or one of the
// demo preset ids (the app sends `demoLocation` instead of GPS in demo mode).
export function parseLocation(body: any): LatLng | null {
  if (isLatLng(body?.location)) return body.location;
  const preset = typeof body?.demoLocation === "string" ? DEMO_LOCATIONS[body.demoLocation] : undefined;
  return preset ? { lat: preset.lat, lng: preset.lng } : null;
}
