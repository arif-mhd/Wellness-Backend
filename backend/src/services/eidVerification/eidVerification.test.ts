// Run with: npm test   (no database, no SMS provider, no network)
//
// Everything here uses synthetic Emirates IDs / phone numbers, an in-memory
// store with Cosmos' ETag semantics, and an SMS provider that just records what
// it was asked to send — so nothing real is ever messaged.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { join } from "path";
import { InMemoryEidStore } from "./store";
import { EidVerificationService, OTP_MAX_ATTEMPTS, recordIdFor } from "./service";
import { EidProviders, MockIdLookup, MockSms, SmsProvider, resolveEidProviders } from "./providers";

// The service logs a few generic status lines; keep test output readable. (The
// logging tests below install their own capture and check what those lines hold.)
console.log = console.warn = console.error = () => undefined;

const ADULT_ID = "784-1990-1234567-1"; // born 1990 → adult
const MINOR_ID = "784-2016-7654321-2"; // born 2016 → under 18 on the test clock
const PHONE = "0501234567";
const ADULT_DOB = "15/05/1990";

function setup() {
  const clock = { t: Date.UTC(2026, 5, 15, 12, 0, 0) };
  const store = new InMemoryEidStore(() => clock.t);
  const sent: Array<{ mobile: string; code: string }> = [];
  const sms: SmsProvider = {
    isMock: true,
    async sendOtp(input) {
      sent.push(input);
      return {};
    },
  };
  const providers: EidProviders = { lookup: new MockIdLookup(), sms };
  // Each call is a separate "instance": its own service object, one shared store.
  const instance = () => new EidVerificationService({ store, providers: () => providers, now: () => clock.t });
  return { clock, store, sent, instance, providers };
}

async function readAdult(svc: EidVerificationService, userId = "user-1") {
  const r = await svc.read(userId, { emiratesId: ADULT_ID, phone: PHONE, dob: ADULT_DOB });
  assert.ok(r.ok, "read should succeed");
  return r.data;
}

function captureConsole() {
  const lines: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
  const grab = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  console.log = console.warn = console.error = console.info = console.debug = grab;
  return { lines, restore: () => Object.assign(console, orig) };
}

// ── 1. Persistence ───────────────────────────────────────────────────────────

test("a verification made on one instance works on another, and after a restart", async () => {
  const { sent, instance } = setup();
  const a = instance();
  const b = instance();
  const { verificationId } = await readAdult(a);

  assert.ok((await b.sendOtp("user-1", verificationId)).ok, "another instance can send the code");
  assert.ok((await a.verifyOtp("user-1", verificationId, sent[0].code)).ok, "and the first can verify it");

  const afterRestart = instance(); // a new process: nothing in memory, only the store
  const gate = await afterRestart.gateFamilyEmiratesId({ userId: "user-1", verificationId, emiratesId: ADULT_ID });
  assert.ok(gate.ok, "the verification survives a restart");
});

test("a verification expires after 30 minutes", async () => {
  const { clock, sent, instance } = setup();
  const svc = instance();
  const { verificationId } = await readAdult(svc);
  await svc.sendOtp("user-1", verificationId);
  await svc.verifyOtp("user-1", verificationId, sent[0].code);

  clock.t += 31 * 60 * 1000;

  const send = await svc.sendOtp("user-1", verificationId);
  assert.ok(!send.ok && send.status === 404 && send.error === "VERIFICATION_NOT_FOUND");
  const gate = await svc.gateFamilyEmiratesId({ userId: "user-1", verificationId, emiratesId: ADULT_ID });
  assert.ok(!gate.ok && gate.error === "EMIRATES_ID_NOT_VERIFIED");
});

test("another user cannot reach a verification that isn't theirs", async () => {
  const { instance } = setup();
  const svc = instance();
  const { verificationId } = await readAdult(svc, "user-1");
  const send = await svc.sendOtp("user-2", verificationId);
  assert.ok(!send.ok && send.status === 404);
  const verify = await svc.verifyOtp("user-2", verificationId, "123456");
  assert.ok(!verify.ok && verify.status === 404);
});

// ── 2. The OTP ───────────────────────────────────────────────────────────────

