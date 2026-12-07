import "dotenv/config"; // Must be the very first import

import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import SuperTokens from "supertokens-node";
import { middleware, errorHandler } from "supertokens-node/framework/express";
import UserRoles from "supertokens-node/recipe/userroles";

import { initSuperTokens, allowedOrigins } from "./config/supertokens";
import { initDb } from "./config/database";
import { initCosmosContainers } from "./config/cosmos";
import { backfillAppointmentSlotLocks } from "./utils/appointmentSweep";
import authRouter from "./routes/auth";
import doctorsRouter from "./routes/doctors";
import adminDoctorsRouter from "./routes/adminDoctors";
import clinicsRouter from "./routes/clinics";
import adminClinicsRouter from "./routes/adminClinics";
import adminOrganizationsRouter from "./routes/adminOrganizations";
import adminFeatureFlagsRouter from "./routes/adminFeatureFlags";
import adminEarningsRouter from "./routes/adminEarnings";
import clinicDoctorsRouter from "./routes/clinicDoctors";
import clinicAppointmentsRouter from "./routes/clinicAppointments";
import clinicPatientsRouter from "./routes/clinicPatients";
import clinicBranchesRouter from "./routes/clinicBranches";
import clinicFeedbackRouter from "./routes/clinicFeedback";
import clinicInsuranceRouter from "./routes/clinicInsurance";
import clinicPermissionsRouter from "./routes/clinicPermissions";
import clinicPaymentsRouter from "./routes/clinicPayments";
import clinicSearchRouter from "./routes/clinicSearch";
import clinicPharmacyRouter from "./routes/clinicPharmacy";
import clinicLabRouter from "./routes/clinicLab";
import adminFeeRequestsRouter from "./routes/adminFeeRequests";
import patientsRouter from "./routes/patients";
import adminPatientsRouter from "./routes/adminPatients";
import adminAppointmentsRouter from "./routes/adminAppointments";
import adminInsuranceVerificationsRouter from "./routes/adminInsuranceVerifications";
import appointmentsRouter from "./routes/appointments";
import wellnessRouter from "./routes/wellness";
import pregnancyRouter from "./routes/pregnancy";
import menstrualRouter from "./routes/menstrual";
import pharmacyRouter from "./routes/pharmacy";
import adminPharmacyRouter from "./routes/adminPharmacy";
import adminCatalogueRouter from "./routes/adminCatalogue";
import pharmacyInventoryRouter from "./routes/pharmacyInventory";
import centralCatalogueRouter from "./routes/centralCatalogue";
import adminRolesRouter from "./routes/adminRoles";
import adminOrdersRouter from "./routes/adminOrders";
import adminLabRouter from "./routes/adminLab";
import labRouter from "./routes/lab";
import medicineOrdersRouter from "./routes/medicineOrders";
import adminVaccinesRouter from "./routes/adminVaccines";
import adminLabCatalogRouter from "./routes/adminLabCatalog";
import adminVaccineCatalogRouter from "./routes/adminVaccineCatalog";
import previsitRouter from "./routes/previsit";
import adminPrevisitTemplatesRouter from "./routes/adminPrevisitTemplates";
import vaccinesRouter from "./routes/vaccines";
import supportRouter from "./routes/support";
import remindersRouter from "./routes/reminders";
import feedbackRouter from "./routes/feedback";
import notificationsRouter from "./routes/notifications";
import pushTokensRouter from "./routes/pushTokens";
import adminActivityLogRouter from "./routes/adminActivityLog";
import adminDashboardRouter from "./routes/adminDashboard";
import adminNotificationsRouter from "./routes/adminNotifications";
import doctorNotificationsRouter from "./routes/doctorNotifications";
import adminReportsRouter from "./routes/adminReports";
import adminArticlesRouter from "./routes/adminArticles";
import adminSettingsRouter from "./routes/adminSettings";
import adminSearchRouter from "./routes/adminSearch";
import articlesRouter from "./routes/articles";
import faqRouter from "./routes/faq";
import adminFaqRouter from "./routes/adminFaq";
import otpRouter from "./routes/otp";
import familyIdVerificationRouter from "./routes/familyIdVerification";
import sosRouter from "./routes/sos";
import emergencyAccessRouter from "./routes/emergencyAccess";
import emergencyContactRouter from "./routes/emergencyContact";
import messagesRouter from "./routes/messages";
import clinicMessagesRouter from "./routes/clinicMessages";
import servicesRouter from "./routes/services";
import fhirRouter from "./routes/fhir";
import internalRouter from "./routes/internal";
import livekitWebhookRouter from "./routes/livekitWebhook";
import metaRouter from "./routes/meta";

