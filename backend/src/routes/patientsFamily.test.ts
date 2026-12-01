// Run with: npm test   (no database, no SMS provider, no network)
//
// Drives the REAL POST/PUT /api/patients/family handlers over HTTP to prove the
// server — not just the app — refuses to save a family member with an Emirates
// ID unless that same user has a verified record for that same ID. Only login,
// the database and blob storage are stubbed.

import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "net";
import type { Server } from "http";

console.log = console.warn = console.error = () => undefined;

// ── Stubs, installed before the routers are loaded ──────────────────────────
function stubModule(relativeToThisFile: string, exports: unknown) {
  const path = require.resolve(relativeToThisFile);
  require.cache[path] = { id: path, filename: path, loaded: true, exports } as any;
}

/** Minimal in-memory stand-in for a Cosmos container. */
class FakeContainer {
  docs = new Map<string, any>();
  failNextUpsert = false;
  item(id: string) {
    return {
      read: async () => ({ resource: this.docs.has(id) ? structuredClone(this.docs.get(id)) : undefined }),
    };
  }
  items = {
    upsert: async (doc: any) => {
      if (this.failNextUpsert) {
        this.failNextUpsert = false;
        throw new Error("database unavailable");
      }
      this.docs.set(doc.id, structuredClone(doc));
      return { resource: doc };
    },
    query: () => ({ fetchAll: async () => ({ resources: [] }) }),
  };
}
const patients = new FakeContainer();

stubModule("../middleware/requireRole", {
  requireRole: () => (req: any, res: any, next: any) => {
    const userId = req.headers["x-test-user"];
    if (!userId) return res.status(401).json({ error: "unauthenticated" });
    req.session = { getUserId: () => userId };
    next();
  },
});
stubModule("../middleware/requireFeature", { requireFeature: () => (_req: any, _res: any, next: any) => next() });
stubModule("../config/blob", { uploadBlob: async () => "", deleteBlob: async () => undefined, generateSasUrl: () => "" });
stubModule(
  "../config/cosmos",
  new Proxy({}, {
    get: (_target, prop) => {
      if (typeof prop !== "string" || prop === "default" || prop === "__esModule" || prop === "then") return undefined;
      return prop === "patientsContainer" ? patients : new FakeContainer();
    },
  })
);

const express = require("express");
const { InMemoryEidStore } = require("../services/eidVerification/store");
const { EidVerificationService, setEidVerificationServiceForTests } = require("../services/eidVerification/service");
const verificationRouter = require("./familyIdVerification").default;
const patientsRouter = require("./patients").default;

const ADULT_ID = "784-1990-1234567-1";
const OTHER_ADULT_ID = "784-1985-2222222-2";
const MINOR_ID = `784-${new Date().getFullYear() - 5}-7654321-2`;
const PHONE = "0501234567";

let server: Server;
let base: string;

async function call(method: string, path: string, body?: unknown, user: string | null = "user-1") {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(user ? { "x-test-user": user } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}

/** Runs the real verification endpoints and returns a verified verificationId. */
async function verify(emiratesId: string, user = "user-1") {
  const read = await call("POST", "/api/family-id-verification/read", { emiratesId, phone: PHONE, dob: "15/05/1990" }, user);
  assert.equal(read.status, 200);
  if (!read.body.verified) {
    const send = await call("POST", "/api/family-id-verification/otp/send", { verificationId: read.body.verificationId }, user);
    const ok = await call(
      "POST",
      "/api/family-id-verification/otp/verify",
      { verificationId: read.body.verificationId, code: send.body.devOtpCode },
      user
    );
    assert.equal(ok.status, 200);
  }
  return { verificationId: read.body.verificationId as string, dob: read.body.dob as string };
}

const members = (user = "user-1") => (patients.docs.get(user)?.familyMembers ?? []) as any[];

test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/family-id-verification", verificationRouter);
  app.use("/api/patients", patientsRouter);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.after(() => {
  server.close();
  delete process.env.EID_VERIFICATION_MOCK;
  setEidVerificationServiceForTests(null);
});

test.beforeEach(() => {
  process.env.EID_VERIFICATION_MOCK = "true";
  setEidVerificationServiceForTests(new EidVerificationService({ store: new InMemoryEidStore() }));
  patients.docs.clear();
  patients.docs.set("user-1", { id: "user-1", familyMembers: [] });
  patients.docs.set("user-2", { id: "user-2", familyMembers: [] });
});

// ── Adding a member ─────────────────────────────────────────────────────────

test("POST refuses an Emirates ID that was never verified, and saves nothing", async () => {
  const r = await call("POST", "/api/patients/family", { fullName: "Test Person", emiratesId: ADULT_ID });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, "EMIRATES_ID_NOT_VERIFIED");
  assert.equal(members().length, 0);
});