test("the OTP is a six-digit code from crypto.randomInt, and is stored only as a hash", async () => {
  const { clock, store, sent, instance, providers } = setup();
  const svc = instance();
  const { verificationId } = await readAdult(svc);

  for (let i = 0; i < 15; i++) {
    const r = await svc.sendOtp("user-1", verificationId);
    assert.ok(r.ok);
    clock.t += 61 * 1000; // past the resend cooldown
  }
  const codes = sent.map((s) => s.code);
  for (const c of codes) assert.match(c, /^\d{6}$/);
  assert.ok(codes.every((c) => Number(c) >= 100000), "never a leading zero / short code");
  assert.ok(new Set(codes).size > 1, "codes vary");

  // With a known code, check it isn't stored in the clear (a random code could
  // by chance appear inside the hash text, so use a fixed one here).
  const fixed = new EidVerificationService({ store, providers: () => providers, now: () => clock.t, newCode: () => "493817" });
  const other = await fixed.read("user-2", { emiratesId: ADULT_ID, phone: PHONE, dob: ADULT_DOB });
  assert.ok(other.ok);
  assert.ok((await fixed.sendOtp("user-2", other.data.verificationId)).ok);
  assert.equal(sent[sent.length - 1].code, "493817");
  assert.ok(!store.dumpAll().includes("493817"), "the plain code is never stored");

  for (const file of ["service.ts", "providers.ts"]) {
    const src = readFileSync(join(__dirname, file), "utf8");
    assert.ok(!src.includes("Math.random"), `${file} must not use Math.random`);
  }
});

// ── 3. Attempt limit and resend cooldown ─────────────────────────────────────

test("five wrong codes lock verification, even for the right code, and re-reading doesn't reset it", async () => {
  const { sent, instance } = setup();
  const a = instance();
  const b = instance();
  const { verificationId } = await readAdult(a);
  await a.sendOtp("user-1", verificationId);
  const right = sent[0].code;
  const wrong = right === "000000" ? "111111" : "000000";

  const seen: unknown[] = [];
  for (let i = 0; i < OTP_MAX_ATTEMPTS; i++) {
    // alternate instances: the counter is shared, not per-instance
    const r = await (i % 2 ? a : b).verifyOtp("user-1", verificationId, wrong);
    assert.ok(!r.ok && r.status === 400);
    seen.push(r.body?.attemptsLeft);
  }
  assert.deepEqual(seen, [4, 3, 2, 1, 0]);

  const locked = await a.verifyOtp("user-1", verificationId, right);
  assert.ok(!locked.ok && locked.status === 429 && locked.error === "TOO_MANY_ATTEMPTS");

  // Reading the ID again must hand back the SAME record with its counters.
  const again = await readAdult(b);
  assert.equal(again.verificationId, verificationId);
  const stillLocked = await b.verifyOtp("user-1", verificationId, right);
  assert.ok(!stillLocked.ok && stillLocked.status === 429, "re-reading did not reset the attempt limit");
});

test("concurrent wrong guesses are counted exactly — nobody gets extra attempts", async () => {
  const { sent, instance } = setup();
  const svc = instance();
  const { verificationId } = await readAdult(svc);
  await svc.sendOtp("user-1", verificationId);
  const wrong = sent[0].code === "000000" ? "111111" : "000000";

  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) => instance().verifyOtp("user-1", verificationId, wrong))
  );
  const counted = results
    .filter((r) => !r.ok && r.body?.attemptsLeft !== undefined)
    .map((r) => (r as any).body.attemptsLeft as number)
    .sort();
  const refused = results.filter((r) => !r.ok && r.status === 429 && r.body?.attemptsLeft === undefined);

  assert.deepEqual(counted, [0, 1, 2, 3, 4], "exactly five guesses were counted, once each");
  assert.equal(refused.length, 3, "the other three were refused");
});

test("the resend cooldown holds across instances and can't be reset by re-reading", async () => {
  const { clock, sent, instance } = setup();
  const a = instance();
  const b = instance();
  const { verificationId } = await readAdult(a);

  assert.ok((await a.sendOtp("user-1", verificationId)).ok);
  const tooSoon = await b.sendOtp("user-1", verificationId);
  assert.ok(!tooSoon.ok && tooSoon.status === 429 && tooSoon.error === "TOO_SOON");
  assert.ok(typeof tooSoon.body?.retryAfter === "number");

  await readAdult(b); // reading again must not hand out a fresh cooldown
  const stillTooSoon = await a.sendOtp("user-1", verificationId);
  assert.ok(!stillTooSoon.ok && stillTooSoon.error === "TOO_SOON");
  assert.equal(sent.length, 1);

  clock.t += 61 * 1000;
  assert.ok((await b.sendOtp("user-1", verificationId)).ok, "allowed again after the cooldown");
  assert.equal(sent.length, 2);
});

