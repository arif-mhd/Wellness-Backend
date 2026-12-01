import { Router, Request, Response } from "express";
import { randomBytes } from "crypto";
import {
  appointmentsContainer,
  patientsContainer,
  doctorsContainer,
  notificationsContainer,
  callTranscriptsContainer,
  sosChecksContainer,
} from "../config/cosmos";
import { resolveProfileDisplay } from "../utils/profile";
import { sendPushToUser } from "../utils/pushNotifications";
import { autoExpireStaleAppointments } from "../utils/appointmentSweep";
import { deepgramCodeForLanguage } from "../utils/languages";
import { blobExists } from "../config/blob";
import { updateAppointmentWithRetry } from "../utils/appointmentWrite";
import { createSosCode } from "../utils/sosCode";

const router = Router();

// Minutes-before-appointment windows, each paired with the boolean flag that
// ensures a stage fires at most once per appointment. Windows are a couple
// of minutes wide (rather than an exact instant) so a missed Cloud Scheduler
// tick doesn't skip a reminder outright — the flag still guarantees the
// patient never gets the same stage twice.
const STAGES: { field: "reminder30Sent" | "reminder10Sent"; minMins: number; maxMins: number; label: string }[] = [
  { field: "reminder30Sent", minMins: 29, maxMins: 31, label: "30 minutes" },
  { field: "reminder10Sent", minMins: 9, maxMins: 11, label: "10 minutes" },
];

// POST /api/internal/appointment-reminders/sweep
// Triggered by Google Cloud Scheduler roughly once a minute — not a logged-in
// user, so it's guarded by a shared secret header instead of verifySession().
router.post("/appointment-reminders/sweep", async (req: Request, res: Response) => {
  const secret = process.env.INTERNAL_CRON_SECRET;
  if (!secret) {
    res.status(500).json({ error: "INTERNAL_CRON_SECRET not configured" });
    return;
  }
  if (req.headers["x-internal-secret"] !== secret) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  try {
    const { resources: appointments } = await appointmentsContainer.items
      .query({ query: "SELECT * FROM c WHERE c.status = 'scheduled'" })
      .fetchAll();

    let sent = 0;
    for (const apt of appointments as any[]) {
      // scheduledAt is now a true UTC instant (see src/utils/timezone.ts) —
      // plain Date math, no local/clinic conversion needed for a duration.
      const minutesUntil = (new Date(apt.scheduledAt).getTime() - Date.now()) / 60000;

      for (const stage of STAGES) {
        if (apt[stage.field]) continue;
        if (minutesUntil < stage.minMins || minutesUntil > stage.maxMins) continue;

        let doctorName = "your doctor";
        try {
          const { resource: doc } = await doctorsContainer.item(apt.doctorId, apt.doctorId).read();
          if (doc?.fullName) doctorName = `Dr. ${doc.fullName}`;
        } catch { /* keep default */ }

        // Appointments booked for a family member get the member's name in
        // the message so the account holder isn't told "you" have an
        // appointment that's actually for someone else on their account.
        let subjectText = "You have";
        if (apt.familyMemberId) {
          try {
            const { resource: patient } = await patientsContainer.item(apt.patientId, apt.patientId).read();
            const member = patient?.familyMembers?.find((m: any) => m.id === apt.familyMemberId);
            if (member?.fullName) subjectText = `${member.fullName} has`;
          } catch { /* keep default */ }
        }

        const title = "Upcoming Appointment";
        const body = `${subjectText} an appointment with ${doctorName} in ${stage.label}.`;
        const now = new Date().toISOString();

        const notification = {
          id: "notif_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex"),
          patientId: apt.patientId,
          profileId: apt.familyMemberId ?? apt.patientId,
          title,
          body,
          type: "appointment_reminder",
          referenceId: apt.id,
          isRead: false,
          sentAt: now,
        };
        await notificationsContainer.items.create(notification);
        await sendPushToUser(apt.patientId, title, body, { type: notification.type, referenceId: apt.id });

        apt[stage.field] = true;
        apt.updatedAt = now;
        await appointmentsContainer.items.upsert(apt);
        sent++;
      }
    }

    res.json({ status: "OK", checked: appointments.length, sent });
  } catch (err) {
    console.error("[appointment-reminders] sweep failed:", err);
    res.status(500).json({ error: "Sweep failed" });
  }
});

