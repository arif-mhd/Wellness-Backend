import { CosmosClient, Container, Database } from "@azure/cosmos";

const connectionString = process.env.COSMOS_CONNECTION_STRING!;
const databaseName     = process.env.COSMOS_DATABASE || "wellness";

// Singleton Cosmos client
const cosmosClient = new CosmosClient(connectionString);

// Reference to the wellness database (created via provisioning script)
const db: Database = cosmosClient.database(databaseName);

// ─── Pre-wired collection references ────────────────────────────────────────
// Add more containers here as features are implemented.

/** Patients collection — partition key: /id */
export const patientsContainer: Container = db.container("patients");

/** Doctors collection — partition key: /id */
export const doctorsContainer: Container = db.container("doctors");

/** Admins collection — partition key: /id */
export const adminsContainer: Container = db.container("admins");

/** Appointments collection — partition key: /id */
export const appointmentsContainer: Container = db.container("appointments");

/** Appointment slot locks — partition key: /doctorId. One doc per booked
 *  (doctorId, scheduledAt) pair, with a deterministic id of
 *  `${doctorId}__${scheduledAt}`. This is the actual concurrency guard
 *  against double-booking: `appointments` is partitioned by /id, so nothing
 *  there can enforce "only one appointment per doctor+slot" atomically —
 *  Cosmos DB does, however, reject a `.create()` with a duplicate id inside
 *  the same partition (409 Conflict), and since every lock for one doctor
 *  shares that doctor's partition, attempting to create a lock IS the
 *  atomic "is this slot still free" check with no read-then-write gap. See
 *  routes/appointments.ts POST / (create), PATCH /:id/cancel (release),
 *  and PATCH /:id/reschedule (release old, create new). */
export const appointmentSlotsContainer: Container = db.container("appointmentSlots");

/** Food logs — partition key: /patientId  (one doc per logged food entry) */
export const foodLogsContainer: Container = db.container("foodLogs");

/** Workout logs — partition key: /patientId (one doc per logged exercise) */
export const workoutLogsContainer: Container = db.container("workoutLogs");

/** Weight logs — partition key: /patientId (one doc per weigh-in) */
export const weightLogsContainer: Container = db.container("weightLogs");

/** Routines — partition key: /patientId (user-saved workout routines) */
export const routinesContainer: Container = db.container("routines");

/** Diet plans — partition key: /patientId (doctor-assigned diet plans; only one
 *  doc per patient has status "active" at a time — see routes/appointments.ts
 *  POST /:id/diet-plan and routes/wellness.ts GET /diet-plan) */
export const dietPlansContainer: Container = db.container("dietPlans");

/** Assessment results — partition key: /patientId (completed health assessments) */
export const assessmentResultsContainer: Container = db.container("assessmentResults");

/** Pregnancy profiles — partition key: /patientId (one doc per patient, their pregnancy setup) */
export const pregnancyProfilesContainer: Container = db.container("pregnancyProfiles");

/** Pregnancy daily logs — partition key: /patientId (one doc per patient per date) */
export const pregnancyLogsContainer: Container = db.container("pregnancyLogs");

/** Menstrual cycle profile — partition key: /patientId (one doc per patient) */
export const menstrualProfilesContainer: Container = db.container("menstrualProfiles");

/** Menstrual period logs — partition key: /patientId (one doc per logged period) */
export const menstrualLogsContainer: Container = db.container("menstrualLogs");

/** Menstrual daily health logs — partition key: /patientId (one doc per patient per date) */
export const menstrualDailyContainer: Container = db.container("menstrualDaily");

/** Pharmacy profiles — partition key: /id (one doc per pharmacy owner) */
export const pharmaciesContainer: Container = db.container("pharmacies");

/** Clinic profiles — partition key: /id (one doc per clinic account) */
export const clinicsContainer: Container = db.container("clinics");

/** Pharmacy products — partition key: /pharmacyId */
export const pharmacyProductsContainer: Container = db.container("pharmacyProducts");

/** Central medicine catalogue (admin-owned, admin-priced) — partition key: /id */
export const catalogMedicinesContainer: Container = db.container("catalogMedicines");

