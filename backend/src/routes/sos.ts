import { Router, Response } from "express";
import { requireRole } from "../middleware/requireRole";
import { requireFeature } from "../middleware/requireFeature";
import { SessionRequest } from "supertokens-node/framework/express";
import { randomBytes } from "crypto";
import {
  sosCodesContainer,
  sosChecksContainer,
  emergencyContactLinksContainer,
  patientsContainer,
  doctorsContainer,
  notificationsContainer,
  queryDocuments,
} from "../config/cosmos";
import { createSosCode, buildSosRecordsPayload, notifySosRecordAccessed } from "../utils/sosCode";
import { sendPushToUser } from "../utils/pushNotifications";

const router = Router();

// How long the principal has to cancel a contact-triggered check before it
// auto-escalates into a real SOS code — see POST /internal/sos-checks/sweep.
const REMOTE_CHECK_WINDOW_SECONDS = 15;

function newNotificationId(): string {
  return "notif_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex");
}

// Derives a priority from the real lifecycle of the SOS code, since no
// explicit priority is collected anywhere in the SOS flow:
//   - expired, never verified by a doctor → High  (emergency went unanswered)
//   - still active / not yet expired      → Medium (unresolved, in progress)
//   - verified by a doctor before expiry  → Low    (already responded to)
function deriveSosStatusAndPriority(sosCode: { usedAt: string | null; expiresAt: string }) {
  if (sosCode.usedAt) {
    return { status: "Used" as const, priority: "Low" as const };
  }
  if (new Date(sosCode.expiresAt).getTime() <= Date.now()) {
    return { status: "Expired" as const, priority: "High" as const };
  }
  return { status: "Active" as const, priority: "Medium" as const };
}

