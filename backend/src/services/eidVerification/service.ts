// Family-member Emirates ID verification — the logic behind
// /api/family-id-verification and the server-side check in POST/PUT
// /api/patients/family.
//
// What it guarantees:
//   • Records live in a store (Cosmos in production), not in server memory, so a
//     restart or a second Cloud Run instance doesn't lose a verification.
//   • The OTP attempt counter and the resend cooldown live on that same record
//     and every update is ETag-guarded, so they hold across instances and under
//     concurrent requests. Re-reading the ID reuses the live record rather than
//     replacing it, so reading again does NOT reset either limit.
//   • The OTP comes from crypto.randomInt and is stored only as a hash.
//   • A family-member save must first "claim" the verification (atomic,
//     single-use), so two simultaneous saves can't both ride one verification.
//   • Nothing here logs an Emirates ID, date of birth, phone number or code.

import { createHash, randomInt, timingSafeEqual } from "crypto";
import { EidLookupError, EidProviders, resolveEidProviders } from "./providers";
import { CosmosEidStore, EidRecord, EidStore } from "./store";

export const VERIFICATION_TTL_MS = 30 * 60 * 1000; // a read result is usable for 30 min
export const OTP_TTL_MS = 5 * 60 * 1000;
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const CLAIM_STALE_MS = 60 * 1000; // a claim abandoned by a crashed request frees itself
export const ADULT_AGE = 18;
const MAX_WRITE_RETRIES = 12;
const TTL_SECONDS = VERIFICATION_TTL_MS / 1000;

export type Fail = { ok: false; status: number; error: string; body?: Record<string, unknown> };
export type Ok<T> = { ok: true; data: T };
export type Result<T> = Ok<T> | Fail;

const ok = <T>(data: T): Ok<T> => ({ ok: true, data });
const fail = (status: number, error: string, body?: Record<string, unknown>): Fail => ({ ok: false, status, error, body });

// 15 digits starting 784, dashes optional. Returns the canonical dashed form.
export function normalizeEmiratesId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const digits = raw.replace(/[\s-]/g, "");
  if (!/^784\d{12}$/.test(digits)) return null;
  return `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7, 14)}-${digits.slice(14)}`;
}

/** One record per (user, Emirates ID): deterministic, so two concurrent first
 *  reads collide on the same id instead of creating two records with separate
 *  attempt counters. Only ever stored/returned to that same user. */
export function recordIdFor(userId: string, emiratesId: string): string {
  return "eidv_" + createHash("sha256").update(`${userId}|${emiratesId}`).digest("hex").slice(0, 40);
}

const hashCode = (recordId: string, code: string) =>
  createHash("sha256").update(`${recordId}:${code}`).digest("hex");

