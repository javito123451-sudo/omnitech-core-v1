import { Router, type IRouter } from "express";
import rateLimit from "express-rate-limit";
import type { Request } from "express";
import healthRouter from "./health";
import { clientsRouter } from "./clients";
import { appointmentsRouter } from "./appointments";
import { messagesRouter, conversationsHandler } from "./messages";
import { statsRouter } from "./stats";
import { chatRouter } from "./chat";
import { calendarAiRouter } from "./calendar-ai";
import { authRouter } from "./auth";
import { organizationsRouter } from "./organizations";
import { invitationsRouter } from "./invitations";
import { memoryRouter } from "./memory";
import { quotesRouter } from "./quotes";
import { executiveRouter } from "./executive";
import { whatsappRouter, whatsappWebhookRouter } from "./whatsapp";
import { metaLeadAdsRouter, metaLeadAdsWebhookRouter } from "./metaLeadAds";
import { telegramRouter, telegramWebhookRouter } from "./telegram";
import { trabajosBotWebhookRouter } from "./trabajosBotWebhook";
import { trabajosTgRouter } from "./trabajosTg";
import { integrationsRouter } from "./integrations";
import { requireAuth, resolveOrg } from "../middlewares/auth";
import { controlCenterRouter } from "./control-center";
import { importAiRouter } from "./import-ai";
import { requireModule } from "../middlewares/requireModule";
import { resolvePermissions } from "../middlewares/permissions";
import { backupRouter } from "./backup";
import { knowledgeBaseRouter } from "./knowledge-base";
import { docsRouter } from "./docs";
import { autopilotRouter } from "./autopilot";
import { accountingRouter, publicAccountingRouter } from "./accounting";
import { portalRouter } from "./portal";
import { diagnosticsRouter } from "./diagnostics";
import { dashboardRouter } from "./dashboard";
import { pipelineRouter } from "./pipeline";
import { onboardingRouter } from "./onboarding";
import { supportRouter } from "./support";
import { taxRouter } from "./tax";
import { marketingRouter } from "./marketing";
import { adsRouter } from "./ads";
import { leadsRouter } from "./leads";
import { missionsRouter } from "./missions";
import { publicLeadCaptureRouter } from "./publicLeadCapture";
import { publicDiagnosticLeadCaptureRouter } from "./publicDiagnosticLeadCapture";
import { aMedidaLeadsRouter } from "./aMedidaLeads";
import { timeRouter }  from "./time";
import { fleetRouter, fleetWebhookRouter } from "./fleet";
import { outreachWebhooksRouter } from "./outreachWebhooks";
import { outreachFollowupRouter } from "./outreachFollowup";
import { outreachBookingsRouter } from "./outreachBookings";
import { tallerRouter } from "./taller";
import { trabajosRouter } from "./trabajos";
import { notificationsRouter } from "./notifications";
import { aceRouter } from "./ace";
import { avaCoreRouter } from "./ava-core";
import { agentsRouter } from "./agents";
import { tasksRouter } from "./tasks";
import { internalCronRouter } from "./internalCron";
import { billingRouter } from "./billing";

const router: IRouter = Router();

router.use(healthRouter);
router.use("/internal/cron", internalCronRouter);
router.use("/auth", authRouter);

// ── Client portal — public GET endpoints (no Clerk auth on reads) ─────────────
// POST /portal/token uses its own requireAuth internally
router.use("/portal", portalRouter);

// Stripe Checkout and signed webhooks
router.use("/billing", billingRouter);

// ── Public invoice viewer — no auth, token-gated ──────────────────────────────
router.use("/accounting-public", publicAccountingRouter);

// ── Control Center — uses its own requireSuperAdmin middleware ─────────────────
router.use("/control-center", controlCenterRouter);
router.use("/backups", backupRouter);
router.use("/invitations", invitationsRouter);

// ── WhatsApp webhook — public (Meta calls this without auth) ──────────────────
router.use("/whatsapp", whatsappWebhookRouter);
// Meta Lead Ads — webhook público de leadgen (firma HMAC obligatoria, ver routes/metaLeadAds.ts)
router.use("/meta-leads", metaLeadAdsWebhookRouter);

// ── Telegram webhook — public (Telegram calls this without auth) ──────────────
router.use("/telegram", telegramWebhookRouter);
// Bot propio de Omni Trabajos — público (Telegram lo llama sin auth, secreto en la URL)
router.use("/trabajos-bot", trabajosBotWebhookRouter);
// Mini App de Omni Trabajos para técnicos sin cuenta — autenticada con initData
// de Telegram y una sesión firmada propia (no Clerk). Ver routes/trabajosTg.ts.
router.use("/trabajos-tg", trabajosTgRouter);

// ── Fleet delivery-status webhook — public (la app de reparto del cliente
// llama esto sin auth, con el secreto en la propia URL) ───────────────────────
router.use("/fleet", fleetWebhookRouter);

// ── OmniSeller Fase 5 — webhooks de Outreach (Resend) — public, autenticado
// por firma Svix (no por sesión) ───────────────────────────────────────────────
router.use("/outreach/webhooks", outreachWebhooksRouter);

// ── Public lead capture — formulario web de la landing, sin auth ──────────────
// Prefijo propio "/leads-public", NO "/leads": evitamos deliberadamente
// compartir path con el router interno de OmniLeads (más abajo, con auth +
// requireModule) para no depender del orden de montaje de dos router.use()
// sobre el mismo prefijo. Mismo patrón que /accounting-public vs /accounting.
const publicLeadCaptureLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Demasiadas solicitudes. Inténtalo de nuevo en un minuto." },
});
router.use("/leads-public", publicLeadCaptureLimiter, publicLeadCaptureRouter);