/** Pharmacy requests to add a medicine to the central catalogue — partition key: /pharmacyId */
export const medicineRequestsContainer: Container = db.container("medicineRequests");

/** Medicine orders — partition key: /patientId */
export const medicineOrdersContainer: Container = db.container("medicineOrders");

/** Prescriptions — partition key: /patientId */
export const prescriptionsContainer: Container = db.container("prescriptions");

/** Lab services (onboarded diagnostic labs) — partition key: /id */
export const labServicesContainer: Container = db.container("labServices");

/** Lab tests catalogue — partition key: /labId */
export const labTestsContainer: Container = db.container("labTests");

/** Lab bookings — partition key: /patientId */
export const labBookingsContainer: Container = db.container("labBookings");

/** Per-provider vaccine offerings (priced) — partition key: /id */
export const vaccinesContainer: Container = db.container("vaccines");
export const labTestCatalogContainer: Container = db.container("labTestCatalog");

/** Abstract vaccine catalogue (admin-owned, unpriced) — partition key: /id.
 *  Mirrors labTestCatalog: a catalogue entry is the vaccine itself, and each
 *  lab offers it at its own price via a `vaccines` doc carrying catalogVaccineId. */
export const vaccineCatalogContainer: Container = db.container("vaccineCatalog");

/** Vaccination bookings — partition key: /patientId */
export const vaccinationBookingsContainer: Container = db.container("vaccinationBookings");

/** Support tickets — partition key: /patientId */
export const supportContainer: Container = db.container("support");

/** Saved call transcripts — partition key: /id (id === the appointment id).
 *  Kept in their own documents, not on the appointment, because several writers
 *  update the appointment within seconds of a call ending and a stale write
 *  from any of them can silently erase a transcript stored there. */
export const callTranscriptsContainer: Container = db.container("callTranscripts");

/** Pre-visit question templates (admin-owned) — partition key: /id.
 *  The reason a patient gives when booking is matched to one of these to pick
 *  the questions on their pre-visit form. */
export const previsitTemplatesContainer: Container = db.container("previsitTemplates");

/** Reminders — partition key: /patientId */
export const remindersContainer: Container = db.container("reminders");

/** Feedback collection — partition key: /id */
export const feedbackContainer: Container = db.container("feedback");

/** Notifications collection — partition key: /patientId */
export const notificationsContainer: Container = db.container("notifications");

/** Activity logs — partition key: /source (admin | doctor | patient | pharmacy | lab) */
export const activityLogsContainer: Container = db.container("activityLogs");

/** Chat messages — partition key: /conversationId (format: chat:{patientId}:{doctorId}) */
export const messagesContainer: Container = db.container("messages");

/** Clinic staff/doctor chat messages — partition key: /conversationId (format:
 *  staffchat:{sortedIdA}:{sortedIdB}). Deliberately a separate container from
 *  `messages` (patient<->doctor chat) so nothing here can ever be swept into
 *  a patient-facing query, even if a future query on that container ever
 *  dropped its conversationId filter. */
export const clinicMessagesContainer: Container = db.container("clinicMessages");

/** SOS emergency codes — partition key: /patientId (short-lived, single-use access codes) */
export const sosCodesContainer: Container = db.container("sosCodes");

/** Linked emergency contact relationships — partition key: /requesterId. One
 *  doc per principal (deterministic id `ecl_<requesterId>`), naming the real
 *  Wellness account they've asked to act as their emergency contact and
 *  whether that account has accepted. See routes/emergencyContact.ts. */
export const emergencyContactLinksContainer: Container = db.container("emergencyContactLinks");

/** Pending remote SOS checks — partition key: /patientId (same convention as
 *  sosCodes). Created when a patient's accepted emergency contact triggers a
 *  check on them; auto-escalates into a real sosCodes entry if not cancelled
 *  within the window — see POST /api/internal/sos-checks/sweep. */
export const sosChecksContainer: Container = db.container("sosChecks");

/** Audit trail for the no-Wellness-account emergency access portal — one doc
 *  per attempt (license upload, mock OTP, which SOS code it resolved, if any).
 *  Partition key: /id, same low-cardinality-log convention as feedback/articles. */