// ─── 1. Initialise SuperTokens ───────────────────────────────────────────────
initSuperTokens();

// ─── 2. Create Express app ───────────────────────────────────────────────────
const app = express();

// Cloud Run sits exactly one reverse proxy in front of this service. Without
// this, express-rate-limit can't trust X-Forwarded-For to identify the real
// caller (and throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR on every request) —
// see GET /api/internal/client-ip for a way to confirm how the server is
// actually resolving the caller's IP.
app.set("trust proxy", 1);

// CORS must be set up BEFORE the SuperTokens middleware
app.use(
  cors({
    origin: allowedOrigins,
    allowedHeaders: [
      "content-type",
      "authorization",
      "rid",
      "ngrok-skip-browser-warning",
      // Sent by every white-label portal/app build on registration and
      // sign-in (see NEXT_PUBLIC_ORG_SLUG) — without this, the browser's own
      // CORS preflight silently blocks the real request before it's ever
      // sent, surfacing to the user as a generic network failure.
      "x-org-slug",
      ...SuperTokens.getAllCORSHeaders(),
    ],
    credentials: true,
  })
);

// MUST be before SuperTokens middleware so /auth/* routes can read the body.
// The verify hook stashes the raw bytes on req.rawBody alongside the parsed
// JSON — livekitWebhook.ts needs the exact raw body to check LiveKit's HMAC
// signature, and re-serializing the parsed JSON is not guaranteed to
// reproduce byte-for-byte what LiveKit actually signed.
app.use(express.json({
  limit: "50mb",
  verify: (req, _res, buf) => { (req as any).rawBody = buf; },
}));

// Safety net against a runaway client (buggy polling loop, retry storm, or
// actual abuse) taking down the API for everyone else. Set deliberately high
// per IP — well above what even many staff on one shared clinic/hospital
// network polling every 10-30s could ever add up to — so this only ever
// trips for something clearly pathological (a tight retry loop, a DoS
// attempt), never for real usage. Cloud Scheduler's internal callers and the
// health check are exempt since they're already secret/IP-scoped, not user traffic.
const apiRateLimiter = rateLimit({
  windowMs: 60_000,
  limit: 2000,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path === "/health" || req.path.startsWith("/api/internal"),
  message: { error: "Too many requests, please slow down and try again shortly." },
});
app.use(apiRateLimiter);

// SuperTokens middleware handles all /auth/* routes automatically
app.use(middleware());

// ─── 3. Routes ───
app.use("/auth", authRouter);

// Doctor self-registration (public)
app.use("/api/doctors", doctorsRouter);
app.use("/api/doctors/notifications", doctorNotificationsRouter);

// Admin doctor management (requires admin role) — legacy/independent doctors,
// no longer linked from the admin nav (clinics own doctor management now).
app.use("/api/admin/doctors", adminDoctorsRouter);

