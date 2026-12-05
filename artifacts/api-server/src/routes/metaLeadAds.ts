/**
 * Meta Lead Ads — rutas.
 *
 *  Públicas (sin auth, las llama Meta):
 *    GET  /api/meta-leads/webhook   verificación del webhook (hub.challenge)
 *    POST /api/meta-leads/webhook   eventos `leadgen` (firma X-Hub-Signature-256 OBLIGATORIA)
 *
 *  Privadas (auth + org + módulo integrations):
 *    POST   /api/meta-lead-ads/connect      conectar página (page_id + page access token)
 *    GET    /api/meta-lead-ads/status       estado de la conexión (sin secretos)
 *    GET    /api/meta-lead-ads/stats        resumen: leads, % contactados, % respondieron, % con cita
 *    DELETE /api/meta-lead-ads/disconnect   desconectar
 *
 * Variables de entorno:
 *    META_APP_SECRET            (ya existente) — firma HMAC de los webhooks de Meta
 *    META_LEADS_VERIFY_TOKEN    token de verificación del webhook de leadgen
 *    META_GRAPH_VERSION         versión de la Graph API (por defecto v25.0)
 *    WHATSAPP_TEMPLATE_AD_LEAD_WELCOME  nombre de la plantilla aprobada del primer mensaje
 */

import { Router, type Request } from "express";
import {
  db,
  orgIntegrationsTable,
  metaAdLeadsTable,
  messagesTable,
  appointmentsTable,
} from "@workspace/db";
import { and, desc, eq, gte, ne, sql } from "drizzle-orm";
import { logger } from "../lib/logger";
import { encryptCredentials, decryptCredentials, logIntegrationEvent } from "../utils/integrationCreds";
import { requirePermission } from "../middlewares/permissions";
import { extractLeadgenEvents, verifyMetaSignature, type MetaLeadgenWebhookPayload } from "../metaLeads/mapper";
import { fetchPage, subscribePageToLeadgen, unsubscribePage, MetaGraphError } from "../metaLeads/graph";
import { processLeadgenEvent, META_LEAD_ADS_SLUG } from "../metaLeads/processor";

// ═══════════════════════════════════════════════════════════════════════════
// Webhook público
// ═══════════════════════════════════════════════════════════════════════════

export const metaLeadAdsWebhookRouter = Router();

metaLeadAdsWebhookRouter.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  const expected = process.env.META_LEADS_VERIFY_TOKEN;

  if (mode === "subscribe" && expected && typeof token === "string" && token === expected && typeof challenge === "string") {
    logger.info("[meta-leads] webhook verificado por Meta");
    res.status(200).send(challenge);
    return;
  }
  logger.warn({ configured: !!expected }, "[meta-leads] verificación de webhook rechazada");
  res.sendStatus(403);
});

metaLeadAdsWebhookRouter.post("/webhook", (req, res) => {
  const appSecret = process.env.META_APP_SECRET;
  if (!appSecret) {
    // A diferencia del webhook antiguo de WhatsApp, aquí NUNCA se procesa sin firma.
    logger.error("[meta-leads] META_APP_SECRET no configurado — evento rechazado");
    res.sendStatus(403);
    return;
  }
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  const signature = req.headers["x-hub-signature-256"] as string | undefined;
  if (!verifyMetaSignature(rawBody, signature, appSecret)) {
    logger.warn("[meta-leads] firma inválida — evento rechazado");
    res.sendStatus(401);
    return;
  }

  // Meta exige un 200 inmediato; el procesamiento va en segundo plano.
  res.sendStatus(200);

  const events = extractLeadgenEvents(req.body as MetaLeadgenWebhookPayload);
  if (!events.length) return;

  void (async () => {
    for (const event of events) {
      try {
        await processLeadgenEvent(event);
      } catch (err) {
        logger.error({ err, leadgenId: event.leadgenId, pageId: event.pageId }, "[meta-leads] error procesando el lead");
      }
    }
  })();
});

// ═══════════════════════════════════════════════════════════════════════════
// Administración por tenant (requiere auth — montado tras requireAuth/resolveOrg)
// ═══════════════════════════════════════════════════════════════════════════

export const metaLeadAdsRouter = Router();

async function getConnection(orgId: number) {
  const [row] = await db
    .select()
    .from(orgIntegrationsTable)
    .where(and(eq(orgIntegrationsTable.orgId, orgId), eq(orgIntegrationsTable.integrationSlug, META_LEAD_ADS_SLUG)))
    .limit(1);
  return row ?? null;
}

