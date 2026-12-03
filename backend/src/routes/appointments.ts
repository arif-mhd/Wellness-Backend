import { Router, Request, Response } from "express";
import { verifySession } from "supertokens-node/recipe/session/framework/express";
import { SessionRequest } from "supertokens-node/framework/express";
import { AccessToken, RoomServiceClient, EgressClient, DataPacket_Kind } from "livekit-server-sdk";
import { EncodedFileOutput, EncodedFileType, AzureBlobUpload } from "@livekit/protocol";
import { parseConnectionStringCredentials } from "../config/blob";
import { randomBytes } from "crypto";
import { v4 as uuidv4 } from "uuid";
import {
  appointmentsContainer,
  appointmentSlotsContainer,
  patientsContainer,
  doctorsContainer,
  queryDocuments,
  notificationsContainer,
  dietPlansContainer,
  medicineOrdersContainer,
} from "../config/cosmos";
import { requireRole } from "../middleware/requireRole";
import { requireFeature } from "../middleware/requireFeature";
import { logActivity } from "../utils/activityLogger";
import { resolveProfileDisplay } from "../utils/profile";
import { getActorClinicIds, mainBranchFrom, branchAsPublicClinic, buildInClause } from "../utils/clinicScope";
import { resolveAppointmentActor } from "../utils/appointmentAuth";
import { sendPushToUser } from "../utils/pushNotifications";
import { insuranceNamesMatch, loadOrgDocForClinicId } from "./clinicInsurance";
import { sanitizeAnswers } from "../utils/previsitTemplates";
import { autoExpireStaleAppointments } from "../utils/appointmentSweep";
import { livekitApiKey, livekitApiSecret } from "../config/livekit";
import { devFallbackOrThrow } from "../utils/env";
import { FhirError } from "../services/fhirClient";
import { getFhirEncounters, getFhirNotes, getFhirObservations, getFhirContext } from "../services/fhirService";
import { computeDietPlanProgress } from "../utils/dietPlanProgress";
import { validateOrderItems, resolvePackQuantity, OrderItemInput } from "../utils/pharmacyOrders";
import { planConsultOrder } from "../services/centralCatalogue";
import { parseLocation } from "../utils/geo";
import { resolveOrgId } from "../utils/orgScope";
import PDFDocument from "pdfkit";
import { drawPrescriptionPdf } from "../utils/prescriptionPdf";
import { updateAppointmentWithRetry, AppointmentWriteNotAuthorizedError } from "../utils/appointmentWrite";
import { zonedTimeToUtc, utcToZonedTime, startOfClinicDayUtc, resolveTimezoneForDoctor, resolveTimezoneForDoctorId, formatClinicDateTimeText } from "../utils/timezone";
import { resolveCurrencyForDoctorId, formatCurrencyText } from "../utils/currency";

// True if this doctor is either the primary doctor on the appointment, or the
// specialist who was invited — both are allowed to view the
// patient's EHR and contribute to the shared EMR for this encounter.
function isAuthorizedDoctor(apt: any, doctorId: string): boolean {
  if (apt.doctorId === doctorId) return true;
  // If they have an invite, allow them (even if status is pending, as they
  // might be loading EMR concurrently with the join process).
  return apt.specialistInvite?.doctorId === doctorId;
}

// A doctor's clinicId may point either at an org's own top-level document
// (main branch) or at a branch nested inside that org's branches[] array
// (real branches have no standalone Cosmos doc of their own). A plain
// clinicsContainer.item(clinicId, clinicId).read() only ever finds the
// former — for a branch-assigned doctor it 404s and silently leaves the
// appointment's clinicName blank. Resolve through the org doc + the same
// mainBranchFrom/branchAsPublicClinic shaping used everywhere else that
// needs to display a branch's identity.
async function resolveDoctorClinicDisplay(clinicId: string | null | undefined): Promise<{ name: string | null; address: string | null }> {
  if (!clinicId) return { name: null, address: null };
  try {
    const org = await loadOrgDocForClinicId(clinicId);
    if (!org) return { name: null, address: null };
    if (org.id === clinicId) {
      const main = mainBranchFrom(org);
      return { name: main.name ?? null, address: main.address ?? null };
    }
    const branch = (org.branches ?? []).find((b: any) => b.id === clinicId);
    if (!branch) return { name: null, address: null };
    const shaped = branchAsPublicClinic(org, branch);
    return { name: shaped.clinicName ?? null, address: shaped.address ?? null };
  } catch {
    return { name: null, address: null };
  }
}

// Used exclusively for the invited SPECIALIST's own connection (invite-specialist
// / specialist-join) — a specialist is a separate doctor joining an already
// in-progress call, so like a patient (see /:id/livekit-token below) they're
// assumed to be on their own separate device, never the same machine as the
// primary doctor or the LiveKit media server. Must use the LAN/remote-reachable
// PATIENT url, not the DOCTOR (same-machine-as-server) one, or their browser
// tries to reach a LiveKit server on its own machine and never connects.
function makeLivekitToken(userId: string, room: string, name?: string): { token: Promise<string>; wsUrl: string } {
  const wsUrl = process.env.LIVEKIT_WS_URL_PATIENT || process.env.LIVEKIT_WS_URL || devFallbackOrThrow("LIVEKIT_WS_URL_PATIENT", "ws://localhost:7880");
  const at = new AccessToken(livekitApiKey, livekitApiSecret, { identity: userId, name, ttl: 2 * 60 * 60 });
  at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: true });
  return { token: at.toJwt(), wsUrl };
}

