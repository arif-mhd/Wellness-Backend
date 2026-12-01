// Run with: npm test   (no database, no SMS provider, no network)
//
// Drives the real /api/family-id-verification routes over HTTP, with only the
// login middleware and the database stubbed.

import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "net";
import type { Server } from "http";

console.log = console.warn = console.error = () => undefined;

// ── Stubs, installed before the router is loaded ────────────────────────────
function stubModule(relativeToThisFile: string, exports: Record<string, unknown>) {
  const path = require.resolve(relativeToThisFile);
  require.cache[path] = { id: path, filename: path, loaded: true, exports } as any;
}
// Login stub: the user is whoever the x-test-user header says.
stubModule("../middleware/requireRole", {
  requireRole: () => (req: any, res: any, next: any) => {
    const userId = req.headers["x-test-user"];
    if (!userId) return res.status(401).json({ error: "unauthenticated" });
    req.session = { getUserId: () => userId };
    next();
  },
});

const express = require("express");
const { InMemoryEidStore } = require("../services/eidVerification/store");
const { EidVerificationService, setEidVerificationServiceForTests } = require("../services/eidVerification/service");
const router = require("./familyIdVerification").default;

const ADULT_ID = "784-1990-1234567-1";
const MINOR_ID = `784-${new Date().getFullYear() - 5}-7654321-2`;
const PHONE = "0501234567";

let server: Server;
let base: string;

async function call(path: string, body: unknown, user: string | null = "user-1") {
  const res = await fetch(`${base}/api/family-id-verification${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(user ? { "x-test-user": user } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}

function setFlag(on: boolean) {
  if (on) process.env.EID_VERIFICATION_MOCK = "true";
  else delete process.env.EID_VERIFICATION_MOCK;
}

test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/family-id-verification", router);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.after(() => {
  server.close();
  setFlag(false);
  setEidVerificationServiceForTests(null);
});

test.beforeEach(() => {
  setFlag(true);
  // A fresh, in-memory store for every test — no database involved.
  setEidVerificationServiceForTests(new EidVerificationService({ store: new InMemoryEidStore() }));
});

test("adult flow: read → send code → wrong code → right code, with no message sent", async () => {
  const read = await call("/read", { emiratesId: ADULT_ID, phone: PHONE, dob: "15/05/1990" });
  assert.equal(read.status, 200);
  assert.equal(read.body.isAdult, true);
  assert.equal(read.body.requiresOtp, true);
  assert.equal(read.body.verified, false);
  assert.equal(read.body.dob, "15/05/1990");
  assert.equal(read.body.mock, true);
  assert.equal(read.body.registeredMobile, "•••• 4567", "only the masked mobile is returned");
  assert.ok(!JSON.stringify(read.body).includes(PHONE), "the full number is never returned");

  const send = await call("/otp/send", { verificationId: read.body.verificationId });
  assert.equal(send.status, 200);
  assert.equal(send.body.sent, true);
  assert.equal(send.body.expiresInSeconds, 300);
  assert.match(send.body.devOtpCode, /^\d{6}$/, "the mock hands the code back so it can be tested without a message");
  const code: string = send.body.devOtpCode;
  const wrong = code === "000000" ? "111111" : "000000";

  const bad = await call("/otp/verify", { verificationId: read.body.verificationId, code: wrong });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body, { verified: false, reason: "INVALID_CODE", attemptsLeft: 4 });

  const good = await call("/otp/verify", { verificationId: read.body.verificationId, code });
  assert.equal(good.status, 200);
  assert.deepEqual(good.body, { verified: true });
});

test("an under-18 comes back verified and is told no code is needed", async () => {
  const read = await call("/read", { emiratesId: MINOR_ID });
  assert.equal(read.status, 200);
  assert.equal(read.body.isAdult, false);
  assert.equal(read.body.verified, true);
  assert.equal(read.body.requiresOtp, false);
  assert.equal(read.body.registeredMobile, null);
  const send = await call("/otp/send", { verificationId: read.body.verificationId });
  assert.equal(send.status, 400);
  assert.equal(send.body.error, "OTP_NOT_REQUIRED");
});

test("bad input gets the same error codes as before", async () => {
  assert.deepEqual((await call("/read", { emiratesId: "12345" })).body, { error: "INVALID_EMIRATES_ID" });
  const unreadable = await call("/read", { emiratesId: "784-2999-1234567-1", phone: PHONE });
  assert.equal(unreadable.status, 422);
  assert.equal(unreadable.body.error, "UNREADABLE_EMIRATES_ID");
  const noMobile = await call("/read", { emiratesId: ADULT_ID });
  assert.equal(noMobile.status, 400);
  assert.equal(noMobile.body.error, "MOBILE_REQUIRED");
  const missing = await call("/otp/send", { verificationId: "nope" });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, "VERIFICATION_NOT_FOUND");
});

test("the resend cooldown and the attempt limit answer 429 with the same shapes", async () => {
  const read = await call("/read", { emiratesId: ADULT_ID, phone: PHONE });
  const verificationId = read.body.verificationId;
  const send = await call("/otp/send", { verificationId });
  const tooSoon = await call("/otp/send", { verificationId });
  assert.equal(tooSoon.status, 429);
  assert.equal(tooSoon.body.error, "TOO_SOON");
  assert.ok(tooSoon.body.retryAfter > 0 && tooSoon.body.retryAfter <= 60);

  const wrong = send.body.devOtpCode === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) await call("/otp/verify", { verificationId, code: wrong });
  const locked = await call("/otp/verify", { verificationId, code: send.body.devOtpCode });
  assert.equal(locked.status, 429);
  assert.deepEqual(locked.body, { verified: false, reason: "TOO_MANY_ATTEMPTS" });
});

test("one user can't use another user's verification", async () => {
  const read = await call("/read", { emiratesId: ADULT_ID, phone: PHONE }, "user-1");
  const stolen = await call("/otp/send", { verificationId: read.body.verificationId }, "user-2");
  assert.equal(stolen.status, 404);
  assert.equal(stolen.body.error, "VERIFICATION_NOT_FOUND");
});

test("needs a logged-in patient", async () => {
  const r = await call("/read", { emiratesId: ADULT_ID, phone: PHONE }, null);
  assert.equal(r.status, 401);
});

test("when the mock is off, every route says 'not available yet' (503) and nothing runs", async () => {
  setFlag(false);
  for (const [path, body] of [
    ["/read", { emiratesId: ADULT_ID, phone: PHONE }],
    ["/otp/send", { verificationId: "x" }],
    ["/otp/verify", { verificationId: "x", code: "123456" }],
  ] as const) {
    const r = await call(path, body);
    assert.equal(r.status, 503, path);
    assert.deepEqual(r.body, { error: "VERIFICATION_UNAVAILABLE" }, path);
  }
});