// ── POST /connect ─────────────────────────────────────────────────────────────
metaLeadAdsRouter.post("/connect", requirePermission("integrations.write"), async (req, res) => {
  const orgId = req.orgId!;
  const body = (req.body ?? {}) as { pageId?: unknown; pageAccessToken?: unknown; consentFieldKey?: unknown };
  const pageId = typeof body.pageId === "string" ? body.pageId.trim() : "";
  const pageAccessToken = typeof body.pageAccessToken === "string" ? body.pageAccessToken.trim() : "";
  const consentFieldKey = typeof body.consentFieldKey === "string" && body.consentFieldKey.trim() ? body.consentFieldKey.trim() : null;

  if (!/^\d{5,30}$/.test(pageId) || pageAccessToken.length < 20) {
    res.status(400).json({ error: "invalid_input", message: "Indica un pageId numérico y un page access token válido." });
    return;
  }

  try {
    // Una página solo puede pertenecer a un tenant.
    const [taken] = await db
      .select({ orgId: orgIntegrationsTable.orgId })
      .from(orgIntegrationsTable)
      .where(and(
        eq(orgIntegrationsTable.integrationSlug, META_LEAD_ADS_SLUG),
        eq(orgIntegrationsTable.externalId, pageId),
        ne(orgIntegrationsTable.orgId, orgId),
        ne(orgIntegrationsTable.status, "inactive"),
      ))
      .limit(1);
    if (taken) {
      res.status(409).json({ error: "page_already_connected", message: "Esta página ya está conectada a otro workspace." });
      return;
    }

    const page = await fetchPage(pageId, pageAccessToken);
    await subscribePageToLeadgen(pageId, pageAccessToken);

    const now = new Date();
    const values = {
      status: "connected",
      externalId: pageId,
      displayName: page.name ?? pageId,
      credentialsEnc: encryptCredentials({ pageAccessToken }),
      config: JSON.stringify({ consentFieldKey }),
      errorMessage: null,
      lastSyncedAt: now,
      updatedAt: now,
    };
    const existing = await getConnection(orgId);
    if (existing) {
      await db.update(orgIntegrationsTable).set(values).where(eq(orgIntegrationsTable.id, existing.id));
    } else {
      await db.insert(orgIntegrationsTable).values({ orgId, integrationSlug: META_LEAD_ADS_SLUG, ...values });
    }

    logIntegrationEvent({
      orgId, integrationSlug: META_LEAD_ADS_SLUG, direction: "outbound", eventType: "page_connected",
      summary: `Página "${page.name ?? pageId}" conectada y suscrita a leadgen`,
    });
    res.json({ connected: true, pageId, pageName: page.name ?? null, consentFieldKey });
  } catch (err) {
    const message = err instanceof MetaGraphError ? err.message : "Error inesperado";
    logger.warn({ orgId, err: err instanceof Error ? err.message : err }, "[meta-leads] fallo al conectar la página");
    res.status(err instanceof MetaGraphError ? 400 : 500).json({ error: "connect_failed", message });
  }
});

// ── GET /status ───────────────────────────────────────────────────────────────
metaLeadAdsRouter.get("/status", requirePermission("integrations.read"), async (req, res) => {
  try {
    const row = await getConnection(req.orgId!);
    let config: Record<string, unknown> = {};
    try { config = row?.config ? (JSON.parse(row.config) as Record<string, unknown>) : {}; } catch { /* ignore */ }
    res.json({
      connected: !!row && row.status !== "inactive" && !!row.credentialsEnc,
      status: row?.status ?? "inactive",
      pageId: row?.externalId ?? null,
      pageName: row?.displayName ?? null,
      consentFieldKey: (config["consentFieldKey"] as string | null | undefined) ?? null,
      lastSyncedAt: row?.lastSyncedAt?.toISOString() ?? null,
      errorMessage: row?.errorMessage ?? null,
      setup: {
        webhookPath: "/api/meta-leads/webhook",
        verifyTokenConfigured: !!process.env.META_LEADS_VERIFY_TOKEN,
        appSecretConfigured: !!process.env.META_APP_SECRET,
        whatsappTemplateConfigured: !!process.env.WHATSAPP_TEMPLATE_AD_LEAD_WELCOME,
      },
    });
  } catch (err) {
    logger.error({ err }, "[meta-leads] error en /status");
    res.status(500).json({ error: "internal_error" });
  }
});

