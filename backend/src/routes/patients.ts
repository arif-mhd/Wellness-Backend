import { Router, Request, Response } from "express";
import multer from "multer";
import SuperTokens, { getUser } from "supertokens-node";
import EmailPassword from "supertokens-node/recipe/emailpassword";
import UserRoles from "supertokens-node/recipe/userroles";
import Session from "supertokens-node/recipe/session";
import { requireRole } from "../middleware/requireRole";
import { requireFeature } from "../middleware/requireFeature";
import { resolveOrgIdForRegistration, resolveOrgId, getCountryConfigForOrgId } from "../utils/orgScope";
import { validateIdentityFieldPatterns } from "../config/countries";
import { markEmailVerified } from "../utils/markEmailVerified";
import { patientsContainer, otpCodesContainer } from "../config/cosmos";
import { uploadBlob, deleteBlob, generateSasUrl } from "../config/blob";
import { SessionRequest } from "supertokens-node/framework/express";
import { getAllProfiles } from "../utils/profile";
import { v4 as uuidv4 } from "uuid";
import { normalizeEmiratesId, gateFamilyEmiratesId } from "../services/eidVerification/service";

// Additional family members allowed per account (5 profiles total including
// the account holder). Mirrored client-side in services/profileService.ts —
// this check is the real enforcement; the frontend copy is only a pre-emptive
// prompt.
const MAX_ADDITIONAL_FAMILY_MEMBERS = 4;

// multer stores the uploaded file in memory as a Buffer
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB max
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) cb(null, true);
    else cb(new Error("Only image files are allowed"));
  },
});

const router = Router();

