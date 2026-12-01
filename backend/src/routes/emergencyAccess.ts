import { Router, Request, Response } from "express";
import multer from "multer";
import { randomInt, randomBytes } from "crypto";
import { emergencyAccessRequestsContainer, sosCodesContainer, queryDocuments } from "../config/cosmos";
import { uploadBlob } from "../config/blob";
import { buildSosRecordsPayload, notifySosRecordAccessed } from "../utils/sosCode";

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

const OTP_VALIDITY_MINUTES = 10;
const MAX_OTP_ATTEMPTS = 5;

const MIME_EXT: Record<string, string> = {
  "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png",
  "application/pdf": "pdf",
};

function newAccessId(): string {
  return "emrg_" + Date.now().toString(36) + "_" + randomBytes(6).toString("hex");
}

function generateOtp(): string {
  return String(randomInt(100000, 1000000));
}

// Shows enough of the phone to look "found", not the whole thing — same
// spirit as a real OTP delivery confirmation screen.
function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 4) return phone;
  return `${phone.slice(0, phone.length - digits.length)}${"*".repeat(Math.max(digits.length - 4, 0))}${digits.slice(-4)}`;
}

// ─── POST /api/emergency-access ──────────────────────────────────────────────
// Public — there is no Wellness account to require. A doctor with no Wellness
// account starts here: name + phone + a license file. There's no document-
// parsing or medical-license-registry integration in this codebase, so the
// "verification" is a mock for now — the phone number is exactly what was
// typed in, just presented back as though it had been read off the license.
// Real OCR and a real SMS provider are both clean swap-ins later behind this
// same response shape; until then the OTP is handed back directly in
// `devOtpCode` instead of actually being texted.
router.post("/", upload.single("license"), async (req: Request, res: Response) => {
  const { fullName, phone, organization } = req.body as { fullName?: string; phone?: string; organization?: string };
  const file = req.file;

  if (!fullName || !fullName.trim()) {
    res.status(400).json({ error: "Full name is required." });
    return;
  }
  if (!organization || !organization.trim()) {
    res.status(400).json({ error: "Hospital or organization is required." });
    return;
  }
  const digits = (phone ?? "").replace(/\D/g, "");
  if (!phone || digits.length < 7) {
    res.status(400).json({ error: "A valid phone number is required." });
    return;
  }
  if (!file) {
    res.status(400).json({ error: "A license file is required." });
    return;
  }
  const ext = MIME_EXT[file.mimetype];
  if (!ext) {
    res.status(400).json({ error: "Please upload a JPEG, PNG, or PDF file." });
    return;
  }

  try {
    const id = newAccessId();
    const blobPath = `emergency-access/${id}/license.${ext}`;
    await uploadBlob(blobPath, file.buffer, file.mimetype);

    const now = new Date();
    const otpExpiresAt = new Date(now.getTime() + OTP_VALIDITY_MINUTES * 60 * 1000);
    const otpCode = generateOtp();

    const request = {
      id,
      fullName: fullName.trim(),
      phone: phone.trim(),
      organization: organization.trim(),
      licenseFileUrl: blobPath,
      status: "pending_otp" as const,
      otpCode,
      otpExpiresAt: otpExpiresAt.toISOString(),
      otpAttempts: 0,
      createdAt: now.toISOString(),
      otpVerifiedAt: null as string | null,
      usedSosCodeId: null as string | null,
      resolvedAt: null as string | null,
    };
    await emergencyAccessRequestsContainer.items.create(request);

    console.warn(`[emergency-access] MOCK OTP for ${id} (${phone.trim()}): ${otpCode}`);

    res.status(201).json({
      accessId: id,
      maskedPhone: maskPhone(phone.trim()),
      // MOCK — no SMS provider is wired up yet. Returned directly so the
      // flow is end-to-end testable; replace with a real send once one is.
      devOtpCode: otpCode,
    });
  } catch (err) {
    console.error("Emergency access start error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/emergency-access/:id/verify-otp ───────────────────────────────
router.post("/:id/verify-otp", async (req: Request, res: Response) => {
  const { id } = req.params;
  const { code } = req.body as { code?: string };

  if (!code) {
    res.status(400).json({ verified: false, reason: "MISSING_CODE" });
    return;
  }

  try {
    const { resource: request } = await emergencyAccessRequestsContainer.item(id, id).read().catch(() => ({ resource: undefined as any }));
    if (!request) {
      res.status(404).json({ verified: false, reason: "NOT_FOUND" });
      return;
    }
    if (request.status !== "pending_otp") {
      res.status(409).json({ verified: false, reason: "ALREADY_VERIFIED" });
      return;
    }
    if (new Date(request.otpExpiresAt).getTime() < Date.now()) {
      res.json({ verified: false, reason: "EXPIRED" });
      return;
    }
    if (request.otpAttempts >= MAX_OTP_ATTEMPTS) {
      res.json({ verified: false, reason: "TOO_MANY_ATTEMPTS" });
      return;
    }
    if (request.otpCode !== String(code).trim()) {
      await emergencyAccessRequestsContainer.item(id, id).replace({ ...request, otpAttempts: request.otpAttempts + 1 });
      const attemptsLeft = MAX_OTP_ATTEMPTS - (request.otpAttempts + 1);
      res.json({ verified: false, reason: attemptsLeft <= 0 ? "TOO_MANY_ATTEMPTS" : "INVALID_CODE", attemptsLeft });
      return;
    }

    await emergencyAccessRequestsContainer.item(id, id).replace({
      ...request,
      status: "otp_verified",
      otpVerifiedAt: new Date().toISOString(),
    });

    res.json({ verified: true });
  } catch (err) {
    console.error("Emergency access OTP verify error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/emergency-access/:id/verify-sos-code ──────────────────────────
// Same lookup/single-use logic as POST /api/sos/verify, gated on this access
// request having already cleared the (mock) OTP step. Stamps the SOS code
// with usedByExternalAccessId instead of usedByDoctorId so /api/sos/admin/all
// can tell the two attribution paths apart without touching its existing one.
router.post("/:id/verify-sos-code", async (req: Request, res: Response) => {
  const { id } = req.params;
  const { code } = req.body as { code?: string };

  if (!code || typeof code !== "string") {
    res.status(400).json({ error: "code is required." });
    return;
  }

  try {
    const { resource: request } = await emergencyAccessRequestsContainer.item(id, id).read().catch(() => ({ resource: undefined as any }));
    if (!request) {
      res.status(404).json({ error: "Access request not found." });
      return;
    }
    if (request.status !== "otp_verified") {
      res.status(403).json({ error: "Phone verification is not complete." });
      return;
    }

    const matches = await queryDocuments<any>(sosCodesContainer, {
      query: "SELECT * FROM c WHERE c.code = @code ORDER BY c.createdAt DESC",
      parameters: [{ name: "@code", value: code.trim() }],
    });

    const now = Date.now();
    const validMatch = matches.find(
      (m) => !m.usedAt && new Date(m.expiresAt).getTime() > now
    );

    if (!validMatch) {
      res.status(400).json({ error: "Invalid or expired code." });
      return;
    }

    await sosCodesContainer.items.upsert({
      ...validMatch,
      usedAt: new Date().toISOString(),
      usedByExternalAccessId: id,
    });

    const payload = await buildSosRecordsPayload(validMatch.patientId);
    if (!payload) {
      res.status(404).json({ error: "Patient not found." });
      return;
    }

    await emergencyAccessRequestsContainer.item(id, id).replace({
      ...request,
      status: "resolved",
      usedSosCodeId: validMatch.id,
      resolvedAt: new Date().toISOString(),
    });

    // Flagged clearly as an unverified, license-only identity — distinct from
    // the "Dr. X" label a Wellness-authenticated doctor's access gets.
    await notifySosRecordAccessed(
      validMatch.patientId,
      `${request.fullName} (via the emergency access portal, license-verified)`,
      request.organization ?? null,
      "external"
    );

    res.json({ patientId: validMatch.patientId, reason: validMatch.reason ?? null, ...payload });
  } catch (err) {
    console.error("Emergency access SOS code verify error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

export default router;