// Leads B2B del propio SaaS (info.omnitech-core.com) — bajo el mismo
// prefijo "/leads-public" para heredar su bypass de CORS (ver app.ts).
router.use("/leads-public/diagnostico", publicLeadCaptureLimiter, publicDiagnosticLeadCaptureRouter);

router.use(requireAuth, resolveOrg, resolvePermissions);

router.use("/organizations", organizationsRouter);
router.use("/clients",       clientsRouter);
router.use("/appointments",  appointmentsRouter);
router.use("/messages",      messagesRouter);
router.use("/notifications", notificationsRouter);
router.get("/conversations", conversationsHandler);
router.use("/stats",         requireModule("analytics"), statsRouter);

// ── Stricter rate limit for AI chat: 20 req/min keyed by org+user ────────────
const chatLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Límite de mensajes alcanzado. Espera un momento antes de continuar." },
  // Key by org+user for authenticated requests (bypasses IP-based limits per org)
  // validate.keyGeneratorIpFallback disabled because we key on orgId, not IP
  validate: { keyGeneratorIpFallback: false },
  keyGenerator: (req: Request) => {
    const r = req as Request & { orgId?: number; userId?: number };
    return r.orgId ? `org:${r.orgId}:uid:${r.userId ?? "anon"}` : (req.ip ?? "anon");
  },
});
router.use("/chat", chatLimiter);
router.use("/chat", chatRouter);

// ── Module-gated routes — requireModule enforces DB module_configs per org ────
router.use("/calendar-ai",   requireModule("crm"),            calendarAiRouter);
router.use("/memory",        requireModule("ai_agents"),       memoryRouter);
router.use("/quotes",        requireModule("crm"),             quotesRouter);
router.use("/executive",     requireModule("analytics"),       executiveRouter);
router.use("/whatsapp",      requireModule("whatsapp"),        whatsappRouter);
router.use("/telegram",      requireModule("ai_agents"),       telegramRouter);
router.use("/integrations",  requireModule("integrations"),    integrationsRouter);
router.use("/meta-lead-ads", requireModule("integrations"),    metaLeadAdsRouter);
router.use("/import",        requireModule("omni_import_ai"),  importAiRouter);
router.use("/knowledge-base",requireModule("knowledge_base"),   knowledgeBaseRouter);
router.use("/docs",          requireModule("omni_docs"),       docsRouter);
router.use("/autopilot",     requireModule("automations"),     autopilotRouter);
router.use("/accounting",    requireModule("omni_accounting"), accountingRouter);
router.use("/diagnostics",    requireModule("omni_diagnostics"), diagnosticsRouter);
router.use("/dashboard",      dashboardRouter);
router.use("/pipeline",       requireModule("crm"), pipelineRouter);
router.use("/onboarding",     onboardingRouter);
router.use("/support",        supportRouter);
router.use("/tax",            requireModule("omni_tax"), taxRouter);
router.use("/marketing",      requireModule("omni_marketing"), marketingRouter);
router.use("/ads",            requireModule("omni_ads"),       adsRouter);
router.use("/leads",          requireModule("omni_leads"),     leadsRouter);
// OmniSeller Fase 1 — Missions tiene su propio módulo ("omni_seller"),
// independiente de OmniLeads (omni_leads sigue gobernando solo leadsRouter).
// Decisión de arquitectura aprobada explícitamente (ver plan OmniSeller).
router.use("/missions",       requireModule("omni_seller"),    missionsRouter);
// OmniSeller Fase 6 — gestión de secuencias de Follow-up. Mismo módulo que
// Missions (omni_seller) y mismos permisos (omniseller.read/write) — ver
// cabecera de routes/outreachFollowup.ts.
router.use("/outreach/followups", requireModule("omni_seller"), outreachFollowupRouter);
// OmniSeller Fase 8 — booking desde OmniSeller reutilizando appointments/
// appointmentSkills.ts (ver cabecera de routes/outreachBookings.ts). Mismo
// módulo y mismos permisos que Missions/Follow-ups — omniseller.write, sin
// tocar los permisos calendar.* del sistema de citas tradicional.
router.use("/outreach/bookings", requireModule("omni_seller"), outreachBookingsRouter);
router.use("/a-medida-leads", requireModule("a_medida"),       aMedidaLeadsRouter);
router.use("/time",           requireModule("omni_time"),      timeRouter);
router.use("/fleet",          requireModule("omni_fleet"),     fleetRouter);
router.use("/taller",         requireModule("omni_taller"),    tallerRouter);
router.use("/trabajos",       requireModule("omni_trabajos"),  trabajosRouter);
router.use("/tasks",          requireModule("crm"),            tasksRouter);
router.use("/agents",         requireModule("omni_agent_factory"), agentsRouter);

// ── Ava Context Engine — lightweight context sync, no module gate ─────────
router.use("/ace", aceRouter);

// ── AVA CORE — shared engine for Ava Super Admin + Ava CRM, no module gate
// (Super Admin access is enforced inside the context router itself; CRM
// access relies on the same requireAuth/resolveOrg/resolvePermissions this
// router already ran above).
router.use("/ava-core", avaCoreRouter);

export default router;