// ─── POST /api/sos/generate ───────────────────────────────────────────────────
// Patient taps the SOS button. Generates a fresh 6-digit code valid for 15
// minutes, single-use. Any previously unused code for this patient is left in
// place (harmless — only the most recently generated one is looked up first,
// and verify only ever matches a real, unexpired, unused code).
router.post("/generate", requireRole("patient"), requireFeature("sos"), async (req: SessionRequest, res: Response) => {
  const patientId = req.session!.getUserId();
  const { reason } = req.body as { reason?: string };

  try {
    const { code, expiresAt } = await createSosCode(patientId, typeof reason === "string" ? reason : null);
    res.status(201).json({ code, expiresAt });
  } catch (err) {
    console.error("Generate SOS code error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/sos/verify ──────────────────────────────────────────────────────
// Doctor enters the patient's SOS code. Validates it's a real, unexpired,
// unused code, marks it used (single-use), and returns the patient's full
// medical history — same profile/visitHistory shape as the admin EHR view,
// since an SOS-responding doctor has no prior relationship with this patient
// and can't go through the appointment-scoped EHR route.
router.post("/verify", requireRole("doctor"), async (req: SessionRequest, res: Response) => {
  const doctorId = req.session!.getUserId();
  const { code } = req.body;

  if (!code || typeof code !== "string") {
    res.status(400).json({ error: "code is required." });
    return;
  }

  try {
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

    // Mark used (single-use)
    await sosCodesContainer.items.upsert({
      ...validMatch,
      usedAt: new Date().toISOString(),
      usedByDoctorId: doctorId,
    });

    const payload = await buildSosRecordsPayload(validMatch.patientId);
    if (!payload) {
      res.status(404).json({ error: "Patient not found." });
      return;
    }

    const { resource: doctor } = await doctorsContainer.item(doctorId, doctorId).read().catch(() => ({ resource: undefined as any }));
    const doctorLabel = doctor?.fullName ? `Dr. ${doctor.fullName}` : "A doctor";
    await notifySosRecordAccessed(validMatch.patientId, doctorLabel, doctor?.clinicName ?? null, "doctor");

    res.json({ patientId: validMatch.patientId, reason: validMatch.reason ?? null, ...payload });
  } catch (err) {
    console.error("Verify SOS code error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/sos/remote-trigger ────────────────────────────────────────────
// An accepted emergency contact starts a check on the principal they're
// linked to — the second, remote way into the same code system /generate
// already feeds. Does not generate a real SOS code yet: gives the principal
// a window to confirm they're fine first (see POST /internal/sos-checks/
// sweep for what happens if they don't respond in time).
router.post("/remote-trigger", requireRole("patient"), requireFeature("sos"), async (req: SessionRequest, res: Response) => {
  const contactId = req.session!.getUserId();
  const { principalPatientId } = req.body as { principalPatientId?: string };

  if (!principalPatientId || typeof principalPatientId !== "string") {
    res.status(400).json({ error: "principalPatientId is required." });
    return;
  }

  try {
    const linkId = `ecl_${principalPatientId}`;
    const { resource: link } = await emergencyContactLinksContainer
      .item(linkId, principalPatientId)
      .read()
      .catch(() => ({ resource: undefined as any }));

    if (!link || link.status !== "accepted" || link.contactPatientId !== contactId) {
      res.status(403).json({ error: "You are not this patient's accepted emergency contact." });
      return;
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + REMOTE_CHECK_WINDOW_SECONDS * 1000);
    const check = {
      id: "soschk_" + Date.now().toString(36) + "_" + randomBytes(6).toString("hex"),
      patientId: principalPatientId,
      triggeredByContactId: contactId,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      status: "pending" as const,
      sosCodeId: null as string | null,
      resolvedAt: null as string | null,
    };
    await sosChecksContainer.items.create(check);

    const { resource: contact } = await patientsContainer.item(contactId, contactId).read().catch(() => ({ resource: undefined as any }));
    const contactName = contact?.fullName ?? "Your emergency contact";

    const notification = {
      id: newNotificationId(),
      patientId: principalPatientId,
      profileId: principalPatientId,
      title: "Are you OK?",
      body: `${contactName} started an emergency check on you. Open the app to confirm you're fine.`,
      type: "sos_remote_check",
      referenceId: check.id,
      isRead: false,
      sentAt: now.toISOString(),
    };
    await notificationsContainer.items.create(notification);
    await sendPushToUser(principalPatientId, notification.title, notification.body, { type: notification.type, checkId: check.id });

    res.status(201).json({ checkId: check.id, expiresAt: check.expiresAt });
  } catch (err) {
    console.error("Remote SOS trigger error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/sos/remote-trigger/active ──────────────────────────────────────
// The principal's own currently-pending check, if any — lets the warning
// screen recover its state (and real expiresAt) after an app restart, rather
// than trusting only its own in-memory countdown, e.g. when reached cold via
// a tapped push notification.
router.get("/remote-trigger/active", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const patientId = req.session!.getUserId();
  try {
    const { resources } = await sosChecksContainer.items.query(
      {
        query: "SELECT TOP 1 * FROM c WHERE c.patientId = @pid ORDER BY c.createdAt DESC",
        parameters: [{ name: "@pid", value: patientId }],
      },
      { partitionKey: patientId }
    ).fetchAll();

    const check = resources[0];
    if (check && check.status === "pending" && new Date(check.expiresAt).getTime() > Date.now()) {
      res.json({ check: { id: check.id, createdAt: check.createdAt, expiresAt: check.expiresAt } });
      return;
    }

    // No pending check — the window may well have already closed by the time
    // the push was tapped (it's only 15s). Say what actually happened to the
    // most recent one rather than a blank "no longer active", since a code
    // may already be sitting with the contact.
    const recentlyResolved =
      check && check.status !== "pending" && check.resolvedAt &&
      Date.now() - new Date(check.resolvedAt).getTime() < 5 * 60 * 1000;
    res.json({ check: null, lastOutcome: recentlyResolved ? (check.status as "cancelled" | "escalated") : null });
  } catch (err) {
    console.error("Get active SOS check error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/sos/remote-trigger/triggered ───────────────────────────────────
// The checks THIS contact has triggered on others — lets the in-app
// emergency-contact screen show live status (and a way into the code once
// escalated) without requiring the contact to have tapped the original push
// notification. Cross-partition: sosChecksContainer is partitioned by the
// principal's /patientId, not the triggering contact's.
router.get("/remote-trigger/triggered", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const contactId = req.session!.getUserId();
  try {
    const checks = await queryDocuments<any>(sosChecksContainer, {
      query: "SELECT TOP 20 * FROM c WHERE c.triggeredByContactId = @contactId ORDER BY c.createdAt DESC",
      parameters: [{ name: "@contactId", value: contactId }],
    });

    const patientIds = Array.from(new Set(checks.map((c) => c.patientId)));
    const patientNames: Record<string, string> = {};
    await Promise.all(patientIds.map(async (pid) => {
      const { resource } = await patientsContainer.item(pid, pid).read().catch(() => ({ resource: undefined as any }));
      patientNames[pid] = resource?.fullName ?? "Your contact";
    }));

    res.json({
      checks: checks.map((c) => ({
        id: c.id,
        patientId: c.patientId,
        patientName: patientNames[c.patientId],
        status: c.status,
        createdAt: c.createdAt,
        expiresAt: c.expiresAt,
        resolvedAt: c.resolvedAt,
        codeReady: c.status === "escalated" && !!c.sosCodeId,
      })),
    });
  } catch (err) {
    console.error("Get triggered SOS checks error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/sos/remote-trigger/:id/cancel ─────────────────────────────────
// The principal confirms they're fine. Only while the check is still pending
// and not yet expired — an expired-but-not-yet-swept check is treated as
// already escalated from the principal's side, so cancelling is refused
// rather than silently racing the sweep.
router.post("/remote-trigger/:id/cancel", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const patientId = req.session!.getUserId();
  const { id } = req.params;

  try {
    const { resource: check } = await sosChecksContainer.item(id, patientId).read().catch(() => ({ resource: undefined as any }));
    if (!check || check.patientId !== patientId) {
      res.status(404).json({ error: "Check not found." });
      return;
    }
    if (check.status !== "pending" || new Date(check.expiresAt).getTime() <= Date.now()) {
      res.status(409).json({ error: "This check can no longer be cancelled." });
      return;
    }

    const now = new Date().toISOString();
    await sosChecksContainer.items.upsert({ ...check, status: "cancelled", resolvedAt: now });

    const { resource: patient } = await patientsContainer.item(patientId, patientId).read().catch(() => ({ resource: undefined as any }));
    const patientName = patient?.fullName ?? "They";

    const notification = {
      id: newNotificationId(),
      patientId: check.triggeredByContactId,
      profileId: check.triggeredByContactId,
      title: "Emergency check cancelled",
      body: `${patientName} confirmed they're OK.`,
      type: "sos_check_cancelled",
      referenceId: check.id,
      isRead: false,
      sentAt: now,
    };
    await notificationsContainer.items.create(notification);
    await sendPushToUser(check.triggeredByContactId, notification.title, notification.body, { type: notification.type, checkId: check.id });

    res.json({ status: "OK" });
  } catch (err) {
    console.error("Cancel SOS check error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/sos/remote-trigger/:id/code ────────────────────────────────────
// The emergency contact fetches the real SOS code once their check has
// escalated. The code itself is never put directly in a push notification
// body (which could surface on a lock screen) — the contact has to open the
// app and be authenticated as the linked contact to see it.
router.get("/remote-trigger/:id/code", requireRole("patient"), async (req: SessionRequest, res: Response) => {
  const contactId = req.session!.getUserId();
  const { id } = req.params;

  try {
    const matches = await queryDocuments<any>(sosChecksContainer, {
      query: "SELECT * FROM c WHERE c.id = @id",
      parameters: [{ name: "@id", value: id }],
    });
    const check = matches[0];
    if (!check || check.triggeredByContactId !== contactId) {
      res.status(404).json({ error: "Check not found." });
      return;
    }
    if (check.status !== "escalated" || !check.sosCodeId) {
      res.status(409).json({ error: "This check has not escalated to a code yet." });
      return;
    }

    const { resource: sosCode } = await sosCodesContainer
      .item(check.sosCodeId, check.patientId)
      .read()
      .catch(() => ({ resource: undefined as any }));
    if (!sosCode) {
      res.status(404).json({ error: "Code not found." });
      return;
    }

    res.json({ code: sosCode.code, expiresAt: sosCode.expiresAt });
  } catch (err) {
    console.error("Get SOS check code error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── GET /api/sos/admin/all ─────────────────────────────────────────────────
// Admin-scoped view of every SOS code ever generated, joined with the
// requesting patient's profile info, newest first. Used by the admin-portal
// Emergencies tab in place of hardcoded mock data.
router.get("/admin/all", requireRole("admin"), async (_req: SessionRequest, res: Response) => {
  try {
    const sosCodes = await queryDocuments<any>(sosCodesContainer, {
      query: "SELECT * FROM c ORDER BY c.createdAt DESC",
      parameters: [],
    });

    const patientIds = Array.from(new Set(sosCodes.map((s) => s.patientId).filter(Boolean)));
    const patients: Record<string, any> = {};
    await Promise.all(patientIds.map(async (pid) => {
      try {
        const { resource: patient } = await patientsContainer.item(pid, pid).read();
        if (patient) patients[pid] = patient;
      } catch {
        // patient may have been deleted — skip
      }
    }));

    const doctorIds = Array.from(new Set(sosCodes.map((s) => s.usedByDoctorId).filter(Boolean)));
    const doctorNames: Record<string, string> = {};
    await Promise.all(doctorIds.map(async (did) => {
      try {
        const { resource: doc } = await doctorsContainer.item(did, did).read();
        doctorNames[did] = doc?.fullName ?? "Unknown Doctor";
      } catch {
        doctorNames[did] = "Unknown Doctor";
      }
    }));

    const emergencies = sosCodes
      .filter((s) => patients[s.patientId])
      .map((s) => {
        const patient = patients[s.patientId];
        const { status, priority } = deriveSosStatusAndPriority(s);
        return {
          id: s.id,
          patientId: s.patientId,
          name: patient.fullName ?? "",
          email: patient.email ?? "",
          phone: patient.phone ?? "",
          address: patient.location ?? "",
          gender: patient.gender ?? "",
          bio: patient.bio ?? "",
          reason: s.reason ?? null,
          createdAt: s.createdAt,
          expiresAt: s.expiresAt,
          usedAt: s.usedAt,
          usedByDoctorId: s.usedByDoctorId,
          usedByDoctorName: s.usedByDoctorId
            ? (doctorNames[s.usedByDoctorId] ?? "Unknown Doctor")
            : s.usedByExternalAccessId
              ? "External doctor (license-verified)"
              : null,
          status,
          priority,
        };
      });

    res.json({ emergencies });
  } catch (err) {
    console.error("Admin SOS list error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

export default router;
