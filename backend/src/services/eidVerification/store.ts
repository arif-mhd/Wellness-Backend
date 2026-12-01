// Storage for Emirates ID verification records.
//
// Every write goes through an ETag check (Cosmos "If-Match"), which is what
// makes the OTP attempt counter, the resend cooldown and the single-use claim
// correct when several requests — or several Cloud Run instances — touch the
// same record at once: of two racing writers exactly one wins, and the other
// re-reads and tries again against the updated record.

export interface EidRecord {
  /** Deterministic per (user, Emirates ID) — see recordIdFor() in service.ts */
  id: string;
  /** Partition key. A record is only ever reachable with its owner's user id. */
  userId: string;
  /** Canonical 784-YYYY-NNNNNNN-N */
  emiratesId: string;
  /** dd/mm/yyyy, as read from the card */
  dob: string;
  age: number;
  isAdult: boolean;
  /** Registered mobile, digits only (needed to deliver the code) */
  mobile: string;
  /** True for under-18s straight away; for adults once the OTP is verified */
  verified: boolean;
  otpVerified: boolean;
  /** The OTP is stored as a hash, never in the clear */
  otp?: { hash: string; sentAt: number; expiresAt: number; attemptsLeft: number };
  /** Set while a family-member save has claimed this verification */
  claimedAt?: number;
  createdAt: number;
  /** Absolute expiry (ms). Cosmos TTL also removes the doc after 30 min idle. */
  expiresAt: number;
  /** Cosmos per-item TTL, seconds */
  ttl?: number;
  _etag?: string;
}

export interface EidStore {
  get(id: string, userId: string): Promise<EidRecord | null>;
  /** null if a record with this id already exists */
  create(rec: EidRecord): Promise<EidRecord | null>;
  /** Replaces only if rec._etag still matches; null if it doesn't (or the record is gone) */
  replace(rec: EidRecord): Promise<EidRecord | null>;
  /** Deletes only if rec._etag still matches */
  delete(rec: EidRecord): Promise<boolean>;
}

const SYSTEM_FIELDS = ["_rid", "_self", "_ts", "_attachments"];

function stripSystem<T extends Record<string, any>>(doc: T): T {
  const copy: Record<string, any> = { ...doc };
  for (const f of SYSTEM_FIELDS) delete copy[f];
  return copy as T;
}

/** Cosmos-backed store. The container is looked up lazily so importing this
 *  module (e.g. in tests) never needs Cosmos credentials. */
export class CosmosEidStore implements EidStore {
  private container() {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return (require("../../config/cosmos") as typeof import("../../config/cosmos")).eidVerificationsContainer;
  }

  async get(id: string, userId: string): Promise<EidRecord | null> {
    const { resource } = await this.container().item(id, userId).read<EidRecord>();
    return resource ?? null;
  }

  async create(rec: EidRecord): Promise<EidRecord | null> {
    try {
      const { resource } = await this.container().items.create<EidRecord>(stripSystem(rec));
      return resource ?? null;
    } catch (err: any) {
      if (err?.code === 409) return null;
      throw err;
    }
  }

  async replace(rec: EidRecord): Promise<EidRecord | null> {
    try {
      const { resource } = await this.container()
        .item(rec.id, rec.userId)
        .replace<EidRecord>(stripSystem(rec), {
          accessCondition: { type: "IfMatch", condition: rec._etag ?? "" },
        });
      return resource ?? null;
    } catch (err: any) {
      if (err?.code === 412 || err?.code === 404) return null;
      throw err;
    }
  }

  async delete(rec: EidRecord): Promise<boolean> {
    try {
      await this.container()
        .item(rec.id, rec.userId)
        .delete({ accessCondition: { type: "IfMatch", condition: rec._etag ?? "" } });
      return true;
    } catch (err: any) {
      if (err?.code === 412 || err?.code === 404) return false;
      throw err;
    }
  }
}

/** In-memory store with the same ETag semantics as Cosmos — for tests. Each
 *  call yields to the event loop first so concurrent callers genuinely
 *  interleave, which is what the race tests rely on. */
export class InMemoryEidStore implements EidStore {
  private docs = new Map<string, EidRecord>();
  private etagCounter = 0;

  constructor(private now: () => number = Date.now) {}

  private key(id: string, userId: string) {
    return `${userId}::${id}`;
  }

  private live(rec: EidRecord | undefined): EidRecord | null {
    // Emulates the Cosmos TTL: an expired doc is gone.
    return rec && rec.expiresAt > this.now() ? rec : null;
  }

  async get(id: string, userId: string): Promise<EidRecord | null> {
    await Promise.resolve();
    const rec = this.live(this.docs.get(this.key(id, userId)));
    return rec ? structuredClone(rec) : null;
  }

  async create(rec: EidRecord): Promise<EidRecord | null> {
    await Promise.resolve();
    const k = this.key(rec.id, rec.userId);
    if (this.live(this.docs.get(k))) return null;
    const saved = { ...structuredClone(rec), _etag: `e${++this.etagCounter}` };
    this.docs.set(k, saved);
    return structuredClone(saved);
  }

  async replace(rec: EidRecord): Promise<EidRecord | null> {
    await Promise.resolve();
    const k = this.key(rec.id, rec.userId);
    const cur = this.docs.get(k);
    if (!cur || cur._etag !== rec._etag) return null;
    const saved = { ...structuredClone(rec), _etag: `e${++this.etagCounter}` };
    this.docs.set(k, saved);
    return structuredClone(saved);
  }

  async delete(rec: EidRecord): Promise<boolean> {
    await Promise.resolve();
    const k = this.key(rec.id, rec.userId);
    const cur = this.docs.get(k);
    if (!cur || cur._etag !== rec._etag) return false;
    this.docs.delete(k);
    return true;
  }

  /** Test helper: every stored document as JSON text. */
  dumpAll(): string {
    return JSON.stringify([...this.docs.values()]);
  }
}
