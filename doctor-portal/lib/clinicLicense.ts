import { API_URL } from "@/lib/apiFetch";

/** What the backend read from an uploaded clinic licence (see
 *  backend/src/utils/clinicLicense.ts). */
export interface ExtractedLicense {
  isLicenseDocument: boolean;
  licenseNumber: string | null;
  secondaryLicense: string | null;
  clinicName: string | null;
  address: string | null;
  region: string | null;
  issuingAuthority: string | null;
  issueDate: string | null;
  expiryDate: string | null;
  ownerNames: string[];
  specialties: string[];
  verificationUrl: string | null;
  /** Whole days until expiry (negative = already expired). */
  daysUntilExpiry: number | null;
}

/** Warn when the licence runs out within this many days. */
export const EXPIRY_WARNING_DAYS = 30;

/** Whole days from today until a YYYY-MM-DD date (negative = past). Uses UTC
 *  dates, like the backend, so both sides agree on "today". */
export function daysUntilDate(isoDate: string | null | undefined, now = new Date()): number | null {
  const m = isoDate?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const target = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((target - today) / 86_400_000);
}

/** Strip the client-only fields before sending details back to the server. */
export function licenseDetailsForSave(d: ExtractedLicense | null) {
  if (!d) return null;
  const { daysUntilExpiry: _days, ...details } = d;
  return details;
}

/** Read a licence BEFORE the clinic has an account (first sign-up step), so
 *  this uses the public, rate-limited endpoint and no session. Throws an Error
 *  with a message that is safe to show the user. */
export async function readLicensePublic(file: File, secondaryLabel: string): Promise<ExtractedLicense> {
  const form = new FormData();
  form.append("license", file);
  form.append("secondaryLabel", secondaryLabel);
  let res: Response;
  try {
    res = await fetch(`${API_URL}/api/clinics/extract-license-public`, { method: "POST", body: form });
  } catch {
    throw new Error("Cannot reach the server. Please check your connection.");
  }
  const data = await res.json().catch(() => ({}));
  // A failure with no message from our API (e.g. a 404 from a server that
  // doesn't have the endpoint yet, or a gateway error) — say so, with the code,
  // rather than a vague "try again".
  if (!res.ok) throw new Error(data?.error || `Couldn't read the licence (the server answered ${res.status}). Please try again, or contact support if it keeps happening.`);
  return data as ExtractedLicense;
}
