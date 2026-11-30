import { Response, Router } from "express";
import { SessionRequest } from "supertokens-node/framework/express";
import { requireRole } from "../middleware/requireRole";
import { getEidVerificationService, Result } from "../services/eidVerification/service";
import { isFamilyIdVerificationEnabled } from "../services/eidVerification/providers";

// ─────────────────────────────────────────────────────────────────────────────
// Family-member Emirates ID verification.
//
// Adding a family member with an Emirates ID: the app "reads" the ID (age comes
// back), and for 18+ a code is sent to the mobile registered on the ID and must
// be entered. Under-18s need no code. POST /api/patients/family then refuses to
// save an Emirates ID unless this user holds a verified record for that exact ID.
//
// The real ID lookup and SMS delivery don't exist yet. Both sit behind small
// interfaces (services/eidVerification/providers.ts) so a real provider can be
// swapped in without changing any response here. Until then a MOCK runs — only
// while EID_VERIFICATION_MOCK=true — which derives the birth year from the ID
// number, treats the phone typed in the form as the registered mobile, and sends
// no message: the code is handed back as `devOtpCode` and (outside production)
// printed in the backend terminal.
//
// When neither the mock nor a real provider is active, every route here answers
// 503 VERIFICATION_UNAVAILABLE and the app shows "not available yet".
//
// Records live in Cosmos (see services/eidVerification), not in memory.
// ─────────────────────────────────────────────────────────────────────────────

const router = Router();

export { isFamilyIdVerificationEnabled };
export { normalizeEmiratesId, gateFamilyEmiratesId } from "../services/eidVerification/service";

function send<T>(res: Response, result: Result<T>) {
  if (result.ok) {
    res.json(result.data);
  } else {
    res.status(result.status).json(result.body ?? { error: result.error });
  }
}

function handle(fn: (req: SessionRequest, userId: string) => Promise<Result<unknown>>) {
  return async (req: SessionRequest, res: Response) => {
    try {
      send(res, await fn(req, req.session!.getUserId()));
    } catch (err: any) {
      // Log only the error's name/code — never the request, which holds the ID.
      console.error("[eid-verify] unexpected error:", err?.code ?? err?.name ?? "unknown");
      res.status(500).json({ error: "INTERNAL_ERROR" });
    }
  };
}

router.use((_req, res, next) => {
  if (!isFamilyIdVerificationEnabled()) {
    res.status(503).json({ error: "VERIFICATION_UNAVAILABLE" });
    return;
  }
  next();
});

// POST /api/family-id-verification/read
// Body: { emiratesId, phone?, dob? }  (dob as dd/mm/yyyy, from the form)
// Reports the holder's age. Under-18s come back already verified; adults come
// back needing an OTP.
router.post("/read", requireRole("patient"), handle((req, userId) => getEidVerificationService().read(userId, req.body ?? {})));

// POST /api/family-id-verification/otp/send     Body: { verificationId }
router.post("/otp/send", requireRole("patient"), handle((req, userId) => getEidVerificationService().sendOtp(userId, req.body?.verificationId)));

// POST /api/family-id-verification/otp/verify   Body: { verificationId, code }
router.post("/otp/verify", requireRole("patient"), handle((req, userId) =>
  getEidVerificationService().verifyOtp(userId, req.body?.verificationId, req.body?.code)
));

export default router;