// ── POST /api/patients/register ─────────────────────────────────────────────
// Public — called from the patient app after the (mocked) OTP screen.
// Creates a SuperTokens EmailPassword account, assigns the "patient" role,
// and saves the core registration data to Cosmos DB.
router.post("/register", async (req: Request, res: Response) => {
  try {
    const { email, password, fullName, phone, dateOfBirth, gender, emiratesId, exrNumber, identityDocuments } =
      req.body;

    if (!email || !password || !fullName) {
      res.status(400).json({ error: "email, password, and fullName are required" });
      return;
    }

    // Confirm OTP was verified for this email before creating the account.
    // This prevents bypassing the OTP screen via direct API calls.
    const normalizedEmail = email.trim().toLowerCase();
    const { resources: otpDocs } = await otpCodesContainer.items
      .query({
        query:
          "SELECT * FROM c WHERE c.email = @email AND c.verified = true ORDER BY c.createdAt DESC OFFSET 0 LIMIT 1",
        parameters: [{ name: "@email", value: normalizedEmail }],
      })
      .fetchAll();

    if (!otpDocs.length) {
      res.status(403).json({ error: "OTP_NOT_VERIFIED" });
      return;
    }

    const signUpResult = await EmailPassword.signUp("public", email, password);

    if (signUpResult.status === "EMAIL_ALREADY_EXISTS_ERROR") {
      res.status(409).json({ error: "An account with this email already exists." });
      return;
    }
    if (signUpResult.status !== "OK") {
      res.status(400).json({ error: (signUpResult as any).status });
      return;
    }

    const supertokensId = signUpResult.user.id;

    // Assign "patient" role
    await UserRoles.addRoleToUser("public", supertokensId, "patient");

    // This route already refused to get here without a verified OTP, so the
    // address is proven. Recording it lets account linking attach a later
    // Google sign-in to this account; without it linking is refused with
    // SIGN_IN_UP_NOT_ALLOWED. Non-fatal — registration succeeding matters more
    // than the bookkeeping, and backfillEmailVerification.ts can repair it.
    await markEmailVerified(supertokensId, email);

    // Each brand build of the patient app sends its own org slug on this
    // header (see brand.json's orgSlug + api client) — resolves to the
    // matching org, or the default org if absent/unknown.
    const orgSlug = typeof req.headers["x-org-slug"] === "string" ? req.headers["x-org-slug"] : undefined;
    const tenantId = await resolveOrgIdForRegistration(orgSlug);

    // Country-specific identity documents (PAN/Aadhaar for IN, Emirates ID
    // for AE) arrive in the generic bag — validate their format against this
    // org's country before creating the account, same as PUT /profile does.
    const registrationCountryConfig = await getCountryConfigForOrgId(tenantId);
    const registrationPatternError = validateIdentityFieldPatterns(
      registrationCountryConfig, "patient", { emiratesId, exrNumber }, identityDocuments
    );
    if (registrationPatternError) {
      res.status(400).json({ error: registrationPatternError });
      return;
    }

    // Persist to Cosmos  (patients collection, partition key = /id)
    const patientDoc = {
      id:             supertokensId,
      supertokensId,
      email,
      fullName,
      phone:          phone        ?? "",
      dateOfBirth:    dateOfBirth  ?? "",
      gender:         gender       ?? "",
      emiratesId:     emiratesId   ?? "",
      exrNumber:      exrNumber    ?? "",
      identityDocuments: identityDocuments ?? {},
      status:         "active",
      tenantId,
      createdAt:      new Date().toISOString(),
      updatedAt:      new Date().toISOString(),
    };

    await patientsContainer.items.upsert(patientDoc);

    res.json({ status: "OK", userId: supertokensId });
  } catch (err) {
    console.error("Patient registration error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /api/patients/reset-password ───────────────────────────────────────
// Public — called from the patient app after OTP verified for password reset.
// Requires a verified OTP doc for the email before changing the password.
router.post("/reset-password", async (req: Request, res: Response) => {
  try {
    const { email, newPassword } = req.body;

    if (!email || !newPassword) {
      res.status(400).json({ error: "email and newPassword are required" });
      return;
    }

    if (newPassword.length < 8) {
      res.status(400).json({ error: "PASSWORD_TOO_SHORT" });
      return;
    }

    const normalizedEmail = email.trim().toLowerCase();

    // Require verified OTP for this email
    const { resources: otpDocs } = await otpCodesContainer.items
      .query({
        query:
          "SELECT * FROM c WHERE c.email = @email AND c.verified = true ORDER BY c.createdAt DESC OFFSET 0 LIMIT 1",
        parameters: [{ name: "@email", value: normalizedEmail }],
      })
      .fetchAll();

    if (!otpDocs.length) {
      res.status(403).json({ error: "OTP_NOT_VERIFIED" });
      return;
    }

    // Look up the patient's SuperTokens ID from Cosmos (id = supertokensId)
    const { resources: patientDocs } = await patientsContainer.items
      .query({
        query: "SELECT c.id FROM c WHERE c.email = @email",
        parameters: [{ name: "@email", value: normalizedEmail }],
      })
      .fetchAll();

    if (!patientDocs.length) {
      res.status(404).json({ error: "USER_NOT_FOUND" });
      return;
    }

    const supertokensId = patientDocs[0].id;

    // Generate a password reset token and consume it immediately
    const tokenResult = await EmailPassword.createResetPasswordToken(
      "public",
      supertokensId,
      normalizedEmail
    );

    if (tokenResult.status !== "OK") {
      res.status(500).json({ error: "RESET_TOKEN_FAILED" });
      return;
    }

    const resetResult = await EmailPassword.resetPasswordUsingToken(
      "public",
      tokenResult.token,
      newPassword
    );

    if (resetResult.status !== "OK") {
      res.status(500).json({ error: "RESET_FAILED", detail: resetResult.status });
      return;
    }

    // Delete the used OTP doc so it can't be replayed
    try {
      await otpCodesContainer.item(otpDocs[0].id, otpDocs[0].email).delete();
    } catch {
      // ignore — TTL will clean it up
    }

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Patient reset-password error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/profile ────────────────────────────────────────────────
// Protected — requires a valid "patient" session.
// Merges the submitted fields into the existing Cosmos document.
router.put("/profile", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const {
      fullName, name, phone, emiratesId, exrNumber, email, gender, bloodGroup,
      dob, maritalStatus, height, weight, location, language, displayLanguage,
      // Country-specific identity fields with no dedicated column (Aadhaar,
      // PAN, etc.) — keyed by the patient's org's country config
      // identityFields[].key.
      identityDocuments,
    } = req.body;

    if (identityDocuments) {
      const orgId = await resolveOrgId(req);
      const countryConfig = await getCountryConfigForOrgId(orgId);
      const patternError = validateIdentityFieldPatterns(countryConfig, "patient", { emiratesId }, identityDocuments);
      if (patternError) {
        res.status(400).json({ error: patternError });
        return;
      }
    }

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch {
      // doc might not exist yet — that's fine, we'll create it
    }

    const updated = {
      ...existing,
      ...((fullName !== undefined || name !== undefined) && { fullName: fullName || name }),
      ...(phone        !== undefined && { phone }),
      ...(emiratesId   !== undefined && { emiratesId }),
      ...(exrNumber    !== undefined && { exrNumber }),
      ...(identityDocuments !== undefined && { identityDocuments: { ...(existing as any).identityDocuments, ...identityDocuments } }),
      ...(email        !== undefined && { email }),
      ...(gender       !== undefined && { gender }),
      ...(bloodGroup   !== undefined && { bloodGroup }),
      ...(dob          !== undefined && { dob, dateOfBirth: dob }),
      ...(maritalStatus !== undefined && { maritalStatus }),
      ...(height       !== undefined && { height }),
      ...(weight       !== undefined && { weight }),
      ...(location     !== undefined && { location }),
      ...(language     !== undefined && { language }),
      // Deliberately a separate field from `language` — that one means "what
      // language does this patient speak" (used for doctor-language
      // matching at booking time); this one means "what language should the
      // app's own UI display in". Settings > Language used to write the
      // `language` field directly, silently overwriting whatever spoken
      // language the patient had set on their profile — see settings-language.tsx.
      ...(displayLanguage !== undefined && { displayLanguage }),
      updatedAt: new Date().toISOString(),
    };

    await patientsContainer.items.upsert(updated);
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Profile update error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/allergies ──────────────────────────────────────────────
// Body: { allergies: Array<{ category: string; selected: string[] }> }
router.put("/allergies", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { allergies } = req.body;

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    await patientsContainer.items.upsert({
      ...existing,
      allergies,
      updatedAt: new Date().toISOString(),
    });

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Allergies update error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/medications ────────────────────────────────────────────
// Body: { medications: { current: MedItem[]; past: MedItem[] } }
router.put("/medications", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { medications } = req.body;

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    await patientsContainer.items.upsert({
      ...existing,
      medications,
      updatedAt: new Date().toISOString(),
    });

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Medications update error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/chronic-diseases ───────────────────────────────────────
// Body: { chronicDiseases: string[] }
router.put("/chronic-diseases", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { chronicDiseases } = req.body;

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    await patientsContainer.items.upsert({
      ...existing,
      chronicDiseases,
      updatedAt: new Date().toISOString(),
    });

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Chronic diseases update error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── GET /api/patients/profiles ───────────────────────────────────────────────
// Returns a normalized list of switchable profiles: the account owner ("Self")
// plus every family member, for the Netflix-style profile switcher.
router.get("/profiles", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { resource } = await patientsContainer.item(userId, userId).read();
    if (!resource) {
      res.status(404).json({ error: "Profile not found" });
      return;
    }
    res.json({ profiles: getAllProfiles(resource) });
  } catch (err) {
    console.error("Profiles fetch error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── GET /api/patients/profile ────────────────────────────────────────────────
// Returns the full Cosmos patient document for the authenticated patient.
router.get("/profile", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { resource } = await patientsContainer.item(userId, userId).read();
    if (!resource) {
      res.status(404).json({ error: "Profile not found" });
      return;
    }
    
    // Normalize date of birth properties
    if (resource.dateOfBirth && !resource.dob) {
      resource.dob = resource.dateOfBirth;
    } else if (resource.dob && !resource.dateOfBirth) {
      resource.dateOfBirth = resource.dob;
    }

    // The account's real sign-in email lives in SuperTokens, not this
    // mutable Cosmos field — trusting SuperTokens as authoritative here
    // means a stale/placeholder value on the document (old test data, a
    // manual edit, anything that drifted from the real login credential)
    // never gets displayed instead of the email the user actually signs in
    // with. Family members have no login of their own, so their `email` is
    // untouched — this only overrides the top-level/self field.
    try {
      const stUser = await getUser(userId);
      if (stUser?.emails?.[0]) resource.email = stUser.emails[0];
    } catch { /* fall back to the stored field */ }

    res.json({ profile: resource });
  } catch (err) {
    console.error("Profile fetch error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/fitness-profile ────────────────────────────────────────
// Saves the computed fitness profile (goal, TDEE, target calories, macros, etc.)
// into the patient's Cosmos document under the `fitnessProfile` sub-object.
router.put("/fitness-profile", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const {
      goal, activityLevel, heightStr, weightKg, goalWeightKg,
      weeklyRateKg, targetCalories, tdee, macros,
    } = req.body;

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    await patientsContainer.items.upsert({
      ...existing,
      fitnessProfile: {
        goal, activityLevel, heightStr, weightKg, goalWeightKg,
        weeklyRateKg, targetCalories, tdee, macros,
        updatedAt: new Date().toISOString(),
      },
      updatedAt: new Date().toISOString(),
    });

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Fitness profile save error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /api/patients/avatar ────────────────────────────────────────────────
// Accepts a multipart/form-data upload with field name "avatar".
// Uploads the image to Azure Blob Storage at patients/{userId}/avatar.{ext},
// generates a 1-year SAS URL, stores it in Cosmos, and returns it.
router.post(
  "/avatar",
  requireRole("patient"),
  upload.single("avatar"),
  async (req: SessionRequest, res: Response) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: "No image file provided." });
        return;
      }

      const userId = req.session!.getUserId();
      const ext    = req.file.mimetype.split("/")[1] ?? "jpg"; // e.g. "jpeg" → "jpeg"
      const blobPath = `patients/${userId}/avatar.${ext}`;

      // Delete any old avatar first (ignore errors if it doesn't exist)
      try { await deleteBlob(blobPath); } catch { /* ignore */ }

      // Upload new avatar
      await uploadBlob(blobPath, req.file.buffer, req.file.mimetype);

      // Generate a 1-year SAS URL so the app can display it directly
      const avatarUrl = generateSasUrl(blobPath, 365);

      // Persist avatarUrl in the Cosmos patient document
      let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
      try {
        const { resource } = await patientsContainer.item(userId, userId).read();
        if (resource) existing = resource;
      } catch { /* ignore */ }

      await patientsContainer.items.upsert({
        ...existing,
        avatarUrl,
        avatarPath: blobPath,
        updatedAt: new Date().toISOString(),
      });

      res.json({ status: "OK", avatarUrl });
    } catch (err) {
      console.error("Avatar upload error:", err);
      res.status(500).json({ error: "Avatar upload failed." });
    }
  }
);

// ── PUT /api/patients/insurance ──────────────────────────────────────────────
// Body: { insurance: InsuranceItem[] }
// A policy's status now gates real behavior (booking eligibility, per the
// insurance-verification workflow), so this can no longer just trust
// whatever status the client sends — that would let a patient self-approve.
// Reconciled against the currently-stored array instead: a brand-new entry
// (or one whose provider/policyId/plan changed) is always forced back to
// "pending"; an unchanged existing entry keeps whatever status Wellness
// Admin already set for it (active/rejected/pending), ignoring the client's
// value entirely.
router.put("/insurance", requireRole("patient"), requireFeature("insurance"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { insurance } = req.body;

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    const currentInsurance: any[] = (existing as any).insurance ?? [];
    const reconciled = (Array.isArray(insurance) ? insurance : []).map((item: any) => {
      const prior = currentInsurance.find((p) => p.id === item.id);
      const unchanged = prior && prior.provider === item.provider && prior.policyId === item.policyId && (prior.plan ?? null) === (item.plan ?? null);
      return {
        ...item,
        status: unchanged ? prior.status : "pending",
        ...(unchanged ? {} : { rejectionReason: null, reviewedBy: null, reviewedAt: null }),
      };
    });

    await patientsContainer.items.upsert({ ...existing, insurance: reconciled, updatedAt: new Date().toISOString() });
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Insurance update error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/emergency-contacts ─────────────────────────────────────
// Body: { emergencyContacts: { id, name, phone }[] } — whole-list replace,
// same convention as /allergies and /insurance.
router.put("/emergency-contacts", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { emergencyContacts } = req.body;

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    await patientsContainer.items.upsert({
      ...existing,
      emergencyContacts: Array.isArray(emergencyContacts) ? emergencyContacts : [],
      updatedAt: new Date().toISOString(),
    });

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Emergency contacts update error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/addresses ───────────────────────────────────────────────
// Body: { addresses: { id, label, addressLine1, addressLine2?, city, emirate?, isDefault }[] }
// Whole-list replace, same convention as /emergency-contacts and /insurance.
// The first address is normally created during onboarding; additional ones
// (and edits/deletes) are managed from the profile's own Addresses screen.
router.put("/addresses", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { addresses } = req.body;

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    await patientsContainer.items.upsert({
      ...existing,
      addresses: Array.isArray(addresses) ? addresses : [],
      updatedAt: new Date().toISOString(),
    });

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Addresses update error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /api/patients/family/:memberId/avatar ───────────────────────────────
// Uploads a family member's avatar to blob storage and stores the URL on the member object.
router.post(
  "/family/:memberId/avatar",
  requireRole("patient"),
  upload.single("avatar"),
  async (req: SessionRequest, res: Response) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: "No image file provided." });
        return;
      }

      const userId = req.session!.getUserId();
      const { memberId } = req.params;

      let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
      try {
        const { resource } = await patientsContainer.item(userId, userId).read();
        if (resource) existing = resource;
      } catch { /* ignore */ }

      // Check the member actually exists BEFORE touching blob storage —
      // otherwise a bad/stale memberId still burns an upload+delete against
      // a blob path nothing will ever read back.
      const currentMembers = (existing.familyMembers as any[]) ?? [];
      if (!currentMembers.some((m: any) => m.id === memberId)) {
        res.status(404).json({ error: "Family member not found." });
        return;
      }

      const ext = req.file.mimetype.split("/")[1] ?? "jpg";
      const blobPath = `patients/${userId}/family/${memberId}/avatar.${ext}`;

      try { await deleteBlob(blobPath); } catch { /* ignore */ }
      await uploadBlob(blobPath, req.file.buffer, req.file.mimetype);
      const avatarUrl = generateSasUrl(blobPath, 365);

      const familyMembers = currentMembers.map((m: any) =>
        m.id === memberId ? { ...m, avatarUrl } : m
      );
      await patientsContainer.items.upsert({ ...existing, familyMembers, updatedAt: new Date().toISOString() });

      res.json({ status: "OK", avatarUrl });
    } catch (err) {
      console.error("Family avatar upload error:", err);
      res.status(500).json({ error: "Avatar upload failed." });
    }
  }
);

// ── GET /api/patients/family ─────────────────────────────────────────────────
router.get("/family", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { resource } = await patientsContainer.item(userId, userId).read();
    res.json({ familyMembers: resource?.familyMembers ?? [] });
  } catch (err) {
    console.error("Family fetch error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /api/patients/family ────────────────────────────────────────────────
// Body: FamilyMemberItem (without id)
router.post("/family", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    // emiratesIdVerification is server-written only — never taken from the client.
    const { idempotencyKey, eidVerificationId, emiratesIdVerification: _ignoredVerification, ...memberFields } =
      req.body ?? {};

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    const currentMembers = (existing.familyMembers as any[]) ?? [];

    // A resubmit of the same add-member attempt — e.g. the client's first
    // request actually succeeded but it never saw the response (dropped
    // connection, backgrounded mid photo-upload) and the user retried —
    // must hand back the member that's already there instead of creating a
    // second, duplicate one.
    if (idempotencyKey) {
      const already = currentMembers.find((m: any) => m.idempotencyKey === idempotencyKey);
      if (already) {
        res.json({ member: already });
        return;
      }
    }

    if (currentMembers.length >= MAX_ADDITIONAL_FAMILY_MEMBERS) {
      res.status(400).json({
        error: `You can add up to ${MAX_ADDITIONAL_FAMILY_MEMBERS} family members (5 profiles total including yourself).`,
      });
      return;
    }

    // A member saved with an Emirates ID must have had that ID verified
    // (read + OTP for adults) via /api/family-id-verification, by THIS user,
    // for THIS exact ID. The gate refuses otherwise — including when
    // verification isn't available at all (503), rather than quietly saving an
    // unverified ID. The DOB read from the card wins over the form's, so the age
    // that decided whether an OTP was needed is the one that's stored. The
    // verification is claimed atomically and single-use: two simultaneous saves
    // can't both use it, and the same ID can't be added to two members.
    let gate: Awaited<ReturnType<typeof gateFamilyEmiratesId>> | null = null;
    if (typeof memberFields.emiratesId === "string" && memberFields.emiratesId.trim()) {
      gate = await gateFamilyEmiratesId({
        userId,
        verificationId: eidVerificationId,
        emiratesId: memberFields.emiratesId,
        existingMembers: currentMembers,
      });
      if (!gate.ok) {
        res.status(gate.status).json({ error: gate.error });
        return;
      }
      memberFields.emiratesId = gate.data.emiratesId;
      memberFields.dob = gate.data.dob;
      memberFields.emiratesIdVerification = gate.data.verification;
    }

    // uuidv4 rather than a timestamp — Date.now() has only millisecond
    // resolution, so a burst of near-simultaneous requests (e.g. a
    // double-tapped submit button) could otherwise collide on the same id.
    const member = { ...memberFields, id: uuidv4(), ...(idempotencyKey ? { idempotencyKey } : {}) };
    const familyMembers = [...currentMembers, member];
    try {
      await patientsContainer.items.upsert({ ...existing, familyMembers, updatedAt: new Date().toISOString() });
    } catch (saveErr) {
      // The save failed: hand the verification back so the user can retry
      // without verifying again.
      if (gate?.ok) await gate.data.abort().catch(() => undefined);
      throw saveErr;
    }
    if (gate?.ok) await gate.data.commit().catch(() => undefined);
    res.json({ member });
  } catch (err) {
    console.error("Add family member error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/family/:memberId ───────────────────────────────────────
router.put("/family/:memberId", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { memberId } = req.params;

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    const currentMembers = (existing.familyMembers as any[]) ?? [];
    if (!currentMembers.some((m: any) => m.id === memberId)) {
      res.status(404).json({ error: "Family member not found." });
      return;
    }

    // Strip id — spreading the raw body onto the member let a client hand
    // the member a brand new id (e.g. colliding with a sibling's, or one no
    // longer matching any appointment's stored familyMemberId), silently
    // orphaning it from everything already booked under the real one. The
    // URL's :memberId is the only legitimate source for which member (and
    // therefore which id) this request is allowed to touch.
    // emiratesIdVerification is server-written only — never taken from the client.
    const {
      id: _ignoredId,
      eidVerificationId,
      emiratesIdVerification: _ignoredVerification,
      ...updateFields
    } = req.body ?? {};

    // Emirates ID changes follow the same rule as adding a member: a new or
    // changed ID must have been verified (read + OTP for 18+). While a
    // verified ID stays the same, its card DOB can't be edited — otherwise an
    // adult could be re-dated as a minor after the fact.
    const current = currentMembers.find((m: any) => m.id === memberId);
    const sameId = (a: unknown, b: unknown) => {
      const norm = (v: unknown) =>
        typeof v === "string" ? normalizeEmiratesId(v) ?? v.trim() : "";
      return norm(a) === norm(b);
    };
    let gate: Awaited<ReturnType<typeof gateFamilyEmiratesId>> | null = null;
    let clearVerification = false;
    const idProvided = Object.prototype.hasOwnProperty.call(updateFields, "emiratesId");
    const newId = typeof updateFields.emiratesId === "string" ? updateFields.emiratesId.trim() : "";
    if (idProvided && !newId) {
      clearVerification = true;
    } else if (idProvided && !sameId(newId, current?.emiratesId)) {
      // A new or changed ID goes through the same gate as adding a member
      // (including a 503 while verification isn't available).
      gate = await gateFamilyEmiratesId({
        userId,
        verificationId: eidVerificationId,
        emiratesId: newId,
        existingMembers: currentMembers,
        excludeMemberId: memberId,
      });
      if (!gate.ok) {
        res.status(gate.status).json({ error: gate.error });
        return;
      }
      updateFields.emiratesId = gate.data.emiratesId;
      updateFields.dob = gate.data.dob;
      updateFields.emiratesIdVerification = gate.data.verification;
    } else if (current?.emiratesIdVerification) {
      delete updateFields.dob;
    }

    const familyMembers = currentMembers.map((m: any) => {
      if (m.id !== memberId) return m;
      const next = { ...m, ...updateFields, id: m.id };
      if (clearVerification) delete next.emiratesIdVerification;
      return next;
    });
    try {
      await patientsContainer.items.upsert({ ...existing, familyMembers, updatedAt: new Date().toISOString() });
    } catch (saveErr) {
      if (gate?.ok) await gate.data.abort().catch(() => undefined);
      throw saveErr;
    }
    if (gate?.ok) await gate.data.commit().catch(() => undefined);
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Update family member error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── DELETE /api/patients/family/:memberId ────────────────────────────────────
router.delete("/family/:memberId", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { memberId } = req.params;

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    const currentMembers = (existing.familyMembers as any[]) ?? [];
    if (!currentMembers.some((m: any) => m.id === memberId)) {
      res.status(404).json({ error: "Family member not found." });
      return;
    }

    const familyMembers = currentMembers.filter((m: any) => m.id !== memberId);
    await patientsContainer.items.upsert({ ...existing, familyMembers, updatedAt: new Date().toISOString() });
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Delete family member error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/family/:memberId/allergies ─────────────────────────────
router.put("/family/:memberId/allergies", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { memberId } = req.params;
    const { allergies } = req.body;

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    const currentMembers = (existing.familyMembers as any[]) ?? [];
    if (!currentMembers.some((m: any) => m.id === memberId)) {
      res.status(404).json({ error: "Family member not found." });
      return;
    }

    const familyMembers = currentMembers.map((m: any) =>
      m.id === memberId ? { ...m, allergies } : m
    );
    await patientsContainer.items.upsert({ ...existing, familyMembers, updatedAt: new Date().toISOString() });
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Family member allergies error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/family/:memberId/medications ───────────────────────────
router.put("/family/:memberId/medications", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { memberId } = req.params;
    const { medications } = req.body;

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    const currentMembers = (existing.familyMembers as any[]) ?? [];
    if (!currentMembers.some((m: any) => m.id === memberId)) {
      res.status(404).json({ error: "Family member not found." });
      return;
    }

    const familyMembers = currentMembers.map((m: any) =>
      m.id === memberId ? { ...m, medications } : m
    );
    await patientsContainer.items.upsert({ ...existing, familyMembers, updatedAt: new Date().toISOString() });
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Family member medications error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/family/:memberId/chronic-diseases ──────────────────────
router.put("/family/:memberId/chronic-diseases", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { memberId } = req.params;
    const { chronicDiseases } = req.body;

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    const currentMembers = (existing.familyMembers as any[]) ?? [];
    if (!currentMembers.some((m: any) => m.id === memberId)) {
      res.status(404).json({ error: "Family member not found." });
      return;
    }

    const familyMembers = currentMembers.map((m: any) =>
      m.id === memberId ? { ...m, chronicDiseases } : m
    );
    await patientsContainer.items.upsert({ ...existing, familyMembers, updatedAt: new Date().toISOString() });
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Family member chronic diseases error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/family/:memberId/fitness-profile ───────────────────────
// Saves a computed fitness profile into the family member's object, mirroring
// the top-level PUT /api/patients/fitness-profile endpoint for the account owner.
// Body: { goal, activityLevel, heightStr, weightKg, goalWeightKg, weeklyRateKg,
//          targetCalories, tdee, macros: { protein, fat, carbs } }
router.put("/family/:memberId/fitness-profile", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { memberId } = req.params;
    const {
      goal, activityLevel, heightStr, weightKg, goalWeightKg,
      weeklyRateKg, targetCalories, tdee, macros,
    } = req.body;

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    const familyMembers = ((existing.familyMembers as any[]) ?? []).map((m: any) =>
      m.id === memberId
        ? {
            ...m,
            fitnessProfile: {
              goal, activityLevel, heightStr, weightKg, goalWeightKg,
              weeklyRateKg, targetCalories, tdee, macros,
              updatedAt: new Date().toISOString(),
            },
          }
        : m
    );

    // Verify the member actually exists
    const memberExists = familyMembers.some((m: any) => m.id === memberId);
    if (!memberExists) {
      res.status(404).json({ error: "Family member not found." });
      return;
    }

    await patientsContainer.items.upsert({
      ...existing,
      familyMembers,
      updatedAt: new Date().toISOString(),
    });

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Family member fitness profile save error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── GET /api/patients/sessions ───────────────────────────────────────────────
// Lists this patient's active login sessions. No device/browser info is
// captured anywhere at login time, so entries are limited to when each
// session was created and when it expires — still genuinely real via
// SuperTokens, just not an "iPhone - Dubai" style list.
router.get("/sessions", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const currentHandle = req.session!.getHandle();
    const handles = await Session.getAllSessionHandlesForUser(userId);

    const sessions = (
      await Promise.all(
        handles.map(async (handle) => {
          const info = await Session.getSessionInformation(handle);
          if (!info) return null;
          return {
            sessionHandle: handle,
            timeCreated: info.timeCreated,
            expiry: info.expiry,
            isCurrentSession: handle === currentHandle,
          };
        })
      )
    )
      .filter((s): s is NonNullable<typeof s> => s !== null)
      .sort((a, b) => b.timeCreated - a.timeCreated);

    res.json({ sessions });
  } catch (err) {
    console.error("List sessions error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── DELETE /api/patients/sessions/:handle ────────────────────────────────────
// Revokes a single session. Only ever revokes a handle confirmed to belong
// to the caller — never trusts a client-supplied handle outright.
router.delete("/sessions/:handle", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { handle } = req.params;
    const ownHandles = await Session.getAllSessionHandlesForUser(userId);
    if (!ownHandles.includes(handle)) {
      res.status(404).json({ error: "Session not found." });
      return;
    }
    await Session.revokeSession(handle);
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Revoke session error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /api/patients/sessions/revoke-all ───────────────────────────────────
// Signs out every device, including the caller's own current session.
router.post("/sessions/revoke-all", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    await Session.revokeAllSessionsForUser(userId);
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Revoke all sessions error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── GET /api/patients/2fa/status ────────────────────────────────────────────
router.get("/2fa/status", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();
  try {
    const { resource: patient } = await patientsContainer.item(userId, userId).read();
    res.json({ twoFactorEnabled: patient?.twoFactorEnabled === true });
  } catch (err) {
    console.error("Patient 2FA status error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /api/patients/2fa/enable ────────────────────────────────────────────
router.post("/2fa/enable", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();
  try {
    const { resource: patient } = await patientsContainer.item(userId, userId).read();
    if (!patient) { res.status(404).json({ error: "Patient not found." }); return; }
    await patientsContainer.items.upsert({ ...patient, twoFactorEnabled: true, updatedAt: new Date().toISOString() });
    res.json({ status: "OK", twoFactorEnabled: true });
  } catch (err) {
    console.error("Patient 2FA enable error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /api/patients/2fa/disable ───────────────────────────────────────────
router.post("/2fa/disable", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();
  try {
    const { resource: patient } = await patientsContainer.item(userId, userId).read();
    if (!patient) { res.status(404).json({ error: "Patient not found." }); return; }
    await patientsContainer.items.upsert({ ...patient, twoFactorEnabled: false, updatedAt: new Date().toISOString() });
    res.json({ status: "OK", twoFactorEnabled: false });
  } catch (err) {
    console.error("Patient 2FA disable error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /api/patients/change-password ──────────────────────────────────────
router.post("/change-password", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();
  const { currentPassword, newPassword } = req.body;

  if (!currentPassword || !newPassword) {
    res.status(400).json({ error: "currentPassword and newPassword are required" });
    return;
  }
  if (newPassword.length < 8) {
    res.status(400).json({ error: "PASSWORD_TOO_SHORT" });
    return;
  }

  try {
    // Re-verify against the REAL SuperTokens login email, not the mutable
    // Cosmos profile field — if that field has ever drifted from the actual
    // credential (old test data, a manual edit), signing in against it would
    // target the wrong (often nonexistent) account and fail every time,
    // even with the correct current password.
    const stUser = await getUser(userId);
    const loginEmail = stUser?.emails?.[0];
    if (!loginEmail) { res.status(404).json({ error: "USER_NOT_FOUND" }); return; }

    const signInResult = await EmailPassword.signIn("public", loginEmail, currentPassword);
    if (signInResult.status !== "OK") {
      res.status(403).json({ error: "WRONG_PASSWORD" });
      return;
    }

    const tokenResult = await EmailPassword.createResetPasswordToken("public", userId, loginEmail);
    if (tokenResult.status !== "OK") { res.status(500).json({ error: "RESET_TOKEN_FAILED" }); return; }

    const resetResult = await EmailPassword.resetPasswordUsingToken("public", tokenResult.token, newPassword);
    if (resetResult.status !== "OK") { res.status(500).json({ error: "RESET_FAILED" }); return; }

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Patient change-password error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── DELETE /api/patients/me ──────────────────────────────────────────────────
// Marks the patient's account as deleted, revokes the current session, and
// deletes the SuperTokens login (frees the email for re-registration and
// stops the password from ever working again). The Cosmos doc itself is kept
// (just flagged) so appointment and order history remains intact.
router.delete("/me", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();
  try {
    const { resource: patient } = await patientsContainer.item(userId, userId).read();
    if (!patient) { res.status(404).json({ error: "Patient not found." }); return; }

    await patientsContainer.items.upsert({
      ...patient,
      status: "deleted",
      deletedAt: new Date().toISOString(),
    });

    await req.session!.revokeSession();
    await SuperTokens.deleteUser(userId);
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Patient delete account error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/notification-preferences ───────────────────────────────
// Stores push notification toggle states and the device's Expo push token so
// the backend can respect per-type opt-outs when sending notifications.
// Body: { preferences: { appointments, messages, health, orders, system }, emailFrequency?, expoPushToken? }
router.put("/notification-preferences", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { preferences, emailFrequency, expoPushToken } = req.body;

    if (!preferences || typeof preferences !== "object") {
      res.status(400).json({ error: "preferences object is required" });
      return;
    }

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    const allowedEmailFreq = ["instant", "hourly", "never"];
    const updated = {
      ...existing,
      notificationPreferences: {
        appointments: Boolean(preferences.appointments ?? true),
        messages:     Boolean(preferences.messages     ?? true),
        health:       Boolean(preferences.health       ?? true),
        orders:       Boolean(preferences.orders       ?? true),
        system:       Boolean(preferences.system       ?? false),
        emailFrequency: allowedEmailFreq.includes(emailFrequency) ? emailFrequency : "instant",
        updatedAt:    new Date().toISOString(),
      },
      ...(expoPushToken !== undefined && { expoPushToken }),
      updatedAt: new Date().toISOString(),
    };

    await patientsContainer.items.upsert(updated);
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Notification preferences update error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /api/patients/privacy-preferences ─────────────────────────────────────
// Stores data-sharing/visibility toggle states from Settings > Privacy.
// Body: { preferences: { shareWithDoctors, analyticsData, locationAccess, personalizedContent }, visibility? }
router.put("/privacy-preferences", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  try {
    const userId = req.session!.getUserId();
    const { preferences, visibility } = req.body;

    if (!preferences || typeof preferences !== "object") {
      res.status(400).json({ error: "preferences object is required" });
      return;
    }

    let existing: Record<string, unknown> = { id: userId, supertokensId: userId };
    try {
      const { resource } = await patientsContainer.item(userId, userId).read();
      if (resource) existing = resource;
    } catch { /* ignore */ }

    const updated = {
      ...existing,
      privacyPreferences: {
        shareWithDoctors:    Boolean(preferences.shareWithDoctors    ?? true),
        analyticsData:       Boolean(preferences.analyticsData       ?? false),
        locationAccess:      Boolean(preferences.locationAccess      ?? true),
        personalizedContent: Boolean(preferences.personalizedContent ?? true),
        visibility:          visibility === "private" ? "private" : "doctors",
        updatedAt:           new Date().toISOString(),
      },
      updatedAt: new Date().toISOString(),
    };

    await patientsContainer.items.upsert(updated);
    res.json({ status: "OK" });
  } catch (err) {
    console.error("Privacy preferences update error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