test("two simultaneous sends deliver exactly one message", async () => {
  const { sent, instance } = setup();
  const svc = instance();
  const { verificationId } = await readAdult(svc);
  const results = await Promise.all([instance().sendOtp("user-1", verificationId), instance().sendOtp("user-1", verificationId)]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => !r.ok && r.error === "TOO_SOON").length, 1);
  assert.equal(sent.length, 1);
});

test("if the SMS provider fails, the user isn't left in a cooldown for a code they never got", async () => {
  const { clock, store } = setup();
  let fail = true;
  const sms: SmsProvider = {
    isMock: true,
    async sendOtp() {
      if (fail) throw new Error("provider down");
      return {};
    },
  };
  const svc = new EidVerificationService({
    store,
    providers: () => ({ lookup: new MockIdLookup(), sms }),
    now: () => clock.t,
  });
  const quiet = captureConsole();
  try {
    const { verificationId } = await readAdult(svc);
    const first = await svc.sendOtp("user-1", verificationId);
    assert.ok(!first.ok && first.status === 502 && first.error === "OTP_SEND_FAILED");
    fail = false;
    const retry = await svc.sendOtp("user-1", verificationId);
    assert.ok(retry.ok, "retry works immediately, no TOO_SOON");
  } finally {
    quiet.restore();
  }
});

// ── 4. Under-18s ─────────────────────────────────────────────────────────────

test("an under-18 is verified straight away and needs no code", async () => {
  const { instance } = setup();
  const svc = instance();
  const r = await svc.read("user-1", { emiratesId: MINOR_ID });
  assert.ok(r.ok);
  assert.equal(r.data.isAdult, false);
  assert.equal(r.data.verified, true);
  assert.equal(r.data.requiresOtp, false);
  assert.equal(r.data.registeredMobile, null);
  const send = await svc.sendOtp("user-1", r.data.verificationId);
  assert.ok(!send.ok && send.error === "OTP_NOT_REQUIRED");
  const gate = await svc.gateFamilyEmiratesId({ userId: "user-1", verificationId: r.data.verificationId, emiratesId: MINOR_ID });
  assert.ok(gate.ok && gate.data.verification.isAdult === false);
});

test("an adult must supply a mobile (the mock's stand-in for the registered one)", async () => {
  const { instance } = setup();
  const r = await instance().read("user-1", { emiratesId: ADULT_ID, dob: ADULT_DOB });
  assert.ok(!r.ok && r.status === 400 && r.error === "MOBILE_REQUIRED");
});

// ── 5. The server-side check a family-member save depends on ─────────────────

async function verifiedAdult(svc: EidVerificationService, sent: Array<{ code: string }>, userId = "user-1") {
  const { verificationId } = await readAdult(svc, userId);
  await svc.sendOtp(userId, verificationId);
  await svc.verifyOtp(userId, verificationId, sent[sent.length - 1].code);
  return verificationId;
}

test("the save gate only accepts this user's verified record for that exact ID", async () => {
  const { sent, instance } = setup();
  const svc = instance();

  // No verification at all
  let g = await svc.gateFamilyEmiratesId({ userId: "user-1", verificationId: undefined, emiratesId: ADULT_ID });
  assert.ok(!g.ok && g.status === 400 && g.error === "EMIRATES_ID_NOT_VERIFIED");

  // Adult who hasn't entered the code yet
  const { verificationId: pending } = await readAdult(svc);
  g = await svc.gateFamilyEmiratesId({ userId: "user-1", verificationId: pending, emiratesId: ADULT_ID });
  assert.ok(!g.ok && g.error === "EMIRATES_ID_OTP_PENDING");

  // Verified — but for a different ID than the one being saved
  const vid = await verifiedAdult(svc, sent);
  g = await svc.gateFamilyEmiratesId({ userId: "user-1", verificationId: vid, emiratesId: "784-1985-1111111-1" });
  assert.ok(!g.ok && g.error === "EMIRATES_ID_NOT_VERIFIED");

  // Verified by someone else
  g = await svc.gateFamilyEmiratesId({ userId: "user-2", verificationId: vid, emiratesId: ADULT_ID });
  assert.ok(!g.ok && g.error === "EMIRATES_ID_NOT_VERIFIED");

  // Malformed ID
  g = await svc.gateFamilyEmiratesId({ userId: "user-1", verificationId: vid, emiratesId: "not-an-id" });
  assert.ok(!g.ok && g.error === "INVALID_EMIRATES_ID");

  // The right user, the right ID, in a different format
  g = await svc.gateFamilyEmiratesId({ userId: "user-1", verificationId: vid, emiratesId: "784199012345671" });
  assert.ok(g.ok);
});

