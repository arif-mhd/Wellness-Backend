import { Router, Request, Response } from "express";
import EmailPassword from "supertokens-node/recipe/emailpassword";
import { doctorsContainer, appointmentsContainer, queryDocuments, patientsContainer, otpCodesContainer, feedbackContainer, clinicsContainer, labServicesContainer } from "../config/cosmos";
import { requireRole } from "../middleware/requireRole";
import { SessionRequest } from "supertokens-node/framework/express";
import multer from "multer";
import { uploadBlob, generateSasUrl } from "../config/blob";
import { logActivity } from "../utils/activityLogger";
import { hasDoctorPermission } from "../utils/doctorPermissions";
import { notifyClinic } from "./clinicPayments";
import { loadOrgDocForClinicId } from "./clinicInsurance";
import { resolveOrgIdFromHeader, getClinicIdsForOrg } from "../utils/orgScope";
import { buildInClause } from "../utils/clinicScope";
import { resolveTimezoneForDoctor } from "../utils/timezone";
import { availableTimes, isAvailableNow, nextFreeSlot } from "../utils/doctorAvailability";
import { searchDoctors } from "../utils/doctorSearch";
import { validateIdentityFieldPatterns } from "../config/countries";
import { resolveCountryConfigForDoctor } from "../utils/orgScope";

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// ─── POST /api/doctors/upload ────────────────────────────────────────────────
// Multipart file upload for doctor profile assets (avatar, emirates ID, certificates).
// Accessible by doctor_pending (onboarding) and doctor (profile updates).
// Field names: avatar | emiratesId | degree | spec | other
// Returns a SAS URL for each uploaded file.
router.post(
  "/upload",
  requireRole("doctor"),
  upload.fields([
    { name: "avatar", maxCount: 1 },
    { name: "emiratesId", maxCount: 1 },
    { name: "degree", maxCount: 1 },
    { name: "spec", maxCount: 1 },
    { name: "other", maxCount: 1 },
  ]),
  async (req: SessionRequest, res: Response) => {
    const doctorId = req.session!.getUserId();
    const files = req.files as Record<string, Express.Multer.File[]>;
    const urls: Record<string, string> = {};

    const MIME_EXT: Record<string, string> = {
      "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png",
      "application/pdf": "pdf",
    };

    try {
      for (const [field, fileArr] of Object.entries(files ?? {})) {
        const file = fileArr[0];
        const ext = MIME_EXT[file.mimetype] ?? "bin";
        const filename = (field === "avatar" || field === "emiratesId" || field === "degree" || field === "spec")
          ? field
          : `${field}_${Date.now()}`;
        const blobPath = `doctors/${doctorId}/${filename}.${ext}`;
        await uploadBlob(blobPath, file.buffer, file.mimetype);
        urls[field] = generateSasUrl(blobPath);
      }
      res.json({ status: "OK", urls });
    } catch (err) {
      console.error("Doctor file upload error:", err);
      res.status(500).json({ error: "File upload failed." });
    }
  }
);

