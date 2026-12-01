import { Router, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import EmailPassword from "supertokens-node/recipe/emailpassword";
import UserRoles from "supertokens-node/recipe/userroles";
import { clinicsContainer, otpCodesContainer, doctorsContainer, appointmentsContainer, patientsContainer, feedbackContainer, queryDocuments } from "../config/cosmos";
import { requireRole } from "../middleware/requireRole";
import { SessionRequest } from "supertokens-node/framework/express";
import multer from "multer";
import { uploadBlob, generateSasUrl } from "../config/blob";
import { logActivity } from "../utils/activityLogger";
import { resolveClinicScope, scopeToClinicIds, buildInClause, mainBranchFrom, branchAsPublicClinic, hasPermission, ClinicScope } from "../utils/clinicScope";
import { resolveOrgIdForRegistration, resolveOrgIdFromHeader, getCountryConfigForOrgId } from "../utils/orgScope";
import { validateIdentityFieldPatterns } from "../config/countries";
import { getClinicAppointmentsData } from "./clinicAppointments";
import { getClinicFeedbackData } from "./clinicFeedback";
import { LICENSE_MIME, extractLicense, LicenseReadError, daysUntil, licenseFieldsFor, expiredLicenseError, sanitizeLicenseDetails } from "../utils/clinicLicense";

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// ─── POST /api/clinics/upload ────────────────────────────────────────────────
// Multipart file upload for clinic profile assets.
// Field names: logo | addressProof | spcContract | license
// Returns a SAS URL for each uploaded file.
router.post(
  "/upload",
  requireRole("clinic_pending", "clinic"),
  upload.fields([
    { name: "logo", maxCount: 1 },
    { name: "addressProof", maxCount: 1 },
    { name: "spcContract", maxCount: 1 },
    { name: "license", maxCount: 1 },
  ]),
  async (req: SessionRequest, res: Response) => {
    const clinicId = req.session!.getUserId();
    const files = req.files as Record<string, Express.Multer.File[]>;
    const urls: Record<string, string> = {};

    const MIME_EXT: Record<string, string> = {
      "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png",
      "image/webp": "webp", "application/pdf": "pdf",
    };

    // A multi-branch registration uploads each branch's files separately
    // (its own logo/address proof) — without this, every branch's upload
    // would land on the exact same blob path and silently overwrite the
    // previous branch's file.
    const branchIndex = typeof req.body?.branchIndex === "string" && req.body.branchIndex !== ""
      ? req.body.branchIndex
      : null;

    try {
      for (const [field, fileArr] of Object.entries(files ?? {})) {
        const file = fileArr[0];
        const ext = MIME_EXT[file.mimetype] ?? "bin";
        const blobPath = branchIndex !== null
          ? `clinics/${clinicId}/branch-${branchIndex}/${field}.${ext}`
          : `clinics/${clinicId}/${field}.${ext}`;
        await uploadBlob(blobPath, file.buffer, file.mimetype);
        urls[field] = generateSasUrl(blobPath);
      }
      res.json({ status: "OK", urls });
    } catch (err) {
      console.error("Clinic file upload error:", err);
      res.status(500).json({ error: "File upload failed." });
    }
  }
);

// ─── POST /api/clinics/extract-license ───────────────────────────────────────
// Multipart: field "license" (PDF / JPG / PNG), optional "secondaryLabel"
// (the country's regulator license name, e.g. "DOH License" or "Clinical
// Establishment License"). Reads the uploaded license document with Gemini and
// returns the details it could find so the form can prefill them. Nothing is
// stored here — the details travel back with registration / the profile, where
// an admin reviews them.
//
// The logged-in route serves the Company Info step (e.g. extra branches). The
// public one (/extract-license-public) serves the FIRST step of clinic sign-up,
// before an account exists, so it has no session to lean on — it is rate
// limited instead, because every call spends Gemini quota.
async function extractLicenseHandler(req: Request, res: Response) {
  const file = req.file;
  if (!file) {
    res.status(400).json({ error: "Please upload a license document." });
    return;
  }
  if (!LICENSE_MIME.has(file.mimetype)) {
    res.status(400).json({ error: "License must be a PDF, JPG or PNG file." });
    return;
  }

  const secondaryLabel = typeof req.body?.secondaryLabel === "string" && req.body.secondaryLabel.trim()
    ? req.body.secondaryLabel.trim().slice(0, 80)
    : "DOH / health-authority facility license";

  try {
    const extracted = await extractLicense(file.buffer, file.mimetype, secondaryLabel);
    const days = extracted.expiryDate ? daysUntil(extracted.expiryDate) : null;
    res.json({ ...extracted, daysUntilExpiry: days });
  } catch (err: any) {
    if (err instanceof LicenseReadError) { res.status(err.status).json({ error: err.message }); return; }
    console.error("[extract-license] error:", err);
    res.status(500).json({ error: "Couldn't read the license. Please fill in the details manually." });
  }
}

router.post(
  "/extract-license",
  requireRole("clinic_pending", "clinic"),
  upload.single("license"),
  extractLicenseHandler
);

// Per-client cap plus a global backstop. Behind a proxy without "trust proxy"
// req.ip is the proxy's address, so the client key prefers the first
// X-Forwarded-For hop. That header is spoofable, which is why the global cap
// exists: it bounds total Gemini spend whatever a client sends.
const limitMessage = { error: "Too many licence uploads right now. Please wait a while and try again, or contact support." };
const clientKey = (req: Request) => {
  const fwd = req.headers["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return first || req.ip || "unknown";
};
const publicExtractPerClient = rateLimit({
  windowMs: 60 * 60_000, limit: 20, keyGenerator: clientKey,
  standardHeaders: true, legacyHeaders: false, validate: false, message: limitMessage,
});
const publicExtractGlobal = rateLimit({
  windowMs: 60 * 60_000, limit: 400, keyGenerator: () => "all",
  standardHeaders: false, legacyHeaders: false, validate: false, message: limitMessage,
});

// Limiters run before multer so a throttled request never buffers its upload.
router.post(
  "/extract-license-public",
  publicExtractGlobal,
  publicExtractPerClient,
  upload.single("license"),
  extractLicenseHandler
);

// ─── POST /api/clinics/license-file ──────────────────────────────────────────
// Multipart: field "license". Attaches the licence document uploaded in the
// first sign-up step to the new clinic once its account exists (the file can't
// be stored earlier — there was no account to store it under). Only allowed
// while no licence file is on record: later replacements go through the
// profile save, which also replaces the details read from the file, so file
// and details can't drift apart.
router.post(
  "/license-file",
  requireRole("clinic_pending", "clinic"),
  upload.single("license"),
  async (req: SessionRequest, res: Response) => {
    const clinicId = req.session!.getUserId();
    const file = req.file;
    if (!file) { res.status(400).json({ error: "Please upload a license document." }); return; }
    if (!LICENSE_MIME.has(file.mimetype)) { res.status(400).json({ error: "License must be a PDF, JPG or PNG file." }); return; }

    try {
      const { resource: clinic } = await clinicsContainer.item(clinicId, clinicId).read();
      if (!clinic) { res.status(404).json({ error: "Clinic not found." }); return; }
      if (clinic.licenseFileUrl) { res.status(409).json({ error: "A licence document is already on file." }); return; }

      const ext = ({ "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" } as Record<string, string>)[file.mimetype] ?? "bin";
      const blobPath = `clinics/${clinicId}/license.${ext}`;
      await uploadBlob(blobPath, file.buffer, file.mimetype);
      const licenseFileUrl = generateSasUrl(blobPath);

      await clinicsContainer.items.upsert({
        ...clinic,
        // Keep the details registration stored for this same document.
        ...licenseFieldsFor(clinic, { licenseFileUrl, licenseDetails: clinic.licenseDetails ?? undefined }),
        updatedAt: new Date().toISOString(),
      });
      res.json({ status: "OK", licenseFileUrl });
    } catch (err) {
      console.error("Clinic licence file error:", err);
      res.status(500).json({ error: "File upload failed." });
    }
  }
);

// ─── GET /api/clinics/me ─────────────────────────────────────────────────────
// Returns the currently logged-in clinic's own profile. A branch user's own
// doc only carries their personal details (name, phone, email...) — the
// branch's business identity (name, logo, hours, bio, licenses) lives on the
// org doc's branches[] entry instead, so it's merged in here. This is what
// makes a branch senior's login render a fully working single-clinic-style
// dashboard (same screens the org owner sees) rather than a blank shell.
router.get("/me", requireRole("clinic_pending", "clinic"), async (req: SessionRequest, res: Response) => {
  const clinicId = req.session!.getUserId();
  try {
    const { resource: clinic } = await clinicsContainer.item(clinicId, clinicId).read();
    if (!clinic) { res.status(404).json({ error: "Clinic not found." }); return; }

    if (clinic.branchId && clinic.orgId) {
      const { resource: org } = await clinicsContainer.item(clinic.orgId, clinic.orgId).read().catch(() => ({ resource: undefined as any }));
      const branch = clinic.branchId === clinic.orgId
        ? (org ? mainBranchFrom(org) : undefined)
        : org?.branches?.find((b: any) => b.id === clinic.branchId);
      if (branch) {
        res.json({
          clinic: {
            ...clinic,
            emiratesIdOrPassport: clinic.emiratesIdOrPassport ?? clinic.emiratesId ?? null,
            fullName: branch.name,
            clinicImageUrl: branch.clinicImageUrl ?? null,
            slots: branch.slots ?? [],
            isOnline: branch.isOnline,
            bio: branch.bio ?? null,
            licenseNumber: branch.licenseNumber ?? null,
            dohLicense: branch.dohLicense ?? null,
            address: branch.address ?? clinic.address ?? null,
            description: branch.description ?? clinic.description ?? null,
            city: branch.city ?? clinic.city ?? null,
            postalCode: branch.postalCode ?? clinic.postalCode ?? null,
            country: branch.country ?? clinic.country ?? null,
            website: branch.website ?? clinic.website ?? null,
            yearEstablished: branch.yearEstablished ?? clinic.yearEstablished ?? null,
            consultationRates: branch.consultationRates ?? [],
            paymentSettings: branch.paymentSettings ?? null,
            insurances: org.insurances ?? [],
            isMultiBranchOrg: false,
          },
        });
        return;
      }
    }

    res.json({ clinic });
  } catch (err) {
    console.error("Get clinic me error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/clinics/register ─────────────────────────────────────────────
// Public endpoint — called by the clinic registration signup flow (step 4).
// Creates the SuperTokens account, assigns the "clinic_pending" role,
// and saves the basic registration details to Cosmos with status "pending_approval".
// The clinic CANNOT log in to the clinic dashboard until an admin approves them.
router.post("/register", async (req: Request, res: Response) => {
  const {
    email,
    password,
    clinicName,
    fullName,
    phone,
    dateOfBirth,
    gender,
    emiratesIdOrPassport,
    identityDocuments,
    // From the licence read in the first sign-up step
    licenseNumber,
    dohLicense,
    licenseDetails,
  } = req.body;

  if (!email || !password || !clinicName || !phone) {
    res.status(400).json({
      error: "email, password, clinicName and phone are required.",
    });
    return;
  }

  // Checked before the SuperTokens account is created so a bad licence never
  // leaves an orphaned account behind.
  const expiredError = expiredLicenseError(licenseDetails);
  if (expiredError) {
    res.status(400).json({ error: expiredError });
    return;
  }
  const cleanLicenseNo = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 64) : null);

  try {
    // ── 0. Confirm OTP was verified for this email ────────────────────────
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

    // ── 1. Create SuperTokens account ─────────────────────────────────────
    const signUpResult = await EmailPassword.signUp("public", email, password);

    if (signUpResult.status === "EMAIL_ALREADY_EXISTS_ERROR") {
      res.status(409).json({ error: "An account with this email already exists." });
      return;
    }

    if (signUpResult.status !== "OK") {
      res.status(400).json({ error: "Registration failed. Please try again." });
      return;
    }

    const supertokensId = signUpResult.user.id;

    // ── 2. Assign "clinic_pending" role ────────────────────────────────────
    // This role blocks the clinic dashboard. It is upgraded to "clinic" on approval.
    await UserRoles.addRoleToUser("public", supertokensId, "clinic_pending");

    // ── 3. Save registration details to Cosmos ────────────────────────────
    // The doctor-portal's clinic signup form sends its deployment's org slug
    // on this header (set via NEXT_PUBLIC_ORG_SLUG at build time) — resolves
    // to the matching org, or the default org if absent/unknown. Not to be
    // confused with `orgId` elsewhere in this file, which is the unrelated
    // multi-branch concept (which parent clinic a branch belongs to).
    const orgSlug = typeof req.headers["x-org-slug"] === "string" ? req.headers["x-org-slug"] : undefined;
    const tenantId = await resolveOrgIdForRegistration(orgSlug);

    // Format-only check on whichever identity fields were actually supplied —
    // fields stay optional (see validateIdentityFieldPatterns), this just
    // catches an obviously malformed value (e.g. a PAN typed with the wrong
    // number of digits) before it's stored.
    const countryConfig = await getCountryConfigForOrgId(tenantId);
    const patternError = validateIdentityFieldPatterns(
      countryConfig, "clinic", { emiratesIdOrPassport }, identityDocuments
    );
    if (patternError) {
      res.status(400).json({ error: patternError });
      return;
    }

    const now = new Date().toISOString();
    const clinicDoc = {
      id: supertokensId,   // Cosmos id = ST userId
      supertokens_id: supertokensId,
      status: "details_pending",
      email,
      clinicName,
      tenantId,
      // The owner's own personal name — collected later in the complete-profile
      // wizard (Owner's Personal Information step), kept distinct from
      // clinicName so filling it in never overwrites the clinic's own identity.
      fullName: fullName || null,
      phone,
      dateOfBirth: dateOfBirth || null,
      gender: gender || null,
      emiratesIdOrPassport: emiratesIdOrPassport || null,
      // Country-specific fields with no dedicated column (PAN, GST, etc.) —
      // keyed by the country config's identityFields[].key. Empty object by
      // default, same "no value yet" convention as the fields around it.
      identityDocuments: identityDocuments || {},
      // Fields filled in after onboarding
      positionInClinic: null,
      languages: null,
      otherInfo: [],
      insurances: [],
      // Licence read in the first sign-up step (the file itself is attached
      // right after sign-in via POST /license-file). Never verified here —
      // only an admin marks a licence verified.
      licenseNumber: cleanLicenseNo(licenseNumber),
      licenseVerified: false,
      dohLicense: cleanLicenseNo(dohLicense),
      dohLicenseVerified: false,
      licenseDetails: sanitizeLicenseDetails(licenseDetails),
      licenseFileUrl: null,
      address: null,
      addressProofFileUrl: null,
      addressProofVerified: false,
      consultationRates: [],
      paymentSettings: null,
      bio: null,
      clinicImageUrl: null,
      slots: [],
      // Timestamps
      registeredAt: now,
      approvedAt: null,
      approvedBy: null,
    };

    await clinicsContainer.items.upsert(clinicDoc);

    res.status(201).json({ status: "OK", message: "Registration submitted successfully." });
  } catch (err) {
    console.error("Clinic registration error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PUT /api/clinics/profile ───────────────────────────────────────────────
// Clinic submits their full onboarding profile after signup.
// Called by the complete-profile wizard. Saves all details to Cosmos.
router.put("/profile", requireRole("clinic_pending", "clinic"), async (req: SessionRequest, res: Response) => {
  const clinicId = req.session!.getUserId();
  const {
    // Clinic's own identity (distinct from the owner's personal fullName below)
    clinicName,
    // Owner's personal information
    fullName, phone, emiratesIdOrPassport, email, gender, dateOfBirth,
    positionInClinic, languages, otherInfo,
    bloodGroup, maritalStatus, height, weight,
    // Insurances
    insurances,
    // Clinic / company information
    licenseNumber, dohLicense, address, addressProofFileUrl,
    // Uploaded licence document + the details /extract-license read from it
    licenseFileUrl, licenseDetails,
    description, city, postalCode, country, website, yearEstablished,
    consultationRates, paymentSettings, bio, clinicImageUrl,
    // Country-specific business identity fields with no dedicated column
    // (PAN, GST, etc.) — keyed by the org's country config identityFields[].key.
    identityDocuments,
    // Timeslots
    slots,
    // Multi-branch (registration-time only — see clinicBranches.ts for
    // everything post-approval)
    isMultiBranchOrg, branches,
  } = req.body;

  try {
    const { resource: clinic } = await clinicsContainer.item(clinicId, clinicId).read();
    if (!clinic) {
      res.status(404).json({ error: "Clinic profile not found." });
      return;
    }

    const expiredError = expiredLicenseError(licenseDetails)
      ?? (Array.isArray(branches)
        ? branches.map((b: any) => expiredLicenseError(b?.licenseDetails, b?.name)).find(Boolean) ?? null
        : null);
    if (expiredError) {
      res.status(400).json({ error: expiredError });
      return;
    }

    if (identityDocuments) {
      const countryConfig = await getCountryConfigForOrgId(clinic.tenantId);
      const patternError = validateIdentityFieldPatterns(
        countryConfig, "clinic", { emiratesIdOrPassport }, identityDocuments
      );
      if (patternError) {
        res.status(400).json({ error: patternError });
        return;
      }
    }

    // A branch user's personal fields (name, contact info...) live on their
    // own doc, but the branch's business fields (hours, bio, licenses...)
    // live on the org doc's branches[] entry — see GET /me for the same
    // split. Without this, e.g. the Schedules page's save would silently
    // write slots to a field GET /me never reads back for a branch user.
    if (clinic.branchId && clinic.orgId) {
      const { resource: org } = await clinicsContainer.item(clinic.orgId, clinic.orgId).read().catch(() => ({ resource: undefined as any }));
      if (!org) { res.status(404).json({ error: "Clinic profile not found." }); return; }

      const updatedUser = {
        ...clinic,
        fullName:             fullName             ?? clinic.fullName,
        phone:                phone                ?? clinic.phone,
        emiratesIdOrPassport: emiratesIdOrPassport ?? clinic.emiratesIdOrPassport ?? clinic.emiratesId,
        emiratesId:           emiratesIdOrPassport ?? clinic.emiratesId,
        email:                email                ?? clinic.email,
        gender:               gender               ?? clinic.gender,
        dateOfBirth:          dateOfBirth          ?? clinic.dateOfBirth,
        positionInClinic:     positionInClinic     ?? clinic.positionInClinic,
        languages:            languages            ?? clinic.languages,
        otherInfo:            otherInfo            ?? clinic.otherInfo,
        bloodGroup:           bloodGroup           ?? clinic.bloodGroup,
        maritalStatus:        maritalStatus        ?? clinic.maritalStatus,
        height:               height               ?? clinic.height,
        weight:               weight               ?? clinic.weight,
        updatedAt: new Date().toISOString(),
      };
      await clinicsContainer.items.upsert(updatedUser);

      const branchFieldsProvided = [licenseNumber, dohLicense, licenseFileUrl, licenseDetails, identityDocuments, address, addressProofFileUrl, description, city, postalCode, country, website, yearEstablished, consultationRates, paymentSettings, bio, clinicImageUrl, slots].some((v) => v !== undefined);
      const isMainBranchUser = clinic.branchId === clinic.orgId;
      let updatedBranch: any = isMainBranchUser
        ? mainBranchFrom(org)
        : (org.branches ?? []).find((b: any) => b.id === clinic.branchId) ?? null;

      if (branchFieldsProvided && isMainBranchUser) {
        // Main branch has no separate branches[] entry — its business
        // fields live directly on the org doc itself.
        const updatedOrg = {
          ...org,
          ...licenseFieldsFor(org, { licenseNumber, dohLicense, licenseFileUrl, licenseDetails }),
          licenseNumber:       licenseNumber       ?? org.licenseNumber,
          dohLicense:          dohLicense          ?? org.dohLicense,
          identityDocuments:   identityDocuments ? { ...org.identityDocuments, ...identityDocuments } : org.identityDocuments,
          address:             address             ?? org.address,
          addressProofFileUrl: addressProofFileUrl ?? org.addressProofFileUrl,
          description:         description         ?? org.description,
          city:                city                ?? org.city,
          postalCode:          postalCode          ?? org.postalCode,
          country:             country             ?? org.country,
          website:             website             ?? org.website,
          yearEstablished:     yearEstablished     ?? org.yearEstablished,
          consultationRates:   consultationRates   ?? org.consultationRates,
          paymentSettings:     paymentSettings     ?? org.paymentSettings,
          bio:                 bio                 ?? org.bio,
          clinicImageUrl:      clinicImageUrl      ?? org.clinicImageUrl,
          slots:               slots               ?? org.slots,
          updatedAt: new Date().toISOString(),
        };
        await clinicsContainer.items.upsert(updatedOrg);
        updatedBranch = mainBranchFrom(updatedOrg);
      } else if (branchFieldsProvided && updatedBranch) {
        const branches = (org.branches ?? []).map((b: any) => {
          if (b.id !== clinic.branchId) return b;
          updatedBranch = {
            ...b,
            ...licenseFieldsFor(b, { licenseNumber, dohLicense, licenseFileUrl, licenseDetails }),
            licenseNumber:       licenseNumber       ?? b.licenseNumber,
            dohLicense:          dohLicense          ?? b.dohLicense,
            identityDocuments:   identityDocuments ? { ...b.identityDocuments, ...identityDocuments } : b.identityDocuments,
            address:             address             ?? b.address,
            addressProofFileUrl: addressProofFileUrl ?? b.addressProofFileUrl,
            description:         description         ?? b.description,
            city:                city                ?? b.city,
            postalCode:          postalCode          ?? b.postalCode,
            country:             country             ?? b.country,
            website:             website             ?? b.website,
            yearEstablished:     yearEstablished     ?? b.yearEstablished,
            consultationRates:   consultationRates   ?? b.consultationRates,
            paymentSettings:     paymentSettings     ?? b.paymentSettings,
            bio:                 bio                 ?? b.bio,
            clinicImageUrl:      clinicImageUrl      ?? b.clinicImageUrl,
            slots:               slots               ?? b.slots,
          };
          return updatedBranch;
        });
        await clinicsContainer.items.upsert({ ...org, branches, updatedAt: new Date().toISOString() });
      }

      logActivity({
        source: "clinic",
        action: "Branch Profile Updated",
        details: `${updatedUser.fullName ?? clinicId} updated branch "${updatedBranch?.name ?? clinic.branchId}"`,
        performedBy: updatedUser.fullName ?? "Clinic",
        performedById: clinicId,
        entityType: "clinic",
        entityId: clinicId,
      });

      res.json({
        status: "OK",
        clinic: {
          ...updatedUser,
          fullName: updatedBranch?.name ?? updatedUser.fullName,
          clinicImageUrl: updatedBranch?.clinicImageUrl ?? null,
          slots: updatedBranch?.slots ?? [],
          isOnline: updatedBranch?.isOnline,
          bio: updatedBranch?.bio ?? null,
          licenseNumber: updatedBranch?.licenseNumber ?? null,
          dohLicense: updatedBranch?.dohLicense ?? null,
          address: updatedBranch?.address ?? updatedUser.address ?? null,
          description: updatedBranch?.description ?? null,
          city: updatedBranch?.city ?? null,
          postalCode: updatedBranch?.postalCode ?? null,
          country: updatedBranch?.country ?? null,
          website: updatedBranch?.website ?? null,
          yearEstablished: updatedBranch?.yearEstablished ?? null,
          consultationRates: updatedBranch?.consultationRates ?? [],
          paymentSettings: updatedBranch?.paymentSettings ?? null,
          insurances: org.insurances ?? [],
          isMultiBranchOrg: false,
        },
      });
      return;
    }

    const updated = {
      ...clinic,
      clinicName:            clinicName            ?? clinic.clinicName,
      fullName:              fullName              ?? clinic.fullName,
      phone:                 phone                 ?? clinic.phone,
      emiratesIdOrPassport:  emiratesIdOrPassport  ?? clinic.emiratesIdOrPassport,
      email:                 email                 ?? clinic.email,
      gender:                gender                ?? clinic.gender,
      dateOfBirth:           dateOfBirth           ?? clinic.dateOfBirth,
      positionInClinic:      positionInClinic      ?? clinic.positionInClinic,
      languages:             languages             ?? clinic.languages,
      otherInfo:             otherInfo             ?? clinic.otherInfo,
      bloodGroup:            bloodGroup            ?? clinic.bloodGroup,
      maritalStatus:         maritalStatus         ?? clinic.maritalStatus,
      height:                height                ?? clinic.height,
      weight:                weight                ?? clinic.weight,
      insurances:            insurances            ?? clinic.insurances,
      ...licenseFieldsFor(clinic, { licenseNumber, dohLicense, licenseFileUrl, licenseDetails }),
      licenseNumber:         licenseNumber         ?? clinic.licenseNumber,
      dohLicense:            dohLicense            ?? clinic.dohLicense,
      identityDocuments:     identityDocuments ? { ...clinic.identityDocuments, ...identityDocuments } : clinic.identityDocuments,
      address:               address               ?? clinic.address,
      addressProofFileUrl:   addressProofFileUrl   ?? clinic.addressProofFileUrl,
      description:           description           ?? clinic.description,
      city:                  city                  ?? clinic.city,
      postalCode:            postalCode            ?? clinic.postalCode,
      country:               country               ?? clinic.country,
      website:               website               ?? clinic.website,
      yearEstablished:       yearEstablished       ?? clinic.yearEstablished,
      consultationRates:     consultationRates     ?? clinic.consultationRates,
      paymentSettings:       paymentSettings       ?? clinic.paymentSettings,
      bio:                   bio                   ?? clinic.bio,
      clinicImageUrl:        clinicImageUrl        ?? clinic.clinicImageUrl,
      slots:                 slots                 ?? clinic.slots,
      isMultiBranchOrg:      isMultiBranchOrg       ?? clinic.isMultiBranchOrg,
      branches:              Array.isArray(branches)
        ? branches.map((b: any) => {
            const prevBranch = (clinic.branches ?? []).find((x: any) => x?.id === b?.id);
            return {
              ...b,
              ...licenseFieldsFor(prevBranch ?? {}, {
                licenseNumber: b?.licenseNumber, dohLicense: b?.dohLicense,
                licenseFileUrl: b?.licenseFileUrl, licenseDetails: b?.licenseDetails ?? null,
              }),
            };
          })
        : clinic.branches,
      status:                "pending_approval",
      profileCompletedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await clinicsContainer.items.upsert(updated);

    logActivity({
      source: "clinic",
      action: "Clinic Profile Updated",
      details: `${updated.fullName ?? clinicId} submitted their clinic profile`,
      performedBy: updated.fullName ?? "Clinic",
      performedById: clinicId,
      entityType: "clinic",
      entityId: clinicId,
    });

    res.json({ status: "OK", clinic: updated });
  } catch (err) {
    console.error("Update clinic profile error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/clinics/dashboard ──────────────────────────────────────────────
// One-call aggregation for the clinic Home page: today/yesterday consultation
// counts, this/last month revenue, patients currently waiting online, a
// handful of upcoming appointments, and a live-derived "tasks" list. Nothing
// here is stored — same "compute from appointments/doctors on read" pattern
// as doctors.ts's own GET /doctor/tasks, just aggregated across the clinic's
// whole doctor roster instead of one doctor. This is entirely separate from
// (and doesn't touch) the doctor-portal's own /api/appointments/doctor/tasks.
// Must come before GET /:id below, or Express would match "dashboard" as an id.
// Extracted so the /analytics route (below, gated by the view_analytics
// permission) can reuse the exact same computation without duplicating it —
// this route itself stays open to every staff member, same as before.
async function computeClinicDashboard(scope: ClinicScope) {
  const clinicIds = scopeToClinicIds(scope);

  let clinicDoctors: any[] = [];
  if (clinicIds.length > 0) {
    const { clause, parameters } = buildInClause("c.clinicId", clinicIds);
    const { resources } = await doctorsContainer.items
      .query({
        query: `SELECT * FROM c WHERE ${clause} AND c.status = 'approved'`,
        parameters,
      })
      .fetchAll();
    clinicDoctors = resources;
  }
  const doctorIds: string[] = clinicDoctors.map((d: any) => d.id);
  const doctorNameById: Record<string, string> = {};
  clinicDoctors.forEach((d: any) => { doctorNameById[d.id] = d.fullName ?? "Doctor"; });

  let appointments: any[] = [];
  if (doctorIds.length > 0) {
    appointments = await queryDocuments<any>(appointmentsContainer, {
      query: `SELECT * FROM c WHERE c.doctorId IN (${doctorIds.map((_, i) => `@d${i}`).join(", ")})`,
      parameters: doctorIds.map((id, i) => ({ name: `@d${i}`, value: id })),
    });
  }

  const now = new Date();
  const startOfToday = new Date(now); startOfToday.setUTCHours(0, 0, 0, 0);
  const startOfTomorrow = new Date(startOfToday); startOfTomorrow.setUTCDate(startOfTomorrow.getUTCDate() + 1);
  const startOfYesterday = new Date(startOfToday); startOfYesterday.setUTCDate(startOfYesterday.getUTCDate() - 1);
  const startOfThisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const startOfNextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const startOfLastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));

  const inRange = (iso: string, start: Date, end: Date) => {
    const t = new Date(iso).getTime();
    return t >= start.getTime() && t < end.getTime();
  };

  const nonCancelled = appointments.filter((a) => a.status !== "cancelled");
  const consultationsToday = nonCancelled.filter((a) => inRange(a.scheduledAt, startOfToday, startOfTomorrow)).length;
  const consultationsYesterday = nonCancelled.filter((a) => inRange(a.scheduledAt, startOfYesterday, startOfToday)).length;

  const sumRevenue = (start: Date, end: Date) =>
    nonCancelled
      .filter((a) => inRange(a.scheduledAt, start, end))
      .reduce((sum, a) => sum + (a.paymentAmount ?? 0), 0);
  const revenueThisMonth = sumRevenue(startOfThisMonth, startOfNextMonth);
  const revenueLastMonth = sumRevenue(startOfLastMonth, startOfThisMonth);

  const waitingAppointments = appointments.filter(
    (a) => a.patientWaitingSince && a.status !== "completed" && a.status !== "cancelled"
  );

  const upcoming = appointments
    .filter((a) => a.status === "scheduled" && new Date(a.scheduledAt).getTime() >= now.getTime())
    .sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime())
    .slice(0, 5);

  const missingDocs = appointments.filter((a) => a.status === "completed" && !a.emr);

  // Last 8 days of consultation volume, for the "Patients This Month" trend card.
  const patientsTrend = Array.from({ length: 8 }, (_, idx) => {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - (7 - idx));
    const dateStr = d.toISOString().slice(0, 10);
    const count = nonCancelled.filter((a) => a.scheduledAt?.slice(0, 10) === dateStr).length;
    return { label: d.toLocaleDateString("en-US", { month: "short", day: "2-digit" }), count };
  });

  // Batch-fetch patient details needed for waiting list + recent appointments + missing-doc tasks
  const patientIds = Array.from(new Set([
    ...waitingAppointments.map((a) => a.patientId),
    ...upcoming.map((a) => a.patientId),
    ...missingDocs.map((a) => a.patientId),
  ].filter(Boolean)));
  const patientById: Record<string, any> = {};
  await Promise.all(patientIds.map(async (pid) => {
    try {
      const { resource } = await patientsContainer.item(pid, pid).read();
      if (resource) patientById[pid] = resource;
    } catch { /* skip */ }
  }));

  const tasks: any[] = [];
  for (const d of clinicDoctors) {
    if (d.slotsPending) {
      tasks.push({
        type: "doctor_schedule_pending",
        label: `${d.fullName ?? "A doctor"} submitted a schedule change awaiting your approval`,
        doctorId: d.id,
        doctorName: d.fullName ?? "Doctor",
      });
    }
  }
  for (const a of missingDocs) {
    tasks.push({
      type: "missing_documentation",
      label: `Missing consultation notes — ${patientById[a.patientId]?.fullName ?? "a patient"} with ${doctorNameById[a.doctorId] ?? "a doctor"}`,
      doctorId: a.doctorId,
      doctorName: doctorNameById[a.doctorId] ?? "Doctor",
      appointmentId: a.id,
    });
  }

  return {
    consultationsToday,
    consultationsYesterday,
    revenueThisMonth,
    revenueLastMonth,
    patientsWaiting: {
      count: waitingAppointments.length,
      patients: waitingAppointments.slice(0, 3).map((a) => ({
        name: patientById[a.patientId]?.fullName ?? "Patient",
        avatarUrl: patientById[a.patientId]?.avatarUrl ?? null,
      })),
    },
    recentAppointments: upcoming.map((a) => ({
      id: a.id,
      patientId: a.patientId,
      patientName: patientById[a.patientId]?.fullName ?? "Patient",
      patientEmail: patientById[a.patientId]?.email ?? "",
      doctorId: a.doctorId,
      doctorName: doctorNameById[a.doctorId] ?? "Doctor",
      scheduledAt: a.scheduledAt,
    })),
    tasks: { total: tasks.length, items: tasks },
    patientsTrend,
  };
}

router.get("/dashboard", requireRole("clinic"), async (req: SessionRequest, res: Response) => {
  const scope = await resolveClinicScope(req, res, { allowAggregate: true });
  if (!scope) return;
  try {
    res.json(await computeClinicDashboard(scope));
  } catch (err) {
    console.error("Clinic dashboard fetch error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/clinics/analytics ───────────────────────────────────────────────
// Same underlying data as /dashboard + /appointments + /feedback, combined
// into one response — but unlike those three (which stay open to every staff
// member for their own unrelated pages: Home, the main Appointments list, the
// main Feedback page, Branch Detail tabs), this route is gated by the
// view_analytics permission, since the Analytics page is the one place that
// permission is actually meant to restrict.
router.get("/analytics", requireRole("clinic"), async (req: SessionRequest, res: Response) => {
  const scope = await resolveClinicScope(req, res, { allowAggregate: true });
  if (!scope) return;
  if (!hasPermission(scope, "view_analytics")) { res.status(403).json({ error: "Not authorized." }); return; }
  try {
    const [dashboard, appointmentsData, feedbackData] = await Promise.all([
      computeClinicDashboard(scope),
      getClinicAppointmentsData(scope),
      getClinicFeedbackData(scope),
    ]);
    res.json({
      dashboard,
      appointments: appointmentsData.appointments,
      reviews: feedbackData.reviews,
      avgRating: feedbackData.avgRating,
    });
  } catch (err) {
    console.error("Clinic analytics fetch error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PATCH /api/clinics/online-status ────────────────────────────────────────
// Whether the clinic is currently open/accepting bookings. Mirrors
// doctors.ts's own PATCH /online-status, just on the clinic doc.
// Must also come before GET /:id below, same reason as /dashboard above.
router.patch("/online-status", requireRole("clinic"), async (req: SessionRequest, res: Response) => {
  const { isOnline } = req.body;
  if (typeof isOnline !== "boolean") {
    res.status(400).json({ error: "isOnline must be a boolean." });
    return;
  }

  const scope = await resolveClinicScope(req, res, { allowAggregate: false });
  if (!scope) return;

  try {
    if (scope.orgId) {
      // Branch context (either a branch user, or the org owner viewing as
      // one via ?branchId=) — availability is a property of the branch
      // itself (several users can share it), so it lives on the org doc's
      // branches[] entry, not on any individual login. The main branch is
      // the exception — it has no separate entry, so its isOnline lives
      // directly on the org doc.
      const { resource: org } = await clinicsContainer.item(scope.orgId, scope.orgId).read();
      if (!org) { res.status(404).json({ error: "Clinic not found." }); return; }

      if (scope.scopeId === scope.orgId) {
        await clinicsContainer.items.upsert({ ...org, isOnline, updatedAt: new Date().toISOString() });
        res.json({ status: "OK", isOnline });
        return;
      }

      const branches = (org.branches ?? []).map((b: any) =>
        b.id === scope.scopeId ? { ...b, isOnline } : b
      );
      await clinicsContainer.items.upsert({ ...org, branches, updatedAt: new Date().toISOString() });
      res.json({ status: "OK", isOnline });
      return;
    }

    const { resource: clinic } = await clinicsContainer.item(scope.scopeId, scope.scopeId).read();
    if (!clinic) { res.status(404).json({ error: "Clinic not found." }); return; }
    await clinicsContainer.items.upsert({ ...clinic, isOnline, updatedAt: new Date().toISOString() });
    res.json({ status: "OK", isOnline });
  } catch (err) {
    console.error("Update clinic online status error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/clinics/reviews ─────────────────────────────────────────────────
// Every patient review across the clinic's (or org's, aggregated across
// branches) doctors — powers the Profile page's "Patient Reviews" tab.
// There's no "peer" (clinic-to-clinic) review concept anywhere in the
// system, so that tab has nothing to aggregate — the frontend just shows it
// empty. Must come before GET /:id below, same reason as /dashboard above.
router.get("/reviews", requireRole("clinic"), async (req: SessionRequest, res: Response) => {
  const scope = await resolveClinicScope(req, res, { allowAggregate: true });
  if (!scope) return;
  const clinicIds = scopeToClinicIds(scope);

  try {
    if (clinicIds.length === 0) {
      res.json({ reviews: [], total: 0, avgRating: null });
      return;
    }

    const { clause, parameters } = buildInClause("c.clinicId", clinicIds);
    const { resources: docs } = await doctorsContainer.items
      .query({ query: `SELECT c.id FROM c WHERE ${clause}`, parameters })
      .fetchAll();
    const doctorIds: string[] = docs.map((d: any) => d.id);

    if (doctorIds.length === 0) {
      res.json({ reviews: [], total: 0, avgRating: null });
      return;
    }

    const { clause: doctorClause, parameters: doctorParams } = buildInClause("c.provider.id", doctorIds);
    const reviews = await queryDocuments<any>(feedbackContainer, {
      query: `SELECT * FROM c WHERE c.folder = 'appointment' AND ${doctorClause} ORDER BY c.createdAt DESC`,
      parameters: doctorParams,
    });

    const total = reviews.length;
    const avgRating = total > 0
      ? Math.round((reviews.reduce((s: number, r: any) => s + (r.rating ?? 0), 0) / total) * 10) / 10
      : null;

    res.json({ reviews, total, avgRating });
  } catch (err) {
    console.error("Fetch clinic reviews error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// Strips fields that mainBranchFrom()/branchAsPublicClinic() legitimately
// include for the clinic's OWN authenticated /me view (payout configuration,
// an internal address-verification document) but that a public,
// unauthenticated directory listing/profile has no business exposing.
function omitInternalFields<T extends { paymentSettings?: unknown; addressProofFileUrl?: unknown }>(shape: T) {
  const { paymentSettings, addressProofFileUrl, ...rest } = shape;
  return rest;
}

// ─── GET /api/clinics ─────────────────────────────────────────────────────────
// Public directory — approved clinics only, scoped to the calling brand's
// own org (clinic doc's tenantId) via the `X-Org-Slug` header, same as
// GET /api/doctors — see resolveOrgIdFromHeader. clinicsContainer also
// stores branch senior-staff login docs (they carry their own personal
// fullName and a branchId), which are accounts, not clinics — excluded here
// so they never appear in the patient-facing directory (e.g. a branch's
// staff member showing up as if they were a clinic of their own). Each
// org's active additional branches have their own doctors too, so they're
// listed as their own entries alongside the org's main-branch entry, not
// just folded into it.
router.get("/", async (req: Request, res: Response) => {
  try {
    const orgSlug = typeof req.headers["x-org-slug"] === "string" ? req.headers["x-org-slug"] : undefined;
    const orgId = await resolveOrgIdFromHeader(orgSlug);

    const { resources: orgs } = await clinicsContainer.items
      .query({
        query: "SELECT * FROM c WHERE c.status = @status AND c.tenantId = @orgId AND NOT IS_DEFINED(c.branchId) ORDER BY c.approvedAt DESC",
        parameters: [{ name: "@status", value: "approved" }, { name: "@orgId", value: orgId }],
      })
      .fetchAll();

    const clinics = orgs.flatMap((org: any) => [
      omitInternalFields({ ...mainBranchFrom(org), clinicName: org.clinicName || org.fullName, fullName: org.clinicName || org.fullName }),
      ...(org.branches ?? [])
        .filter((b: any) => b.status === "active")
        .map((b: any) => omitInternalFields(branchAsPublicClinic(org, b))),
    ]);

    res.json({ clinics });
  } catch (err) {
    console.error("Fetch clinics error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/clinics/:id ─────────────────────────────────────────────────────
// Public clinic profile. Must come after all literal-path routes above.
// A doctor's clinicId may point at a real additional branch, which has no
// standalone Cosmos document of its own (it only exists as an entry inside
// its parent org's branches[] array) — so a plain point-read 404s for it.
// Falls back to searching branches[] across orgs and synthesizing a
// clinic-shaped view from the matched branch, mirroring mainBranchFrom.
router.get("/:id", async (req: Request, res: Response) => {
  try {
    const { resource: direct } = await clinicsContainer
      .item(req.params.id, req.params.id)
      .read()
      .catch(() => ({ resource: undefined as any }));

    if (direct && direct.status === "approved" && !direct.branchId) {
      res.json({ clinic: omitInternalFields({ ...mainBranchFrom(direct), clinicName: direct.clinicName || direct.fullName, fullName: direct.clinicName || direct.fullName }) });
      return;
    }

    const { resources: orgMatches } = await clinicsContainer.items
      .query({
        query: "SELECT VALUE c FROM c JOIN b IN c.branches WHERE b.id = @branchId AND c.status = 'approved'",
        parameters: [{ name: "@branchId", value: req.params.id }],
      })
      .fetchAll();
    const org = orgMatches[0];
    const branch = org?.branches?.find((b: any) => b.id === req.params.id);

    if (!branch || branch.status !== "active") {
      res.status(404).json({ error: "Clinic not found." });
      return;
    }

    res.json({ clinic: omitInternalFields(branchAsPublicClinic(org, branch)) });
  } catch (err) {
    console.error("Fetch clinic error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/clinics/:id/diagnosis ──────────────────────────────────────────
// Top appointment reasons across every doctor at this clinic — powers the
// "Facilities and specialities" stat tiles on the Clinic Profile screen.
// Mirrors adminDoctors.ts's per-doctor GET /:id/diagnosis, aggregated over
// the clinic's whole doctor roster instead of one doctor.
router.get("/:id/diagnosis", async (req: Request, res: Response) => {
  try {
    const { resources: clinicDoctors } = await doctorsContainer.items
      .query({
        query: "SELECT c.id FROM c WHERE c.clinicId = @clinicId AND c.status = 'approved'",
        parameters: [{ name: "@clinicId", value: req.params.id }],
      })
      .fetchAll();
    const doctorIds = clinicDoctors.map((d: any) => d.id);

    if (doctorIds.length === 0) {
      res.json({ diagnosis: [], total: 0 });
      return;
    }

    const appointments = await queryDocuments<any>(appointmentsContainer, {
      query: `SELECT c.reason FROM c WHERE c.doctorId IN (${doctorIds.map((_, i) => `@d${i}`).join(", ")}) AND c.status != 'cancelled'`,
      parameters: doctorIds.map((id, i) => ({ name: `@d${i}`, value: id })),
    });

    const counts: Record<string, number> = {};
    for (const apt of appointments) {
      if (apt.reason) {
        const key = apt.reason.trim();
        counts[key] = (counts[key] ?? 0) + 1;
      }
    }

    const diagnosis = Object.entries(counts)
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    res.json({ diagnosis, total: appointments.length });
  } catch (err) {
    console.error("Clinic diagnosis fetch error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

export default router;