test("POST refuses an adult whose code hasn't been entered yet", async () => {
  const read = await call("POST", "/api/family-id-verification/read", { emiratesId: ADULT_ID, phone: PHONE });
  const r = await call("POST", "/api/patients/family", {
    fullName: "Test Person", emiratesId: ADULT_ID, eidVerificationId: read.body.verificationId,
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, "EMIRATES_ID_OTP_PENDING");
  assert.equal(members().length, 0);
});

test("POST refuses a verification for a different ID, or someone else's verification", async () => {
  const { verificationId } = await verify(ADULT_ID);

  const wrongId = await call("POST", "/api/patients/family", {
    fullName: "Test Person", emiratesId: OTHER_ADULT_ID, eidVerificationId: verificationId,
  });
  assert.equal(wrongId.status, 400);
  assert.equal(wrongId.body.error, "EMIRATES_ID_NOT_VERIFIED");

  const stolen = await call("POST", "/api/patients/family", {
    fullName: "Test Person", emiratesId: ADULT_ID, eidVerificationId: verificationId,
  }, "user-2");
  assert.equal(stolen.status, 400);
  assert.equal(stolen.body.error, "EMIRATES_ID_NOT_VERIFIED");

  assert.equal(members().length + members("user-2").length, 0);
});

test("POST saves a verified adult, stores the CARD's date of birth, and spends the verification", async () => {
  const { verificationId, dob } = await verify(ADULT_ID);
  const r = await call("POST", "/api/patients/family", {
    fullName: "Test Person",
    emiratesId: "784199012345671", // un-dashed — gets normalised
    dob: "01/01/2000", // the form's date — must lose to the card's
    eidVerificationId: verificationId,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.member.emiratesId, ADULT_ID);
  assert.equal(r.body.member.dob, dob);
  assert.equal(r.body.member.emiratesIdVerification.otpVerified, true);
  assert.equal(r.body.member.emiratesIdVerification.method, "mock");
  assert.equal(members().length, 1);

  // Replaying while that member still exists is refused as a duplicate…
  const replay = await call("POST", "/api/patients/family", {
    fullName: "Someone Else", emiratesId: ADULT_ID, eidVerificationId: verificationId,
  });
  assert.equal(replay.status, 409);
  assert.equal(replay.body.error, "EMIRATES_ID_ALREADY_ADDED");
  assert.equal(members().length, 1);

  // …and once that member is gone, the verification itself is still spent.
  assert.equal((await call("DELETE", `/api/patients/family/${r.body.member.id}`)).status, 200);
  assert.equal(members().length, 0);
  const spent = await call("POST", "/api/patients/family", {
    fullName: "Someone Else", emiratesId: ADULT_ID, eidVerificationId: verificationId,
  });
  assert.equal(spent.status, 400, "a verification can't be used twice");
  assert.equal(spent.body.error, "EMIRATES_ID_NOT_VERIFIED");
  assert.equal(members().length, 0);
});

test("POST can't be tricked into trusting a client-supplied verification record", async () => {
  const r = await call("POST", "/api/patients/family", {
    fullName: "Test Person",
    emiratesId: ADULT_ID,
    emiratesIdVerification: { verifiedAt: "2026-01-01", method: "mock", isAdult: true, otpVerified: true },
  });
  assert.equal(r.status, 400);
  assert.equal(members().length, 0);
});

test("POST: a verified under-18 saves without any code", async () => {
  const { verificationId } = await verify(MINOR_ID);
  const r = await call("POST", "/api/patients/family", {
    fullName: "Young Person", emiratesId: MINOR_ID, eidVerificationId: verificationId,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.member.emiratesIdVerification.isAdult, false);
});

test("POST: two simultaneous saves with one verification create exactly one member", async () => {
  const { verificationId } = await verify(ADULT_ID);
  const body = { fullName: "Test Person", emiratesId: ADULT_ID, eidVerificationId: verificationId };
  const [a, b] = await Promise.all([
    call("POST", "/api/patients/family", { ...body, idempotencyKey: "a" }),
    call("POST", "/api/patients/family", { ...body, idempotencyKey: "b" }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(members().length, 1);
});

test("POST: the same Emirates ID can't be added to two members", async () => {
  const first = await verify(ADULT_ID);
  assert.equal((await call("POST", "/api/patients/family", {
    fullName: "First", emiratesId: ADULT_ID, eidVerificationId: first.verificationId,
  })).status, 200);

  const second = await verify(ADULT_ID);
  const dup = await call("POST", "/api/patients/family", {
    fullName: "Second", emiratesId: ADULT_ID, eidVerificationId: second.verificationId,
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error, "EMIRATES_ID_ALREADY_ADDED");
  assert.equal(members().length, 1);
});

test("POST: if saving fails, the verification isn't lost — the retry works", async () => {
  const { verificationId } = await verify(ADULT_ID);
  const body = { fullName: "Test Person", emiratesId: ADULT_ID, eidVerificationId: verificationId };
  patients.failNextUpsert = true;
  const failed = await call("POST", "/api/patients/family", body);
  assert.equal(failed.status, 500);
  assert.equal(members().length, 0);

  const retry = await call("POST", "/api/patients/family", body);
  assert.equal(retry.status, 200);
  assert.equal(members().length, 1);
});

test("POST: a member without an Emirates ID still saves (the ID is optional)", async () => {
  const r = await call("POST", "/api/patients/family", { fullName: "No ID Person" });
  assert.equal(r.status, 200);
  assert.equal(members().length, 1);
});

// ── When verification isn't available ───────────────────────────────────────

test("with verification off, POST refuses an Emirates ID (503) instead of quietly saving it unverified", async () => {
  delete process.env.EID_VERIFICATION_MOCK;
  const r = await call("POST", "/api/patients/family", { fullName: "Test Person", emiratesId: ADULT_ID, eidVerificationId: "anything" });
  assert.equal(r.status, 503);
  assert.equal(r.body.error, "VERIFICATION_UNAVAILABLE");
  assert.equal(members().length, 0);

  const noId = await call("POST", "/api/patients/family", { fullName: "No ID Person" });
  assert.equal(noId.status, 200, "members without an ID are unaffected");
});

// ── Editing a member ────────────────────────────────────────────────────────

async function addMemberWithId() {
  const { verificationId, dob } = await verify(ADULT_ID);
  const r = await call("POST", "/api/patients/family", { fullName: "Test Person", emiratesId: ADULT_ID, eidVerificationId: verificationId });
  assert.equal(r.status, 200);
  return { id: r.body.member.id as string, dob };
}

test("PUT: changing the ID needs a fresh verification of the NEW id", async () => {
  const { id } = await addMemberWithId();

  const unverified = await call("PUT", `/api/patients/family/${id}`, { emiratesId: OTHER_ADULT_ID });
  assert.equal(unverified.status, 400);
  assert.equal(unverified.body.error, "EMIRATES_ID_NOT_VERIFIED");
  assert.equal(members()[0].emiratesId, ADULT_ID, "unchanged");

  const fresh = await verify(OTHER_ADULT_ID);
  const ok = await call("PUT", `/api/patients/family/${id}`, { emiratesId: OTHER_ADULT_ID, eidVerificationId: fresh.verificationId });
  assert.equal(ok.status, 200);
  assert.equal(members()[0].emiratesId, OTHER_ADULT_ID);
  assert.equal(members()[0].emiratesIdVerification.otpVerified, true);
});

test("PUT: a verified ID's date of birth can't be edited afterwards", async () => {
  const { id, dob } = await addMemberWithId();
  const r = await call("PUT", `/api/patients/family/${id}`, { emiratesId: ADULT_ID, dob: "01/01/2015", fullName: "Renamed" });
  assert.equal(r.status, 200);
  assert.equal(members()[0].dob, dob, "the card's DOB stays");
  assert.equal(members()[0].fullName, "Renamed", "other fields still update");
});

test("PUT: clearing the ID is allowed and drops its verification; with verification off, setting one is refused", async () => {
  const { id } = await addMemberWithId();
  assert.equal((await call("PUT", `/api/patients/family/${id}`, { emiratesId: "" })).status, 200);
  assert.equal(members()[0].emiratesIdVerification, undefined);

  delete process.env.EID_VERIFICATION_MOCK;
  const r = await call("PUT", `/api/patients/family/${id}`, { emiratesId: OTHER_ADULT_ID, eidVerificationId: "x" });
  assert.equal(r.status, 503);
  assert.equal(r.body.error, "VERIFICATION_UNAVAILABLE");
});

test("PUT: can't write the verification record directly", async () => {
  const added = await call("POST", "/api/patients/family", { fullName: "No ID Person" });
  const id = added.body.member.id;
  const r = await call("PUT", `/api/patients/family/${id}`, {
    emiratesIdVerification: { verifiedAt: "2026-01-01", method: "mock", isAdult: true, otpVerified: true },
  });
  assert.equal(r.status, 200);
  assert.equal(members()[0].emiratesIdVerification, undefined, "client-supplied verification is ignored");
});