function codeMatches(recordId: string, code: string, storedHash: string): boolean {
  const a = Buffer.from(hashCode(recordId, code), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function ageOn(dob: Date, today: Date): number {
  let age = today.getFullYear() - dob.getFullYear();
  const beforeBirthday =
    today.getMonth() < dob.getMonth() ||
    (today.getMonth() === dob.getMonth() && today.getDate() < dob.getDate());
  if (beforeBirthday) age--;
  return age;
}

const pad = (n: number) => String(n).padStart(2, "0");
const formatDob = (d: Date) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
export const maskMobile = (digits: string) => `•••• ${digits.slice(-4)}`;
const asString = (v: unknown) => (typeof v === "string" ? v : undefined);

const defaultNewCode = () => String(randomInt(100000, 1000000));

export interface ReadData {
  verificationId: string;
  emiratesId: string;
  dob: string;
  age: number;
  isAdult: boolean;
  requiresOtp: boolean;
  verified: boolean;
  registeredMobile: string | null;
  mock: boolean;
}

export interface SendData {
  sent: boolean;
  verified?: boolean;
  registeredMobile?: string;
  expiresInSeconds?: number;
  /** Mock SMS only — lets a tester see the code without any real message */
  devOtpCode?: string;
}

export interface FamilyIdGate {
  emiratesId: string;
  dob: string;
  verification: { verifiedAt: string; method: "mock" | "provider"; isAdult: boolean; otpVerified: boolean };
  /** Call after the member has been saved: spends the verification. */
  commit(): Promise<void>;
  /** Call if the save failed: frees the verification so the user can retry. */
  abort(): Promise<void>;
}

export interface EidServiceDeps {
  store: EidStore;
  /** Defaults to resolveEidProviders() — the mock only while EID_VERIFICATION_MOCK=true */
  providers?: () => EidProviders | null;
  now?: () => number;
  newCode?: () => string;
}

export class EidVerificationService {
  constructor(private deps: EidServiceDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
  private providers(): EidProviders | null {
    return (this.deps.providers ?? resolveEidProviders)();
  }
  private get store(): EidStore {
    return this.deps.store;
  }

  /** Read-modify-write with retry on ETag conflicts. `mutate` returns the
   *  result to give the caller and, if the record changed, the new record; the
   *  result is only returned once that write has actually landed. */
  private async update<T>(
    userId: string,
    id: string,
    mutate: (rec: EidRecord, now: number) => { write?: EidRecord; result: Result<T> }
  ): Promise<Result<T>> {
    for (let attempt = 0; attempt < MAX_WRITE_RETRIES; attempt++) {
      const rec = await this.store.get(id, userId);
      const now = this.now();
      if (!rec || rec.expiresAt <= now) return fail(404, "VERIFICATION_NOT_FOUND");
      const { write, result } = mutate(rec, now);
      if (!write) return result;
      const saved = await this.store.replace({ ...write, ttl: TTL_SECONDS, _etag: rec._etag });
      if (saved) return result;
      // Someone else updated the record first — re-read and try again.
    }
    return fail(409, "VERIFICATION_BUSY");
  }

  // ── /read ────────────────────────────────────────────────────────────────
  async read(userId: string, input: { emiratesId?: unknown; phone?: unknown; dob?: unknown }): Promise<Result<ReadData>> {
    const providers = this.providers();
    if (!providers) return fail(503, "VERIFICATION_UNAVAILABLE");

    const emiratesId = normalizeEmiratesId(input.emiratesId);
    if (!emiratesId) return fail(400, "INVALID_EMIRATES_ID");

    const nowDate = new Date(this.now());
    let looked;
    try {
      looked = await providers.lookup.lookup(
        { emiratesId, formDob: asString(input.dob), formPhone: asString(input.phone) },
        nowDate
      );
    } catch (err) {
      if (err instanceof EidLookupError) return fail(err.status, err.code);
      throw err;
    }

    const age = ageOn(looked.dob, nowDate);
    const isAdult = age >= ADULT_AGE;
    const mobile = looked.mobile.replace(/\D/g, "");
    if (isAdult && mobile.length < 7) return fail(400, "MOBILE_REQUIRED");

    const id = recordIdFor(userId, emiratesId);
    const dob = formatDob(looked.dob);

    for (let attempt = 0; attempt < MAX_WRITE_RETRIES; attempt++) {
      const existing = await this.store.get(id, userId);
      const t = this.now();
      let saved: EidRecord | null;

      if (existing && existing.expiresAt > t) {
        // Reuse the live record, so re-reading never resets the OTP attempt
        // counter or the resend cooldown. Once a code has gone out, the mobile
        // it went to stays fixed.
        const otpVerified = isAdult && existing.otpVerified;
        saved = await this.store.replace({
          ...existing,
          dob,
          age,
          isAdult,
          mobile: existing.otp ? existing.mobile : mobile,
          otpVerified,
          verified: !isAdult || otpVerified,
          ttl: TTL_SECONDS,
        });
      } else {
        const fresh: EidRecord = {
          id,
          userId,
          emiratesId,
          dob,
          age,
          isAdult,
          mobile,
          verified: !isAdult,
          otpVerified: false,
          createdAt: t,
          expiresAt: t + VERIFICATION_TTL_MS,
          ttl: TTL_SECONDS,
        };
        saved = existing ? await this.store.replace({ ...fresh, _etag: existing._etag }) : await this.store.create(fresh);
      }

      if (saved) {
        console.log(`[eid-verify] read ok — ${isAdult ? "adult, OTP required" : "minor, no OTP needed"}`);
        return ok({
          verificationId: saved.id,
          emiratesId: saved.emiratesId,
          dob: saved.dob,
          age: saved.age,
          isAdult: saved.isAdult,
          requiresOtp: saved.isAdult,
          verified: saved.verified,
          registeredMobile: saved.isAdult ? maskMobile(saved.mobile) : null,
          mock: providers.lookup.isMock,
        });
      }
    }
    return fail(409, "VERIFICATION_BUSY");
  }

  // ── /otp/send ────────────────────────────────────────────────────────────
  async sendOtp(userId: string, verificationId: unknown): Promise<Result<SendData>> {
    const providers = this.providers();
    if (!providers) return fail(503, "VERIFICATION_UNAVAILABLE");
    if (typeof verificationId !== "string") return fail(404, "VERIFICATION_NOT_FOUND");

    const code = (this.deps.newCode ?? defaultNewCode)();
    const codeHash = hashCode(verificationId, code);

    // Writing the OTP (and with it the cooldown) comes BEFORE the message goes
    // out, and is ETag-guarded: of two simultaneous sends exactly one wins the
    // right to send.
    const slot = await this.update<{ send: false } | { send: true; mobile: string }>(userId, verificationId, (rec, now) => {
      if (!rec.isAdult) return { result: fail(400, "OTP_NOT_REQUIRED") };
      if (rec.verified) return { result: ok({ send: false as const }) };
      if (rec.otp && now - rec.otp.sentAt < OTP_RESEND_COOLDOWN_MS) {
        const retryAfter = Math.ceil((OTP_RESEND_COOLDOWN_MS - (now - rec.otp.sentAt)) / 1000);
        return { result: fail(429, "TOO_SOON", { error: "TOO_SOON", retryAfter }) };
      }
      return {
        write: { ...rec, otp: { hash: codeHash, sentAt: now, expiresAt: now + OTP_TTL_MS, attemptsLeft: OTP_MAX_ATTEMPTS } },
        result: ok({ send: true as const, mobile: rec.mobile }),
      };
    });
    if (!slot.ok) return slot;
    if (!slot.data.send) return ok({ sent: false, verified: true });

    try {
      const { devCode } = await providers.sms.sendOtp({ mobile: slot.data.mobile, code });
      console.log("[eid-verify] code sent");
      return ok({
        sent: true,
        registeredMobile: maskMobile(slot.data.mobile),
        expiresInSeconds: OTP_TTL_MS / 1000,
        ...(devCode ? { devOtpCode: devCode } : {}),
      });
    } catch {
      // The message never went out — give the send slot back so the user isn't
      // locked into a cooldown for a code they never received.
      console.error("[eid-verify] SMS provider failed");
      await this.update(userId, verificationId, (rec) =>
        rec.otp?.hash === codeHash
          ? { write: { ...rec, otp: undefined }, result: ok(null) }
          : { result: ok(null) }
      );
      return fail(502, "OTP_SEND_FAILED");
    }
  }

  // ── /otp/verify ──────────────────────────────────────────────────────────
  async verifyOtp(userId: string, verificationId: unknown, codeRaw: unknown): Promise<Result<{ verified: true }>> {
    if (!this.providers()) return fail(503, "VERIFICATION_UNAVAILABLE");
    if (typeof verificationId !== "string") return fail(404, "VERIFICATION_NOT_FOUND");
    const code = typeof codeRaw === "string" ? codeRaw.trim() : "";

    const r = await this.update<{ verified: true }>(userId, verificationId, (rec, now) => {
      if (rec.verified) return { result: ok({ verified: true as const }) };
      if (!rec.otp) return { result: fail(400, "NO_OTP", { verified: false, reason: "NO_OTP" }) };
      if (rec.otp.expiresAt < now) return { result: fail(400, "EXPIRED", { verified: false, reason: "EXPIRED" }) };
      if (rec.otp.attemptsLeft <= 0) {
        return { result: fail(429, "TOO_MANY_ATTEMPTS", { verified: false, reason: "TOO_MANY_ATTEMPTS" }) };
      }
      if (!codeMatches(rec.id, code, rec.otp.hash)) {
        const attemptsLeft = rec.otp.attemptsLeft - 1;
        const reason = attemptsLeft > 0 ? "INVALID_CODE" : "TOO_MANY_ATTEMPTS";
        return {
          write: { ...rec, otp: { ...rec.otp, attemptsLeft } },
          result: fail(400, reason, { verified: false, reason, attemptsLeft }),
        };
      }
      return {
        write: { ...rec, verified: true, otpVerified: true, otp: undefined },
        result: ok({ verified: true as const }),
      };
    });
    if (r.ok) console.log("[eid-verify] code verified");
    return r;
  }

  // ── Server-side check for POST/PUT /api/patients/family ──────────────────
  /** Claims this user's verification of exactly this Emirates ID — atomic and
   *  single-use. */
  async claim(userId: string, verificationId: unknown, emiratesIdRaw: unknown): Promise<Result<{ record: EidRecord }>> {
    const emiratesId = normalizeEmiratesId(emiratesIdRaw);
    if (!emiratesId) return fail(400, "INVALID_EMIRATES_ID");
    if (typeof verificationId !== "string") return fail(400, "EMIRATES_ID_NOT_VERIFIED");

    const r = await this.update<{ record: EidRecord }>(userId, verificationId, (rec, now) => {
      if (rec.emiratesId !== emiratesId) return { result: fail(400, "EMIRATES_ID_NOT_VERIFIED") };
      if (!rec.verified) return { result: fail(400, "EMIRATES_ID_OTP_PENDING") };
      if (rec.claimedAt && now - rec.claimedAt < CLAIM_STALE_MS) {
        return { result: fail(409, "EMIRATES_ID_VERIFICATION_IN_USE") };
      }
      const claimed = { ...rec, claimedAt: now };
      return { write: claimed, result: ok({ record: claimed }) };
    });
    // A missing/expired/someone-else's record is simply "not verified" here.
    if (!r.ok && r.error === "VERIFICATION_NOT_FOUND") return fail(400, "EMIRATES_ID_NOT_VERIFIED");
    return r;
  }

  private async release(userId: string, rec: EidRecord): Promise<void> {
    await this.update(userId, rec.id, (cur) =>
      cur.claimedAt === rec.claimedAt
        ? { write: { ...cur, claimedAt: undefined }, result: ok(null) }
        : { result: ok(null) }
    );
  }

  private async consume(rec: EidRecord): Promise<void> {
    const cur = await this.store.get(rec.id, rec.userId);
    if (cur && cur.claimedAt === rec.claimedAt) await this.store.delete(cur);
  }

  /** Everything a family-member save needs before it may store an Emirates ID:
   *  verification available, the ID not already on another member, and this
   *  user's verified, unclaimed record for that exact ID (claimed on success).
   *  On success the caller stores `emiratesId`/`dob`/`verification` (the card's
   *  date of birth wins over the form's), then calls commit() — or abort() if
   *  the save failed. */
  async gateFamilyEmiratesId(opts: {
    userId: string;
    verificationId: unknown;
    emiratesId: unknown;
    existingMembers?: Array<{ id?: string; emiratesId?: unknown }>;
    /** The member being edited, so it doesn't clash with itself */
    excludeMemberId?: string;
  }): Promise<Result<FamilyIdGate>> {
    const providers = this.providers();
    if (!providers) return fail(503, "VERIFICATION_UNAVAILABLE");

    const normalized = normalizeEmiratesId(opts.emiratesId);
    if (!normalized) return fail(400, "INVALID_EMIRATES_ID");

    const duplicate = (opts.existingMembers ?? []).some(
      (m) => m && m.id !== opts.excludeMemberId && normalizeEmiratesId(m.emiratesId) === normalized
    );
    if (duplicate) return fail(409, "EMIRATES_ID_ALREADY_ADDED");

    const claimed = await this.claim(opts.userId, opts.verificationId, normalized);
    if (!claimed.ok) return claimed;
    const rec = claimed.data.record;

    return ok({
      emiratesId: rec.emiratesId,
      dob: rec.dob,
      verification: {
        verifiedAt: new Date(this.now()).toISOString(),
        method: providers.lookup.isMock ? ("mock" as const) : ("provider" as const),
        isAdult: rec.isAdult,
        otpVerified: rec.isAdult,
      },
      commit: () => this.consume(rec),
      abort: () => this.release(opts.userId, rec),
    });
  }
}

// ── Process-wide instance (Cosmos-backed) ───────────────────────────────────
let singleton: EidVerificationService | null = null;

export function getEidVerificationService(): EidVerificationService {
  return (singleton ??= new EidVerificationService({ store: new CosmosEidStore() }));
}

/** Tests inject a service with an in-memory store; pass null to reset. */
export function setEidVerificationServiceForTests(service: EidVerificationService | null): void {
  singleton = service;
}

export const gateFamilyEmiratesId = (opts: Parameters<EidVerificationService["gateFamilyEmiratesId"]>[0]) =>
  getEidVerificationService().gateFamilyEmiratesId(opts);