// Clinic-managed doctor accounts (create/roster/schedule/credentials) and
// appointments — mounted BEFORE the general /api/clinics router below, since
// clinicsRouter has a catch-all GET /:id route that would otherwise swallow
// plain "GET /api/clinics/doctors" (treating "doctors" as a clinic id) before
// Express ever reaches these more specific routers.
app.use("/api/clinics/doctors", clinicDoctorsRouter);
app.use("/api/clinics/appointments", clinicAppointmentsRouter);
app.use("/api/clinics/patients", clinicPatientsRouter);
app.use("/api/clinics/branches", clinicBranchesRouter);
app.use("/api/clinics/feedback", clinicFeedbackRouter);
app.use("/api/clinics/insurance-policies", clinicInsuranceRouter);
app.use("/api/clinics/permissions", clinicPermissionsRouter);
app.use("/api/clinics/payments", clinicPaymentsRouter);
app.use("/api/clinics/search",   clinicSearchRouter);
app.use("/api/clinics/pharmacies", clinicPharmacyRouter);
app.use("/api/clinics/labs",      clinicLabRouter);

// Clinic self-registration (public) + own profile
app.use("/api/clinics", clinicsRouter);

// Admin clinic management (requires admin role)
app.use("/api/admin/clinics", adminClinicsRouter);

// White-label organizations + per-org feature entitlements (requires admin role)
app.use("/api/admin/organizations", adminOrganizationsRouter);
app.use("/api/admin/organizations", adminFeatureFlagsRouter);
app.use("/api/admin/fee-requests", adminFeeRequestsRouter);
app.use("/api/admin/earnings", adminEarningsRouter);

// Patient self-registration + profile updates (public register, rest require patient role)
app.use("/api/patients", patientsRouter);

// Admin patient management (requires admin role)
app.use("/api/admin/patients", adminPatientsRouter);
app.use("/api/admin/appointments", adminAppointmentsRouter);
app.use("/api/admin/insurance-verifications", adminInsuranceVerificationsRouter);

// Appointment booking + LiveKit tokens (patient + doctor roles)
app.use("/api/appointments", appointmentsRouter);

// Wellness: food logs, workout logs, food/exercise search, daily summary
app.use("/api/wellness", wellnessRouter);

// Pregnancy tracking: profile, daily logs, symptoms, health monitor, gestational diabetes
app.use("/api/pregnancy", pregnancyRouter);

// Menstrual cycle tracking: period logs, cycle profile, daily symptoms/health
app.use("/api/menstrual", menstrualRouter);

// Pharmacy: registration, products (pharmacy role)
app.use("/api/pharmacy", pharmacyRouter);
app.use("/api/pharmacy", medicineOrdersRouter); // orders & prescriptions
app.use("/api/pharmacy/inventory", pharmacyInventoryRouter); // central-catalogue ticks, uploads, requests
app.use("/api/pharmacy", centralCatalogueRouter); // patient central catalogue + nearest-pharmacy routing

// Admin pharmacy management: approve/reject pharmacies + products
app.use("/api/admin/pharmacy", adminPharmacyRouter);
app.use("/api/admin/catalogue", adminCatalogueRouter);
app.use("/api/admin/roles",   adminRolesRouter);
app.use("/api/admin/orders",  adminOrdersRouter);
app.use("/api/admin/lab",      adminLabRouter);
app.use("/api/lab",            labRouter);
app.use("/api/admin/vaccines", adminVaccinesRouter);
app.use("/api/admin/lab-catalog", adminLabCatalogRouter);
app.use("/api/admin/vaccine-catalog", adminVaccineCatalogRouter);
app.use("/api/admin/previsit-templates", adminPrevisitTemplatesRouter);
app.use("/api/previsit", previsitRouter);
app.use("/api/vaccines",       vaccinesRouter);
app.use("/api/support",        supportRouter);
app.use("/api/reminders",      remindersRouter);
app.use("/api/feedback",       feedbackRouter);
app.use("/api/notifications",  notificationsRouter);
app.use("/api/push-tokens",    pushTokensRouter);
app.use("/api/admin/activity-logs", adminActivityLogRouter);
app.use("/api/admin/dashboard", adminDashboardRouter);
app.use("/api/admin/notifications", adminNotificationsRouter);
app.use("/api/admin/reports", adminReportsRouter);
app.use("/api/admin/articles", adminArticlesRouter);
app.use("/api/admin/settings", adminSettingsRouter);
app.use("/api/admin/search",   adminSearchRouter);
app.use("/api/articles", articlesRouter);
app.use("/api/faq", faqRouter);
app.use("/api/admin/faq", adminFaqRouter);
app.use("/api/otp",      otpRouter);
// Family member Emirates ID check + OTP (mock — OTP printed to this terminal)
app.use("/api/family-id-verification", familyIdVerificationRouter);
app.use("/api/sos", sosRouter);
app.use("/api/emergency-access", emergencyAccessRouter);
app.use("/api/emergency-contact", emergencyContactRouter);
app.use("/api/messages", messagesRouter);
app.use("/api/clinic-messages", clinicMessagesRouter);
app.use("/api/services", servicesRouter);

