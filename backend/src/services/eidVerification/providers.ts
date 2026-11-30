// Family-member Emirates ID verification — provider seams.
//
// Two things the real check needs that don't exist yet, each behind a small
// interface so the mock and a real provider are swappable without changing any
// API response:
//
//   • IdLookupProvider — reads an Emirates ID and returns the holder's date of
//     birth and registered mobile (e.g. UAE PASS or an ICP/KYC provider).
//   • SmsProvider — delivers the one-time code to that mobile.
//
// No vendor is chosen here. A real integration implements the interfaces and
// calls registerEidProviders() at startup; until then verification is "not
// available yet" unless the mock is switched on.
//
// The mock runs ONLY while EID_VERIFICATION_MOCK=true — never because of
// NODE_ENV (a mis-set NODE_ENV once switched it on by accident in production).

export interface IdLookupInput {
  /** Canonical 784-YYYY-NNNNNNN-N */
  emiratesId: string;
  /** dd/mm/yyyy typed in the form — only the mock looks at this */
  formDob?: string;
  /** Phone typed in the form — only the mock looks at this */
  formPhone?: string;
}

export interface IdLookupResult {
  dob: Date;
  /** Registered mobile, digits only. May be "" if the registry has none. */
  mobile: string;
}

export class EidLookupError extends Error {
  constructor(public code: string, public status: number) {
    super(code);
  }
}

export interface IdLookupProvider {
  readonly isMock: boolean;
  /** Throws EidLookupError when the ID can't be read. */
  lookup(input: IdLookupInput, now: Date): Promise<IdLookupResult>;
}

export interface SmsProvider {
  readonly isMock: boolean;
  /** Deliver the code. `devCode` is returned only by the mock, so a tester can
   *  see the code without any real message being sent. */
  sendOtp(input: { mobile: string; code: string }): Promise<{ devCode?: string }>;
}

export interface EidProviders {
  lookup: IdLookupProvider;
  sms: SmsProvider;
}

function parseDdMmYyyy(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value.trim());
  if (!m) return null;
  const d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "Reads" the card by taking the birth year from the ID number itself (the
 *  second block of 784-YYYY-NNNNNNN-N). If the form's date of birth falls in
 *  that year it is used as the full date, otherwise 1 Jan of that year. The
 *  phone typed in the form stands in for the ID's registered mobile. */
export class MockIdLookup implements IdLookupProvider {
  readonly isMock = true;

  async lookup(input: IdLookupInput, now: Date): Promise<IdLookupResult> {
    const birthYear = Number(input.emiratesId.slice(4, 8));
    if (birthYear < 1900 || birthYear > now.getFullYear()) {
      throw new EidLookupError("UNREADABLE_EMIRATES_ID", 422);
    }
    const formDob = parseDdMmYyyy(input.formDob);
    let dob = formDob && formDob.getFullYear() === birthYear ? formDob : new Date(birthYear, 0, 1);
    if (dob.getTime() > now.getTime()) dob = new Date(birthYear, 0, 1);
    return { dob, mobile: (input.formPhone ?? "").replace(/\D/g, "") };
  }
}

/** Sends nothing. Hands the code back as `devCode` and, outside production
 *  only, prints it to the local terminal. The line never contains the Emirates
 *  ID, the phone number or the date of birth, and production logs never get
 *  the code at all. */
export class MockSms implements SmsProvider {
  readonly isMock = true;

  async sendOtp(input: { mobile: string; code: string }): Promise<{ devCode?: string }> {
    if (process.env.NODE_ENV !== "production") {
      console.warn(`[eid-verify] MOCK SMS — verification code: ${input.code}`);
    }
    return { devCode: input.code };
  }
}

let registered: EidProviders | null = null;

/** Where a real ID-lookup + SMS integration plugs in (call once at startup). */
export function registerEidProviders(providers: EidProviders | null): void {
  registered = providers;
}

/** The providers in use right now, or null when verification isn't available. */
export function resolveEidProviders(): EidProviders | null {
  if (process.env.EID_VERIFICATION_MOCK === "true") {
    return { lookup: new MockIdLookup(), sms: new MockSms() };
  }
  return registered;
}

export function isFamilyIdVerificationEnabled(): boolean {
  return resolveEidProviders() !== null;
}
