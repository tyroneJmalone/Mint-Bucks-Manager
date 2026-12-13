import { Router, type IRouter } from "express";
import healthRouter from "./health";
import customersRouter from "./customers";
import creditsRouter from "./credits";
import redemptionsRouter from "./redemptions";
import reportsRouter from "./reports";
import settingsRouter from "./settings";
import printavoRouter from "./printavo";
import rewardsRouter from "./rewards";
import storageRouter from "./storage";
import emailsRouter from "./emails";
import heldEmailsRouter from "./heldEmails";
import { GetAuthMeResponse } from "@workspace/api-zod";
import { requireAuth, requireApprovedStaff, getStaffProfile } from "../middlewares/requireAuth";

const router: IRouter = Router();

/**
 * Deliberately public endpoints (no staff auth). Everything else requires a
 * signed-in staff member. Keep this list short and explicit:
 * - /healthz                      — deployment health checks
 * - GET /credits/check/:code      — customer-facing balance check (QR target)
 * - GET /credits/:id/certificate  — certificate PDF linked from customer emails
 * - GET /storage/public-objects/* — public assets
 * - GET /storage/objects/*        — ACL-gated objects (email images must load
 *                                   for customers; non-public objects still 403)
 */
const PUBLIC_GET_PATTERNS = [
  /^\/credits\/check\/[^/]+$/,
  /^\/credits\/\d+\/certificate$/,
  /^\/storage\/public-objects\//,
  /^\/storage\/objects\//,
];

router.use((req, res, next) => {
  if (req.path === "/healthz") return next();
  if (
    req.method === "GET" &&
    PUBLIC_GET_PATTERNS.some((p) => p.test(req.path))
  ) {
    return next();
  }
  return requireAuth(req, res, (err?: unknown) => {
    if (err) return next(err);
    // /auth/me must stay reachable for signed-in-but-unapproved users so the
    // frontend can show the "access pending" screen instead of the dashboard.
    if (req.path === "/auth/me") return next();
    return requireApprovedStaff(req, res, next);
  });
});

// Who am I, and am I approved staff? (Authenticated, but no approval needed.)
router.get("/auth/me", async (req, res) => {
  const profile = await getStaffProfile(req.userId!);
  res.json(GetAuthMeResponse.parse({
    userId: req.userId,
    email: profile.email ?? null,
    approved: profile.approved,
    role: profile.role,
    isAdmin: profile.role === "admin",
  }));
});

router.use(healthRouter);
router.use(customersRouter);
router.use(creditsRouter);
router.use(redemptionsRouter);
router.use(reportsRouter);
router.use(settingsRouter);
router.use(printavoRouter);
router.use(rewardsRouter);
router.use(storageRouter);
router.use(emailsRouter);
router.use(heldEmailsRouter);

export default router;