// External EMR (FHIR) read-only integration — mock Cortex via public HAPI sandbox
app.use("/api/fhir", fhirRouter);

// Internal endpoints for server-to-server callers (Cloud Scheduler), not
// logged-in users — guarded by a shared secret inside the router itself.
app.use("/api/internal", internalRouter);
app.use("/api/meta", metaRouter);

// LiveKit's own server-to-server webhooks (egress/recording lifecycle) —
// authenticated by LiveKit's HMAC signature (WebhookReceiver), not the
// x-internal-secret pattern the rest of /api/internal uses.
app.use("/api/livekit", livekitWebhookRouter);

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    // Lets a deploy be verified from the outside (e.g. "does /health's
    // buildMarker match the commit I just pushed?") without needing
    // console/log access — added specifically because a recent deploy
    // appeared to not include the latest commit despite the branch/commit
    // being correct, and there was no independent way to confirm which
    // build was actually serving traffic.
    buildMarker: "multi-logo-2026-09-11",
  });
});

// SuperTokens error handler (must be last)
app.use(errorHandler());

// ─── 4. Start server ─────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT || "3001");

async function main() {
  // Start listening immediately so Cloud Run health checks pass
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`\n🚀 Backend running at http://0.0.0.0:${PORT}`);
  });

  // Init PostgreSQL tables (non-fatal)
  try {
    await initDb();
  } catch (err) {
    console.warn("⚠️  DB init failed (will retry on next request):", err);
  }

  // Ensure all Cosmos DB containers exist (non-fatal)
  try {
    await initCosmosContainers();
  } catch (err) {
    console.warn("⚠️  Cosmos init failed:", err);
  }

  // Backfill slot-lock docs for appointments booked before this mechanism
  // existed, so they're protected against a double-booking too (non-fatal —
  // the double-booking guard on new bookings works regardless).
  try {
    await backfillAppointmentSlotLocks();
  } catch (err) {
    console.warn("⚠️  Appointment slot-lock backfill failed:", err);
  }

  // Create SuperTokens roles (non-fatal)
  try {
    await UserRoles.createNewRoleOrAddPermissions("patient",          []);
    await UserRoles.createNewRoleOrAddPermissions("doctor",           []);
    await UserRoles.createNewRoleOrAddPermissions("admin",            []);
    await UserRoles.createNewRoleOrAddPermissions("pharmacy",         []);
    await UserRoles.createNewRoleOrAddPermissions("pharmacy_pending", []);
    await UserRoles.createNewRoleOrAddPermissions("pharmacy_admin",   []);
    await UserRoles.createNewRoleOrAddPermissions("lab",              []);
    await UserRoles.createNewRoleOrAddPermissions("lab_pending",      []);
    await UserRoles.createNewRoleOrAddPermissions("clinic",           []);
    await UserRoles.createNewRoleOrAddPermissions("clinic_pending",   []);
    console.log("✅ SuperTokens roles ready");
  } catch {
    console.warn("⚠️  Could not create roles — SuperTokens may not be reachable yet");
  }
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
});