// POST /api/internal/appointments/expire-stale
// Proactively runs the same auto-expire logic that GET /api/appointments
// (and its clinic/doctor equivalents) already run lazily on every read — this
// just does it ahead of time on a schedule (e.g. hourly via Cloud Scheduler)
// so those read paths almost never find anything left to expire, instead of
// writing to Cosmos as a side effect of a GET request. Purely additive: the
// lazy per-request check stays in place as a safety net for anything this
// sweep missed between runs.
router.post("/appointments/expire-stale", async (req: Request, res: Response) => {
  const secret = process.env.INTERNAL_CRON_SECRET;
  if (!secret) {
    res.status(500).json({ error: "INTERNAL_CRON_SECRET not configured" });
    return;
  }
  if (req.headers["x-internal-secret"] !== secret) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  try {
    const { resources: candidates } = await appointmentsContainer.items
      .query({
        query: "SELECT * FROM c WHERE c.status = 'scheduled' OR c.status = 'in_progress'",
      })
      .fetchAll();

    const checked = candidates.length;
    await autoExpireStaleAppointments(candidates as any[]);
    const expired = candidates.filter((apt: any) => apt.status === "cancelled").length;

    res.json({ status: "OK", checked, expired });
  } catch (err) {
    console.error("[appointments/expire-stale] sweep failed:", err);
    res.status(500).json({ error: "Sweep failed" });
  }
});

