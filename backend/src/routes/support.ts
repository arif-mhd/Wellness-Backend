import { Router, Response } from "express";
import multer from "multer";
import { verifySession } from "supertokens-node/recipe/session/framework/express";
import { SessionRequest } from "supertokens-node/framework/express";
import UserRoles from "supertokens-node/recipe/userroles";
import { v4 as uuidv4 } from "uuid";
import { supportContainer, appointmentsContainer, medicineOrdersContainer, patientsContainer, doctorsContainer, pharmaciesContainer, clinicsContainer, labServicesContainer, notificationsContainer } from "../config/cosmos";
import { sendPushToUser } from "../utils/pushNotifications";
import { resolveOrgId } from "../utils/orgScope";
import { uploadBlob, generateSasUrl } from "../config/blob";

const router = Router();

const ALLOWED_ATTACHMENT_TYPES = new Set([
  "image/jpeg", "image/jpg", "image/png", "image/webp",
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 5 }, // 10 MB per file, 5 files max
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_ATTACHMENT_TYPES.has(file.mimetype)) cb(null, true);
    else cb(new Error("Only images, PDF, and Word documents are allowed"));
  },
});

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9.\-_]/g, "_").slice(-100);
}

// ── helpers ──────────────────────────────────────────────────────────────────

// Categories a patient can raise about something other than the app itself.
// Each is tied to an appointment (doctor/clinic) or an order (expired product).
const COMPLAINT_CATEGORIES = new Set(["doctor_complaint", "clinic_complaint", "expired_product"]);

// A conversation pasted in from the assistant. Bounded so a long chat can't
// bloat the ticket; the end of the conversation is what matters most.
const MAX_TRANSCRIPT = 6000;

// Tells a patient their ticket has an answer. Before this, a reply from
// support was only visible if the patient happened to reopen Help and
// Support — so a hand-off from the assistant could sit answered and unseen.
// Best-effort: a failed notification must never fail the reply itself.
async function notifyPatientOfReply(ticket: any): Promise<void> {
  const role = ticket.submitterRole ?? "patient";
  if (role !== "patient") return; // doctors/clinics/pharmacies read replies in their portals
  try {
    const title = "Support replied";
    const body = `We've replied to your request: ${ticket.subject}`;
    await notificationsContainer.items.create({
      id: `notif_${uuidv4()}`,
      patientId: ticket.patientId,
      profileId: ticket.patientId,
      title,
      body,
      type: "support_reply",
      referenceId: ticket.id,
      isRead: false,
      sentAt: new Date().toISOString(),
    });
    await sendPushToUser(ticket.patientId, title, body, { type: "support_reply", referenceId: ticket.id });
  } catch (err) {
    console.error(`[support] notifying patient of reply on ${ticket.id} failed:`, err);
  }
}

async function requireRole(req: SessionRequest, res: Response, role: string): Promise<boolean> {
  const session = req.session!;
  const { roles } = await UserRoles.getRolesForUser("public", session.getUserId());
  if (!roles.includes(role)) {
    res.status(403).json({ error: "Forbidden" });
    return false;
  }
  return true;
}

async function getPatientName(patientId: string): Promise<string> {
  try {
    const { resource } = await patientsContainer.item(patientId, patientId).read();
    console.log(`[support] getPatientName(${patientId}) →`, resource?.fullName, resource?.id);
    return resource?.fullName || "Unknown Patient";
  } catch (err) {
    console.error(`[support] getPatientName(${patientId}) error:`, err);
    return "Unknown Patient";
  }
}

async function getDoctorName(doctorId: string): Promise<string> {
  try {
    const { resource } = await doctorsContainer.item(doctorId, doctorId).read();
    console.log(`[support] getDoctorName(${doctorId}) →`, resource?.fullName, resource?.id);
    return resource?.fullName || "Unknown Doctor";
  } catch (err) {
    console.error(`[support] getDoctorName(${doctorId}) error:`, err);
    return "Unknown Doctor";
  }
}