test("a verification is single-use: simultaneous saves can't both use it, and a failed save can retry", async () => {
  const { sent, instance } = setup();
  const svc = instance();
  const vid = await verifiedAdult(svc, sent);
  const args = { userId: "user-1", verificationId: vid, emiratesId: ADULT_ID };

  const [one, two] = await Promise.all([instance().gateFamilyEmiratesId(args), instance().gateFamilyEmiratesId(args)]);
  assert.equal([one, two].filter((g) => g.ok).length, 1, "exactly one save wins");
  const loser = [one, two].find((g) => !g.ok)!;
  assert.ok(!loser.ok && loser.status === 409 && loser.error === "EMIRATES_ID_VERIFICATION_IN_USE");

  const winner = ([one, two].find((g) => g.ok) as any).data;
  await winner.abort(); // the save failed → freed for a retry
  const retry = await svc.gateFamilyEmiratesId(args);
  assert.ok(retry.ok, "after a failed save the same verification can be used again");

  await (retry as any).data.commit(); // saved → spent
  const replay = await svc.gateFamilyEmiratesId(args);
  assert.ok(!replay.ok && replay.error === "EMIRATES_ID_NOT_VERIFIED", "once used it cannot be used again");
});

test("a claim abandoned by a crashed request frees itself", async () => {
  const { clock, sent, instance } = setup();
  const svc = instance();
  const vid = await verifiedAdult(svc, sent);
  const args = { userId: "user-1", verificationId: vid, emiratesId: ADULT_ID };
  assert.ok((await svc.gateFamilyEmiratesId(args)).ok); // claimed, never committed or aborted
  const blocked = await svc.gateFamilyEmiratesId(args);
  assert.ok(!blocked.ok && blocked.error === "EMIRATES_ID_VERIFICATION_IN_USE");
  clock.t += 61 * 1000;
  assert.ok((await svc.gateFamilyEmiratesId(args)).ok);
});

test("the same Emirates ID can't be added to two members", async () => {
  const { sent, instance } = setup();
  const svc = instance();
  const vid = await verifiedAdult(svc, sent);
  const dup = await svc.gateFamilyEmiratesId({
    userId: "user-1",
    verificationId: vid,
    emiratesId: ADULT_ID,
    existingMembers: [{ id: "m1", emiratesId: "784-1990-1234567-1" }],
  });
  assert.ok(!dup.ok && dup.status === 409 && dup.error === "EMIRATES_ID_ALREADY_ADDED");

  // …but a member editing their own ID doesn't clash with itself
  const self = await svc.gateFamilyEmiratesId({
    userId: "user-1",
    verificationId: vid,
    emiratesId: ADULT_ID,
    existingMembers: [{ id: "m1", emiratesId: "784-1990-1234567-1" }],
    excludeMemberId: "m1",
  });
  assert.ok(self.ok);
});

test("the card's date of birth is what gets stored", async () => {
  const { sent, instance } = setup();
  const svc = instance();
  const vid = await verifiedAdult(svc, sent);
  const g = await svc.gateFamilyEmiratesId({ userId: "user-1", verificationId: vid, emiratesId: ADULT_ID });
  assert.ok(g.ok);
  assert.equal(g.data.dob, ADULT_DOB);
  assert.equal(g.data.emiratesId, ADULT_ID);
  assert.deepEqual(
    { method: g.data.verification.method, isAdult: g.data.verification.isAdult, otpVerified: g.data.verification.otpVerified },
    { method: "mock", isAdult: true, otpVerified: true }
  );
});

// ── 6. The mock only runs while EID_VERIFICATION_MOCK=true ───────────────────