// ─── GET /api/doctors/me ─────────────────────────────────────────────────────
// Returns the currently logged-in doctor's own profile (doctor or doctor_pending role).
router.get("/me", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  try {
    const { resource: doctor } = await doctorsContainer.item(doctorId, doctorId).read();
    if (!doctor) { res.status(404).json({ error: "Doctor not found." }); return; }

    // Which labs (clinic-owned, for now) this doctor has been assigned to —
    // drives whether doctor-portal's sidebar shows the "Lab Approvals" tab.
    // Piggybacks on this same already-polled endpoint (SidebarContext polls
    // it every 30s) rather than adding a new one.
    const { resources: labs } = await labServicesContainer.items.query({
      query: "SELECT c.id, c.name FROM c WHERE ARRAY_CONTAINS(c.assignedDoctorIds, @doctorId)",
      parameters: [{ name: "@doctorId", value: doctorId }],
    }).fetchAll();

    // A lab's assigned doctors also review its vaccination bookings, so the
    // same assignment drives the "Vaccinations" tab.
    res.json({ doctor, labAssignments: labs, hasVaccinationAssignment: labs.length > 0 });
  } catch (err) {
    console.error("Get doctor me error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PUT /api/doctors/profile ───────────────────────────────────────────────
// Doctor submits their full onboarding profile after signup.
// Called by the complete-profile wizard. Saves all details to Cosmos.
router.put("/profile", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const {
    // Personal
    bio, businessEmail, bloodGroup, height, weight,
    maritalStatus, address, postalCode, languages,
    phone, timezone, consultationTimeLimitMins,
    avatarUrl, emiratesIdFileUrl,
    // Medical career
    specialty, license, experience, medicalSchool, residency,
    // Fees
    fees, feesPerEmirate,
    // Availability slots
    slots,
    // Documents
    degreeFileUrl, specFileUrl, otherFileUrl,
    // Payment/bank details
    bankDetails,
    // Country-specific identity/license fields with no dedicated column
    // (e.g. India's Medical Council Registration No.) — keyed by the
    // doctor's org's country config identityFields[].key.
    identityDocuments,
  } = req.body;

  try {
    const { resource: doctor } = await doctorsContainer.item(doctorId, doctorId).read();
    if (!doctor) {
      res.status(404).json({ error: "Doctor profile not found." });
      return;
    }
    if (!hasDoctorPermission(doctor, "manage_own_profile")) {
      res.status(403).json({ error: "You don't have permission to edit your profile." });
      return;
    }

    // Country-specific identity documents (Medical Council Registration for
    // IN, Emirates ID for AE) go in the generic bag — check their format
    // against this doctor's own country, same as the clinic/patient routes.
    if (identityDocuments) {
      const countryConfig = await resolveCountryConfigForDoctor(doctor);
      const patternError = validateIdentityFieldPatterns(countryConfig, "doctor", { license }, identityDocuments);
      if (patternError) {
        res.status(400).json({ error: patternError });
        return;
      }
    }

    const updated = {
      ...doctor,
      bio:                       bio                       ?? doctor.bio,
      businessEmail:             businessEmail             ?? doctor.businessEmail,
      bloodGroup:                bloodGroup                ?? doctor.bloodGroup,
      height:                    height                    ?? doctor.height,
      weight:                    weight                    ?? doctor.weight,
      maritalStatus:             maritalStatus             ?? doctor.maritalStatus,
      address:                   address                   ?? doctor.address,
      postalCode:                postalCode                ?? doctor.postalCode,
      languages:                 languages                 ?? doctor.languages,
      phone:                     phone                     ?? doctor.phone,
      timezone:                  timezone                  ?? doctor.timezone,
      consultationTimeLimitMins: consultationTimeLimitMins ?? doctor.consultationTimeLimitMins,
      avatarUrl:                 avatarUrl                 ?? doctor.avatarUrl,
      emiratesIdFileUrl: emiratesIdFileUrl ?? doctor.emiratesIdFileUrl,
      specialty: specialty ?? doctor.specialty,
      license: license ?? doctor.license,
      identityDocuments: identityDocuments ? { ...doctor.identityDocuments, ...identityDocuments } : doctor.identityDocuments,
      experience: experience ?? doctor.experience,
      medicalSchool: medicalSchool ?? doctor.medicalSchool,
      residency: residency ?? doctor.residency,
      fees: fees ?? doctor.fees,
      feesPerEmirate: feesPerEmirate ?? doctor.feesPerEmirate,
      slots: slots ?? doctor.slots,
      degreeFileUrl: degreeFileUrl ?? doctor.degreeFileUrl,
      specFileUrl: specFileUrl ?? doctor.specFileUrl,
      otherFileUrl: otherFileUrl ?? doctor.otherFileUrl,
      bankDetails: bankDetails ?? doctor.bankDetails,
      profileCompletedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await doctorsContainer.items.upsert(updated);

    logActivity({
      source: "doctor",
      action: "Doctor Profile Updated",
      details: `Dr. ${updated.fullName ?? doctorId} submitted profile (${updated.specialty ?? "specialty TBD"})`,
      performedBy: updated.fullName ?? "Doctor",
      performedById: doctorId,
      entityType: "doctor",
      entityId: doctorId,
    });

    res.json({ status: "OK", doctor: updated });
  } catch (err) {
    console.error("Update doctor profile error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PUT /api/doctors/slots ──────────────────────────────────────────────────
// Doctor sets their weekly availability. Slots shape:
// [{ dayOfWeek: 1, startTime: "09:00", endTime: "17:00", slotDurationMins: 30, isActive: true }]
router.put("/slots", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { slots } = req.body;

  if (!Array.isArray(slots)) {
    res.status(400).json({ error: "slots must be an array." });
    return;
  }

  try {
    const { resource: doctor } = await doctorsContainer.item(doctorId, doctorId).read();
    if (!doctor) {
      res.status(404).json({ error: "Doctor profile not found." });
      return;
    }
    if (!hasDoctorPermission(doctor, "manage_own_schedule")) {
      res.status(403).json({ error: "You don't have permission to manage your schedule." });
      return;
    }

    const updated = { ...doctor, tempSlots: slots, slotsPending: true, updatedAt: new Date().toISOString() };
    await doctorsContainer.items.upsert(updated);

    // Let the clinic's own staff know a request is waiting on them — without
    // this, the only way to discover a pending change was to stumble onto
    // the Home dashboard's generic task list.
    if (doctor.clinicId) {
      try {
        const org = await loadOrgDocForClinicId(doctor.clinicId);
        if (org) {
          await notifyClinic(org.id, {
            type: "doctor_schedule_pending",
            title: "Schedule Change Awaiting Approval",
            body: `Dr. ${doctor.fullName ?? "A doctor"} submitted an availability change for your review.`,
            referenceId: doctor.id,
          });
        }
      } catch (err) {
        console.error("[doctors] Failed to notify clinic of pending schedule change:", err);
      }
    }

    res.json({ status: "OK", slots: doctor.slots ?? [], tempSlots: slots });
  } catch (err) {
    console.error("Set slots error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/doctors/slots ──────────────────────────────────────────────────
// Returns the currently logged-in doctor's own slots
router.get("/slots", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  try {
    const { resource: doctor } = await doctorsContainer.item(doctorId, doctorId).read();
    if (!doctor) {
      res.status(404).json({ error: "Doctor profile not found." });
      return;
    }
    res.json({
      slots: doctor.slots ?? [],
      tempSlots: doctor.tempSlots ?? [],
      slotsPending: doctor.slotsPending ?? false,
      hasClinic: !!doctor.clinicId,
    });
  } catch (err) {
    console.error("Get doctor slots error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/doctors/absences ───────────────────────────────────────────────
router.get("/absences", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  try {
    const { resource: doctor } = await doctorsContainer.item(doctorId, doctorId).read();
    if (!doctor) {
      res.status(404).json({ error: "Doctor profile not found." });
      return;
    }
    res.json({ absences: doctor.absences ?? [] });
  } catch (err) {
    console.error("Get doctor absences error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/doctors/absences/check-conflicts ──────────────────────────────
router.post("/absences/check-conflicts", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { startDate, endDate } = req.body;

  if (!startDate || !endDate) {
    res.status(400).json({ error: "startDate and endDate are required." });
    return;
  }

  try {
    // Query appointments within the time frame
    const rangeStart = new Date(new Date(startDate).getTime() - 30 * 60 * 1000).toISOString();
    const appts = await queryDocuments<any>(appointmentsContainer, {
      query: `SELECT c.id, c.patientId, c.scheduledAt, c.reason, c.durationMins, c.familyMemberId FROM c
              WHERE c.doctorId = @doctorId
                AND c.status != 'cancelled'
                AND c.scheduledAt >= @rangeStart
                AND c.scheduledAt <= @rangeEnd`,
      parameters: [
        { name: "@doctorId", value: doctorId },
        { name: "@rangeStart", value: rangeStart },
        { name: "@rangeEnd", value: endDate },
      ],
    });

    const conflicts = [];
    for (const a of appts) {
      const apptStart = new Date(a.scheduledAt);
      const apptEnd = new Date(apptStart.getTime() + (a.durationMins || 30) * 60 * 1000);
      if (apptStart < new Date(endDate) && apptEnd > new Date(startDate)) {
        // Fetch patient details
        let patientName = "Unknown Patient";
        let patientAvatarUrl = null;
        let patientDob = null;
        try {
          const { resource: patient } = await patientsContainer.item(a.patientId, a.patientId).read();
          if (patient) {
            patientName = patient.fullName ?? patientName;
            patientAvatarUrl = patient.avatarUrl ?? null;
            patientDob = patient.dateOfBirth ?? patient.dob ?? null;
            if (a.familyMemberId && patient.familyMembers) {
              const member = patient.familyMembers.find((m: any) => m.id === a.familyMemberId);
              if (member) {
                patientName = member.fullName ?? patientName;
                patientAvatarUrl = member.avatarUrl ?? patientAvatarUrl;
                patientDob = member.dateOfBirth ?? member.dob ?? patientDob;
              }
            }
          }
        } catch { }

        conflicts.push({
          id: a.id,
          patientName,
          patientAvatarUrl,
          patientDob,
          scheduledAt: a.scheduledAt,
          reason: a.reason ?? "General Consultation",
        });
      }
    }

    res.json({ conflicts });
  } catch (err) {
    console.error("Check conflicts error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/doctors/absences ──────────────────────────────────────────────
router.post("/absences", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { startDate, endDate, reason, fileUrl, fileName } = req.body;

  if (!startDate || !endDate || !reason) {
    res.status(400).json({ error: "startDate, endDate, and reason are required." });
    return;
  }

  try {
    const { resource: doctor } = await doctorsContainer.item(doctorId, doctorId).read();
    if (!doctor) {
      res.status(404).json({ error: "Doctor profile not found." });
      return;
    }
    if (!hasDoctorPermission(doctor, "manage_own_schedule")) {
      res.status(403).json({ error: "You don't have permission to manage your schedule." });
      return;
    }

    // 1. Calculate conflicts
    const rangeStart = new Date(new Date(startDate).getTime() - 30 * 60 * 1000).toISOString();
    const appts = await queryDocuments<any>(appointmentsContainer, {
      query: `SELECT c.id, c.patientId, c.scheduledAt, c.reason, c.durationMins, c.familyMemberId FROM c
              WHERE c.doctorId = @doctorId
                AND c.status != 'cancelled'
                AND c.scheduledAt >= @rangeStart
                AND c.scheduledAt <= @rangeEnd`,
      parameters: [
        { name: "@doctorId", value: doctorId },
        { name: "@rangeStart", value: rangeStart },
        { name: "@rangeEnd", value: endDate },
      ],
    });

    const conflicts = [];
    for (const a of appts) {
      const apptStart = new Date(a.scheduledAt);
      const apptEnd = new Date(apptStart.getTime() + (a.durationMins || 30) * 60 * 1000);
      if (apptStart < new Date(endDate) && apptEnd > new Date(startDate)) {
        conflicts.push(a);
      }
    }

    // Conflicting appointments must be explicitly rescheduled (via
    // PATCH /:id/reschedule) before the absence can be confirmed — we no
    // longer auto-cancel them out from under the patient.
    if (conflicts.length > 0) {
      res.status(409).json({
        error: "There are appointments booked during this absence window. Please reschedule them first.",
        conflicts,
      });
      return;
    }

    const now = new Date().toISOString();

    // 3. Create the absence entry
    const startObj = new Date(startDate);
    const endObj = new Date(endDate);
    const diffMs = endObj.getTime() - startObj.getTime();
    // Round to the nearest whole hour before formatting — an unrounded
    // float (e.g. a "full day" range ending at 23:59:59 rather than exactly
    // 24h later) would otherwise print as "23.9997222222222 hour(s))".
    const diffHours = Math.round(diffMs / (1000 * 60 * 60));
    let duration = `${diffHours} hour(s)`;
    if (diffHours >= 24) {
      const diffDays = Math.round(diffHours / 24);
      duration = `${diffDays} day(s)`;
    }

    const newAbsence = {
      id: "abs_" + Date.now().toString(36) + Math.random().toString(36).substring(2, 6),
      startDate,
      endDate,
      reason,
      duration,
      fileName: fileName || null,
      fileUrl: fileUrl || null,
      createdAt: now,
      status: "pending",
    };

    const currentAbsences = doctor.absences ?? [];
    const updatedDoctor = {
      ...doctor,
      absences: [...currentAbsences, newAbsence],
      updatedAt: now,
    };
    await doctorsContainer.items.upsert(updatedDoctor);

    // Let the clinic's senior staff/admin know a leave request is waiting on
    // them — without this, the only way to discover it was to stumble onto
    // the Doctors Timing tab. Mirrors the doctor_schedule_pending notify
    // below in PUT /slots.
    if (doctor.clinicId) {
      try {
        const org = await loadOrgDocForClinicId(doctor.clinicId);
        if (org) {
          await notifyClinic(org.id, {
            type: "absence_pending",
            title: "Leave Request Awaiting Approval",
            body: `Dr. ${doctor.fullName ?? "A doctor"} marked an absence (${duration}) for your review.`,
            referenceId: newAbsence.id,
          });
        }
      } catch (err) {
        console.error("[doctors] Failed to notify clinic of pending absence:", err);
      }
    }

    res.status(201).json({ status: "OK", absences: updatedDoctor.absences });
  } catch (err) {
    console.error("Create absence error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── DELETE /api/doctors/absences/:id ────────────────────────────────────────
router.delete("/absences/:id", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { id } = req.params;

  try {
    const { resource: doctor } = await doctorsContainer.item(doctorId, doctorId).read();
    if (!doctor) {
      res.status(404).json({ error: "Doctor profile not found." });
      return;
    }
    if (!hasDoctorPermission(doctor, "manage_own_schedule")) {
      res.status(403).json({ error: "You don't have permission to manage your schedule." });
      return;
    }

    const currentAbsences = doctor.absences ?? [];
    const updatedAbsences = currentAbsences.filter((abs: any) => abs.id !== id);

    const updatedDoctor = {
      ...doctor,
      absences: updatedAbsences,
      updatedAt: new Date().toISOString(),
    };
    await doctorsContainer.items.upsert(updatedDoctor);

    res.json({ status: "OK", absences: updatedAbsences });
  } catch (err) {
    console.error("Delete absence error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/doctors/:id/slots ──────────────────────────────────────────────
router.get("/:id/slots", async (req: Request, res: Response) => {
  const { id } = req.params;
  try {
    const { resource: doctor } = await doctorsContainer.item(id, id).read();
    if (!doctor || doctor.status !== "approved") {
      res.status(404).json({ error: "Doctor not found." });
      return;
    }
    res.json({ slots: doctor.slots ?? [] });
  } catch (err) {
    console.error("Get slots error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/doctors/:id/available-slots?date=YYYY-MM-DD ───────────────────
// Returns the list of available time strings (HH:MM) for a specific date,
// excluding slots already booked for that doctor and any that have already
// passed (relative to the clinic's own business timezone, not the server's).
router.get("/:id/available-slots", async (req: Request, res: Response) => {
  const { id } = req.params;
  const { date } = req.query;

  if (!date || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: "date query param required (YYYY-MM-DD)" });
    return;
  }

  try {
    const { resource: doctor } = await doctorsContainer.item(id, id).read();
    if (!doctor || doctor.status !== "approved") {
      res.status(404).json({ error: "Doctor not found." });
      return;
    }

    // Schedule, leave, already-started and booked slots are all worked out
    // in the clinic's own timezone — see utils/doctorAvailability.
    const timezone = await resolveTimezoneForDoctor(doctor);
    res.json(await availableTimes(doctor, date, timezone));
  } catch (err) {
    console.error("Available slots error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/doctors/search?q=<query> ──────────────────────────────────────
// Doctor searches across their own patients, appointments, and prescriptions.
// Returns categorised results: patients, appointments, prescriptions.
router.get("/search", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const q = ((req.query.q as string) ?? "").trim().toLowerCase();

  if (!q || q.length < 2) {
    res.json({ patients: [], appointments: [], prescriptions: [] });
    return;
  }

  try {
    // Fetch all of this doctor's appointments (with patient info)
    const allApts = await queryDocuments<any>(appointmentsContainer, {
      query: `SELECT * FROM c WHERE c.doctorId = @doctorId ORDER BY c.scheduledAt DESC`,
      parameters: [{ name: "@doctorId", value: doctorId }],
    });

    // Collect unique patient IDs this doctor has seen
    const patientIds = Array.from(new Set(allApts.map((a: any) => a.patientId).filter(Boolean)));

    // Fetch patient docs in parallel (cap at 50 to avoid blowing throughput)
    const patientDocs: Record<string, any> = {};
    await Promise.all(
      patientIds.slice(0, 50).map(async (pid: string) => {
        try {
          const { resource } = await patientsContainer.item(pid, pid).read();
          if (resource) patientDocs[pid] = resource;
        } catch { /* ignore missing */ }
      })
    );

    // ── Patients section ─────────────────────────────────────────────────────
    const matchedPatients: any[] = [];
    const seenPatients = new Set<string>();
    for (const pid of patientIds) {
      if (seenPatients.has(pid)) continue;
      seenPatients.add(pid);
      const p = patientDocs[pid];
      if (!p) continue;
      const haystack = [p.fullName, p.email, p.phone, p.gender, p.dob, p.dateOfBirth]
        .filter(Boolean).join(" ").toLowerCase();
      if (haystack.includes(q)) {
        matchedPatients.push({
          type: "patient",
          id: pid,
          title: p.fullName ?? "Patient",
          subtitle: p.email ?? p.phone ?? "",
          avatarUrl: p.avatarUrl ?? null,
          href: `/appointments/patient-details?id=${pid}&from=patients`,
        });
      }
      if (matchedPatients.length >= 5) break;
    }

    // ── Appointments section ─────────────────────────────────────────────────
    const matchedApts: any[] = [];
    for (const a of allApts) {
      if (matchedApts.length >= 5) break;
      const patient = patientDocs[a.patientId];
      const patientName = patient?.fullName ?? "Patient";
      const haystack = [patientName, a.reason, a.status, a.scheduledAt, a.id]
        .filter(Boolean).join(" ").toLowerCase();
      if (haystack.includes(q)) {
        matchedApts.push({
          type: "appointment",
          id: a.id,
          title: patientName,
          subtitle: `${a.id} · ${a.reason ?? "Consultation"} · ${a.status}`,
          date: a.scheduledAt,
          status: a.status,
          avatarUrl: patient?.avatarUrl ?? null,
          href: `/appointments/complete-emr?appointmentId=${a.id}&patientName=${encodeURIComponent(patientName)}`,
        });
      }
    }

    // ── Prescriptions section (appointments that have EMR medicines saved) ───
    const matchedPrescriptions: any[] = [];
    for (const a of allApts) {
      if (matchedPrescriptions.length >= 5) break;
      if (!a.emr?.medicines?.length) continue;
      const patient = patientDocs[a.patientId];
      const patientName = patient?.fullName ?? "Patient";
      const medNames = (a.emr.medicines as any[]).map((m: any) => m.name ?? "").join(" ");
      const haystack = [patientName, medNames, a.reason, a.id].filter(Boolean).join(" ").toLowerCase();
      if (haystack.includes(q)) {
        matchedPrescriptions.push({
          type: "prescription",
          id: a.id,
          title: patientName,
          subtitle: (a.emr.medicines as any[]).slice(0, 3).map((m: any) => m.name).filter(Boolean).join(", "),
          date: a.emr.savedAt ?? a.scheduledAt,
          avatarUrl: patient?.avatarUrl ?? null,
          href: `/appointments/patient-details?id=${a.patientId}&from=patients`,
        });
      }
    }

    res.json({
      patients: matchedPatients,
      appointments: matchedApts,
      prescriptions: matchedPrescriptions,
    });
  } catch (err) {
    console.error("Doctor search error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PATCH /api/doctors/online-status ───────────────────────────────────────
// Doctors are online based on schedule by default.
// isManuallyOffline: true  → doctor on break (overrides schedule → offline)
// isManuallyOffline: false → doctor follows schedule (auto online during working hours)
router.patch("/online-status", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { isOnline, isManuallyOffline } = req.body;
  if (typeof isOnline !== "boolean") {
    res.status(400).json({ error: "isOnline must be a boolean." });
    return;
  }
  try {
    const { resource: doctor } = await doctorsContainer.item(doctorId, doctorId).read();
    if (!doctor) { res.status(404).json({ error: "Doctor not found." }); return; }
    await doctorsContainer.items.upsert({
      ...doctor,
      isOnline,
      isManuallyOffline: typeof isManuallyOffline === "boolean" ? isManuallyOffline : (doctor.isManuallyOffline ?? false),
      updatedAt: new Date().toISOString(),
    });
    res.json({ status: "OK", isOnline });
  } catch (err) {
    console.error("Update online status error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PATCH /api/doctors/networking-status ───────────────────────────────────
// Self-service opt-in for INDEPENDENT doctors only (no clinicId) — whether
// this doctor is open to connecting with other independent doctors as
// specialists during a video call. Two independent doctors only see each
// other in "Add Specialist" if both have opted in (see
// GET /api/appointments/:id/available-doctors). No-op for clinic-affiliated
// doctors, whose cross-branch access is controlled by their clinic admin
// instead (see PATCH /api/clinics/doctors/:id/branch-access).
router.patch("/networking-status", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { openToNetworking } = req.body;
  if (typeof openToNetworking !== "boolean") {
    res.status(400).json({ error: "openToNetworking must be a boolean." });
    return;
  }
  try {
    const { resource: doctor } = await doctorsContainer.item(doctorId, doctorId).read();
    if (!doctor) { res.status(404).json({ error: "Doctor not found." }); return; }
    await doctorsContainer.items.upsert({
      ...doctor,
      openToNetworking,
      updatedAt: new Date().toISOString(),
    });
    res.json({ status: "OK", openToNetworking });
  } catch (err) {
    console.error("Update networking status error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});



// Shapes a doctor document down to the fields the public/patient-facing
// directory actually needs — excludes Emirates ID, DOB, bank details,
// address, and other identity/financial fields that have no business being
// visible to an unauthenticated caller browsing the doctor list.
function toPublicDoctor(doc: any, availableNow = false) {
  return {
    id: doc.id,
    fullName: doc.fullName,
    specialty: doc.specialty,
    avatarUrl: doc.avatarUrl,
    fees: doc.fees,
    bio: doc.bio,
    rating: doc.rating,
    experience: doc.experience,
    languages: doc.languages,
    license: doc.license,
    clinicId: doc.clinicId ?? null,
    clinicName: doc.clinicName ?? null,
    isOnline: doc.isOnline,
    // Working right now by their own schedule (utils/doctorAvailability) —
    // `isOnline` is only refreshed while the doctor has the portal open.
    availableNow,
    status: doc.status,
    consultationTimeLimitMins: doc.consultationTimeLimitMins,
  };
}

// Doctors type their specialty as free text during onboarding (see
// DoctorMedicalCareerForm in doctor-portal — plain <input>, not constrained
// to the SPECIALTIES list in constants/specialties.ts), so real documents
// hold values like "ENT", "Ortho", "Gynecology", "Nuerology" rather than the
// chatbot's canonical "ENT Specialist" / "Orthopedic Surgeon" /
// "Gynecologist". A strict equality filter matches almost nothing in
// practice. Strip the common medical-title suffix ("-ology"/"-ologist",
// "-iatry"/"-iatrist", "specialist", "surgeon", "physician", etc.) from both
// sides so e.g. "Gynecology" and "Gynecologist" reduce to the same stem
// "gynec" before comparing — this does not correct outright misspellings
// (e.g. "Nuerology"), only naming-convention differences.
const SPECIALTY_SUFFIXES = [
  "ologists", "ologist", "ology",
  "iatrists", "iatrist", "iatry",
  "surgeons", "surgeon", "surgery",
  "specialists", "specialist",
  "physicians", "physician",
  "ists", "ist", "ies", "y",
];

function stemSpecialty(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z\s]/g, "").trim();
  for (const suffix of SPECIALTY_SUFFIXES) {
    if (cleaned.endsWith(suffix) && cleaned.length - suffix.length >= 3) {
      return cleaned.slice(0, -suffix.length).trim();
    }
  }
  return cleaned;
}

// Containment is intentionally prefix-anchored (startsWith), not a plain
// substring test: a mid-string `includes` falsely matches unrelated
// specialties that happen to share a run of letters — "Dental".includes("ent")
// and "Neurologist".includes("urologist") are both true, which used to make
// an ENT search return dentists and a Urologist search return neurologists.
// A shared prefix ("Ortho" naming "Orthopedic Surgeon", "ENT" naming
// "ENT (Otolaryngologist)") still matches; a coincidental substring starting
// mid-word no longer does.
function specialtyMatches(doctorSpecialty: string, wanted: string): boolean {
  const a = doctorSpecialty.trim().toLowerCase();
  const b = wanted.trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b || a.startsWith(b) || b.startsWith(a)) return true;

  const stemA = stemSpecialty(a);
  const stemB = stemSpecialty(b);
  if (!stemA || !stemB) return false;
  return stemA === stemB || stemA.startsWith(stemB) || stemB.startsWith(stemA);
}

// Timezone per clinic, looked up once per request — every doctor in a
// clinic shares its org's timezone.
function timezoneLookup() {
  const byClinic = new Map<string, Promise<string>>();
  return (doc: any) => {
    const key = doc.clinicId ?? "";
    if (!byClinic.has(key)) byClinic.set(key, resolveTimezoneForDoctor(doc));
    return byClinic.get(key)!;
  };
}

// Approved doctors of the calling brand's org (X-Org-Slug), optionally one
// clinic's and/or one specialty's — the roster both GET / and
// GET /next-free-slot work from.
async function orgDoctors(req: Request): Promise<any[]> {
  const clinicId = typeof req.query.clinicId === "string" ? req.query.clinicId : null;
  const specialization = typeof req.query.specialization === "string"
    ? req.query.specialization
    : typeof req.query.specialty === "string"
      ? req.query.specialty
      : null;
  const orgSlug = typeof req.headers["x-org-slug"] === "string" ? req.headers["x-org-slug"] : undefined;
  const orgId = await resolveOrgIdFromHeader(orgSlug);
  const orgClinicIds = await getClinicIdsForOrg(orgId);

  // clinicId (if given) must itself belong to this org — an org's
  // Clinic Profile screen should never be able to leak another org's
  // roster by passing an arbitrary clinicId.
  const scopedClinicIds = clinicId
    ? (orgClinicIds.includes(clinicId) ? [clinicId] : [])
    : orgClinicIds;

  if (scopedClinicIds.length === 0) return [];

  const { clause, parameters: inParams } = buildInClause("c.clinicId", scopedClinicIds);
  const query = `SELECT * FROM c WHERE c.status = @status AND ${clause} ORDER BY c.approvedAt DESC`;
  const parameters = [{ name: "@status", value: "approved" }, ...inParams];

  const { resources } = await doctorsContainer.items.query({ query, parameters }).fetchAll();

  return specialization
    ? resources.filter((doc: any) => specialtyMatches(doc.specialty ?? "", specialization))
    : resources;
}

// ─── GET /api/doctors ───────────────────────────────────────────────────────
// Public or Patient endpoint to list all approved doctors, scoped to the
// calling brand's own org — every doctor belongs to exactly one clinic,
// which belongs to exactly one white-label org (clinic doc's tenantId), so
// this always restricts the roster to that org's clinics via the
// `X-Org-Slug` header (same header every brand build already sends — see
// resolveOrgIdFromHeader). An un-rebranded/misconfigured caller falls back
// to the default org's roster rather than erroring.
// Optional ?clinicId= further narrows to just that one clinic's roster
// (used by the Clinic Profile screen's "Doctors Available" section) — it's
// intersected with the org scope, not a replacement for it.
// Optional ?specialization= (alias ?specialty=) filters by specialty — used
// by the Dr. Wellness chatbot's doctor recommendations. See specialtyMatches
// above for why this isn't a plain equality check.
router.get("/", async (req: Request, res: Response) => {
  try {
    const doctors = await orgDoctors(req);
    const timezoneOf = timezoneLookup();
    const now = new Date();
    const shaped = await Promise.all(
      doctors.map(async (doc: any) => toPublicDoctor(doc, isAvailableNow(doc, await timezoneOf(doc), now))),
    );
    res.json({ doctors: shaped });
  } catch (err) {
    console.error("Fetch approved doctors error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/doctors/next-free-slot ────────────────────────────────────────
// Public endpoint — the earliest bookable slot in the next 14 days among the
// brand's approved doctors, scoped and filtered exactly like GET / above
// (X-Org-Slug, ?clinicId=, ?specialization=). The chatbot offers it when no
// doctor of the wanted specialty is working right now.
// Returns { slot: null } when nobody has a free slot in that window.
router.get("/next-free-slot", async (req: Request, res: Response) => {
  try {
    const doctors = await orgDoctors(req);
    const timezoneOf = timezoneLookup();
    const withZones = await Promise.all(doctors.map(async (doctor: any) => ({ doctor, timezone: await timezoneOf(doctor) })));
    const slot = await nextFreeSlot(withZones);
    if (!slot) {
      res.json({ slot: null });
      return;
    }
    const doctor = doctors.find((d: any) => d.id === slot.doctorId);
    res.json({ slot: { ...slot, doctor: toPublicDoctor(doctor, isAvailableNow(doctor, slot.timezone)) } });
  } catch (err) {
    console.error("Next free slot error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/doctors/find ──────────────────────────────────────────────────
// Public endpoint — the patient app's doctor search. ?q= is whatever the
// patient typed: a symptom ("leg pain"), body part, specialty ("ortho"), or a
// doctor / clinic name. Scoped to the brand's approved doctors exactly like
// GET / (X-Org-Slug, ?clinicId=). Returns the matching doctors, best first,
// plus how the query was understood so the app can say so:
//   interpreted.source   "name" | "specialty" | "keywords" | "ai" | "none"
//   interpreted.specialties  the specialties it was mapped to
//   interpreted.fallback "general" when that specialty has no doctor here and
//                        General Physicians are shown instead; "none" when
//                        nothing matched at all.
// See utils/doctorSearch.ts.
router.get("/find", async (req: Request, res: Response) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 120) : "";
    const doctors = await orgDoctors(req);
    const { doctors: found, interpreted } = await searchDoctors(q, doctors, (d) => d.clinicName ?? "");
    const timezoneOf = timezoneLookup();
    const now = new Date();
    const shaped = await Promise.all(
      found.map(async (doc: any) => toPublicDoctor(doc, isAvailableNow(doc, await timezoneOf(doc), now))),
    );
    res.json({ doctors: shaped, interpreted });
  } catch (err) {
    console.error("Doctor find error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/doctors/:id/stats ─────────────────────────────────────────────
// Public endpoint — returns completed consultation count for a doctor.
router.get("/:id/stats", async (req: Request, res: Response) => {
  const { id } = req.params;
  try {
    const { resources } = await appointmentsContainer.items
      .query({
        query: "SELECT VALUE COUNT(1) FROM c WHERE c.doctorId = @doctorId AND c.status = 'completed'",
        parameters: [{ name: "@doctorId", value: id }],
      })
      .fetchAll();
    res.json({ completedConsultations: resources[0] ?? 0 });
  } catch (err) {
    console.error("Fetch doctor stats error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/doctors/:id/reviews ───────────────────────────────────────────
router.get("/:id/reviews", async (req: Request, res: Response) => {
  const { id } = req.params;
  try {
    const reviews = await queryDocuments<any>(feedbackContainer, {
      query: "SELECT * FROM c WHERE c.folder = 'appointment' AND c.provider.id = @doctorId ORDER BY c.createdAt DESC",
      parameters: [{ name: "@doctorId", value: id }],
    });
    const total = reviews.length;
    const avgRating = total > 0
      ? Math.round((reviews.reduce((s: number, r: any) => s + (r.rating ?? 0), 0) / total) * 10) / 10
      : null;
    res.json({ reviews, total, avgRating });
  } catch (err) {
    console.error("Fetch doctor reviews error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// NOTE: doctors no longer have a self-service change-password endpoint —
// only their clinic can reset a doctor's credentials, via
// POST /api/clinics/doctors/:id/reset-password.

// ─── PATCH /api/doctors/notifications ───────────────────────────────────────
router.patch("/notifications", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { emailFreq, appToggles } = req.body;

  try {
    const { resource: doctor } = await doctorsContainer.item(doctorId, doctorId).read();
    if (!doctor) { res.status(404).json({ error: "Doctor not found." }); return; }

    const updated = {
      ...doctor,
      notificationPreferences: {
        emailFreq:  emailFreq  ?? doctor.notificationPreferences?.emailFreq  ?? "instant",
        appToggles: appToggles ?? doctor.notificationPreferences?.appToggles ?? {},
      },
      updatedAt: new Date().toISOString(),
    };

    await doctorsContainer.items.upsert(updated);
    res.json({ status: "OK", notificationPreferences: updated.notificationPreferences });
  } catch (err) {
    console.error("Doctor notifications update error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── POST /api/doctors/reset-password ───────────────────────────────────────
// Despite the path, this is the shared reset-password step for BOTH doctor
// portal account types — doctors and clinic admin/staff both land on the
// same reset-password screen there. Previously only checked doctorsContainer,
// so a clinic account could verify a reset OTP successfully and then still
// fail here with USER_NOT_FOUND — permanently unable to complete a reset.
router.post("/reset-password", async (req: Request, res: Response) => {
  try {
    const { email, newPassword } = req.body;

    if (!email || !newPassword) { res.status(400).json({ error: "email and newPassword are required" }); return; }
    if (newPassword.length < 8) { res.status(400).json({ error: "PASSWORD_TOO_SHORT" }); return; }

    const normalizedEmail = email.trim().toLowerCase();

    const { resources: otpDocs } = await otpCodesContainer.items
      .query({
        query: "SELECT * FROM c WHERE c.email = @email AND c.verified = true ORDER BY c.createdAt DESC OFFSET 0 LIMIT 1",
        parameters: [{ name: "@email", value: normalizedEmail }],
      })
      .fetchAll();

    if (!otpDocs.length) { res.status(403).json({ error: "OTP_NOT_VERIFIED" }); return; }

    const emailQuery = {
      query: "SELECT c.id FROM c WHERE c.email = @email",
      parameters: [{ name: "@email", value: normalizedEmail }],
    };
    const [{ resources: doctorDocs }, { resources: clinicDocs }] = await Promise.all([
      doctorsContainer.items.query(emailQuery).fetchAll(),
      clinicsContainer.items.query(emailQuery).fetchAll(),
    ]);

    const supertokensId = doctorDocs[0]?.id ?? clinicDocs[0]?.id;
    if (!supertokensId) { res.status(404).json({ error: "USER_NOT_FOUND" }); return; }

    const tokenResult = await EmailPassword.createResetPasswordToken("public", supertokensId, normalizedEmail);
    if (tokenResult.status !== "OK") { res.status(500).json({ error: "RESET_TOKEN_FAILED" }); return; }

    const resetResult = await EmailPassword.resetPasswordUsingToken("public", tokenResult.token, newPassword);
    if (resetResult.status !== "OK") { res.status(500).json({ error: "RESET_FAILED", detail: resetResult.status }); return; }

    try { await otpCodesContainer.item(otpDocs[0].id, otpDocs[0].email).delete(); } catch {}

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Doctor reset-password error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── GET /api/doctors/2fa/status ─────────────────────────────────────────────
router.get("/2fa/status", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  try {
    const { resource: doctor } = await doctorsContainer.item(doctorId, doctorId).read();
    res.json({ twoFactorEnabled: doctor?.twoFactorEnabled === true });
  } catch (err) {
    console.error("2FA status error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// NOTE: doctors no longer have self-service 2FA enable/disable endpoints —
// only their clinic can toggle a doctor's 2FA, via
// POST /api/clinics/doctors/:id/2fa/enable|disable. GET /2fa/status above
// stays doctor-accessible — it's read-only and the login flow itself
// depends on it to decide whether to route into the 2FA challenge.

// NOTE: doctors no longer have a self-service account-delete endpoint — only
// their clinic can remove a doctor's account, via
// DELETE /api/clinics/doctors/:id (which also revokes every active session,
// not just the one that made the request).

export default router;