async function getPharmacyName(pharmacyId: string): Promise<string> {
  try {
    const { resource } = await pharmaciesContainer.item(pharmacyId, pharmacyId).read();
    console.log(`[support] getPharmacyName(${pharmacyId}) →`, resource?.pharmacyName, resource?.id);
    return resource?.pharmacyName || "Unknown Pharmacy";
  } catch (err) {
    console.error(`[support] getPharmacyName(${pharmacyId}) error:`, err);
    return "Unknown Pharmacy";
  }
}

async function getClinicName(clinicId: string): Promise<string> {
  try {
    const { resource } = await clinicsContainer.item(clinicId, clinicId).read();
    return resource?.clinicName || resource?.fullName || "Unknown Clinic";
  } catch (err) {
    console.error(`[support] getClinicName(${clinicId}) error:`, err);
    return "Unknown Clinic";
  }
}

async function getLabName(labId: string): Promise<string> {
  try {
    const { resource } = await labServicesContainer.item(labId, labId).read();
    return resource?.name || "Unknown Lab";
  } catch (err) {
    console.error(`[support] getLabName(${labId}) error:`, err);
    return "Unknown Lab";
  }
}

// ── Patient routes ────────────────────────────────────────────────────────────

// POST /api/support — patient or doctor creates a ticket
router.post("/", verifySession(), async (req: SessionRequest, res: Response) => {
  const session = req.session!;
  const userId = session.getUserId();
  const { subject, description, category, role, source, transcript, appointmentId, orderId, medicineIds } = req.body;

  if (!subject || !description) {
    return res.status(400).json({ error: "subject and description are required" });
  }

  const submitterRole =
    role === "doctor" ? "doctor"
    : role === "pharmacy" ? "pharmacy"
    : role === "lab" ? "lab"
    : role === "clinic" ? "clinic"
    : "patient";

  // Complaints about a doctor, a clinic or an expired product must point at the
  // appointment / order they are about, and that record must belong to this
  // patient. The details are copied onto the ticket server-side so the client
  // can't make up a doctor or pharmacy.
  let complaint: Record<string, unknown> | undefined;
  if (COMPLAINT_CATEGORIES.has(category)) {
    if (submitterRole !== "patient") {
      return res.status(400).json({ error: `${category} can only be raised by a patient` });
    }
    if (category === "expired_product") {
      if (!orderId) return res.status(400).json({ error: "orderId is required for an expired product complaint" });
      try {
        const { resource: order } = await medicineOrdersContainer.item(orderId, userId).read();
        if (!order || order.patientId !== userId) {
          return res.status(404).json({ error: "Order not found" });
        }
        const wanted = Array.isArray(medicineIds) ? new Set(medicineIds as string[]) : null;
        const items = ((order.items ?? []) as any[])
          .filter((i) => !wanted || wanted.has(i.medicine_id))
          .map((i) => ({
            medicineId: i.medicine_id,
            name: i.name,
            pharmacyId: i.pharmacyId ?? null,
            pharmacyName: i.pharmacyName ?? null,
          }));
        if (!items.length) return res.status(400).json({ error: "None of the selected products are in this order" });
        complaint = { type: "expired_product", orderId, items, orderedAt: order.createdAt };
      } catch (err) {
        console.error("[support] expired product lookup failed:", err);
        return res.status(404).json({ error: "Order not found" });
      }
    } else {
      if (!appointmentId) return res.status(400).json({ error: "appointmentId is required for a doctor or clinic complaint" });
      try {
        const { resource: apt } = await appointmentsContainer.item(appointmentId, appointmentId).read();
        if (!apt || apt.patientId !== userId) {
          return res.status(404).json({ error: "Appointment not found" });
        }
        const doctorName = await getDoctorName(apt.doctorId);
        let clinicName: string | null = apt.clinicName ?? null;
        if (apt.clinicId) clinicName = await getClinicName(apt.clinicId);
        complaint = {
          type: category === "doctor_complaint" ? "doctor" : "clinic",
          appointmentId,
          doctorId: apt.doctorId,
          doctorName,
          clinicId: apt.clinicId ?? null,
          clinicName,
          scheduledAt: apt.scheduledAt,
        };
      } catch (err) {
        console.error("[support] appointment lookup failed:", err);
        return res.status(404).json({ error: "Appointment not found" });
      }
    }
  }

  const ticket = {
    id: uuidv4(),
    patientId: userId,
    submitterRole,
    subject,
    description,
    category: category || "other",
    status: "Open",
    adminReply: null as string | null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as Record<string, unknown>;
  if (complaint) ticket.complaint = complaint;

  // Raised from the assistant ("Talk to our team"). The conversation is only
  // present if the patient ticked to include it.
  if (source === "assistant") {
    ticket.source = "assistant";
    if (typeof transcript === "string" && transcript.trim()) {
      const t = transcript.trim();
      ticket.transcript = t.length > MAX_TRANSCRIPT ? `…${t.slice(-MAX_TRANSCRIPT)}` : t;
    }
  }

  // Which brand the patient belongs to, so support can tell one brand's
  // tickets from another's. Patients only: resolveOrgId has no lookup for
  // doctors and would stamp them with the default brand.
  if (submitterRole === "patient") {
    try {
      ticket.orgId = await resolveOrgId(req);
    } catch (err) {
      console.warn("[support] could not resolve brand for new ticket:", err);
    }
  }


  await supportContainer.items.create(ticket);
  return res.status(201).json(ticket);
});

// GET /api/support — patient gets their tickets
router.get("/", verifySession(), async (req: SessionRequest, res: Response) => {
  const session = req.session!;
  const patientId = session.getUserId();

  const { resources } = await supportContainer.items
    .query({
      query: "SELECT * FROM c WHERE c.patientId = @patientId ORDER BY c.createdAt DESC",
      parameters: [{ name: "@patientId", value: patientId }] as any[],
    })
    .fetchAll();

  return res.json(resources);
});

// GET /api/support/:ticketId — patient gets a single ticket
router.get("/:ticketId", verifySession(), async (req: SessionRequest, res: Response) => {
  const session = req.session!;
  const patientId = session.getUserId();
  const { ticketId } = req.params;

  const { resources } = await supportContainer.items
    .query({
      query: "SELECT * FROM c WHERE c.id = @id AND c.patientId = @patientId",
      parameters: [
        { name: "@id", value: ticketId },
        { name: "@patientId", value: patientId },
      ] as any[],
    })
    .fetchAll();

  if (!resources[0]) return res.status(404).json({ error: "Ticket not found" });
  return res.json(resources[0]);
});

// POST /api/support/:ticketId/comments — submitter (patient or doctor) adds a
// follow-up comment to their own ticket. Comments form a single shared thread
// with admin's own comments (added via the admin endpoint below).
router.post("/:ticketId/comments", verifySession(), async (req: SessionRequest, res: Response) => {
  const session = req.session!;
  const userId = session.getUserId();
  const { ticketId } = req.params;
  const { message } = req.body;

  if (!message || !message.trim()) {
    return res.status(400).json({ error: "message is required" });
  }

  const { resources } = await supportContainer.items
    .query({
      query: "SELECT * FROM c WHERE c.id = @id AND c.patientId = @patientId",
      parameters: [
        { name: "@id", value: ticketId },
        { name: "@patientId", value: userId },
      ] as any[],
    })
    .fetchAll();

  if (!resources[0]) return res.status(404).json({ error: "Ticket not found" });

  const ticket = resources[0] as any;
  const comment = {
    id: uuidv4(),
    authorRole:
      ticket.submitterRole === "doctor" ? "doctor"
      : ticket.submitterRole === "pharmacy" ? "pharmacy"
      : ticket.submitterRole === "lab" ? "lab"
      : ticket.submitterRole === "clinic" ? "clinic"
      : "patient",
    message: message.trim(),
    createdAt: new Date().toISOString(),
  };
  ticket.comments = [...(ticket.comments ?? []), comment];
  ticket.updatedAt = comment.createdAt;

  await supportContainer.items.upsert(ticket);
  return res.status(201).json(ticket);
});

// POST /api/support/:ticketId/attachments — submitter (patient/doctor/pharmacy/
// clinic) attaches one or more files to their own ticket. Same ownership check
// as the comments route above — a ticket can only be attached to by whoever
// created it.
router.post(
  "/:ticketId/attachments",
  verifySession(),
  upload.array("files", 5),
  async (req: SessionRequest, res: Response) => {
    const session = req.session!;
    const userId = session.getUserId();
    const { ticketId } = req.params;
    const files = (req.files as Express.Multer.File[]) || [];

    if (!files.length) {
      return res.status(400).json({ error: "No files provided" });
    }

    const { resources } = await supportContainer.items
      .query({
        query: "SELECT * FROM c WHERE c.id = @id AND c.patientId = @patientId",
        parameters: [
          { name: "@id", value: ticketId },
          { name: "@patientId", value: userId },
        ] as any[],
      })
      .fetchAll();

    if (!resources[0]) return res.status(404).json({ error: "Ticket not found" });

    const ticket = resources[0] as any;
    const uploaded = [];
    for (const file of files) {
      const blobPath = `support/${ticketId}/${uuidv4()}-${sanitizeFileName(file.originalname)}`;
      await uploadBlob(blobPath, file.buffer, file.mimetype);
      uploaded.push({
        id: uuidv4(),
        fileName: file.originalname,
        url: generateSasUrl(blobPath, 365),
        blobPath,
        contentType: file.mimetype,
        size: file.size,
        uploadedAt: new Date().toISOString(),
      });
    }

    ticket.attachments = [...(ticket.attachments ?? []), ...uploaded];
    ticket.updatedAt = new Date().toISOString();

    await supportContainer.items.upsert(ticket);
    return res.status(201).json(ticket);
  }
);

// ── Admin routes ──────────────────────────────────────────────────────────────

// GET /api/support/admin/all — admin gets all tickets
router.get("/admin/all", verifySession(), async (req: SessionRequest, res: Response) => {
  if (!(await requireRole(req, res, "admin"))) return;

  const { status, category, submitterRole, orgId, source } = req.query;
  let query = "SELECT * FROM c";
  const params: any[] = [];
  const conditions: string[] = [];

  if (status) {
    conditions.push("c.status = @status");
    params.push({ name: "@status", value: status });
  }
  if (category) {
    conditions.push("c.category = @category");
    params.push({ name: "@category", value: category });
  }
  if (submitterRole) {
    conditions.push("c.submitterRole = @submitterRole");
    params.push({ name: "@submitterRole", value: submitterRole });
  }
  if (orgId) {
    conditions.push("c.orgId = @orgId");
    params.push({ name: "@orgId", value: orgId });
  }
  if (source === "assistant") {
    conditions.push("c.source = 'assistant'");
  }
  if (conditions.length) query += " WHERE " + conditions.join(" AND ");
  query += " ORDER BY c.createdAt DESC";

  const { resources } = await supportContainer.items
    .query({ query, parameters: params })
    .fetchAll();

  // Enrich with submitter name
  const enriched = await Promise.all(
    resources.map(async (t: any) => {
      let submitterName = "Unknown";
      if (t.submitterRole === "doctor") submitterName = await getDoctorName(t.patientId);
      else if (t.submitterRole === "pharmacy") submitterName = await getPharmacyName(t.patientId);
      else if (t.submitterRole === "lab") submitterName = await getLabName(t.patientId);
      else if (t.submitterRole === "clinic") submitterName = await getClinicName(t.patientId);
      else submitterName = await getPatientName(t.patientId);
      return { ...t, patientName: submitterName, submitterName };
    })
  );

  return res.json(enriched);
});

// GET /api/support/admin/:ticketId — admin gets a single ticket
router.get("/admin/:ticketId", verifySession(), async (req: SessionRequest, res: Response) => {
  if (!(await requireRole(req, res, "admin"))) return;

  const { ticketId } = req.params;
  const { resources } = await supportContainer.items
    .query({
      query: "SELECT * FROM c WHERE c.id = @id",
      parameters: [{ name: "@id", value: ticketId }] as any[],
    })
    .fetchAll();

  if (!resources[0]) return res.status(404).json({ error: "Ticket not found" });

  const ticket = resources[0] as any;
  let submitterName = "Unknown";
  if (ticket.submitterRole === "doctor") submitterName = await getDoctorName(ticket.patientId);
  else if (ticket.submitterRole === "pharmacy") submitterName = await getPharmacyName(ticket.patientId);
  else if (ticket.submitterRole === "lab") submitterName = await getLabName(ticket.patientId);
  else if (ticket.submitterRole === "clinic") submitterName = await getClinicName(ticket.patientId);
  else submitterName = await getPatientName(ticket.patientId);

  ticket.patientName = submitterName;
  ticket.submitterName = submitterName;
  return res.json(ticket);
});

// PATCH /api/support/admin/:ticketId/reply — admin adds reply
router.patch("/admin/:ticketId/reply", verifySession(), async (req: SessionRequest, res: Response) => {
  if (!(await requireRole(req, res, "admin"))) return;

  const { ticketId } = req.params;
  const { reply } = req.body;

  if (!reply) return res.status(400).json({ error: "reply is required" });

  const { resources } = await supportContainer.items
    .query({
      query: "SELECT * FROM c WHERE c.id = @id",
      parameters: [{ name: "@id", value: ticketId }] as any[],
    })
    .fetchAll();

  if (!resources[0]) return res.status(404).json({ error: "Ticket not found" });

  const ticket = resources[0] as any;
  ticket.adminReply = reply;
  ticket.updatedAt = new Date().toISOString();

  await supportContainer.items.upsert(ticket);
  await notifyPatientOfReply(ticket);
  return res.json(ticket);
});

// POST /api/support/admin/:ticketId/comments — admin adds a comment to the
// shared thread (distinct from the single "official" adminReply field).
router.post("/admin/:ticketId/comments", verifySession(), async (req: SessionRequest, res: Response) => {
  if (!(await requireRole(req, res, "admin"))) return;

  const { ticketId } = req.params;
  const { message } = req.body;

  if (!message || !message.trim()) {
    return res.status(400).json({ error: "message is required" });
  }

  const { resources } = await supportContainer.items
    .query({
      query: "SELECT * FROM c WHERE c.id = @id",
      parameters: [{ name: "@id", value: ticketId }] as any[],
    })
    .fetchAll();

  if (!resources[0]) return res.status(404).json({ error: "Ticket not found" });

  const ticket = resources[0] as any;
  const comment = {
    id: uuidv4(),
    authorRole: "admin",
    message: message.trim(),
    createdAt: new Date().toISOString(),
  };
  ticket.comments = [...(ticket.comments ?? []), comment];
  ticket.updatedAt = comment.createdAt;

  await supportContainer.items.upsert(ticket);
  await notifyPatientOfReply(ticket);
  return res.status(201).json(ticket);
});

// PATCH /api/support/admin/:ticketId/status — admin changes status
router.patch("/admin/:ticketId/status", verifySession(), async (req: SessionRequest, res: Response) => {
  if (!(await requireRole(req, res, "admin"))) return;

  const { ticketId } = req.params;
  const { status } = req.body;

  const validStatuses = ["Open", "In Progress", "Closed"];
  if (!status || !validStatuses.includes(status)) {
    return res.status(400).json({ error: "status must be Open, In Progress, or Closed" });
  }

  const { resources } = await supportContainer.items
    .query({
      query: "SELECT * FROM c WHERE c.id = @id",
      parameters: [{ name: "@id", value: ticketId }] as any[],
    })
    .fetchAll();

  if (!resources[0]) return res.status(404).json({ error: "Ticket not found" });

  const ticket = resources[0] as any;
  ticket.status = status;
  ticket.updatedAt = new Date().toISOString();

  await supportContainer.items.upsert(ticket);
  return res.json(ticket);
});

export default router;