// GET /api/internal/appointments/:id/language
// Called by the live-transcript agent worker right after it joins a call's
// room (the room name is the appointment id — see livekitRoom in
// appointments.ts) to find out which language, if any, the patient asked
// this doctor to consult in, so the STT session can be configured for it
// instead of guessing/auto-detecting.
router.get("/appointments/:id/language", async (req: Request, res: Response) => {
  const secret = process.env.INTERNAL_CRON_SECRET;
  if (!secret) {
    res.status(500).json({ error: "INTERNAL_CRON_SECRET not configured" });
    return;
  }
  if (req.headers["x-internal-secret"] !== secret) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  try {
    const { resource: apt } = await appointmentsContainer.item(req.params.id, req.params.id).read();
    if (!apt) {
      res.status(404).json({ error: "Appointment not found" });
      return;
    }

    // consultationLanguage is what the DOCTOR was booked to speak — only
    // ever applies to the doctor's own audio track. The patient (or family
    // member the appointment is actually for) speaks their own language
    // regardless of what the doctor was asked to speak, so each side of the
    // call needs its own STT language rather than one shared value.
    let patientLanguage: string | null = null;
    const { resource: account } = await patientsContainer.item(apt.patientId, apt.patientId).read();
    if (apt.familyMemberId) {
      const member = (account?.familyMembers as any[] | undefined)?.find((m) => m.id === apt.familyMemberId);
      patientLanguage = member?.language ?? null;
    } else {
      patientLanguage = account?.language ?? null;
    }

    res.json({
      doctorId: apt.doctorId,
      patientId: apt.patientId,
      consultationLanguage: apt.consultationLanguage ?? null,
      doctorDeepgramLanguageCode: deepgramCodeForLanguage(apt.consultationLanguage),
      patientLanguage,
      patientDeepgramLanguageCode: deepgramCodeForLanguage(patientLanguage),
    });
  } catch (err) {
    console.error("[appointments/:id/language] failed:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/internal/appointments/:id/transcript
// Called by the live-transcript agent worker with the transcript it has
// buffered for that consultation — periodically during the call and again when
// it ends. Each call carries the agent's whole buffer so far; lines are merged
// into one saved document per appointment (de-duplicated), so a repeat, a late
// retry, or an agent that restarted mid-call never loses or doubles lines.
//
// Saved in its own document (callTranscripts), NOT on the appointment: several
// writers update the appointment within seconds of a call ending, and a stale
// write from any of them used to erase a transcript stored there.
router.post("/appointments/:id/transcript", async (req: Request, res: Response) => {
  const secret = process.env.INTERNAL_CRON_SECRET;
  if (!secret) {
    res.status(500).json({ error: "INTERNAL_CRON_SECRET not configured" });
    return;
  }
  if (req.headers["x-internal-secret"] !== secret) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  const { transcript } = req.body;
  if (!Array.isArray(transcript)) {
    res.status(400).json({ error: "transcript must be an array" });
    return;
  }

  try {
    const id = req.params.id;
    const { resource: apt } = await appointmentsContainer.item(id, id).read();
    if (!apt) {
      res.status(404).json({ error: "Appointment not found" });
      return;
    }

    // The agent reports speakers as raw account ids. Turn them into names so
    // the saved transcript is readable without any lookup.
    const [{ resource: doctor }, { resource: patient }] = await Promise.all([
      doctorsContainer.item(apt.doctorId, apt.doctorId).read().catch(() => ({ resource: undefined as any })),
      patientsContainer.item(apt.patientId, apt.patientId).read().catch(() => ({ resource: undefined as any })),
    ]);
    const doctorLabel = "Dr. " + (doctor?.fullName ?? "Doctor");
    const patientLabel = resolveProfileDisplay(patient, apt.familyMemberId ?? apt.patientId).fullName;
    const nameFor = (identity: string) =>
      identity === apt.doctorId ? doctorLabel : identity === apt.patientId ? patientLabel : "Other participant";
    const roleFor = (identity: string) =>
      identity === apt.doctorId ? "doctor" : identity === apt.patientId ? "patient" : "other";

    const incoming = (transcript as any[])
      .slice(0, 5000)
      .map((l) => ({
        speakerId: String(l?.speaker ?? "").slice(0, 80),
        text: String(l?.text ?? "").trim().slice(0, 4000),
        startedAt: String(l?.startedAt ?? ""),
        endedAt: String(l?.endedAt ?? ""),
      }))
      .filter((l) => l.text && l.startedAt)
      .map((l) => ({
        speaker: nameFor(l.speakerId),
        role: roleFor(l.speakerId),
        speakerId: l.speakerId,
        text: l.text,
        startedAt: l.startedAt,
        endedAt: l.endedAt,
      }));
    if (incoming.length === 0) {
      res.json({ status: "OK", lines: 0 });
      return;
    }

    // Merge with whatever is already saved, retrying if another save lands
    // between our read and write.
    const lineKey = (l: { speakerId: string; startedAt: string; text: string }) => l.speakerId + "|" + l.startedAt + "|" + l.text;
    for (let attempt = 0; ; attempt++) {
      const { resource: existing } = await callTranscriptsContainer.item(id, id).read().catch(() => ({ resource: undefined as any }));
      const seen = new Set<string>(((existing?.lines ?? []) as any[]).map(lineKey));
      const merged = [...(existing?.lines ?? []), ...incoming.filter((l) => !seen.has(lineKey(l)))]
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      const doc = {
        id,
        appointmentId: id,
        patientId: apt.patientId,
        doctorId: apt.doctorId,
        lines: merged,
        lineCount: merged.length,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        savedAt: new Date().toISOString(),
      };
      try {
        if (existing) {
          await callTranscriptsContainer.item(id, id).replace(doc, { accessCondition: { type: "IfMatch", condition: existing._etag } });
        } else {
          await callTranscriptsContainer.items.create(doc);
        }
        res.json({ status: "OK", lines: merged.length });
        return;
      } catch (err: any) {
        // 412: someone else saved first. 409: someone created it first. Re-read and merge again.
        if ((err.code === 412 || err.code === 409) && attempt < 5) continue;
        throw err;
      }
    }
  } catch (err) {
    console.error("[appointments/:id/transcript] failed:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/internal/appointments/reconcile-recordings
// Recording completion is supposed to reach Cosmos via LiveKit's egress_ended
// webhook (see routes/livekitWebhook.ts) — but webhook delivery is
// best-effort and depends on the LiveKit Cloud project actually having that
// webhook URL configured, which has proven unreliable in practice: LiveKit's
// own dashboard has shown egresses completing successfully and landing in
// Azure Blob while recordingBlobPath stayed null on the appointment forever.
// Rather than trust the webhook (or LiveKit's listEgress history API, which
// has also been seen to not find egresses its own dashboard lists as
// COMPLETE), this checks the one thing we have full control over and trust
// completely: whether the expected file actually exists in our own Azure
// Blob container, at the deterministic path startCallRecording() uploads to
// (see appointments.ts). Safe to run repeatedly — only touches appointments
// still missing recordingBlobPath.
router.post("/appointments/reconcile-recordings", async (req: Request, res: Response) => {
  const secret = process.env.INTERNAL_CRON_SECRET;
  if (!secret) {
    res.status(500).json({ error: "INTERNAL_CRON_SECRET not configured" });
    return;
  }
  if (req.headers["x-internal-secret"] !== secret) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  try {
    // Deliberately NOT filtered on callStartedAt/status — the presence-based
    // completed-vs-cancelled heuristic in PATCH /:id/call-presence has its
    // own known bug where a genuinely-completed call can end up marked
    // "cancelled" with callStartedAt never set, and a recording started
    // (consent-gated, independent of that heuristic) can still have
    // completed for such a call. Checking every livekitRoom appointment's
    // blob path directly sidesteps needing that other bug fixed first.
    const { resources: candidates } = await appointmentsContainer.items
      .query({
        query: `SELECT c.id FROM c
                WHERE IS_DEFINED(c.livekitRoom) AND c.livekitRoom != null
                AND (NOT IS_DEFINED(c.recordingBlobPath) OR c.recordingBlobPath = null)`,
      })
      .fetchAll();

    let backfilled = 0;
    for (const { id } of candidates as { id: string }[]) {
      const blobPath = `recordings/${id}.ogg`;
      try {
        if (!(await blobExists(blobPath))) continue;
        const updated = await updateAppointmentWithRetry(id, (apt) => ({
          ...apt,
          recordingBlobPath: blobPath,
          recordingSavedAt: new Date().toISOString(),
        }));
        if (updated) backfilled++;
      } catch (err) {
        console.error(`[reconcile-recordings] Failed to check/backfill ${id}:`, err);
      }
    }

    res.json({ status: "OK", checked: candidates.length, backfilled });
  } catch (err) {
    console.error("[appointments/reconcile-recordings] sweep failed:", err);
    res.status(500).json({ error: "Sweep failed" });
  }
});

// POST /api/internal/sos-checks/sweep
// Triggered by Cloud Scheduler, same pattern as appointment-reminders/sweep
// above — but this one needs a much shorter interval configured (e.g. every
// 5-10s) since it's what makes the emergency contact's 15-second cancel
// window a real fail-safe rather than something that only fires if the
// principal's app happens to still be open and running its own timer. If the
// scheduler actually runs less often than the window itself, escalation (and
// the code reaching the contact) lags behind what the app's countdown shows —
// worth checking against however it's really configured. Finds every
// remote SOS check whose window has passed with no cancellation, escalates
// it into a real SOS code via the exact same createSosCode() self-trigger
// uses, and tells the contact who triggered it where to find it.
router.post("/sos-checks/sweep", async (req: Request, res: Response) => {
  const secret = process.env.INTERNAL_CRON_SECRET;
  if (!secret) {
    res.status(500).json({ error: "INTERNAL_CRON_SECRET not configured" });
    return;
  }
  if (req.headers["x-internal-secret"] !== secret) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  try {
    const now = new Date().toISOString();
    const { resources: expired } = await sosChecksContainer.items
      .query({
        query: "SELECT * FROM c WHERE c.status = 'pending' AND c.expiresAt < @now",
        parameters: [{ name: "@now", value: now }],
      })
      .fetchAll();

    let escalated = 0;
    for (const check of expired as any[]) {
      try {
        const { id: sosCodeId } = await createSosCode(check.patientId, "Emergency contact check unanswered");

        await sosChecksContainer.items.upsert({
          ...check,
          status: "escalated",
          sosCodeId,
          resolvedAt: new Date().toISOString(),
        });

        const { resource: patient } = await patientsContainer.item(check.patientId, check.patientId).read().catch(() => ({ resource: undefined as any }));
        const patientName = patient?.fullName ?? "Your contact";

        const notification = {
          id: "notif_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex"),
          patientId: check.triggeredByContactId,
          profileId: check.triggeredByContactId,
          title: "Emergency escalated",
          body: `${patientName} didn't respond in time. Open the app for their emergency access code.`,
          type: "sos_code_issued",
          referenceId: check.id,
          isRead: false,
          sentAt: new Date().toISOString(),
        };
        await notificationsContainer.items.create(notification);
        await sendPushToUser(check.triggeredByContactId, notification.title, notification.body, { type: notification.type, checkId: check.id });

        escalated++;
      } catch (err) {
        console.error(`[sos-checks/sweep] Failed to escalate check ${check.id}:`, err);
      }
    }

    res.json({ status: "OK", checked: expired.length, escalated });
  } catch (err) {
    console.error("[sos-checks/sweep] sweep failed:", err);
    res.status(500).json({ error: "Sweep failed" });
  }
});

// GET /api/internal/client-ip
// Diagnostic only — confirms how Express is resolving the caller's IP now
// that app.set("trust proxy", 1) is configured for Cloud Run's single
// reverse proxy (see index.ts). Useful for checking the rate limiter is
// keying requests by the real caller rather than the proxy's own address.
router.get("/client-ip", async (req: Request, res: Response) => {
  const secret = process.env.INTERNAL_CRON_SECRET;
  if (!secret) {
    res.status(500).json({ error: "INTERNAL_CRON_SECRET not configured" });
    return;
  }
  if (req.headers["x-internal-secret"] !== secret) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  res.json({
    ip: req.ip,
    ips: req.ips,
    xForwardedFor: req.headers["x-forwarded-for"] ?? null,
  });
});

export default router;
