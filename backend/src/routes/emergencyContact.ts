import { Router, Response } from "express";
import { SessionRequest } from "supertokens-node/framework/express";
import { requireRole } from "../middleware/requireRole";
import { requireFeature } from "../middleware/requireFeature";
import { randomBytes } from "crypto";
import { emergencyContactLinksContainer, patientsContainer, notificationsContainer, queryDocuments } from "../config/cosmos";
import { sendPushToUser } from "../utils/pushNotifications";

const router = Router();
router.use(requireRole("patient"));
router.use(requireFeature("sos"));

function newNotificationId(): string {
  return "notif_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex");
}

// A principal has at most one emergency contact link at a time — the id is
// deterministic so setting a new one is a plain upsert/overwrite of the same
// doc rather than needing a separate "remove the old one first" step.
function linkIdFor(requesterId: string): string {
  return `ecl_${requesterId}`;
}

// ─── GET /api/emergency-contact ──────────────────────────────────────────────
// The caller's own outgoing link (what they've set as their emergency
// contact, with its status) plus every incoming link where someone else has
// named the caller as their contact.
router.get("/", async (req: SessionRequest, res: Response) => {
  const userId = req.session!.getUserId();

  try {
    const { resource: outgoing } = await emergencyContactLinksContainer
      .item(linkIdFor(userId), userId)
      .read()
      .catch(() => ({ resource: undefined as any }));

    const incoming = await queryDocuments<any>(emergencyContactLinksContainer, {
      query: "SELECT * FROM c WHERE c.contactPatientId = @me",
      parameters: [{ name: "@me", value: userId }],
    });

    // Resolve display names for the caller's own contact (if any) and every
    // requester who's named the caller as theirs — the UI shows names, not
    // raw account ids.
    const idsToName = new Set<string>();
    if (outgoing?.contactPatientId) idsToName.add(outgoing.contactPatientId);
    incoming.forEach((l) => idsToName.add(l.requesterId));
    const names: Record<string, string> = {};
    await Promise.all(
      Array.from(idsToName).map(async (id) => {
        const { resource } = await patientsContainer.item(id, id).read().catch(() => ({ resource: undefined as any }));
        names[id] = resource?.fullName ?? "Unknown";
      })
    );

    res.json({
      outgoing: outgoing
        ? {
            id: outgoing.id,
            contactEmail: outgoing.contactEmail,
            contactName: outgoing.contactPatientId ? names[outgoing.contactPatientId] ?? null : null,
            status: outgoing.status,
            requestedAt: outgoing.requestedAt,
            respondedAt: outgoing.respondedAt,
          }
        : null,
      incoming: incoming.map((l) => ({
        id: l.id,
        requesterId: l.requesterId,
        requesterName: names[l.requesterId] ?? "Unknown",
        status: l.status,
        requestedAt: l.requestedAt,
        respondedAt: l.respondedAt,
      })),
    });
  } catch (err) {
    console.error("Get emergency contact error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/emergency-contact ─────────────────────────────────────────────
// Body: { email } — names a real Wellness account as this patient's single
// emergency contact. Overwrites any existing link by design (one at a time —
// setting a new email always replaces whatever was there, accepted, pending,
// or declined). The invited account must accept before it can trigger
// anything — see POST /:id/respond and POST /api/sos/remote-trigger.
router.post("/", async (req: SessionRequest, res: Response) => {
  const requesterId = req.session!.getUserId();
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";

  if (!email || !email.includes("@")) {
    res.status(400).json({ error: "INVALID_EMAIL" });
    return;
  }

  try {
    const { resources: matches } = await patientsContainer.items
      .query({
        query: "SELECT c.id, c.fullName FROM c WHERE c.email = @email",
        parameters: [{ name: "@email", value: email }],
      })
      .fetchAll();

    const matched = matches[0];
    if (!matched) {
      res.status(404).json({ error: "NOT_FOUND" });
      return;
    }
    if (matched.id === requesterId) {
      res.status(400).json({ error: "CANNOT_ADD_SELF" });
      return;
    }

    const now = new Date().toISOString();
    const link = {
      id: linkIdFor(requesterId),
      requesterId,
      contactEmail: email,
      contactPatientId: matched.id as string,
      status: "pending" as const,
      requestedAt: now,
      respondedAt: null as string | null,
    };
    await emergencyContactLinksContainer.items.upsert(link);

    const { resource: requester } = await patientsContainer.item(requesterId, requesterId).read().catch(() => ({ resource: undefined as any }));
    const requesterName = requester?.fullName ?? "Someone";

    const notification = {
      id: newNotificationId(),
      patientId: matched.id,
      profileId: matched.id,
      title: "Emergency contact request",
      body: `${requesterName} wants to add you as their emergency contact.`,
      type: "emergency_contact_request",
      referenceId: link.id,
      isRead: false,
      sentAt: now,
    };
    await notificationsContainer.items.create(notification);
    await sendPushToUser(matched.id, notification.title, notification.body, { type: notification.type, linkId: link.id });

    res.status(201).json({ id: link.id, contactEmail: link.contactEmail, status: link.status });
  } catch (err) {
    console.error("Set emergency contact error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── POST /api/emergency-contact/:id/respond ─────────────────────────────────
// Body: { accept: boolean } — only the named contact can respond, and only
// once (a decided request can't be flipped — the requester sends a fresh
// request, which overwrites this same doc, if they want to try again).
router.post("/:id/respond", async (req: SessionRequest, res: Response) => {
  const contactId = req.session!.getUserId();
  const { id } = req.params;
  const { accept } = req.body as { accept?: boolean };

  if (typeof accept !== "boolean") {
    res.status(400).json({ error: "accept must be a boolean." });
    return;
  }

  try {
    const matches = await queryDocuments<any>(emergencyContactLinksContainer, {
      query: "SELECT * FROM c WHERE c.id = @id",
      parameters: [{ name: "@id", value: id }],
    });
    const link = matches[0];
    if (!link || link.contactPatientId !== contactId) {
      res.status(404).json({ error: "Request not found." });
      return;
    }
    if (link.status !== "pending") {
      res.status(409).json({ error: "This request has already been responded to." });
      return;
    }

    const now = new Date().toISOString();
    const status = accept ? "accepted" : "declined";
    await emergencyContactLinksContainer.items.upsert({ ...link, status, respondedAt: now });

    const { resource: contact } = await patientsContainer.item(contactId, contactId).read().catch(() => ({ resource: undefined as any }));
    const contactName = contact?.fullName ?? "Your contact";

    const notification = {
      id: newNotificationId(),
      patientId: link.requesterId,
      profileId: link.requesterId,
      title: accept ? "Emergency contact accepted" : "Emergency contact declined",
      body: accept
        ? `${contactName} accepted your request and is now set as your emergency contact.`
        : `${contactName} declined your emergency contact request.`,
      type: accept ? "emergency_contact_accepted" : "emergency_contact_declined",
      referenceId: link.id,
      isRead: false,
      sentAt: now,
    };
    await notificationsContainer.items.create(notification);
    await sendPushToUser(link.requesterId, notification.title, notification.body, { type: notification.type, linkId: link.id });

    res.json({ status });
  } catch (err) {
    console.error("Respond to emergency contact request error:", err);
    res.status(500).json({ error: "Internal server error." });
  }
});

export default router;