test("when verification isn't available, nothing works and nothing is stored", async () => {
  const { store } = setup();
  const off = new EidVerificationService({ store, providers: () => null, now: () => Date.now() });

  const read = await off.read("user-1", { emiratesId: ADULT_ID, phone: PHONE, dob: ADULT_DOB });
  assert.ok(!read.ok && read.status === 503 && read.error === "VERIFICATION_UNAVAILABLE");
  const send = await off.sendOtp("user-1", "x");
  assert.ok(!send.ok && send.status === 503);
  const verify = await off.verifyOtp("user-1", "x", "123456");
  assert.ok(!verify.ok && verify.status === 503);
  const gate = await off.gateFamilyEmiratesId({ userId: "user-1", verificationId: "x", emiratesId: ADULT_ID });
  assert.ok(!gate.ok && gate.status === 503 && gate.error === "VERIFICATION_UNAVAILABLE");
  assert.equal(store.dumpAll(), "[]");
});

test("the mock is on only when EID_VERIFICATION_MOCK is exactly 'true' — NODE_ENV is irrelevant", () => {
  const saved = { flag: process.env.EID_VERIFICATION_MOCK, env: process.env.NODE_ENV };
  try {
    for (const nodeEnv of ["production", "staging", "development", "test", undefined]) {
      if (nodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = nodeEnv;

      delete process.env.EID_VERIFICATION_MOCK;
      assert.equal(resolveEidProviders(), null, `off by default (NODE_ENV=${nodeEnv})`);
      for (const v of ["TRUE", "1", "yes", "false", ""]) {
        process.env.EID_VERIFICATION_MOCK = v;
        assert.equal(resolveEidProviders(), null, `"${v}" does not turn it on (NODE_ENV=${nodeEnv})`);
      }
      process.env.EID_VERIFICATION_MOCK = "true";
      assert.equal(resolveEidProviders()?.lookup.isMock, true, `on when "true" (NODE_ENV=${nodeEnv})`);
    }
  } finally {
    if (saved.flag === undefined) delete process.env.EID_VERIFICATION_MOCK; else process.env.EID_VERIFICATION_MOCK = saved.flag;
    if (saved.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.env;
  }
});

// ── 7. Logging ───────────────────────────────────────────────────────────────

async function runFlowCapturingLogs(nodeEnv: string) {
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = nodeEnv;
  const { clock, store } = setup();
  const svc = new EidVerificationService({
    store,
    providers: () => ({ lookup: new MockIdLookup(), sms: new MockSms() }),
    now: () => clock.t,
  });
  const cap = captureConsole();
  let code = "";
  try {
    const read = await svc.read("user-1", { emiratesId: ADULT_ID, phone: PHONE, dob: ADULT_DOB });
    assert.ok(read.ok);
    const send = await svc.sendOtp("user-1", read.data.verificationId);
    assert.ok(send.ok);
    code = (send.data as any).devOtpCode;
    await svc.verifyOtp("user-1", read.data.verificationId, "000000"); // a wrong guess
    await svc.verifyOtp("user-1", read.data.verificationId, code);
    await svc.read("user-1", { emiratesId: MINOR_ID });
  } finally {
    cap.restore();
    if (saved === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved;
  }
  return { logs: cap.lines.join("\n"), code };
}

function assertNoPersonalData(logs: string) {
  for (const secret of [ADULT_ID, ADULT_ID.replace(/-/g, ""), MINOR_ID, MINOR_ID.replace(/-/g, ""), ADULT_DOB, PHONE]) {
    assert.ok(!logs.includes(secret), `a log line contains "${secret}"`);
  }
}

test("logs never hold an Emirates ID, date of birth or phone number — and in production never the code", async () => {
  const prod = await runFlowCapturingLogs("production");
  assert.match(prod.code, /^\d{6}$/, "the mock still hands the code back to a tester");
  assert.ok(prod.logs.length > 0, "something is logged");
  assertNoPersonalData(prod.logs);
  assert.ok(!prod.logs.includes(prod.code), "production logs never contain the code");
});

test("outside production the mock prints the code to the terminal — and still no ID, date of birth or phone", async () => {
  const dev = await runFlowCapturingLogs("development");
  assertNoPersonalData(dev.logs);
  assert.ok(dev.logs.includes(dev.code), "the code is printed in the terminal so it can be tested without a message");
});
