import { randomInt, randomBytes } from "crypto";
import {
  sosCodesContainer,
  patientsContainer,
  appointmentsContainer,
  doctorsContainer,
  notificationsContainer,
  queryDocuments,
} from "../config/cosmos";
import { sendPushToUser } from "./pushNotifications";

export const SOS_CODE_VALIDITY_MINUTES = 15;

// Uses Node's built-in crypto module (CSPRNG) — NOT Math.random() which is
// predictable and not suitable for security-sensitive codes.
function generateSixDigitCode(): string {
  // crypto.randomInt(min, max) generates a cryptographically secure integer
  // in the range [min, max). This gives a uniform distribution over 100000–999999.
  return String(randomInt(100000, 1000000));
}

export interface CreatedSosCode {
  id: string;
  code: string;
  expiresAt: string;
}

// The single place a real, doctor-verifiable SOS code gets created — shared
// by the patient's own self-trigger (POST /api/sos/generate) and the
// emergency-contact remote-trigger's auto-escalation sweep (POST /api/
// internal/sos-checks/sweep), so both paths produce an identical, equally
// verifiable code rather than two subtly different implementations.
export async function createSosCode(patientId: string, reason: string | null): Promise<CreatedSosCode> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SOS_CODE_VALIDITY_MINUTES * 60 * 1000);

  const sosCode = {
    id: "sos_" + Date.now().toString(36) + "_" + randomBytes(6).toString("hex"),
    patientId,
    code: generateSixDigitCode(),
    reason: typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 200) : null,
    createdAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    usedAt: null as string | null,
    usedByDoctorId: null as string | null,
  };

  await sosCodesContainer.items.create(sosCode);

  return { id: sosCode.id, code: sosCode.code, expiresAt: sosCode.expiresAt };
}

// The patient-records payload shown to whoever just verified a real SOS code
// — same shape regardless of which route got them there (an authenticated
// Wellness doctor via POST /api/sos/verify, or a license-verified external
// doctor via POST /api/emergency-access/:id/verify-sos-code), since both
// present the identical EhrPanel UI on the frontend.
export async function buildSosRecordsPayload(patientId: string) {
  const { resource: patient } = await patientsContainer.item(patientId, patientId).read();
  if (!patient) {
    return null;
  }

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
  };

  const allAppointments = await queryDocuments<any>(appointmentsContainer, {
    query: "SELECT * FROM c WHERE c.patientId = @patientId ORDER BY c.scheduledAt DESC",
    parameters: [{ name: "@patientId", value: patientId }],
  });

  const doctorIds = Array.from(new Set(allAppointments.map((a) => a.doctorId).filter(Boolean)));
  const doctorNames: Record<string, string> = {};
  await Promise.all(doctorIds.map(async (did) => {
    try {
      const { resource: doc } = await doctorsContainer.item(did, did).read();
      doctorNames[did] = doc?.fullName ?? "Unknown Doctor";
    } catch {
      doctorNames[did] = "Unknown Doctor";
    }
  }));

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

  return { profile, visitHistory };
}

// Lets the patient know the moment their emergency records are opened, and by
// whom — called right after a real SOS code is successfully verified, from
// both POST /api/sos/verify (an authenticated Wellness doctor) and POST
// /api/emergency-access/:id/verify-sos-code (a license-verified external
// doctor with no Wellness account). Best-effort: a notification failure here
// must never block the doctor from actually getting the records.
export async function notifySosRecordAccessed(
  patientId: string,
  accessedByLabel: string,
  accessedByOrg: string | null,
  accessType: "doctor" | "external"
): Promise<void> {
  const now = new Date().toISOString();
  const notification = {
    id: "notif_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex"),
    patientId,
    profileId: patientId,
    title: "Your SOS records were accessed",
    body: `${accessedByLabel} just opened your emergency medical records.`,
    type: "sos_record_accessed",
    referenceId: patientId,
    accessedByName: accessedByLabel,
    accessedByOrg,
    accessType,
    isRead: false,
    sentAt: now,
  };

  try {
    await notificationsContainer.items.create(notification);
  } catch (err) {
    console.error("Failed to create sos_record_accessed notification:", err);
  }
  await sendPushToUser(patientId, notification.title, notification.body, { type: notification.type });
}