export const emergencyAccessRequestsContainer: Container = db.container("emergencyAccessRequests");

/** Family-member Emirates ID verification records — partition key: /userId.
 *  One short-lived doc per (user, Emirates ID): what was read from the ID, the
 *  OTP's hash/attempt counter/resend cooldown, and whether it has been verified
 *  or claimed by a family-member save. Lives in Cosmos (not server memory) so
 *  it survives restarts and is shared by every Cloud Run instance. Expires via
 *  the container's 30-minute TTL. See services/eidVerification. */
export const eidVerificationsContainer: Container = db.container("eidVerifications");

/** Admin notifications — partition key: /id (synced from real platform events, read-state tracked here) */
export const adminNotificationsContainer: Container = db.container("adminNotifications");

/** Articles — partition key: /id (admin-managed wellness articles) */
export const articlesContainer: Container = db.container("articles");

/** OTP codes — partition key: /email (short-lived, auto-TTL 600s) */
export const otpCodesContainer: Container = db.container("otpCodes");

/** Clinic fee change requests — partition key: /orgId (pending admin approval before a rate takes effect) */
export const feeChangeRequestsContainer: Container = db.container("feeChangeRequests");

/** Clinic withdrawal requests — partition key: /orgId (bookkeeping only — no real payment rail) */
export const withdrawalRequestsContainer: Container = db.container("withdrawalRequests");

/** Push notification tokens — partition key: /userId (one doc per user, holds every device's Expo push token) */
export const pushTokensContainer: Container = db.container("pushTokens");

/** Diet food catalogues — partition key: /catalogId (one doc per food name a
 *  doctor can pick when building a diet plan, e.g. catalogId "ayurveda"; see
 *  src/data/dietFoodCatalogs.ts and src/scripts/seedDietFoods.ts) */
export const dietFoodsContainer: Container = db.container("dietFoods");

/** Help-and-FAQ content per brand — partition key: /orgId. Two doc types:
 *  docType "category" and docType "entry"; see src/utils/faq.ts. One brand's
 *  whole FAQ lives in one partition, so every read is a single-partition query. */
export const faqsContainer: Container = db.container("faqs");

// ─── Container provisioning ──────────────────────────────────────────────────

/**
 * Ensures all required Cosmos containers exist.
 * Uses createIfNotExists — safe to call on every startup.
 */