async function sendLivekitData(room: string, payload: Record<string, unknown>): Promise<void> {
  try {
    const wsUrl   = process.env.LIVEKIT_WS_URL_DOCTOR || process.env.LIVEKIT_WS_URL || devFallbackOrThrow("LIVEKIT_WS_URL_DOCTOR", "ws://localhost:7880");
    const httpUrl = wsUrl.replace(/^wss?:\/\//, "https://");
    const svc = new RoomServiceClient(httpUrl, livekitApiKey, livekitApiSecret);
    const data = Buffer.from(JSON.stringify(payload));
    await svc.sendData(room, data, DataPacket_Kind.RELIABLE);
  } catch (err) {
    console.error("[sendLivekitData] Failed:", err);
  }
}

// Starts audio-only recording of the call once both parties have acknowledged
// the mandatory pre-call notice (see PATCH /:id/recording-consent below) — the
// room name IS the appointment id (see transcript-agent/src/index.ts for the
// same convention). Uploads straight to the same Azure Blob container the
// rest of the app already uses, under a recordings/ prefix. Failure here must
// never block the call itself from proceeding — errors are logged, not thrown.
async function startCallRecording(appointmentId: string): Promise<string | null> {
  try {
    const wsUrl = process.env.LIVEKIT_WS_URL_DOCTOR || process.env.LIVEKIT_WS_URL || devFallbackOrThrow("LIVEKIT_WS_URL_DOCTOR", "ws://localhost:7880");
    const httpUrl = wsUrl.replace(/^wss?:\/\//, "https://");
    const egressClient = new EgressClient(httpUrl, livekitApiKey, livekitApiSecret);

    const { accountName, accountKey } = parseConnectionStringCredentials(process.env.AZURE_STORAGE_CONNECTION_STRING!);
    const containerName = process.env.AZURE_STORAGE_CONTAINER || "wellness";

    const output = new EncodedFileOutput({
      fileType: EncodedFileType.OGG,
      filepath: `recordings/${appointmentId}.ogg`,
      output: {
        case: "azure",
        value: new AzureBlobUpload({ accountName, accountKey, containerName }),
      },
    });

    const info = await egressClient.startRoomCompositeEgress(appointmentId, { file: output }, { audioOnly: true });
    return info.egressId;
  } catch (err) {
    console.error(`[startCallRecording] Failed to start egress for appointment ${appointmentId}:`, err);
    return null;
  }
}

const router = Router();

// Generates a human-readable, admin-searchable appointment ID.
// Format: APT-{YYYYMMDD}-{DRNAME}-{6 hex chars}
// Example: APT-20260703-DRSMITH-A3F9B2
// The date and doctor name prefix make it easy to identify and search
// without needing to look up the record first.
function generateAppointmentId(doctorName: string, scheduledAt: string): string {
  // Date portion — use the scheduled date (local calendar day)
  const d = new Date(scheduledAt);
  const yyyy = d.getUTCFullYear();
  const mm   = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd   = String(d.getUTCDate()).padStart(2, "0");
  const datePart = `${yyyy}${mm}${dd}`;

  // Doctor name prefix — take up to the first 8 alpha chars, uppercase
  // e.g. "Dr. Sarah Al-Mansoori" → "DRSARAHP" (stripped of punctuation/spaces)
  const namePart = (doctorName ?? "DOC")
    .toUpperCase()
    .replace(/[^A-Z]/g, "")   // strip spaces, dots, hyphens, etc.
    .slice(0, 8)               // max 8 chars to keep IDs compact
    || "DOC";

  // Cryptographically random suffix for uniqueness (avoids collisions on same day + doctor)
  const randomPart = randomBytes(3).toString("hex").toUpperCase(); // 6 hex chars

  return `APT-${datePart}-${namePart}-${randomPart}`;
}

// Deterministic id for a (doctorId, scheduledAt) slot-lock document — see
// appointmentSlotsContainer in config/cosmos.ts for why this is the actual
// double-booking guard, not just a cache key.
function slotLockId(doctorId: string, scheduledAt: string): string {
  return `${doctorId}__${scheduledAt}`;
}

// ─── POST /api/appointments ──────────────────────────────────────────────────
// Patient books an appointment. Payment is mocked — appointment is immediately scheduled.
router.post("/", requireRole("patient"), requireFeature("appointments"), async (req: SessionRequest, res: Response) => {
  const patientId = req.session!.getUserId();
  const { doctorId, date, time, scheduledAt: legacyScheduledAt, reason, shareMedicalHistory, familyMemberId, visitType, paymentMethod, insurancePolicyId, consultationLanguage } = req.body;

  const hasDateTime = !!(date && time);
  if (!doctorId || (!hasDateTime && !legacyScheduledAt) || !reason) {
    res.status(400).json({ error: "doctorId, date, time, and reason are required." });
    return;
  }

  const resolvedVisitType: "online" | "offline" = visitType === "offline" ? "offline" : "online";
  // In-person visits are paid at the clinic, not through the app — never let
  // a client-supplied paymentMethod override that, regardless of what's sent.
  const resolvedPaymentMethod: "cash" | "insurance" | "pay_at_clinic" =
    resolvedVisitType === "offline" ? "pay_at_clinic" : paymentMethod === "insurance" ? "insurance" : "cash";

  try {
    const { resource: doctor } = await doctorsContainer.item(doctorId, doctorId).read();
    if (!doctor || doctor.status !== "approved") {
      res.status(404).json({ error: "Doctor not found or not available." });
      return;
    }

    // The backend is the sole authoritative place that converts the
    // clinic-local wall-clock date+time the patient picked into a true UTC
    // instant — the client used to build this itself by appending a literal
    // "Z" to local time with no real conversion, which is the exact bug this
    // replaces. `legacyScheduledAt` stays accepted for one release cycle in
    // case an older client build (or another portal) still sends it, but
    // it's stored as-is (still buggy) — remove this branch once telemetry
    // shows zero warnings for a full release cycle.
    let scheduledAt: string;
    if (hasDateTime) {
      const timezone = await resolveTimezoneForDoctor(doctor);
      scheduledAt = zonedTimeToUtc(date, time, timezone).toISOString();
    } else {
      console.warn("[legacy-scheduledAt] POST /api/appointments received scheduledAt instead of date/time", { doctorId });
      scheduledAt = legacyScheduledAt;
    }

    // GET /available-slots already excludes times that have passed, but a
    // client can hold a stale list open indefinitely (e.g. a chat card from
    // earlier in the conversation) and still submit it later — this is the
    // server-side backstop that actually prevents a past-dated appointment,
    // rather than just relying on the client not to offer one.
    if (new Date(scheduledAt).getTime() <= Date.now()) {
      res.status(400).json({ error: "This time slot has already passed. Please choose another slot." });
      return;
    }

    // Fetched up front (rather than after creation, as before) because the
    // insurance branch below needs the patient's own on-file policy to
    // validate against — never trust a client-supplied snapshot.
    const patientDoc = await patientsContainer.item(patientId, patientId).read().then(r => r.resource).catch(() => null);

    let insurancePolicySnapshot: { id: string; provider: string; policyId: string; plan: string | null } | null = null;

    if (resolvedPaymentMethod === "insurance") {
      if (!insurancePolicyId) {
        res.status(400).json({ error: "insurancePolicyId is required when paymentMethod is 'insurance'." });
        return;
      }
      const patientPolicy = (patientDoc?.insurance ?? []).find((p: any) => p.id === insurancePolicyId);
      if (!patientPolicy) {
        res.status(400).json({ error: "Insurance policy not found on your profile." });
        return;
      }
      if ((patientPolicy.status ?? "pending") !== "active") {
        res.status(400).json({ error: "This insurance policy hasn't been verified yet." });
        return;
      }
      if (!doctor.clinicId) {
        res.status(400).json({ error: "This doctor isn't affiliated with a clinic that accepts insurance." });
        return;
      }
      const org = await loadOrgDocForClinicId(doctor.clinicId);
      const acceptedPolicies = (org?.insurancePolicies ?? []).filter((p: any) => p.clinicId === doctor.clinicId && p.status === "active");
      const matched = acceptedPolicies.some((p: any) => insuranceNamesMatch(patientPolicy.provider, p.name));
      if (!matched) {
        res.status(400).json({ error: "This clinic doesn't accept that insurance policy." });
        return;
      }
      insurancePolicySnapshot = {
        id: patientPolicy.id,
        provider: patientPolicy.provider,
        policyId: patientPolicy.policyId,
        plan: patientPolicy.plan ?? null,
      };
    }

    // Atomic double-booking guard: attempt to create a slot-lock document
    // whose id is deterministic per (doctorId, scheduledAt). Cosmos DB
    // rejects a create() with a duplicate id inside the same partition (409
    // Conflict) — that rejection IS the "is this slot still free" check,
    // with no read-then-write gap for two concurrent requests to both slip
    // through, unlike the old approach of trusting a separate, earlier
    // GET /available-slots call that neither request re-validated here.
    const lockId = slotLockId(doctorId, scheduledAt);
    try {
      await appointmentSlotsContainer.items.create({
        id: lockId,
        doctorId,
        scheduledAt,
        createdAt: new Date().toISOString(),
      });
    } catch (err: any) {
      if (err?.code === 409) {
        res.status(409).json({ error: "This time slot was just booked by someone else. Please choose another slot." });
        return;
      }
      throw err;
    }

    const id = generateAppointmentId(doctor.fullName ?? "DOC", scheduledAt);
    const now = new Date().toISOString();

    const appointment = {
      id,
      patientId,
      doctorId,
      clinicId: doctor.clinicId ?? null,
      visitType: resolvedVisitType,
      scheduledAt,
      durationMins: 30,
      reason,
      shareMedicalHistory: !!shareMedicalHistory,
      status: "scheduled",
      // Online visits are mock-paid in-app at booking time; in-person visits
      // are paid at the clinic and only marked paid afterward (see
      // PATCH /:id/mark-paid) — never counted as earned until that happens.
      paymentStatus: resolvedVisitType === "offline" ? "pending" : "paid",
      // Resolved server-side (never trusted from the client) — same value
      // it already defaulted to, just authoritative now instead of a client
      // override being accepted verbatim.
      paymentAmount: Number(doctor.fees) || 250,
      paymentMethod: resolvedPaymentMethod,
      insurancePolicy: insurancePolicySnapshot,
      livekitRoom: resolvedVisitType === "online" ? id : null,
      createdAt: now,
      updatedAt: now,
      familyMemberId: familyMemberId ?? null,
      // The language the patient asked this doctor to consult in — chosen
      // from the doctor's own spoken languages at booking time. Optional:
      // older appointments and any created before this field existed simply
      // won't have it. Also read by the live-transcript agent to configure
      // that call's speech-to-text language.
      consultationLanguage: typeof consultationLanguage === "string" && consultationLanguage.trim() ? consultationLanguage.trim() : null,
    };

    try {
      await appointmentsContainer.items.create(appointment);
    } catch (err) {
      // The slot lock secured the slot but the actual appointment failed to
      // write — release it so this slot doesn't stay permanently unbookable.
      await appointmentSlotsContainer.item(lockId, doctorId).delete().catch(() => {});
      throw err;
    }

    // Log activity (best-effort)
    let displayName = patientDoc?.fullName ?? patientId;
    if (familyMemberId && patientDoc?.familyMembers) {
      const member = patientDoc.familyMembers.find((m: any) => m.id === familyMemberId);
      if (member) displayName = `${member.fullName} (Family Member of ${patientDoc.fullName})`;
    }

    logActivity({
      source: "patient",
      action: "Appointment Scheduled",
      details: `Patient ${displayName} booked with Dr. ${doctor.fullName ?? doctorId} — ${reason}`,
      performedBy: displayName,
      performedById: patientId,
      entityType: "appointment",
      entityId: id,
    });

    res.status(201).json({ status: "OK", appointment });
  } catch (err) {
    console.error("Create appointment error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments ───────────────────────────────────────────────────
// Patient's own appointments list. Optional ?profileId= filters to just the
// active profile (the account owner or one family member); omitted/absent
// means "all profiles" so the account owner retains full transparency.
router.get("/", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const patientId = req.session!.getUserId();
  const profileId = typeof req.query.profileId === "string" ? req.query.profileId : null;

  try {
    let appointments = await queryDocuments<any>(appointmentsContainer, {
      query: "SELECT * FROM c WHERE c.patientId = @patientId ORDER BY c.scheduledAt DESC",
      parameters: [{ name: "@patientId", value: patientId }],
    });

    if (profileId) {
      appointments = appointments.filter((apt) =>
        profileId === patientId ? !apt.familyMemberId : apt.familyMemberId === profileId
      );
    }

    // Auto-cancel appointments whose scheduled day has fully passed without
    // ever completing (still "scheduled" or stuck "in_progress").
    await autoExpireStaleAppointments(appointments);

    // Enrich with doctor name (and, when the doctor belongs to a clinic, the
    // clinic name) — one batched lookup per unique doctor/clinic instead of a
    // point-read per appointment, since the same doctor is often reused
    // across many of a patient's appointments.
    const doctorIds = Array.from(new Set(appointments.map((a) => a.doctorId).filter(Boolean)));
    const { clause: doctorClause, parameters: doctorParams } = buildInClause("c.id", doctorIds);
    const doctors = doctorIds.length
      ? await queryDocuments<any>(doctorsContainer, { query: `SELECT * FROM c WHERE ${doctorClause}`, parameters: doctorParams })
      : [];
    const doctorsById = new Map(doctors.map((d) => [d.id, d]));

    const clinicIds = Array.from(new Set(doctors.map((d) => d.clinicId).filter(Boolean)));
    const clinicDisplayById = new Map<string, { name: string | null; address: string | null }>();
    await Promise.all(
      clinicIds.map(async (cid) => {
        clinicDisplayById.set(cid, await resolveDoctorClinicDisplay(cid));
      })
    );

    // One resolution per unique doctor (not per appointment) — see
    // src/utils/timezone.ts for why the frontend must never assume UTC or
    // its own device zone when displaying scheduledAt.
    const timezoneByDoctorId = new Map<string, string>();
    await Promise.all(
      Array.from(doctorsById.entries()).map(async ([docId, doc]) => {
        timezoneByDoctorId.set(docId, await resolveTimezoneForDoctor(doc));
      })
    );

    const enriched = appointments.map((apt) => {
      const doctor = doctorsById.get(apt.doctorId);
      const clinicDisplay = doctor?.clinicId ? clinicDisplayById.get(doctor.clinicId) : undefined;
      return {
        ...apt,
        doctorName: doctor?.fullName ?? "Unknown Doctor",
        doctorSpecialty: doctor?.specialty ?? "",
        doctorAvatarUrl: doctor?.avatarUrl ?? null,
        clinicName: clinicDisplay?.name ?? null,
        clinicAddress: clinicDisplay?.address ?? null,
        timezone: timezoneByDoctorId.get(apt.doctorId) ?? null,
      };
    });

    res.json({ appointments: enriched });
  } catch (err) {
    console.error("Fetch patient appointments error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/doctor ───────────────────────────────────────────
// Doctor's appointment list — enriched with patient details.
// IMPORTANT: this route must be registered BEFORE /:id routes.
router.get("/doctor", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();

  try {
    const appointments = await queryDocuments<any>(appointmentsContainer, {
      query: "SELECT * FROM c WHERE c.doctorId = @doctorId ORDER BY c.scheduledAt DESC",
      parameters: [{ name: "@doctorId", value: doctorId }],
    });

    // Auto-cancel appointments whose scheduled day has fully passed without
    // ever completing (still "scheduled" or stuck "in_progress").
    await autoExpireStaleAppointments(appointments);

    // Batch-fetch every unique patient once instead of a point-read per
    // appointment (an account can have multiple appointments across family
    // members, but they all resolve back to the same patient document).
    const doctorPatientIds = Array.from(new Set(appointments.map((a) => a.patientId).filter(Boolean)));
    const { clause: doctorPatientClause, parameters: doctorPatientParams } = buildInClause("c.id", doctorPatientIds);
    const doctorViewPatients = doctorPatientIds.length
      ? await queryDocuments<any>(patientsContainer, { query: `SELECT * FROM c WHERE ${doctorPatientClause}`, parameters: doctorPatientParams })
      : [];
    const doctorViewPatientsById = new Map(doctorViewPatients.map((p) => [p.id, p]));

    const enriched = appointments.map((apt) => {
        try {
          const patient = doctorViewPatientsById.get(apt.patientId);

          let patientName = patient?.fullName ?? "Unknown Patient";
          let patientEmail = patient?.email ?? "";
          let patientPhone = patient?.phone ?? "";
          let patientGender = patient?.gender ?? "";
          let patientDob = patient?.dateOfBirth ?? patient?.dob ?? "";
          let patientAvatarUrl = patient?.avatarUrl ?? null;
          let patientBloodGroup = patient?.bloodGroup ?? "";
          let patientHeight = patient?.height ?? "";
          let patientWeight = patient?.weight ?? "";
          // The language this patient speaks (their profile's `language`) — not
          // to be confused with apt.consultationLanguage, the language they
          // asked the doctor to consult in at booking time. Both are shown to
          // the doctor so they know who they're about to speak with.
          let patientLanguage: string | null = patient?.language ?? null;

          // Format chronic illnesses/diseases
          let chronicIllnesses = Array.isArray(patient?.chronicDiseases) 
            ? patient.chronicDiseases.join(", ") 
            : (patient?.chronicDiseases || "None reported");

          // Format current medications
          let currentMedications = "None";
          if (patient?.medications?.current) {
            currentMedications = Array.isArray(patient.medications.current)
              ? patient.medications.current.map((m: any) => typeof m === "string" ? m : `${m.name || ""} ${m.dosage || ""}`.trim()).join("\n")
              : String(patient.medications.current);
          }

          // Format allergies
          let allergies = "None";
          if (patient?.allergies) {
            allergies = Array.isArray(patient.allergies)
              ? patient.allergies.map((a: any) => {
                  if (typeof a === "string") return a;
                  const category = a.category ?? "";
                  const selected = Array.isArray(a.selected) ? a.selected.join(", ") : (a.selected ?? "");
                  return `${category}: ${selected}`.trim();
                }).join("\n")
              : String(patient.allergies);
          }

          // Check if appointment is for a family member
          let profileLabel = patientName;
          let profileRelationship = "Self";
          if (apt.familyMemberId && patient?.familyMembers) {
            const member = patient.familyMembers.find((m: any) => m.id === apt.familyMemberId);
            if (member) {
              patientName = member.fullName ?? patientName;
              patientGender = member.gender ?? patientGender;
              patientDob = member.dob ?? member.dateOfBirth ?? patientDob;
              patientAvatarUrl = member.avatarUrl ?? patientAvatarUrl;
              if (member.email) patientEmail = member.email;
              if (member.phone) patientPhone = member.phone;
              if (member.bloodGroup) patientBloodGroup = member.bloodGroup;
              if (member.height) patientHeight = member.height;
              if (member.weight) patientWeight = member.weight;
              // Each family member has their own spoken language; fall back to
              // the account holder's if the member hasn't set one.
              patientLanguage = member.language ?? patientLanguage;

              chronicIllnesses = Array.isArray(member.chronicDiseases)
                ? member.chronicDiseases.join(", ")
                : (member.chronicDiseases || "None reported");

              currentMedications = "None";
              if (member.medications?.current) {
                currentMedications = Array.isArray(member.medications.current)
                  ? member.medications.current.map((m: any) => typeof m === "string" ? m : `${m.name || ""} ${m.dosage || ""}`.trim()).join("\n")
                  : String(member.medications.current);
              }

              allergies = "None";
              if (member.allergies) {
                allergies = Array.isArray(member.allergies)
                  ? member.allergies.map((a: any) => {
                      if (typeof a === "string") return a;
                      const category = a.category ?? "";
                      const selected = Array.isArray(a.selected) ? a.selected.join(", ") : (a.selected ?? "");
                      return `${category}: ${selected}`.trim();
                    }).join("\n")
                  : String(member.allergies);
              }

              profileRelationship = member.relationship ?? "Family Member";
              profileLabel = `${patientName} (${profileRelationship} of ${patient.fullName})`;
            }
          }

          return {
            ...apt,
            patientName,
            patientEmail,
            patientPhone,
            patientGender,
            patientDob,
            patientAvatarUrl,
            patientBloodGroup,
            patientHeight,
            patientWeight,
            patientLanguage,
            patientChronicIllnesses: chronicIllnesses,
            patientCurrentMedications: currentMedications,
            patientAllergies: allergies,
            accountOwnerName: patient?.fullName ?? "Unknown",
            profileRelationship,
            profileLabel,
          };
        } catch {
          return {
            ...apt,
            patientName: "Unknown Patient",
            patientEmail: "",
            patientPhone: "",
            patientGender: "",
            patientDob: "",
            patientAvatarUrl: null,
            patientBloodGroup: "",
            patientHeight: "",
            patientWeight: "",
            patientChronicIllnesses: "None reported",
            patientCurrentMedications: "None",
            patientAllergies: "None",
          };
        }
    });

    res.json({ appointments: enriched });
  } catch (err) {
    console.error("Fetch doctor appointments error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/doctor/tasks ─────────────────────────────────────
// Doctor's task list. Like the admin dashboard's task feed, this is derived
// live from appointments — there is no separate "task" record. Two task
// types for now:
//   - upcoming_consultation: scheduled appointment still ahead of now
//   - pending_emr: appointment marked completed but c.emr was never saved
// A task disappears once the underlying appointment moves past it (consult
// happens, or EMR gets saved).
router.get("/doctor/tasks", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();

  try {
    const appointments = await queryDocuments<any>(appointmentsContainer, {
      query: "SELECT * FROM c WHERE c.doctorId = @doctorId ORDER BY c.scheduledAt DESC",
      parameters: [{ name: "@doctorId", value: doctorId }],
    });

    const now = Date.now();
    const relevant = appointments.filter(
      (apt) =>
        (apt.status === "scheduled" && new Date(apt.scheduledAt).getTime() >= now) ||
        (apt.status === "completed" && !apt.emr)
    );

    const taskPatientIds = Array.from(new Set(relevant.map((a) => a.patientId).filter(Boolean)));
    const { clause: taskPatientClause, parameters: taskPatientParams } = buildInClause("c.id", taskPatientIds);
    const taskPatients = taskPatientIds.length
      ? await queryDocuments<any>(patientsContainer, { query: `SELECT * FROM c WHERE ${taskPatientClause}`, parameters: taskPatientParams })
      : [];
    const taskPatientsById = new Map(taskPatients.map((p) => [p.id, p]));

    const enriched = relevant.map((apt) => {
        let patientName = "Unknown Patient";
        let patientEmail = "";
        let patientAvatarUrl: string | null = null;
        let patientAge: number | null = null;
        const patient = taskPatientsById.get(apt.patientId);
        patientName = patient?.fullName ?? patientName;
        patientEmail = patient?.email ?? "";
        patientAvatarUrl = patient?.avatarUrl ?? null;
        const dob = patient?.dateOfBirth ?? patient?.dob;
        if (dob) {
          const diff = Date.now() - new Date(dob).getTime();
          patientAge = Math.floor(diff / (365.25 * 24 * 60 * 60 * 1000));
        }

        const isUpcoming = apt.status === "scheduled";

        return {
          id: `appointment:${apt.id}`,
          type: isUpcoming ? "upcoming_consultation" : "pending_emr",
          title: isUpcoming ? "Upcoming Consultation" : "Complete EMR for Consultation",
          summary: isUpcoming
            ? (apt.reason ?? "Consultation")
            : `Consultation completed — EMR notes and prescription still pending`,
          priority: isUpcoming ? "Normal" : "High",
          status: "Pending",
          time: apt.scheduledAt,
          patientName,
          patientEmail,
          patientAvatarUrl,
          patientAge,
          appointmentId: apt.id,
          visitType: apt.visitType === "offline" ? "offline" : "online",
        };
    });

    enriched.sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime());

    res.json({
      tasks: enriched,
      counts: {
        upcomingConsultations: enriched.filter((t) => t.type === "upcoming_consultation").length,
        pendingEmr: enriched.filter((t) => t.type === "pending_emr").length,
        total: enriched.length,
      },
    });
  } catch (err) {
    console.error("Fetch doctor tasks error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/my-invite ────────────────────────────────────────
// Specialist (doctor) polls this to check if they have a pending invitation.
router.get("/my-invite", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const specialistId = req.session!.getUserId();
  try {
    // Find appointments where this doctor is invited, patient accepted, and specialist hasn't joined yet.
    // Guarded on c.status = 'in_progress' so a stale invite left over on an
    // appointment that has since ended (call-presence/status already cleared
    // specialistInvite in the normal case, but this is a belt-and-braces
    // guard against any invite that predates that cleanup) never keeps
    // re-notifying the specialist after the call is long over.
    const results = await queryDocuments<any>(appointmentsContainer, {
      query: `SELECT * FROM c WHERE c.specialistInvite.doctorId = @sid AND c.specialistInvite.status = 'pending' AND c.specialistInvite.patientDecision = 'accepted' AND c.status = 'in_progress'`,
      parameters: [{ name: "@sid", value: specialistId }],
    });
    if (results.length === 0) {
      res.json({ invite: null });
      return;
    }
    const apt = results[0];
    // Enrich with primary doctor info
    let primaryDoctorName = "Doctor";
    let primaryDoctorEmail = "";
    let primaryDoctorAvatar = null;
    let patientName = "Patient";
    let patientEmail = "";
    let patientAvatar = null;
    try {
      const { resource: doc } = await doctorsContainer.item(apt.doctorId, apt.doctorId).read();
      primaryDoctorName  = doc?.fullName ?? primaryDoctorName;
      primaryDoctorEmail = doc?.email    ?? primaryDoctorEmail;
      primaryDoctorAvatar = doc?.avatarUrl ?? null;
    } catch {}
    try {
      const { resource: pat } = await patientsContainer.item(apt.patientId, apt.patientId).read();
      patientName  = pat?.fullName ?? patientName;
      patientEmail = pat?.email    ?? patientEmail;
      patientAvatar = pat?.avatarUrl ?? null;
    } catch {}
    res.json({
      invite: {
        appointmentId: apt.id,
        primaryDoctorName,
        primaryDoctorEmail,
        primaryDoctorAvatar,
        patientName,
        patientEmail,
        patientAvatar,
        invitedAt: apt.specialistInvite.invitedAt,
      },
    });
  } catch (err) {
    console.error("my-invite error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/:id/available-doctors ─────────────────────────────
// Doctor fetches available (not in an active call) approved doctors to add as
// specialist. Scoped so a doctor never sees another clinic/org's doctors:
// - Clinic-affiliated doctor: same branch only, unless the clinic admin has
//   turned on canConnectOtherBranchSpecialists for them, in which case any
//   branch of the same org.
// - Independent doctor (no clinicId): only other independent doctors who have
//   also opted in to openToNetworking — and only if THEY themselves have
//   opted in too (mutual consent, not one-sided visibility).
router.get("/:id/available-doctors", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const callingDoctorId = req.session!.getUserId();
  const { id } = req.params;
  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (apt.doctorId !== callingDoctorId) { res.status(403).json({ error: "Not authorized." }); return; }

    const { resource: callingDoctor } = await doctorsContainer.item(callingDoctorId, callingDoctorId).read().catch(() => ({ resource: undefined as any }));
    if (!callingDoctor) { res.status(404).json({ error: "Doctor not found." }); return; }

    // Fetch all approved doctors
    const { resources: allDoctors } = await doctorsContainer.items
      .query({
        query: "SELECT * FROM c WHERE c.status = @status",
        parameters: [{ name: "@status", value: "approved" }],
      })
      .fetchAll();

    // Find doctors currently in an active call
    const busyResults = await queryDocuments<any>(appointmentsContainer, {
      query: "SELECT c.doctorId FROM c WHERE c.status = 'in_progress'",
      parameters: [],
    });
    const busyIds = new Set(busyResults.map((r: any) => r.doctorId));

    let scopedDoctors: any[];
    if (callingDoctor.clinicId) {
      let allowedClinicIds = [callingDoctor.clinicId];
      if (callingDoctor.canConnectOtherBranchSpecialists === true) {
        const org = await loadOrgDocForClinicId(callingDoctor.clinicId);
        if (org) allowedClinicIds = [org.id, ...(org.branches ?? []).map((b: any) => b.id)];
      }
      scopedDoctors = allDoctors.filter((d: any) => d.clinicId && allowedClinicIds.includes(d.clinicId));
    } else if (callingDoctor.openToNetworking === true) {
      scopedDoctors = allDoctors.filter((d: any) => !d.clinicId && d.openToNetworking === true);
    } else {
      scopedDoctors = [];
    }

    const available = scopedDoctors
      .filter((d: any) => d.id !== callingDoctorId && !busyIds.has(d.id))
      .map((d: any) => ({
        id:        d.id,
        fullName:  d.fullName,
        specialty: d.specialty ?? "General",
        avatarUrl: d.avatarUrl ?? null,
        email:     d.email,
        isOnline:  true, // All approved, non-busy doctors are considered available
        rating:    d.rating ?? 5,
        fees:      d.fees ?? null,
      }));

    res.json({ doctors: available });
  } catch (err) {
    console.error("available-doctors error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/appointments/:id/invite-specialist ────────────────────────────
// Doctor invites a specialist to join the current call.
// Generates a LiveKit token for the specialist and stores the invite on the appointment.
router.post("/:id/invite-specialist", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const callingDoctorId = req.session!.getUserId();
  const { id } = req.params;
  const { specialistDoctorId } = req.body;
  if (!specialistDoctorId) {
    res.status(400).json({ error: "specialistDoctorId is required." }); return;
  }
  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (apt.doctorId !== callingDoctorId) { res.status(403).json({ error: "Not authorized." }); return; }

    // Verify specialist is a real approved doctor
    const { resource: specialist } = await doctorsContainer.item(specialistDoctorId, specialistDoctorId).read();
    if (!specialist || specialist.status !== "approved") {
      res.status(404).json({ error: "Specialist not found or not approved." }); return;
    }

    const { token, wsUrl } = makeLivekitToken(specialistDoctorId, apt.livekitRoom, specialist.fullName);
    const resolvedToken = await token;

    // Store the invite on the appointment document
    const updated = {
      ...apt,
      specialistInvite: {
        doctorId:  specialistDoctorId,
        token:     resolvedToken,
        wsUrl,
        status:    "pending",
        invitedAt: new Date().toISOString(),
      },
      updatedAt: new Date().toISOString(),
    };
    await appointmentsContainer.items.upsert(updated);

    // Notify the patient inside the LiveKit room so the consent modal appears
    const specialistInviteCurrency = await resolveCurrencyForDoctorId(apt.doctorId);
    await sendLivekitData(apt.livekitRoom, {
      type: "specialist_invite",
      specialistName: specialist.fullName,
      specialistAvatarUrl: specialist.avatarUrl ?? null,
      fee: formatCurrencyText(specialist.fees ?? 200, specialistInviteCurrency),
    });

    res.json({
      status: "OK",
      specialistName: specialist.fullName,
      specialistEmail: specialist.email,
      specialistAvatar: specialist.avatarUrl ?? null,
      fees: specialist.fees ?? null,
    });
  } catch (err) {
    console.error("invite-specialist error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/:id/specialist-join ───────────────────────────────
// Specialist doctor calls this to get a fresh LiveKit token and join the room.
router.get("/:id/specialist-join", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const specialistId = req.session!.getUserId();
  const { id } = req.params;
  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (!apt.specialistInvite || apt.specialistInvite.doctorId !== specialistId) {
      res.status(403).json({ error: "No invite found for this specialist." }); return;
    }
    // Mark invite as accepted on the appointment document
    const updated = {
      ...apt,
      specialistInvite: { ...apt.specialistInvite, status: "accepted", acceptedAt: new Date().toISOString() },
      updatedAt: new Date().toISOString(),
    };
    await appointmentsContainer.items.upsert(updated);
    // Fresh token/wsUrl for the specialist's own device (see makeLivekitToken).
    const { resource: specialistDoc } = await doctorsContainer.item(specialistId, specialistId).read().catch(() => ({ resource: undefined as any }));
    const { token, wsUrl } = makeLivekitToken(specialistId, apt.livekitRoom, specialistDoc?.fullName);
    res.json({ token: await token, wsUrl, room: apt.livekitRoom });
  } catch (err) {
    console.error("specialist-join error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/appointments/:id/specialist-respond ───────────────────────────
// Patient accepts or declines the specialist invite.
router.post("/:id/specialist-respond", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const patientId = req.session!.getUserId();
  const { id } = req.params;
  const { decision } = req.body; // "accepted" | "declined"
  if (decision !== "accepted" && decision !== "declined") {
    res.status(400).json({ error: "decision must be 'accepted' or 'declined'." }); return;
  }
  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (apt.patientId !== patientId) { res.status(403).json({ error: "Not authorized." }); return; }
    if (!apt.specialistInvite) { res.status(400).json({ error: "No specialist invite on this appointment." }); return; }

    const updated = {
      ...apt,
      specialistInvite: {
        ...apt.specialistInvite,
        patientDecision: decision,
        patientDecidedAt: new Date().toISOString(),
      },
      updatedAt: new Date().toISOString(),
    };
    await appointmentsContainer.items.upsert(updated);
    res.json({ ok: true });
  } catch (err) {
    console.error("specialist-respond error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/:id/specialist-status ─────────────────────────────
// Primary doctor polls this to know if patient accepted/declined the invite.
router.get("/:id/specialist-status", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { id } = req.params;
  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (apt.doctorId !== doctorId) { res.status(403).json({ error: "Not authorized." }); return; }
    const invite = apt.specialistInvite ?? null;
    res.json({
      patientDecision: invite?.patientDecision ?? null,
      inviteStatus: invite?.status ?? null,
    });
  } catch (err) {
    console.error("specialist-status error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/:id ───────────────────────────────────────────────
// Single appointment — accessible by both patient and doctor of that appointment.
router.get("/:id", verifySession(), async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();
  const { id } = req.params;

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) {
      res.status(404).json({ error: "Appointment not found." });
      return;
    }
    if (apt.patientId !== userId && apt.doctorId !== userId) {
      const clinicIds = await getActorClinicIds(userId);
      if (!apt.clinicId || !clinicIds.includes(apt.clinicId)) {
        res.status(403).json({ error: "Not authorized." });
        return;
      }
    }

    // The call transcript and recording pointer are only ever exposed through
    // the dedicated, ownership-checked recording endpoints
    // (GET /api/clinics/appointments/:id/recording, GET
    // /api/admin/appointments/:id/recording) — this general-purpose fetch
    // must not leak them via a plain spread.
    const { transcript, transcriptSavedAt, recordingBlobPath, recordingEgressId, ...safeApt } = apt as any;

    // A caller who is neither the patient nor the consulting doctor can only be
    // clinic staff. They get booking details, never clinical data (the doctor's
    // EMR notes, the pre-visit form, or the reason for the visit).
    if (apt.patientId !== userId && apt.doctorId !== userId) {
      delete safeApt.emr;
      delete safeApt.preVisitData;
      delete safeApt.reason;
    }

    let enriched: any = safeApt;
    try {
      const { resource: doctor } = await doctorsContainer.item(apt.doctorId, apt.doctorId).read();
      const { name: clinicName, address: clinicAddress } = await resolveDoctorClinicDisplay(doctor?.clinicId);
      enriched = {
        ...safeApt,
        doctorName: doctor?.fullName ?? apt.doctorName,
        doctorSpecialty: doctor?.specialty ?? apt.doctorSpecialty,
        doctorAvatarUrl: doctor?.avatarUrl ?? apt.doctorAvatarUrl,
        clinicName,
        clinicAddress: clinicAddress ?? apt.clinicAddress ?? null,
        // IANA zone `scheduledAt` should be displayed in — frontends must
        // never assume UTC or the device's own zone. See src/utils/timezone.ts.
        timezone: await resolveTimezoneForDoctor(doctor ?? {}),
      };
    } catch { /* fall back to the raw doc if doctor lookup fails */ }

    res.json({ appointment: enriched });
  } catch (err) {
    console.error("Fetch appointment error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PATCH /api/appointments/:id/cancel ─────────────────────────────────────
router.patch("/:id/cancel", verifySession(), async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();
  const { id } = req.params;
  const { reason } = req.body ?? {};

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) {
      res.status(404).json({ error: "Appointment not found." });
      return;
    }
    const actor = await resolveAppointmentActor(apt, userId, res, { requireManagePermission: true });
    if (!actor) return;
    const { isDoctor, isPatient, isClinic } = actor;

    const cancelledReason = isPatient ? "cancelled_by_patient" : isClinic ? "cancelled_by_clinic" : "cancelled_by_doctor";
    // `cancelledReason` (above) encodes WHO cancelled; `patientCancelReason` is
    // the free-text/preset WHY, only meaningful when the patient is the one
    // cancelling — left undefined (and thus omitted from the stored doc) for
    // doctor/clinic-initiated cancellations, which don't send it.
    const patientCancelReason = isPatient && typeof reason === "string" && reason.trim() ? reason.trim() : apt.patientCancelReason;
    const updated = { ...apt, status: "cancelled", cancelledReason, patientCancelReason, updatedAt: new Date().toISOString() };
    await appointmentsContainer.items.upsert(updated);
    // Free the slot lock so this (doctorId, scheduledAt) can be booked again
    // — best-effort, a missing/already-gone lock shouldn't fail the cancel.
    await appointmentSlotsContainer.item(slotLockId(apt.doctorId, apt.scheduledAt), apt.doctorId).delete().catch(() => {});

    const now = new Date().toISOString();

    const { dateText, timeText } = formatClinicDateTimeText(apt.scheduledAt, await resolveTimezoneForDoctorId(apt.doctorId));

    if (isDoctor || isClinic) {
      // Notify patient
      const docDoc = await doctorsContainer.item(apt.doctorId, apt.doctorId).read().then(r => r.resource).catch(() => null);
      const doctorName = docDoc?.fullName ?? "Doctor";
      const cancelledBy = isClinic ? "the clinic" : "the doctor";
      const patientNotification = {
        id: "notif_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex"),
        patientId: apt.patientId,
        profileId: apt.familyMemberId ?? apt.patientId,
        title: "Appointment Cancelled",
        body: `Your appointment with Dr. ${doctorName} on ${dateText} at ${timeText} has been cancelled by ${cancelledBy}.`,
        type: "appointment_cancelled",
        referenceId: id,
        isRead: false,
        sentAt: now,
      };
      await notificationsContainer.items.create(patientNotification);
      await sendPushToUser(patientNotification.patientId, patientNotification.title, patientNotification.body, { type: patientNotification.type, referenceId: patientNotification.referenceId });
    } else {
      // Notify doctor
      const patientDoc = await patientsContainer.item(apt.patientId, apt.patientId).read().then(r => r.resource).catch(() => null);
      const patientName = patientDoc?.fullName ?? "Patient";
      const doctorNotification = {
        id: "notif_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex"),
        patientId: apt.doctorId,
        title: "Appointment Cancelled",
        body: `Your appointment with ${patientName} on ${dateText} at ${timeText} has been cancelled by the patient.`,
        type: "appointment_cancelled",
        referenceId: id,
        isRead: false,
        sentAt: now,
      };
      await notificationsContainer.items.create(doctorNotification);
      await sendPushToUser(doctorNotification.patientId, doctorNotification.title, doctorNotification.body, { type: doctorNotification.type, referenceId: doctorNotification.referenceId });
    }

    logActivity({
      source: isClinic ? "clinic" : isDoctor ? "doctor" : "patient",
      action: "Appointment Cancelled",
      details: `Appointment ${id} cancelled`,
      performedBy: isClinic ? "Clinic" : isDoctor ? "Doctor" : "Patient",
      performedById: userId,
      entityType: "appointment",
      entityId: id,
    });

    res.json({ status: "OK", appointment: updated });
  } catch (err) {
    console.error("Cancel appointment error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PATCH /api/appointments/:id/mark-paid ──────────────────────────────────
// In-person ("pay at clinic") appointments are booked with paymentStatus
// "pending" — nothing is actually collected through the app. Once the
// doctor or clinic front desk collects payment at the visit, this flips it
// to "paid" so it counts toward the clinic's earnings. Online appointments
// are already paid at booking and never need this.
router.patch("/:id/mark-paid", verifySession(), async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();
  const { id } = req.params;

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) {
      res.status(404).json({ error: "Appointment not found." });
      return;
    }

    const actor = await resolveAppointmentActor(apt, userId, res, { checkPatient: false, requireManagePermission: true });
    if (!actor) return;

    if (apt.paymentMethod !== "pay_at_clinic") {
      res.status(400).json({ error: "Only in-person appointments can be marked paid this way." });
      return;
    }

    const updated = { ...apt, paymentStatus: "paid", updatedAt: new Date().toISOString() };
    await appointmentsContainer.items.upsert(updated);

    res.json({ status: "OK", appointment: updated });
  } catch (err) {
    console.error("Mark appointment paid error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PATCH /api/appointments/:id/reschedule ─────────────────────────────────
router.patch("/:id/reschedule", verifySession(), async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();
  const { id } = req.params;
  const { date, time, scheduledAt: legacyScheduledAt, reason } = req.body;

  const hasDateTime = !!(date && time);
  if (!hasDateTime && !legacyScheduledAt) {
    res.status(400).json({ error: "date and time are required." });
    return;
  }

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) {
      res.status(404).json({ error: "Appointment not found." });
      return;
    }
    const actor = await resolveAppointmentActor(apt, userId, res, { requireManagePermission: true });
    if (!actor) return;
    const { isDoctor: callerIsDoctor, isClinic: callerIsClinic } = actor;

    const { resource: doctor } = await doctorsContainer.item(apt.doctorId, apt.doctorId).read();
    if (!doctor || doctor.status !== "approved") {
      res.status(404).json({ error: "Doctor not found or not active." });
      return;
    }
    const timezone = await resolveTimezoneForDoctor(doctor);

    // Same backend-authoritative pattern as POST / — see the comment there.
    // `legacyScheduledAt` stays accepted for one release cycle; its
    // dateStr/timeStr are decoded straight from the (buggy) fake-UTC value's
    // UTC-labeled digits, same as this endpoint already did before this fix,
    // just no longer used to build the FINAL stored value directly.
    let dateStr: string, timeStr: string;
    if (hasDateTime) {
      dateStr = date;
      timeStr = time;
    } else {
      console.warn("[legacy-scheduledAt] PATCH /:id/reschedule received scheduledAt instead of date/time", { appointmentId: id });
      const legacyDate = new Date(legacyScheduledAt);
      if (isNaN(legacyDate.getTime())) {
        res.status(400).json({ error: "Invalid scheduledAt format." });
        return;
      }
      dateStr = legacyDate.toISOString().split('T')[0];
      timeStr = `${legacyDate.getUTCHours().toString().padStart(2, "0")}:${legacyDate.getUTCMinutes().toString().padStart(2, "0")}`;
    }
    const scheduledAt = zonedTimeToUtc(dateStr, timeStr, timezone).toISOString();

    const slots: any[] = doctor.slots ?? [];
    const dayOfWeek = utcToZonedTime(zonedTimeToUtc(dateStr, "12:00", timezone), timezone).getDay();
    const activeDaySlots = slots.filter((s: any) => s.dayOfWeek === dayOfWeek && s.isActive);

    if (activeDaySlots.length === 0) {
      res.status(400).json({ error: "Doctor does not have active slots on this day." });
      return;
    }

    const intervals: string[] = [];
    let duration = 30;

    for (const daySlot of activeDaySlots) {
      duration = daySlot.slotDurationMins ?? 30;
      if (!daySlot.startTime || !daySlot.endTime) continue;
      const [startH, startM] = daySlot.startTime.split(":").map(Number);
      const [endH,   endM]   = daySlot.endTime.split(":").map(Number);
      let cursor = startH * 60 + startM;
      const endMinutes = endH * 60 + endM;

      while (cursor + duration <= endMinutes) {
        const h = Math.floor(cursor / 60).toString().padStart(2, "0");
        const m = (cursor % 60).toString().padStart(2, "0");

        const slotStart = zonedTimeToUtc(dateStr, `${h}:${m}`, timezone);
        const slotEnd = new Date(slotStart.getTime() + duration * 60 * 1000);
        const absences = doctor.absences ?? [];
        const isAbsent = absences.some((abs: any) => {
          const absStart = new Date(abs.startDate);
          const absEnd = new Date(abs.endDate);
          return slotStart < absEnd && slotEnd > absStart;
        });

        if (!isAbsent) {
          intervals.push(`${h}:${m}`);
        }
        cursor += duration;
      }
    }

    const uniqueIntervals = Array.from(new Set(intervals)).sort();

    const dayStart = startOfClinicDayUtc(dateStr, timezone).toISOString();
    const dayEnd   = new Date(zonedTimeToUtc(dateStr, "23:59", timezone).getTime() + 59_999).toISOString();

    const booked = await queryDocuments<any>(appointmentsContainer, {
      query: `SELECT c.scheduledAt FROM c
              WHERE c.doctorId = @doctorId
                AND c.id != @apptId
                AND c.scheduledAt >= @dayStart
                AND c.scheduledAt <= @dayEnd
                AND c.status != 'cancelled'`,
      parameters: [
        { name: "@doctorId", value: apt.doctorId },
        { name: "@apptId", value: id },
        { name: "@dayStart", value: dayStart },
        { name: "@dayEnd",   value: dayEnd },
      ],
    });

    const bookedSet = new Set(
      booked.map((b: any) => {
        const local = utcToZonedTime(new Date(b.scheduledAt), timezone);
        return `${local.getHours().toString().padStart(2, "0")}:${local.getMinutes().toString().padStart(2, "0")}`;
      })
    );

    const available = uniqueIntervals.filter((t) => !bookedSet.has(t));

    if (!available.includes(timeStr)) {
      res.status(400).json({ error: "The selected time slot is not available." });
      return;
    }

    const oldScheduledAt = apt.scheduledAt;
    const slotIsChanging = scheduledAt !== oldScheduledAt;

    // The `booked` query above (and every other slot-availability check in
    // this codebase) is a plain SELECT with no locking — two concurrent
    // reschedules (or a reschedule racing a fresh booking) into the same
    // slot could both pass it. Creating the slot lock is the atomic,
    // database-enforced guard: Cosmos rejects a duplicate id within the
    // same (doctorId) partition with 409, which two racing requests can't
    // both get past.
    if (slotIsChanging) {
      try {
        await appointmentSlotsContainer.items.create({
          id: slotLockId(apt.doctorId, scheduledAt),
          doctorId: apt.doctorId,
          scheduledAt,
          createdAt: new Date().toISOString(),
        });
      } catch (err: any) {
        if (err?.code === 409) {
          res.status(409).json({ error: "This time slot was just booked by someone else. Please choose another slot." });
          return;
        }
        throw err;
      }
    }

    const updated = {
      ...apt,
      scheduledAt,
      reason: reason ?? apt.reason,
      status: "scheduled",
      updatedAt: new Date().toISOString()
    };
    try {
      await appointmentsContainer.items.upsert(updated);
    } catch (err) {
      if (slotIsChanging) {
        await appointmentSlotsContainer.item(slotLockId(apt.doctorId, scheduledAt), apt.doctorId).delete().catch(() => {});
      }
      throw err;
    }
    if (slotIsChanging) {
      // Old slot is free now that the appointment has moved off of it.
      await appointmentSlotsContainer.item(slotLockId(apt.doctorId, oldScheduledAt), apt.doctorId).delete().catch(() => {});
    }

    const now = new Date().toISOString();

    const { dateText, timeText } = formatClinicDateTimeText(scheduledAt, timezone);

    if (callerIsDoctor || callerIsClinic) {
      const docDoc = await doctorsContainer.item(apt.doctorId, apt.doctorId).read().then(r => r.resource).catch(() => null);
      const doctorName = docDoc?.fullName ?? "Doctor";
      const patientNotification = {
        id: "notif_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex"),
        patientId: apt.patientId,
        profileId: apt.familyMemberId ?? apt.patientId,
        title: "Appointment Rescheduled",
        body: `Your appointment with Dr. ${doctorName} has been rescheduled to ${dateText} at ${timeText}.`,
        type: "appointment_rescheduled",
        referenceId: id,
        isRead: false,
        sentAt: now,
      };
      await notificationsContainer.items.create(patientNotification);
      await sendPushToUser(patientNotification.patientId, patientNotification.title, patientNotification.body, { type: patientNotification.type, referenceId: patientNotification.referenceId });
    } else {
      const patientDoc = await patientsContainer.item(apt.patientId, apt.patientId).read().then(r => r.resource).catch(() => null);
      const patientName = patientDoc?.fullName ?? "Patient";
      const doctorNotification = {
        id: "notif_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex"),
        patientId: apt.doctorId,
        title: "Appointment Rescheduled",
        body: `Your appointment with ${patientName} has been rescheduled to ${dateText} at ${timeText}.`,
        type: "appointment_rescheduled",
        referenceId: id,
        isRead: false,
        sentAt: now,
      };
      await notificationsContainer.items.create(doctorNotification);
      await sendPushToUser(doctorNotification.patientId, doctorNotification.title, doctorNotification.body, { type: doctorNotification.type, referenceId: doctorNotification.referenceId });
    }

    logActivity({
      source: callerIsClinic ? "clinic" : callerIsDoctor ? "doctor" : "patient",
      action: "Appointment Rescheduled",
      details: `Appointment ${id} rescheduled from ${oldScheduledAt} to ${scheduledAt}`,
      performedBy: callerIsClinic ? "Clinic" : callerIsDoctor ? "Doctor" : "Patient",
      performedById: userId,
      entityType: "appointment",
      entityId: id,
    });

    res.json({ status: "OK", appointment: updated });
  } catch (err) {
    console.error("Reschedule appointment error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PATCH /api/appointments/:id/status ─────────────────────────────────────
// Doctor updates appointment status (in_progress, completed).
router.patch("/:id/status", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { id } = req.params;
  const { status } = req.body;

  const validStatuses = ["scheduled", "in_progress", "completed"];
  if (!validStatuses.includes(status)) {
    res.status(400).json({ error: `status must be one of: ${validStatuses.join(", ")}` });
    return;
  }

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) {
      res.status(404).json({ error: "Appointment not found." });
      return;
    }
    if (apt.doctorId !== doctorId) {
      res.status(403).json({ error: "Not authorized." });
      return;
    }

    const updated = { ...apt, status, updatedAt: new Date().toISOString() };
    // Same reasoning as call-presence's completion branch — a completed
    // appointment must not leave a dangling specialistInvite behind for
    // GET /my-invite to keep matching.
    if (status === "completed" && updated.specialistInvite) updated.specialistInvite = null;
    await appointmentsContainer.items.upsert(updated);

    if (status === "completed") {
      const docDoc = await doctorsContainer.item(doctorId, doctorId).read().then(r => r.resource).catch(() => null);
      logActivity({
        source: "doctor",
        action: "Appointment Completed",
        details: `Dr. ${docDoc?.fullName ?? doctorId} completed appointment ${id}`,
        performedBy: docDoc?.fullName ?? "Doctor",
        performedById: doctorId,
        entityType: "appointment",
        entityId: id,
      });
    }

    res.json({ status: "OK", appointment: updated });
  } catch (err) {
    console.error("Update status error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PATCH /api/appointments/:id/waiting ────────────────────────────────────
// Patient signals they're present in the waiting room (or leaves it). Body:
// { waiting: boolean }. Sets/clears apt.patientWaitingSince, which the doctor
// portal reads (via GET /doctor) to show real "Online Now" presence instead
// of inferring it from call state alone.
router.patch("/:id/waiting", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const patientId = req.session!.getUserId();
  const { id } = req.params;
  const { waiting } = req.body;

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) {
      res.status(404).json({ error: "Appointment not found." });
      return;
    }
    if (apt.patientId !== patientId) {
      res.status(403).json({ error: "Not authorized." });
      return;
    }

    const updated = {
      ...apt,
      patientWaitingSince: waiting ? new Date().toISOString() : null,
      updatedAt: new Date().toISOString(),
    };
    await appointmentsContainer.items.upsert(updated);

    res.json({ status: "OK", patientWaitingSince: updated.patientWaitingSince });
  } catch (err) {
    console.error("Update waiting status error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PATCH /api/appointments/:id/call-presence ──────────────────────────────
// Doctor or patient reports whether they are currently connected to the
// LiveKit room for this appointment. Body: { inCall: boolean }. The backend
// is the single source of truth for deciding when a call has genuinely
// started (both parties simultaneously present) and, once both have since
// left, whether the appointment should become "completed" (a real call
// happened) or "cancelled" (no-show — the call never had both parties
// present at once). This is deliberately separate from PATCH /:id/status,
// which only the doctor can call and which governs the doctor-declared
// lifecycle stage rather than live per-party room membership.
router.patch("/:id/call-presence", verifySession(), async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();
  const { id } = req.params;
  const { inCall } = req.body;

  if (typeof inCall !== "boolean") {
    res.status(400).json({ error: "inCall must be a boolean." });
    return;
  }

  try {
    // Doctor and patient can both report presence within milliseconds of
    // each other (e.g. joining near-simultaneously). A plain read-then-
    // upsert here is a lost-update race: request B can read the appointment
    // before request A's write lands, then overwrite it with a copy that's
    // missing A's flag — doctorInCall/patientInCall never end up true
    // together, callStartedAt never gets set, and the call is later scored
    // as a no-show ("cancelled") even though both sides genuinely joined.
    // Retrying on an ETag mismatch (optimistic concurrency) instead of a
    // blind upsert closes that race — a losing writer re-reads the
    // just-written state and reapplies its own flag on top of it.
    let updated: any;
    let completionAction: "completed" | "cancelled" | null = null;
    let isDoctor = false;
    let isPatient = false;
    let apt: any;

    for (let attempt = 0; ; attempt++) {
      const { resource: current } = await appointmentsContainer.item(id, id).read();
      apt = current;
      if (!apt) {
        res.status(404).json({ error: "Appointment not found." });
        return;
      }

      isDoctor = apt.doctorId === userId;
      isPatient = apt.patientId === userId;
      if (!isDoctor && !isPatient) {
        // Deliberately not isAuthorizedDoctor() — an invited specialist must
        // never toggle doctorInCall/patientInCall; only the primary doctor
        // and the patient participate in this presence model.
        res.status(403).json({ error: "Not authorized." });
        return;
      }

      const now = new Date().toISOString();
      updated = { ...apt, updatedAt: now };
      if (isDoctor) updated.doctorInCall = inCall;
      if (isPatient) updated.patientInCall = inCall;

      if (updated.doctorInCall && updated.patientInCall && !updated.callStartedAt) {
        updated.callStartedAt = now;
      }

      // Only decide completed/cancelled once BOTH sides have reported at
      // least once — protects against a stale/not-yet-updated client on the
      // other side (still undefined) being misread as "already left".
      const bothSidesReported = typeof updated.doctorInCall === "boolean" && typeof updated.patientInCall === "boolean";

      completionAction = null;
      if (
        !inCall &&
        bothSidesReported &&
        !updated.doctorInCall &&
        !updated.patientInCall &&
        updated.status !== "completed" &&
        updated.status !== "cancelled"
      ) {
        if (updated.callStartedAt) {
          updated.status = "completed";
          completionAction = "completed";
        } else {
          updated.status = "cancelled";
          updated.cancelledReason = "no_show";
          completionAction = "cancelled";
        }
        // The call is genuinely over — an unresolved specialistInvite must
        // not linger and keep matching GET /my-invite's poll indefinitely.
        if (updated.specialistInvite) updated.specialistInvite = null;
      }

      try {
        await appointmentsContainer.item(id, id).replace(updated, { accessCondition: { type: "IfMatch", condition: apt._etag } });
        break;
      } catch (err: any) {
        if (err.code === 412 && attempt < 5) continue; // someone else wrote first — re-read and retry
        throw err;
      }
    }

    // Doctor's presence just flipped true for the first time on this
    // appointment — notify the patient to join, since the call only counts
    // as a genuine no-show (auto-cancelled) once the doctor eventually
    // leaves without the patient ever having joined too (see above).
    if (isDoctor && inCall && apt.doctorInCall !== true) {
      const docDoc = await doctorsContainer.item(apt.doctorId, apt.doctorId).read().then(r => r.resource).catch(() => null);
      const doctorName = docDoc?.fullName ?? "Doctor";
      const doctorJoinedNotification = {
        id: "notif_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex"),
        patientId: apt.patientId,
        profileId: apt.familyMemberId ?? apt.patientId,
        title: "Doctor Has Joined",
        body: `Dr. ${doctorName} has joined your appointment — please join soon to avoid the appointment being cancelled as a no-show.`,
        type: "doctor_joined",
        referenceId: id,
        isRead: false,
        sentAt: new Date().toISOString(),
      };
      await notificationsContainer.items.create(doctorJoinedNotification);
      await sendPushToUser(doctorJoinedNotification.patientId, doctorJoinedNotification.title, doctorJoinedNotification.body, { type: doctorJoinedNotification.type, referenceId: doctorJoinedNotification.referenceId });
    }

    if (completionAction === "completed") {
      const docDoc = await doctorsContainer.item(apt.doctorId, apt.doctorId).read().then(r => r.resource).catch(() => null);
      logActivity({
        source: "doctor",
        action: "Appointment Completed",
        details: `Call ended for appointment ${id} — both parties had joined and have now left`,
        performedBy: docDoc?.fullName ?? "Doctor",
        performedById: apt.doctorId,
        entityType: "appointment",
        entityId: id,
      });
    } else if (completionAction === "cancelled") {
      logActivity({
        source: isDoctor ? "doctor" : "patient",
        action: "Appointment Cancelled (No-Show)",
        details: `Appointment ${id} cancelled — call never had both doctor and patient present simultaneously`,
        performedBy: isDoctor ? "Doctor" : "Patient",
        performedById: userId,
        entityType: "appointment",
        entityId: id,
      });
    }

    res.json({
      status: "OK",
      doctorInCall: updated.doctorInCall ?? false,
      patientInCall: updated.patientInCall ?? false,
      callStartedAt: updated.callStartedAt ?? null,
      appointmentStatus: updated.status,
    });
  } catch (err) {
    console.error("Update call presence error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PATCH /api/appointments/:id/recording-consent ───────────────────────────
// Doctor or patient acknowledges the mandatory pre-call notice — this call's
// audio (audio only, no video) is recorded, kept for a limited retention
// window, and may be used to verify what happened if a dispute or issue is
// raised after the fact. Required, not optional: each call screen gates
// connecting to the LiveKit room on this succeeding for that party. Same
// doctor-or-patient dual-write race as call-presence above, same ETag-retry.
router.patch("/:id/recording-consent", verifySession(), async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();
  const { id } = req.params;

  try {
    let updated: any;
    for (let attempt = 0; ; attempt++) {
      const { resource: apt } = await appointmentsContainer.item(id, id).read();
      if (!apt) {
        res.status(404).json({ error: "Appointment not found." });
        return;
      }

      const isDoctor = apt.doctorId === userId;
      const isPatient = apt.patientId === userId;
      if (!isDoctor && !isPatient) {
        res.status(403).json({ error: "Not authorized." });
        return;
      }

      const now = new Date().toISOString();
      const recordingConsent = { ...(apt.recordingConsent ?? {}) };
      if (isDoctor) recordingConsent.doctorAckAt = now;
      if (isPatient) recordingConsent.patientAckAt = now;
      updated = { ...apt, recordingConsent, updatedAt: now };

      try {
        await appointmentsContainer.item(id, id).replace(updated, { accessCondition: { type: "IfMatch", condition: apt._etag } });
        break;
      } catch (err: any) {
        if (err.code === 412 && attempt < 5) continue; // someone else wrote first — re-read and retry
        throw err;
      }
    }

    // Start recording once — the moment both sides have acknowledged, not
    // eagerly when the room is created. Whichever party acks second is the
    // one whose request happens to trigger this.
    // recordingStarted is reported back honestly: null while still waiting on
    // the other party's ack, true once egress is confirmed running (including
    // an earlier ack call that already started it), false if startCallRecording
    // swallowed a failure — startCallRecording must never throw to avoid
    // blocking the call, but that also means this is the only place left that
    // can tell the caller recording didn't actually start.
    let recordingStarted: boolean | null = null;
    if (updated.recordingConsent?.doctorAckAt && updated.recordingConsent?.patientAckAt) {
      if (updated.recordingEgressId) {
        recordingStarted = true;
      } else {
        const egressId = await startCallRecording(id);
        if (egressId) {
          // ETag-protected — a blind upsert here raced the egress webhook's own
          // write of recordingBlobPath moments later and could silently revert
          // it, which is exactly how a completed recording used to disappear.
          await updateAppointmentWithRetry(id, (latest) => ({ ...latest, recordingEgressId: egressId }));
          recordingStarted = true;
        } else {
          recordingStarted = false;
        }
      }
    }

    res.json({ status: "OK", recordingConsent: updated.recordingConsent, recordingStarted });
  } catch (err) {
    console.error("Recording consent ack error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/appointments/:id/pre-visit ───────────────────────────────────
// Patient submits the pre-visit questionnaire (reason, symptoms, conditions,
// medications, notes) before joining the waiting room. Read back by the
// doctor-portal's EhrPanel and WaitingRoom via apt.preVisitData.
router.post("/:id/pre-visit", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const patientId = req.session!.getUserId();
  const { id } = req.params;

  try {
    const {
      primaryReason, symptoms, severity, duration, onset, location,
      conditions, medications, allergies, additionalNotes, source, visitSummary,
      answers, templateId, templateName,
    } = req.body;

    // Only preVisitData/updatedAt are ours to set — everything else on the
    // document (status, schedule, payment, presence, recording consent) is
    // carried over from a FRESH read on each attempt, so a doctor cancelling
    // or rescheduling mid-submit isn't reverted by this write.
    const updated = await updateAppointmentWithRetry(id, (apt) => {
      if (apt.patientId !== patientId) throw new AppointmentWriteNotAuthorizedError();

      return {
        ...apt,
        preVisitData: {
          primaryReason:    primaryReason    ?? null,
          symptoms:         Array.isArray(symptoms) ? symptoms : [],
          onset:            onset            ?? "",
          location:         location         ?? "",
          severity:         severity         ?? "",
          duration:         duration         ?? "",
          conditions:       conditions       ?? "",
          medications:      medications      ?? "",
          allergies:        allergies        ?? "",
          additionalNotes:  additionalNotes  ?? "",
          // AI-generated narrative pre-visit note (see /api/wellness/visit-summary)
          // — a separate written recap alongside the structured fields above,
          // not a replacement for them. Empty for manual (non-chat) bookings.
          visitSummary:     typeof visitSummary === "string" ? visitSummary : "",
          source:           source === "ai_chat" ? "ai_chat" : "manual",
          // The answers to the reason-specific form the patient was shown
          // (see GET /api/previsit/form): each carries its own question text,
          // so the doctor reads them back without needing the template.
          answers:          sanitizeAnswers(answers),
          templateId:       typeof templateId === "string" ? templateId.slice(0, 64) : null,
          templateName:     typeof templateName === "string" ? templateName.slice(0, 80) : null,
          submittedAt:      new Date().toISOString(),
        },
        updatedAt: new Date().toISOString(),
      };
    });

    if (!updated) {
      res.status(404).json({ error: "Appointment not found." });
      return;
    }

    res.json({ status: "OK", preVisitData: updated.preVisitData });
  } catch (err: any) {
    if (err instanceof AppointmentWriteNotAuthorizedError) { res.status(403).json({ error: err.message }); return; }
    // Retries exhausted — the document is under sustained concurrent write.
    // Tell the client to retry rather than silently dropping either update.
    if (err?.code === 412) { res.status(409).json({ error: "Appointment was updated concurrently. Please try again." }); return; }
    console.error("Save pre-visit data error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/appointments/:id/remind ──────────────────────────────────────
// Sends the patient a manual reminder notification about an upcoming
// appointment. The assigned doctor or the owning clinic can trigger this.
router.post("/:id/remind", verifySession(), async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();
  const { id } = req.params;

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) {
      res.status(404).json({ error: "Appointment not found." });
      return;
    }
    const actor = await resolveAppointmentActor(apt, userId, res, { checkPatient: false });
    if (!actor) return;
    const { isClinic } = actor;

    const docDoc = await doctorsContainer.item(apt.doctorId, apt.doctorId).read().then(r => r.resource).catch(() => null);
    const doctorName = docDoc?.fullName ?? "Doctor";

    const { dateText, timeText } = formatClinicDateTimeText(apt.scheduledAt, await resolveTimezoneForDoctor(docDoc ?? {}));

    const body = isClinic
      ? `You have a reminder about your appointment with Dr. ${doctorName} on ${dateText} at ${timeText}.`
      : `Dr. ${doctorName} sent you a reminder about your appointment on ${dateText} at ${timeText}.`;

    const patientNotification = {
      id: "notif_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex"),
      patientId: apt.patientId,
      profileId: apt.familyMemberId ?? apt.patientId,
      title: "Appointment Reminder",
      body,
      type: "appointment_reminder",
      referenceId: id,
      isRead: false,
      sentAt: new Date().toISOString(),
    };
    await notificationsContainer.items.create(patientNotification);
    await sendPushToUser(patientNotification.patientId, patientNotification.title, patientNotification.body, { type: patientNotification.type, referenceId: patientNotification.referenceId });

    logActivity({
      source: isClinic ? "clinic" : "doctor",
      action: "Appointment Reminder Sent",
      details: `Reminder sent for appointment ${id}`,
      performedBy: isClinic ? "Clinic" : doctorName,
      performedById: userId,
      entityType: "appointment",
      entityId: id,
    });

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Send reminder error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/appointments/:id/emr ─────────────────────────────────────────
// Doctor saves the structured EMR for this single encounter: per-section
// clinical notes, prescribed medicines, and recommended labs. This is the
// encounter-level medical record (EMR) — distinct from the patient's
// longitudinal EHR, which is assembled on read from all past EMRs (see
// GET /:id/ehr below).
//
// IMPORTANT — Shared EMR for multi-doctor consultations:
// Medicines and labs are merged by contributorDoctorId so that the primary
// doctor and any invited specialist can each manage their own entries without
// overwriting each other's. The saving doctor's previous entries are replaced
// while all other doctors' entries are preserved.
router.post("/:id/emr", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { id }   = req.params;
  const { sections, visitInfo, medicines, labs, addendum } = req.body;

  try {
    // Resolve doctor name for contributor labelling — doesn't depend on the
    // appointment doc, so no need to redo this on every retry attempt below.
    let contributorName = "Doctor";
    try {
      const { resource: doc } = await doctorsContainer.item(doctorId, doctorId).read();
      contributorName = doc?.fullName ?? contributorName;
    } catch { /* use default */ }

    const updated = await updateAppointmentWithRetry(id, (apt) => {
      if (!isAuthorizedDoctor(apt, doctorId)) throw new AppointmentWriteNotAuthorizedError();

      // Safety net: drop any incoming entries that are explicitly tagged as belonging
      // to a different doctor (the frontend should already filter these out, but we
      // enforce it here too so a bad payload never corrupts another doctor's entries).
      const ownIncomingMedicines = (medicines ?? []).filter(
        (m: any) => !m.contributorDoctorId || m.contributorDoctorId === doctorId
      );
      const ownIncomingLabs = (labs ?? []).filter(
        (l: any) => !l.contributorDoctorId || l.contributorDoctorId === doctorId
      );

      // Tag the incoming entries with this doctor's identity
      const taggedMedicines = ownIncomingMedicines.map((m: any) => ({
        ...m,
        contributorDoctorId: doctorId,
        contributorName,
      }));
      const taggedLabs = ownIncomingLabs.map((l: any) => ({
        ...l,
        contributorDoctorId: doctorId,
        contributorName,
      }));

      // Merge: keep other doctors' existing entries, replace this doctor's entries
      const existingMedicines: any[] = apt.emr?.medicines ?? [];
      const existingLabs: any[]      = apt.emr?.labs      ?? [];

      const otherMedicines = existingMedicines.filter(
        // Keep if it belongs to someone else OR if it's a legacy entry with no tag
        (m: any) => m.contributorDoctorId !== doctorId
      );
      const otherLabs = existingLabs.filter(
        (l: any) => l.contributorDoctorId !== doctorId
      );

      const mergedMedicines = [...otherMedicines, ...taggedMedicines];
      const mergedLabs      = [...otherLabs,      ...taggedLabs];

      // Merge sections: layer this doctor's section notes on top of whatever was
      // previously saved. This prevents a specialist from wiping the primary
      // doctor's clinical notes when they save their own additions.
      const existingSections = apt.emr?.sections ?? {};
      const mergedSections   = { ...existingSections, ...(sections ?? {}) };

      // Addenda are append-only: each note is timestamped and signed at write
      // time and never edited or removed afterward, matching real EMR
      // audit-trail conventions (a correction is a new addendum, not an edit).
      const existingAddenda: any[] = apt.emr?.addenda ?? [];
      const mergedAddenda = addendum && String(addendum).trim()
        ? [
            ...existingAddenda,
            {
              text: String(addendum).trim(),
              doctorId,
              doctorName: contributorName,
              createdAt: new Date().toISOString(),
            },
          ]
        : existingAddenda;

      return {
        ...apt,
        emr: {
          sections:  mergedSections,
          visitInfo: visitInfo ?? apt.emr?.visitInfo ?? null,
          medicines: mergedMedicines,
          labs:      mergedLabs,
          addenda:   mergedAddenda,
          savedAt:   new Date().toISOString(),
        },
        updatedAt: new Date().toISOString(),
      };
    });

    if (!updated) { res.status(404).json({ error: "Appointment not found." }); return; }
    res.json({ status: "OK", emr: updated.emr });
  } catch (err) {
    if (err instanceof AppointmentWriteNotAuthorizedError) { res.status(403).json({ error: err.message }); return; }
    console.error("Save EMR error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/:id/emr ──────────────────────────────────────────
// Doctor reads back the saved EMR (and pre-visit data) for this appointment —
// used to restore the consult screen if the doctor reloads or rejoins.
router.get("/:id/emr", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { id }   = req.params;

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (!isAuthorizedDoctor(apt, doctorId)) { res.status(403).json({ error: "Not authorized." }); return; }

    res.json({
      emr:          apt.emr ?? null,
      preVisitData: apt.preVisitData ?? null,
    });
  } catch (err) {
    console.error("Fetch EMR error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// The prescribed medicines a patient can order: those the doctor picked from the
// catalogue by composition (`catalogId`, optionally with a specific `listingId`
// brand/price) and older entries tied to a specific product (`productId`). A
// freehand/custom-typed entry has no inventory to bill against and is skipped.
const isOrderableEmrMedicine = (m: any) => !!(m?.catalogId || m?.listingId || m?.productId);

// ─── POST /api/appointments/:id/order-medicines/preview ─────────────────────
// What the patient would be charged for the prescribed medicines they have
// selected, from their delivery location — computed by exactly the same
// planning as the real order below (nearest pharmacy with stock, that
// pharmacy's own brand/price, packs from its pack size), so the amount shown
// before paying is the amount charged. Places no order.
router.post("/:id/order-medicines/preview", requireRole("patient"), requireFeature("pharmacy"), async (req: SessionRequest, res: Response) => {
  const patientId = req.session!.getUserId();
  const { id } = req.params;
  const medicineIds: string[] | undefined = Array.isArray(req.body?.medicineIds) ? req.body.medicineIds : undefined;
  const patientLocation = parseLocation(req.body);
  if (!patientLocation) { res.status(400).json({ error: "A delivery location is required.", code: "LOCATION_REQUIRED" }); return; }

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read().catch(() => ({ resource: undefined as any }));
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (apt.patientId !== patientId) { res.status(403).json({ error: "Not authorized." }); return; }
    const emrMedicines: any[] = apt.emr?.medicines ?? [];
    const selected = emrMedicines.filter((m) => isOrderableEmrMedicine(m) && (!medicineIds || medicineIds.includes(m.id)));
    if (!selected.length) { res.json({ lines: [], unavailable: [], subtotal: 0 }); return; }

    const plan = await planConsultOrder(
      await resolveOrgId(req),
      selected.map((m) => ({ id: m.id, name: m.name, catalogId: m.catalogId, listingId: m.listingId, productId: m.productId, quantity: m.quantity })),
      patientLocation
    );
    res.json({
      lines: plan.details.map((d) => ({
        medicineId: d.emrId, name: d.name, catalogId: d.catalogId, productId: d.productId, packs: d.packs, packSize: d.packSize,
        unitPrice: d.unitPrice, lineTotal: d.lineTotal, available: d.available,
      })),
      unavailable: plan.outOfStock,
      subtotal: plan.subtotal,
    });
  } catch (err) {
    console.error("Preview consult order error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/appointments/:id/order-medicines ─────────────────────────────
// Patient turns the doctor's prescribed EMR medicines into a real pharmacy
// order — the missing link between the consult and the existing medicineOrders
// pipeline (medicineOrders.ts's POST /orders), which until now only the
// unrelated "buy medicines" shop cart could reach.
//
// Only EMR medicine entries selected by the patient AND carrying a catalogId
// (prescribed by composition) or a productId (older prescriptions) are
// orderable — a doctor's freehand/custom-typed entry has no inventory to bill
// against and is silently skipped here.
router.post("/:id/order-medicines", requireRole("patient"), requireFeature("pharmacy"), async (req: SessionRequest, res: Response) => {
  const patientId = req.session!.getUserId();
  const { id } = req.params;
  const { medicineIds, delivery_address, notes } = req.body as {
    medicineIds?: string[];
    delivery_address?: string;
    notes?: string;
  };

  if (!medicineIds?.length || !delivery_address) {
    res.status(400).json({ error: "medicineIds and delivery_address are required" });
    return;
  }

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read().catch(() => ({ resource: undefined as any }));
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (apt.patientId !== patientId) { res.status(403).json({ error: "Not authorized." }); return; }
    if (!apt.emr) { res.status(400).json({ error: "No prescription found for this appointment." }); return; }

    const emrMedicines: any[] = apt.emr.medicines ?? [];
    const selected = emrMedicines.filter((m) => medicineIds.includes(m.id) && isOrderableEmrMedicine(m));

    if (!selected.length) {
      res.status(400).json({ error: "None of the selected medicines are available for pharmacy ordering." });
      return;
    }

    // Each EMR entry's `quantity` is the doctor's prescribed total (frequency
    // x duration, e.g. "twice daily for 5 days" = 10) — convert that into
    // however many of the pharmacy's own pack-sized SKUs actually cover it,
    // rather than ordering 1 pack per medicine regardless of how much was
    // prescribed.
    const orgId = await resolveOrgId(req);
    let items: OrderItemInput[];
    const patientLocation = parseLocation(req.body);
    if (patientLocation) {
      // With a delivery location, the prescription is fulfilled like the shop:
      // each prescribed medicine is mapped to its composition and sent to the
      // nearest pharmacy that has it in stock (not necessarily the clinic's
      // own pharmacy the doctor picked it from). Medicines nobody near the
      // patient stocks are reported and nothing is ordered.
      const plan = await planConsultOrder(
        orgId,
        selected.map((m) => ({ id: m.id, name: m.name, catalogId: m.catalogId, listingId: m.listingId, productId: m.productId, quantity: m.quantity })),
        patientLocation
      );
      if (plan.outOfStock.length) {
        res.status(409).json({
          error: `Not available near you right now: ${plan.outOfStock.join(", ")}.`,
          code: "OUT_OF_STOCK",
          outOfStock: plan.outOfStock,
        });
        return;
      }
      items = plan.lines;
    } else {
      // No location sent (older app builds): keep the product the doctor picked.
      // A medicine prescribed by composition has no single product to fall back
      // to, so the location is required for it.
      if (selected.some((m) => !m.productId)) {
        res.status(400).json({ error: "A delivery location is required to find a pharmacy for these medicines.", code: "LOCATION_REQUIRED" });
        return;
      }
      items = await Promise.all(
        selected.map(async (m) => ({
          medicine_id: m.productId,
          quantity: await resolvePackQuantity(m.productId, m.quantity),
        }))
      );
    }
    const validation = await validateOrderItems(items, orgId);
    if (!validation.ok) {
      res.status(400).json({ error: validation.error });
      return;
    }
    const { items: validatedItems, total_amount } = validation;

    // Trace the order back to the prescribing doctor's own clinic branch, if
    // any — independent doctors simply leave this null. doctor.clinicId
    // already is the exact branch (or org-as-main-branch) scope id, the same
    // one a pharmacy's own clinicId is stamped with, so no org resolution
    // is needed here.
    let clinicId: string | null = null;
    if (apt.doctorId) {
      const { resource: doctor } = await doctorsContainer.item(apt.doctorId, apt.doctorId).read().catch(() => ({ resource: undefined as any }));
      clinicId = doctor?.clinicId ?? null;
    }

    const now = new Date().toISOString();
    const order = {
      id:               uuidv4(),
      patientId,
      patient_id:       patientId,
      // The consult (and its prescription) may have been for a family member,
      // not the account holder — attribute the resulting order to whoever it
      // was actually for, same as the appointment itself already does via
      // familyMemberId, so it shows up under the right profile's Recent
      // Services instead of always landing on the main account.
      profileId:        apt.familyMemberId ?? patientId,
      items:            validatedItems,
      delivery_address,
      prescription_id:  null,
      notes:            notes ?? null,
      status:           "confirmed",
      total_amount,
      payment_status:   "paid",   // payment is mocked
      payment_method:   "mock",
      source:           "consultation" as const,
      appointmentId:    id,
      clinicId,
      createdAt:        now,
      updatedAt:        now,
    };

    await medicineOrdersContainer.items.upsert(order);

    const itemNames = validatedItems.map((i) => i.name).join(", ");
    const orderCurrency = await resolveCurrencyForDoctorId(apt.doctorId);
    logActivity({
      source: "patient",
      action: "Medicine Order Placed",
      details: `Order ${formatCurrencyText(total_amount, orderCurrency)} from consultation — ${itemNames}`,
      performedBy: "Patient",
      performedById: patientId,
      entityType: "medicineOrder",
      entityId: order.id,
    });

    res.status(201).json({ status: "OK", order });
  } catch (err) {
    console.error("Order medicines from EMR error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/:id/prescription-pdf ─────────────────────────────
// Streams a downloadable PDF of this encounter's prescription — same
// renderer/pattern as the admin analytics PDF export (pdfkit, piped directly
// as the HTTP response), just with prescription-specific content instead of
// report charts/tables. Reachable both right after a consultation
// (diagnostics-medication.tsx) and later from the patient's own records
// (record-detail.tsx) — same endpoint either way, patient-owned only.
router.get("/:id/prescription-pdf", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const patientId = req.session!.getUserId();
  const { id } = req.params;

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read().catch(() => ({ resource: undefined as any }));
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (apt.patientId !== patientId) { res.status(403).json({ error: "Not authorized." }); return; }
    const medicines = apt.emr?.medicines ?? [];
    if (!medicines.length) { res.status(400).json({ error: "No prescription found for this appointment." }); return; }

    const [{ resource: doctor }, { resource: patient }] = await Promise.all([
      doctorsContainer.item(apt.doctorId, apt.doctorId).read().catch(() => ({ resource: undefined as any })),
      patientsContainer.item(patientId, patientId).read().catch(() => ({ resource: undefined as any })),
    ]);
    const { name: clinicName, address: clinicAddress } = await resolveDoctorClinicDisplay(doctor?.clinicId ?? apt.clinicId);

    const doc = new PDFDocument({ margin: 40, size: "A4" });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="prescription-${id}.pdf"`);
    doc.pipe(res);
    drawPrescriptionPdf(doc, {
      clinicName: clinicName ?? null,
      clinicAddress,
      doctorName: doctor?.fullName ?? apt.doctorName ?? "Doctor",
      doctorSpecialty: doctor?.specialty ?? apt.doctorSpecialty ?? null,
      doctorLicense: doctor?.license ?? null,
      patientName: patient?.fullName ?? "Patient",
      date: apt.emr?.savedAt ?? apt.scheduledAt ?? new Date().toISOString(),
      medicines,
    });
    doc.end();
  } catch (err) {
    console.error("Prescription PDF error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── PUT /api/appointments/:id/diet-plan ────────────────────────────────────
// Doctor drafts/updates the diet plan for this encounter's patient. This can
// be called repeatedly while the doctor is still editing (e.g. live during a
// consultation) without affecting what the patient currently sees.
//
// Body: { title, notes?, meals, targetCalories?, targetMacros?, restrictions?,
//         dietType?, dietTypeLabel?, phases?: [{ diet, dayPlans: [{ meals }] }],
//         visibleToPatient: boolean }
//
// visibleToPatient is the "reflect to patient" toggle from the consult screen:
//   - false → the draft is saved but NOT surfaced to the patient at all.
//   - true  → this plan becomes the patient's single active plan. Any
//             previously active plan for this patient is superseded.
router.put("/:id/diet-plan", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { id } = req.params;
  const { title, notes, meals, targetCalories, targetMacros, restrictions, visibleToPatient, dietType, dietTypeLabel, phases } = req.body;

  if (!title || !Array.isArray(meals)) {
    res.status(400).json({ error: "title and meals are required" });
    return;
  }
  if (phases !== undefined && (!Array.isArray(phases) || phases.some((p: any) => !p?.diet || !(Array.isArray(p.dayPlans) || Array.isArray(p.meals))))) {
    res.status(400).json({ error: "phases must be an array of { diet, dayPlans: [{ meals }] }" });
    return;
  }

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (!isAuthorizedDoctor(apt, doctorId)) { res.status(403).json({ error: "Not authorized." }); return; }

    const patientId = apt.patientId;
    const now = new Date().toISOString();

    // Reuse the existing draft for this appointment if one exists, so repeated
    // saves during the same consult update in place rather than creating dupes.
    const { resources: existingForAppt } = await dietPlansContainer.items.query(
      {
        query: "SELECT * FROM c WHERE c.patientId = @pid AND c.appointmentId = @aid",
        parameters: [{ name: "@pid", value: patientId }, { name: "@aid", value: id }],
      },
      { partitionKey: patientId }
    ).fetchAll();
    const existing = existingForAppt[0];

    const plan = {
      id: existing?.id ?? crypto.randomUUID(),
      patientId,
      doctorId,
      appointmentId: id,
      title,
      notes: notes ?? "",
      meals,
      targetCalories: targetCalories ?? null,
      targetMacros: targetMacros ?? null,
      restrictions: restrictions ?? [],
      // Diet-catalogue orgs (e.g. Ayurveda) pick a diet type for the plan; a
      // sequence type (Snehapanam → Purgation) carries one phase per diet, in
      // order. `meals` then mirrors the first phase so older readers (patient
      // app, adherence progress) still see a usable plan.
      dietType: dietType ?? null,
      dietTypeLabel: dietTypeLabel ?? null,
      // Each phase holds one entry per day (dayPlans), so a 5-day Snehapanam
      // can prescribe different foods on each day; `days` is just the count
      // and the phase's `meals` mirrors its Day 1.
      phases: (phases ?? []).map((p: any) => {
        const dayPlans = (Array.isArray(p.dayPlans) && p.dayPlans.length > 0 ? p.dayPlans : [{ meals: p.meals }])
          .map((d: any, i: number) => ({ day: i + 1, meals: Array.isArray(d?.meals) ? d.meals : [] }));
        return { diet: p.diet, days: dayPlans.length, dayPlans, meals: dayPlans[0].meals };
      }),
      visibleToPatient: !!visibleToPatient,
      status: visibleToPatient ? "active" : "draft",
      // When the patient first got this plan — Day 1 of a day-wise plan is
      // counted from here (startDate is when the draft was first saved, which
      // can be well before it's shared). Kept across re-saves while active.
      activatedAt: visibleToPatient ? (existing?.status === "active" && existing?.activatedAt ? existing.activatedAt : now) : null,
      startDate: existing?.startDate ?? now,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (visibleToPatient) {
      // Only one active plan per patient at a time — supersede any other.
      const { resources: activePlans } = await dietPlansContainer.items.query(
        {
          query: "SELECT * FROM c WHERE c.patientId = @pid AND c.status = @active AND c.id != @id",
          parameters: [
            { name: "@pid", value: patientId },
            { name: "@active", value: "active" },
            { name: "@id", value: plan.id },
          ],
        },
        { partitionKey: patientId }
      ).fetchAll();

      for (const prior of activePlans) {
        await dietPlansContainer.items.upsert({
          ...prior,
          status: "superseded",
          visibleToPatient: false,
          endDate: now,
          updatedAt: now,
        });
      }
    }

    await dietPlansContainer.items.upsert(plan);
    res.json({ dietPlan: plan });
  } catch (err) {
    console.error("Save diet plan error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/:id/diet-plan ────────────────────────────────────
// Doctor reads back the diet-plan draft/active-plan tied to this appointment —
// used to restore the consult screen's diet plan tab on reload/rejoin.
router.get("/:id/diet-plan", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { id } = req.params;

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (!isAuthorizedDoctor(apt, doctorId)) { res.status(403).json({ error: "Not authorized." }); return; }

    const { resources } = await dietPlansContainer.items.query(
      {
        query: "SELECT * FROM c WHERE c.patientId = @pid AND c.appointmentId = @aid",
        parameters: [{ name: "@pid", value: apt.patientId }, { name: "@aid", value: id }],
      },
      { partitionKey: apt.patientId }
    ).fetchAll();

    res.json({ dietPlan: resources[0] ?? null });
  } catch (err) {
    console.error("Fetch diet plan error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/doctor/diet-plans/:patientId ─────────────────────
// Doctor views a patient's diet-plan history (across all encounters) —
// used outside a live consult to review or revise a previously assigned plan.
router.get("/doctor/diet-plans/:patientId", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { patientId } = req.params;

  try {
    const { resources } = await dietPlansContainer.items.query(
      {
        query: "SELECT * FROM c WHERE c.patientId = @pid ORDER BY c.updatedAt DESC",
        parameters: [{ name: "@pid", value: patientId }],
      },
      { partitionKey: patientId }
    ).fetchAll();

    // Only show this doctor plans they authored, or that belong to a patient
    // they've actually treated (appointment relationship), matching the same
    // scoping used elsewhere for doctor↔patient access.
    const { resources: sharedAppointments } = await appointmentsContainer.items.query(
      {
        query: "SELECT VALUE COUNT(1) FROM c WHERE c.patientId = @pid AND c.doctorId = @did",
        parameters: [{ name: "@pid", value: patientId }, { name: "@did", value: doctorId }],
      }
    ).fetchAll();
    if (!sharedAppointments[0]) { res.status(403).json({ error: "Not authorized." }); return; }

    res.json({ dietPlans: resources });
  } catch (err) {
    console.error("Fetch diet plan history error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/doctor/diet-plans/:patientId/:planId/progress ────
// Doctor views the patient's logged adherence against a specific diet plan.
router.get("/doctor/diet-plans/:patientId/:planId/progress", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { patientId, planId } = req.params;

  try {
    const { resources: sharedAppointments } = await appointmentsContainer.items.query(
      {
        query: "SELECT VALUE COUNT(1) FROM c WHERE c.patientId = @pid AND c.doctorId = @did",
        parameters: [{ name: "@pid", value: patientId }, { name: "@did", value: doctorId }],
      }
    ).fetchAll();
    if (!sharedAppointments[0]) { res.status(403).json({ error: "Not authorized." }); return; }

    const progress = await computeDietPlanProgress(patientId, planId);
    res.json(progress);
  } catch (err) {
    console.error("Fetch diet plan progress error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/doctor/tasks (see below) ──────────────────────────

// ─── GET /api/appointments/:id/ehr ───────────────────────────────────────────
// Doctor fetches the patient's full longitudinal Electronic Health Record:
// demographics + standing medical profile (allergies, chronic conditions,
// current medications) PLUS a timeline of every past appointment's EMR for
// this patient, across all doctors. This is the patient's complete medical
// history — as opposed to /:id/emr, which is just this one encounter.
router.get("/:id/ehr", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { id }   = req.params;

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (!isAuthorizedDoctor(apt, doctorId)) { res.status(403).json({ error: "Not authorized." }); return; }

    const { resource: patient } = await patientsContainer.item(apt.patientId, apt.patientId).read();
    if (!patient) { res.status(404).json({ error: "Patient profile not found." }); return; }

    const profile = {
      fullName:        patient.fullName       ?? "",
      email:           patient.email          ?? "",
      phone:           patient.phone          ?? "",
      gender:          patient.gender         ?? "",
      dateOfBirth:     patient.dob            ?? patient.dateOfBirth ?? "",
      bloodGroup:      patient.bloodGroup     ?? "",
      height:          patient.height         ?? "",
      weight:          patient.weight         ?? "",
      emiratesId:      patient.emiratesId     ?? "",
      maritalStatus:   patient.maritalStatus  ?? "",
      location:        patient.location       ?? "",
      allergies:       patient.allergies      ?? [],
      medications:     patient.medications    ?? { current: [], past: [] },
      chronicDiseases: patient.chronicDiseases ?? [],
      insurance:       patient.insurance      ?? [],
      fhirPatientId:   patient.fhirPatientId  ?? null,
    };

    // All of this patient's appointments across every doctor, most recent first.
    const allAppointments = await queryDocuments<any>(appointmentsContainer, {
      query: "SELECT * FROM c WHERE c.patientId = @patientId ORDER BY c.scheduledAt DESC",
      parameters: [{ name: "@patientId", value: apt.patientId }],
    });

    const doctorIds = Array.from(new Set(allAppointments.map((a) => a.doctorId).filter(Boolean)));
    const doctorNames: Record<string, string> = {};
    const { clause: ehrDoctorClause, parameters: ehrDoctorParams } = buildInClause("c.id", doctorIds);
    const ehrDoctors = doctorIds.length
      ? await queryDocuments<any>(doctorsContainer, { query: `SELECT * FROM c WHERE ${ehrDoctorClause}`, parameters: ehrDoctorParams })
      : [];
    const ehrDoctorsById = new Map(ehrDoctors.map((d) => [d.id, d]));
    doctorIds.forEach((did) => {
      doctorNames[did] = ehrDoctorsById.get(did)?.fullName ?? "Unknown Doctor";
    });

    const visitHistory = allAppointments
      .filter((a) => a.emr || a.status === "completed")
      .map((a) => ({
        appointmentId: a.id,
        scheduledAt:   a.scheduledAt,
        status:        a.status,
        reason:        a.reason ?? "",
        doctorId:      a.doctorId,
        doctorName:    doctorNames[a.doctorId] ?? "Unknown Doctor",
        emr:           a.emr ?? null,
      }));

    res.json({
      profile,
      visitHistory,
      preVisitData: apt.preVisitData ?? null,
      clinicalNotes: patient.clinicalNotes ?? [],
    });
  } catch (err) {
    console.error("Fetch EHR error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// Shared by the four /:id/fhir/* routes below: verifies the caller is the
// primary doctor or an invited specialist on this specific appointment (the
// same check /:id/ehr uses), then resolves the appointment's patient's
// linked external FHIR id. A doctor can never reach an arbitrary patient's
// external record this way — only one they have a real appointment with.
async function resolveAppointmentFhirId(
  id: string,
  doctorId: string
): Promise<{ ok: true; fhirPatientId: string | null } | { ok: false; status: number; error: string }> {
  const { resource: apt } = await appointmentsContainer.item(id, id).read();
  if (!apt) return { ok: false, status: 404, error: "Appointment not found." };
  if (!isAuthorizedDoctor(apt, doctorId)) return { ok: false, status: 403, error: "Not authorized." };

  const { resource: patient } = await patientsContainer.item(apt.patientId, apt.patientId).read();
  if (!patient) return { ok: false, status: 404, error: "Patient profile not found." };

  return { ok: true, fhirPatientId: patient.fhirPatientId ?? null };
}

function handleFhirError(err: unknown, res: Response) {
  if (err instanceof FhirError) {
    const status = err.status >= 400 && err.status < 600 ? err.status : 502;
    res.status(status).json({ error: err.message, operationOutcome: err.operationOutcome });
    return;
  }
  console.error("FHIR integration error:", err);
  res.status(502).json({ error: "Failed to reach external FHIR server" });
}

// ─── GET /api/appointments/:id/fhir/encounters ───────────────────────────────
// ─── GET /api/appointments/:id/fhir/notes ─────────────────────────────────────
// ─── GET /api/appointments/:id/fhir/observations ──────────────────────────────
// ─── GET /api/appointments/:id/fhir/context ────────────────────────────────────
// External-EMR (FHIR) data for the patient of THIS appointment, scoped to a
// doctor who is actually authorized on it — replaces the old
// /api/fhir/patients/:fhirId/* routes, which only checked "is a doctor" and
// let any doctor account pull any patient's external record by id.
router.get("/:id/fhir/encounters", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const resolved = await resolveAppointmentFhirId(req.params.id, req.session!.getUserId());
  if (!resolved.ok) { res.status(resolved.status).json({ error: resolved.error }); return; }
  if (!resolved.fhirPatientId) { res.json({ linked: false, encounters: [] }); return; }
  try {
    res.json({ linked: true, encounters: await getFhirEncounters(resolved.fhirPatientId) });
  } catch (err) {
    handleFhirError(err, res);
  }
});

router.get("/:id/fhir/notes", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const resolved = await resolveAppointmentFhirId(req.params.id, req.session!.getUserId());
  if (!resolved.ok) { res.status(resolved.status).json({ error: resolved.error }); return; }
  if (!resolved.fhirPatientId) { res.json({ linked: false, notes: [] }); return; }
  try {
    res.json({ linked: true, notes: await getFhirNotes(resolved.fhirPatientId) });
  } catch (err) {
    handleFhirError(err, res);
  }
});

router.get("/:id/fhir/observations", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const resolved = await resolveAppointmentFhirId(req.params.id, req.session!.getUserId());
  if (!resolved.ok) { res.status(resolved.status).json({ error: resolved.error }); return; }
  if (!resolved.fhirPatientId) { res.json({ linked: false, observations: [] }); return; }
  try {
    res.json({ linked: true, observations: await getFhirObservations(resolved.fhirPatientId) });
  } catch (err) {
    handleFhirError(err, res);
  }
});

router.get("/:id/fhir/context", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const resolved = await resolveAppointmentFhirId(req.params.id, req.session!.getUserId());
  if (!resolved.ok) { res.status(resolved.status).json({ error: resolved.error }); return; }
  if (!resolved.fhirPatientId) { res.json({ linked: false, conditions: [], medications: [] }); return; }
  try {
    res.json({ linked: true, ...(await getFhirContext(resolved.fhirPatientId)) });
  } catch (err) {
    handleFhirError(err, res);
  }
});

// ─── POST /api/appointments/patient/:patientId/notes ────────────────────────
// Doctor adds a freestanding clinical note to a patient's record — not tied
// to any specific appointment/encounter (unlike an EMR addendum). Append-only,
// timestamped and signed, same audit-trail convention as EMR addenda. Only a
// doctor who has actually had at least one appointment with this patient may
// add notes for them.
router.post("/patient/:patientId/notes", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { patientId } = req.params;
  const { text } = req.body;

  if (!text || !String(text).trim()) {
    res.status(400).json({ error: "Note text is required." });
    return;
  }

  try {
    const hasSeenPatient = await queryDocuments<any>(appointmentsContainer, {
      query: "SELECT TOP 1 c.id FROM c WHERE c.patientId = @patientId AND (c.doctorId = @doctorId OR c.specialistInvite.doctorId = @doctorId)",
      parameters: [
        { name: "@patientId", value: patientId },
        { name: "@doctorId", value: doctorId },
      ],
    });
    if (hasSeenPatient.length === 0) {
      res.status(403).json({ error: "Not authorized." });
      return;
    }

    const { resource: patient } = await patientsContainer.item(patientId, patientId).read();
    if (!patient) { res.status(404).json({ error: "Patient not found." }); return; }

    let doctorName = "Doctor";
    try {
      const { resource: doc } = await doctorsContainer.item(doctorId, doctorId).read();
      doctorName = doc?.fullName ?? doctorName;
    } catch { /* use default */ }

    const newNote = {
      id: "note_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex"),
      text: String(text).trim(),
      doctorId,
      doctorName,
      createdAt: new Date().toISOString(),
    };
    const updatedNotes = [...(patient.clinicalNotes ?? []), newNote];

    await patientsContainer.items.upsert({ ...patient, clinicalNotes: updatedNotes });
    res.json({ status: "OK", clinicalNotes: updatedNotes });
  } catch (err) {
    console.error("Add clinical note error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/appointments/:id/livekit-token ────────────────────────────────
// Generate a LiveKit room token for either the patient or doctor of an appointment.
router.get("/:id/livekit-token", verifySession(), async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();
  const { id } = req.params;

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) {
      res.status(404).json({ error: "Appointment not found." });
      return;
    }

    const isPatient = apt.patientId === userId;
    const isDoctor  = apt.doctorId  === userId;

    if (!isPatient && !isDoctor) {
      res.status(403).json({ error: "Not authorized." });
      return;
    }

    // Recording consent is mandatory, not just a frontend gate: minting a token
    // is how a party joins and publishes/subscribes in the room, so this is the
    // one place that must refuse it server-side. Each party acks for themselves
    // (see PATCH /recording-consent), so only that party's own ack is required
    // here — not both, since the other party may not have reached the consent
    // screen yet.
    const hasAcked = isDoctor
      ? Boolean(apt.recordingConsent?.doctorAckAt)
      : Boolean(apt.recordingConsent?.patientAckAt);
    if (!hasAcked) {
      res.status(403).json({ error: "Recording consent required before joining the call." });
      return;
    }

    // Doctors connect from a browser on the same machine → use localhost (avoids Chrome
    // blocking WebRTC from HTTP pages to non-localhost IPs).
    // Patients connect from a physical device on the LAN → use LAN IP.
    const wsUrlDoctor  = process.env.LIVEKIT_WS_URL_DOCTOR  || devFallbackOrThrow("LIVEKIT_WS_URL_DOCTOR", "ws://localhost:7880");
    const wsUrlPatient = process.env.LIVEKIT_WS_URL_PATIENT || process.env.LIVEKIT_WS_URL || devFallbackOrThrow("LIVEKIT_WS_URL_PATIENT", "ws://localhost:7880");
    const wsUrl = isDoctor ? wsUrlDoctor : wsUrlPatient;

    const participantName = isDoctor
      ? (await doctorsContainer.item(userId, userId).read()).resource?.fullName
      : (await patientsContainer.item(userId, userId).read()).resource?.fullName;

    const at = new AccessToken(livekitApiKey, livekitApiSecret, {
      identity: userId,
      name:     participantName,
      ttl:      2 * 60 * 60, // 2 hours
    });

    at.addGrant({
      roomJoin:       true,
      room:           apt.livekitRoom,
      canPublish:     true,
      canSubscribe:   true,
      canPublishData: true,
    });

    res.json({ token: await at.toJwt(), wsUrl, room: apt.livekitRoom });
  } catch (err) {
    console.error("LiveKit token error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/appointments/:id/send-followup ────────────────────────────────
// Doctor (primary only) sends a follow-up consultation proposal to the patient
// in the current call via the LiveKit data channel. A pendingFollowUp field is
// also written to the appointment so the patient can respond via REST if the
// LiveKit message is missed.
router.post("/:id/send-followup", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { id }   = req.params;
  const { followUpDate, followUpTime, reason } = req.body;
  // followUpDate: "YYYY-MM-DD", followUpTime: "HH:MM", reason: string

  if (!followUpDate || !followUpTime) {
    res.status(400).json({ error: "followUpDate and followUpTime are required." });
    return;
  }

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (apt.doctorId !== doctorId) { res.status(403).json({ error: "Not authorized." }); return; }

    let doctorName = "Doctor";
    try {
      const { resource: doc } = await doctorsContainer.item(doctorId, doctorId).read();
      doctorName = doc?.fullName ?? doctorName;
    } catch { /* use default */ }

    const timezone = await resolveTimezoneForDoctorId(doctorId);
    const followUpScheduledAt = zonedTimeToUtc(followUpDate, followUpTime, timezone).toISOString();

    // Store the pending follow-up on the appointment
    const updated = {
      ...apt,
      pendingFollowUp: {
        followUpDate,
        followUpTime,
        followUpScheduledAt,
        reason: reason ?? "Follow-up consultation",
        status: "pending",
        sentAt: new Date().toISOString(),
      },
      updatedAt: new Date().toISOString(),
    };
    await appointmentsContainer.items.upsert(updated);

    // Send real-time notification to the patient via LiveKit data channel
    await sendLivekitData(apt.livekitRoom, {
      type: "followup_request",
      followUpDate,
      followUpTime,
      followUpScheduledAt,
      reason: reason ?? "Follow-up consultation",
      doctorName,
    });

    res.json({ status: "OK" });
  } catch (err) {
    console.error("send-followup error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/appointments/:id/followup-respond ─────────────────────────────
// Patient accepts or declines a follow-up consultation proposal.
// If accepted: creates a new scheduled appointment, notifies the patient,
// and sends a LiveKit data message back to the doctor.
router.post("/:id/followup-respond", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const patientId = req.session!.getUserId();
  const { id }    = req.params;
  const { decision } = req.body; // "accepted" | "declined"

  if (decision !== "accepted" && decision !== "declined") {
    res.status(400).json({ error: "decision must be 'accepted' or 'declined'." });
    return;
  }

  try {
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) { res.status(404).json({ error: "Appointment not found." }); return; }
    if (apt.patientId !== patientId) { res.status(403).json({ error: "Not authorized." }); return; }
    if (!apt.pendingFollowUp) { res.status(400).json({ error: "No pending follow-up on this appointment." }); return; }

    const now = new Date().toISOString();
    let newAppointmentId: string | undefined = undefined;

    if (decision === "accepted") {
      // Fetch doctor name first so we can use it in the readable appointment ID
      let doctorName = "Doctor";
      try {
        const { resource: doc } = await doctorsContainer.item(apt.doctorId, apt.doctorId).read();
        doctorName = doc?.fullName ?? doctorName;
      } catch { /* use default */ }

      // Same atomic double-booking guard as a fresh booking (POST /) — the
      // proposed slot could have been taken by something else in the time
      // between the doctor proposing it and the patient accepting.
      const followUpScheduledAt = apt.pendingFollowUp.followUpScheduledAt ?? apt.pendingFollowUp.followUpDate ?? now;
      const followUpLockId = slotLockId(apt.doctorId, followUpScheduledAt);
      try {
        await appointmentSlotsContainer.items.create({
          id: followUpLockId,
          doctorId: apt.doctorId,
          scheduledAt: followUpScheduledAt,
          createdAt: now,
        });
      } catch (err: any) {
        if (err?.code === 409) {
          res.status(409).json({ error: "That follow-up time is no longer available. Please ask your doctor to propose a new time." });
          return;
        }
        throw err;
      }

      // Create the follow-up appointment with a readable, searchable ID
      newAppointmentId = generateAppointmentId(doctorName, apt.pendingFollowUp.followUpScheduledAt ?? apt.pendingFollowUp.followUpDate ?? now);
      const followUpApt = {
        id: newAppointmentId,
        patientId,
        doctorId: apt.doctorId,
        scheduledAt: apt.pendingFollowUp.followUpScheduledAt,
        durationMins: apt.durationMins ?? 30,
        reason: apt.pendingFollowUp.reason ?? "Follow-up consultation",
        shareMedicalHistory: apt.shareMedicalHistory ?? false,
        status: "scheduled",
        paymentStatus: "paid",
        paymentAmount: apt.paymentAmount ?? 250,
        livekitRoom: newAppointmentId,
        isFollowUp: true,
        sourceAppointmentId: id,
        familyMemberId: apt.familyMemberId ?? null,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await appointmentsContainer.items.create(followUpApt);
      } catch (err) {
        await appointmentSlotsContainer.item(followUpLockId, apt.doctorId).delete().catch(() => {});
        throw err;
      }

      const followUpDate = apt.pendingFollowUp.followUpDate;
      const followUpTime = apt.pendingFollowUp.followUpTime;
      const { dateText, timeText } = formatClinicDateTimeText(followUpApt.scheduledAt, await resolveTimezoneForDoctorId(apt.doctorId));

      // Notify the patient
      const notifId = "notif_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex");
      const notification = {
        id: notifId,
        patientId,
        profileId: apt.familyMemberId ?? patientId,
        title: "Follow-up Appointment Booked",
        body: `Your follow-up with Dr. ${doctorName} has been scheduled for ${dateText} at ${timeText}.`,
        type: "followup_booked",
        referenceId: newAppointmentId,
        isRead: false,
        sentAt: now,
      };
      await notificationsContainer.items.create(notification);
      await sendPushToUser(notification.patientId, notification.title, notification.body, { type: notification.type, referenceId: notification.referenceId });

      // Notify doctor via LiveKit that the patient accepted
      await sendLivekitData(apt.livekitRoom, {
        type: "followup_accepted",
        newAppointmentId,
        followUpDate,
        followUpTime,
      });

      logActivity({
        source: "patient",
        action: "Follow-up Appointment Booked",
        details: `Patient accepted follow-up — new appointment ${newAppointmentId} created from ${id}`,
        performedBy: "Patient",
        performedById: patientId,
        entityType: "appointment",
        entityId: newAppointmentId ?? "",
      });
    } else {
      // Notify doctor via LiveKit that the patient declined
      await sendLivekitData(apt.livekitRoom, {
        type: "followup_declined",
      });
    }

    // Update the source appointment's pendingFollowUp status
    const updatedApt = {
      ...apt,
      pendingFollowUp: {
        ...apt.pendingFollowUp,
        status: decision,
        decidedAt: now,
        ...(newAppointmentId ? { newAppointmentId } : {}),
      },
      updatedAt: now,
    };
    await appointmentsContainer.items.upsert(updatedApt);

    res.json({ ok: true, newAppointmentId });
  } catch (err) {
    console.error("followup-respond error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

export default router;