// ── GET /stats?days=30 ────────────────────────────────────────────────────────
metaLeadAdsRouter.get("/stats", requirePermission("integrations.read"), async (req, res) => {
  const orgId = req.orgId!;
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
  const since = new Date(Date.now() - days * 86_400_000);
  try {
    const [summary] = await db
      .select({
        total: sql<number>`count(*)::int`,
        contacted: sql<number>`count(*) filter (where ${metaAdLeadsTable.whatsappStatus} = 'sent')::int`,
        pending: sql<number>`count(*) filter (where ${metaAdLeadsTable.status} = 'pending_contact')::int`,
        errors: sql<number>`count(*) filter (where ${metaAdLeadsTable.status} = 'error')::int`,
        responded: sql<number>`count(*) filter (where exists (
          select 1 from ${messagesTable}
          where ${messagesTable.clientId} = ${metaAdLeadsTable.clientId}
            and ${messagesTable.orgId} = ${metaAdLeadsTable.orgId}
            and ${messagesTable.direction} = 'inbound'
            and ${messagesTable.createdAt} >= ${metaAdLeadsTable.receivedAt}))::int`,
        withAppointment: sql<number>`count(*) filter (where exists (
          select 1 from ${appointmentsTable}
          where ${appointmentsTable.clientId} = ${metaAdLeadsTable.clientId}
            and ${appointmentsTable.orgId} = ${metaAdLeadsTable.orgId}
            and ${appointmentsTable.createdAt} >= ${metaAdLeadsTable.receivedAt}))::int`,
        avgFirstContactSeconds: sql<number | null>`round(avg(extract(epoch from (${metaAdLeadsTable.firstContactAt} - ${metaAdLeadsTable.receivedAt}))))::int`,
      })
      .from(metaAdLeadsTable)
      .where(and(eq(metaAdLeadsTable.orgId, orgId), gte(metaAdLeadsTable.receivedAt, since)));

    const recent = await db
      .select({
        id: metaAdLeadsTable.id,
        clientId: metaAdLeadsTable.clientId,
        fullName: metaAdLeadsTable.fullName,
        campaignName: metaAdLeadsTable.campaignName,
        status: metaAdLeadsTable.status,
        whatsappStatus: metaAdLeadsTable.whatsappStatus,
        receivedAt: metaAdLeadsTable.receivedAt,
        firstContactAt: metaAdLeadsTable.firstContactAt,
      })
      .from(metaAdLeadsTable)
      .where(eq(metaAdLeadsTable.orgId, orgId))
      .orderBy(desc(metaAdLeadsTable.receivedAt))
      .limit(20);

    const total = summary?.total ?? 0;
    const pct = (n: number) => (total ? Math.round((n / total) * 100) : 0);
    res.json({
      days,
      total,
      contacted: summary?.contacted ?? 0,
      contactedPct: pct(summary?.contacted ?? 0),
      responded: summary?.responded ?? 0,
      respondedPct: pct(summary?.responded ?? 0),
      withAppointment: summary?.withAppointment ?? 0,
      withAppointmentPct: pct(summary?.withAppointment ?? 0),
      pendingContact: summary?.pending ?? 0,
      errors: summary?.errors ?? 0,
      avgFirstContactSeconds: summary?.avgFirstContactSeconds ?? null,
      recent,
    });
  } catch (err) {
    logger.error({ err, orgId }, "[meta-leads] error en /stats");
    res.status(500).json({ error: "internal_error" });
  }
});

// ── DELETE /disconnect ────────────────────────────────────────────────────────
metaLeadAdsRouter.delete("/disconnect", requirePermission("integrations.write"), async (req, res) => {
  const orgId = req.orgId!;
  try {
    const row = await getConnection(orgId);
    if (!row) {
      res.json({ disconnected: true });
      return;
    }
    if (row.credentialsEnc && row.externalId) {
      const token = decryptCredentials(row.credentialsEnc)["pageAccessToken"];
      if (token) {
        await unsubscribePage(row.externalId, token).catch((err) =>
          logger.warn({ orgId, err: err instanceof Error ? err.message : err }, "[meta-leads] no se pudo desuscribir la página (se desconecta igualmente)"),
        );
      }
    }
    await db.update(orgIntegrationsTable)
      .set({ status: "inactive", credentialsEnc: null, updatedAt: new Date() })
      .where(eq(orgIntegrationsTable.id, row.id));
    logIntegrationEvent({ orgId, integrationSlug: META_LEAD_ADS_SLUG, direction: "outbound", eventType: "page_disconnected", summary: "Página desconectada" });
    res.json({ disconnected: true });
  } catch (err) {
    logger.error({ err, orgId }, "[meta-leads] error en /disconnect");
    res.status(500).json({ error: "internal_error" });
  }
});