export async function initCosmosContainers(): Promise<void> {
  const required = [
    { id: "patients",     partitionKey: { paths: ["/id"] } },
    { id: "doctors",      partitionKey: { paths: ["/id"] } },
    { id: "admins",       partitionKey: { paths: ["/id"] } },
    { id: "appointments", partitionKey: { paths: ["/id"] } },
    { id: "appointmentSlots", partitionKey: { paths: ["/doctorId"] } },
    { id: "foodLogs",     partitionKey: { paths: ["/patientId"] } },
    { id: "workoutLogs",  partitionKey: { paths: ["/patientId"] } },
    { id: "weightLogs",   partitionKey: { paths: ["/patientId"] } },
    { id: "routines",           partitionKey: { paths: ["/patientId"] } },
    { id: "dietPlans",          partitionKey: { paths: ["/patientId"] } },
    { id: "assessmentResults",  partitionKey: { paths: ["/patientId"] } },
    { id: "pregnancyProfiles",  partitionKey: { paths: ["/patientId"] } },
    { id: "pregnancyLogs",      partitionKey: { paths: ["/patientId"] } },
    { id: "menstrualProfiles",  partitionKey: { paths: ["/patientId"] } },
    { id: "menstrualLogs",      partitionKey: { paths: ["/patientId"] } },
    { id: "menstrualDaily",     partitionKey: { paths: ["/patientId"] } },
    { id: "pharmacies",         partitionKey: { paths: ["/id"] } },
    { id: "clinics",            partitionKey: { paths: ["/id"] } },
    { id: "pharmacyProducts",   partitionKey: { paths: ["/pharmacyId"] } },
    { id: "catalogMedicines",   partitionKey: { paths: ["/id"] } },
    { id: "medicineRequests",   partitionKey: { paths: ["/pharmacyId"] } },
    { id: "medicineOrders",    partitionKey: { paths: ["/patientId"] } },
    { id: "prescriptions",     partitionKey: { paths: ["/patientId"] } },
    { id: "labServices",            partitionKey: { paths: ["/id"] } },
    { id: "labTests",               partitionKey: { paths: ["/labId"] } },
    { id: "labBookings",            partitionKey: { paths: ["/patientId"] } },
    { id: "vaccines",               partitionKey: { paths: ["/id"] } },
    { id: "labTestCatalog",         partitionKey: { paths: ["/id"] } },
    { id: "vaccineCatalog",         partitionKey: { paths: ["/id"] } },
    { id: "vaccinationBookings",    partitionKey: { paths: ["/patientId"] } },
    { id: "support",                partitionKey: { paths: ["/patientId"] } },
    { id: "previsitTemplates",      partitionKey: { paths: ["/id"] } },
    { id: "callTranscripts",        partitionKey: { paths: ["/id"] } },
    { id: "reminders",              partitionKey: { paths: ["/patientId"] } },
    { id: "feedback",               partitionKey: { paths: ["/id"] } },
    { id: "notifications",          partitionKey: { paths: ["/patientId"] } },
    { id: "activityLogs",           partitionKey: { paths: ["/source"] } },
    { id: "messages",               partitionKey: { paths: ["/conversationId"] } },
    { id: "clinicMessages",         partitionKey: { paths: ["/conversationId"] } },
    { id: "sosCodes",               partitionKey: { paths: ["/patientId"] } },
    { id: "emergencyContactLinks",  partitionKey: { paths: ["/requesterId"] } },
    { id: "sosChecks",              partitionKey: { paths: ["/patientId"] } },
    { id: "emergencyAccessRequests", partitionKey: { paths: ["/id"] } },
    { id: "adminNotifications",     partitionKey: { paths: ["/id"] } },
    { id: "articles",               partitionKey: { paths: ["/id"] } },
    { id: "otpCodes",               partitionKey: { paths: ["/email"] }, defaultTtl: 600 },
    { id: "eidVerifications",       partitionKey: { paths: ["/userId"] }, defaultTtl: 1800 },
    { id: "feeChangeRequests",      partitionKey: { paths: ["/orgId"] } },
    { id: "withdrawalRequests",     partitionKey: { paths: ["/orgId"] } },
    { id: "pushTokens",             partitionKey: { paths: ["/userId"] } },
    { id: "dietFoods",              partitionKey: { paths: ["/catalogId"] } },
    { id: "faqs",                   partitionKey: { paths: ["/orgId"] } },
  ];

  for (const spec of required) {
    await db.containers.createIfNotExists(spec);
  }
  console.log("✅ Cosmos DB containers ready");
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Get any container by name (for future collections added per-feature).
 */
export function getContainer(name: string): Container {
  return db.container(name);
}

/**
 * Upsert a document into a container.
 * The document must have an `id` field (string).
 */
export async function upsertDocument<T>(
  container: Container,
  document: T
): Promise<T> {
  const { resource } = await container.items.upsert(document as any);
  return resource as T;
}

/**
 * Fetch a document by id from a container.
 * Returns null if not found.
 */
export async function getDocument<T>(
  container: Container,
  id: string
): Promise<T | null> {
  try {
    const { resource } = await container.item(id, id).read();
    return (resource as T) ?? null;
  } catch (err: any) {
    if (err.code === 404) return null;
    throw err;
  }
}

/**
 * Delete a document by id from a container.
 */
export async function deleteDocument(
  container: Container,
  id: string
): Promise<void> {
  await container.item(id, id).delete();
}

/**
 * Run a parameterised SQL query against a container.
 *
 * Example:
 *   queryDocuments<Doctor>(doctorsContainer, {
 *     query: "SELECT * FROM c WHERE c.status = @status",
 *     parameters: [{ name: "@status", value: "active" }],
 *   });
 */
export async function queryDocuments<T>(
  container: Container,
  spec: { query: string; parameters?: { name: string; value: any }[] }
): Promise<T[]> {
  const { resources } = await container.items.query<T>(spec as any).fetchAll();
  return resources;
}
