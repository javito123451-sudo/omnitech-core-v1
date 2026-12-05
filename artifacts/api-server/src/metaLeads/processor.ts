/**
 * Meta Lead Ads — procesamiento de un evento `leadgen`:
 *
 *   1. Resolver el tenant por page_id (org_integrations, slug "meta_lead_ads").
 *   2. Reservar el leadgen_id (INSERT … ON CONFLICT DO NOTHING) → idempotencia.
 *   3. Pedir el lead completo a la Graph API (con reintentos).
 *   4. Crear o reutilizar la ficha del CRM (dedupe por teléfono o email).
 *   5. Primer contacto por WhatsApp con plantilla APROBADA, solo con
 *      consentimiento (el lead nunca ha escrito al negocio → fuera de la
 *      ventana de 24 h solo se permiten plantillas).
 *
 * Cuando el lead responde, entra por el webhook de WhatsApp existente, que lo
 * asocia a esta ficha por teléfono, y AVA sigue su flujo normal hasta la cita.
 */

import {
  db,
  orgIntegrationsTable,
  organizationsTable,
  clientsTable,
  messagesTable,
  metaAdLeadsTable,
} from "@workspace/db";
import { and, eq, ne, sql } from "drizzle-orm";
import { logger } from "../lib/logger";
import { decryptCredentials, logIntegrationEvent } from "../utils/integrationCreds";
import { sendApprovedWhatsAppTemplate } from "../utils/approvedWhatsAppTemplates";
import { fetchLead } from "./graph";
import { formatAnswersForNotes, mapLeadFields, type LeadgenEvent } from "./mapper";

export const META_LEAD_ADS_SLUG = "meta_lead_ads";

export type ProcessResult =
  | { outcome: "no_connection" }
  | { outcome: "duplicate" }
  | { outcome: "fetch_failed"; leadId: number }
  | { outcome: "processed"; leadId: number; clientId: number; whatsappStatus: string };

export interface MetaLeadConnection {
  orgId: number;
  pageId: string;
  pageAccessToken: string;
  consentFieldKey: string | null;
}

export async function findConnectionByPageId(pageId: string): Promise<MetaLeadConnection | null> {
  const [row] = await db
    .select()
    .from(orgIntegrationsTable)
    .where(and(
      eq(orgIntegrationsTable.integrationSlug, META_LEAD_ADS_SLUG),
      eq(orgIntegrationsTable.externalId, pageId),
      ne(orgIntegrationsTable.status, "inactive"),
    ))
    .limit(1);
  if (!row?.credentialsEnc) return null;
  const creds = decryptCredentials(row.credentialsEnc);
  if (!creds["pageAccessToken"]) return null;
  let config: Record<string, unknown> = {};
  try { config = row.config ? (JSON.parse(row.config) as Record<string, unknown>) : {}; } catch { /* config corrupta → defaults */ }
  return {
    orgId: row.orgId,
    pageId,
    pageAccessToken: creds["pageAccessToken"],
    consentFieldKey: typeof config["consentFieldKey"] === "string" && config["consentFieldKey"] ? config["consentFieldKey"] : null,
  };
}

/** Busca una ficha existente del tenant por los últimos 9 dígitos del teléfono o por email. */
async function findExistingClient(orgId: number, phone: string | null, email: string | null) {
  if (phone) {
    const last9 = phone.replace(/\D/g, "").slice(-9);
    const [byPhone] = await db
      .select({ id: clientsTable.id, notes: clientsTable.notes })
      .from(clientsTable)
      .where(and(
        eq(clientsTable.orgId, orgId),
        sql`right(regexp_replace(coalesce(${clientsTable.phone}, ''), '\\D', '', 'g'), 9) = ${last9}`,
      ))
      .limit(1);
    if (byPhone) return byPhone;
  }
  if (email) {
    const [byEmail] = await db
      .select({ id: clientsTable.id, notes: clientsTable.notes })
      .from(clientsTable)
      .where(and(eq(clientsTable.orgId, orgId), sql`lower(${clientsTable.email}) = ${email.toLowerCase()}`))
      .limit(1);
    if (byEmail) return byEmail;
  }
  return null;
}

export async function processLeadgenEvent(event: LeadgenEvent): Promise<ProcessResult> {
  const conn = await findConnectionByPageId(event.pageId);
  if (!conn) {
    logger.warn({ pageId: event.pageId }, "[meta-leads] página sin conexión activa — evento descartado");
    return { outcome: "no_connection" };
  }
  const { orgId } = conn;

  // ── 2. Idempotencia: reservar el leadgen_id ────────────────────────────────
  const [reserved] = await db
    .insert(metaAdLeadsTable)
    .values({
      orgId,
      leadgenId: event.leadgenId,
      pageId: event.pageId,
      formId: event.formId ?? null,
      adId: event.adId ?? null,
      leadCreatedAt: event.createdTime ? new Date(event.createdTime * 1000) : null,
    })
    .onConflictDoNothing({ target: metaAdLeadsTable.leadgenId })
    .returning({ id: metaAdLeadsTable.id });

  if (!reserved) {
    logger.info({ orgId, leadgenId: event.leadgenId }, "[meta-leads] lead duplicado (Meta reenvió el evento) — ignorado");
    return { outcome: "duplicate" };
  }
  const leadId = reserved.id;

  // ── 3. Lead completo desde la Graph API ────────────────────────────────────
  let details;
  try {
    details = await fetchLead(event.leadgenId, conn.pageAccessToken);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db.update(metaAdLeadsTable)
      .set({ status: "error", errorMessage: `Graph API: ${message}`.slice(0, 500), updatedAt: new Date() })
      .where(eq(metaAdLeadsTable.id, leadId));
    logIntegrationEvent({
      orgId, integrationSlug: META_LEAD_ADS_SLUG, direction: "inbound", eventType: "lead_fetch_failed",
      status: "error", summary: `No se pudo leer el lead ${event.leadgenId}`, errorMessage: message,
    });
    logger.error({ orgId, leadgenId: event.leadgenId, err: message }, "[meta-leads] fallo al leer el lead de la Graph API");
    return { outcome: "fetch_failed", leadId };
  }

  const mapped = mapLeadFields(details, conn.consentFieldKey);
  const notesBlock = formatAnswersForNotes(mapped.answers, details.campaign_name, details.ad_name);
  const now = new Date();

  // ── 4. Ficha CRM ───────────────────────────────────────────────────────────
  const existing = await findExistingClient(orgId, mapped.phone, mapped.email);
  let clientId: number;
  if (existing) {
    await db.update(clientsTable)
      .set({
        notes: [existing.notes, `[${now.toISOString().slice(0, 10)}] ${notesBlock}`].filter(Boolean).join("\n\n"),
        updatedAt: now,
      })
      .where(eq(clientsTable.id, existing.id));
    clientId = existing.id;
  } else {
    const last4 = mapped.phone ? mapped.phone.slice(-4) : event.leadgenId.slice(-4);
    const [created] = await db.insert(clientsTable).values({
      orgId,
      name: mapped.fullName ?? `Lead anuncio ${last4}`,
      email: mapped.email ?? "",
      phone: mapped.phone,
      status: "lead",
      commercialStatus: "prospecto",
      fuenteLead: META_LEAD_ADS_SLUG,
      preferredChannel: "whatsapp",
      observaciones: notesBlock,
      notes: `${notesBlock}${mapped.whatsappConsent ? "\n[WHATSAPP_OPT_IN]" : ""}`,
    }).returning({ id: clientsTable.id });
    clientId = created.id;
  }

  await db.update(metaAdLeadsTable)
    .set({
      clientId,
      formId: details.form_id ?? event.formId ?? null,
      adId: details.ad_id ?? event.adId ?? null,
      adName: details.ad_name ?? null,
      adsetId: details.adset_id ?? null,
      campaignId: details.campaign_id ?? null,
      campaignName: details.campaign_name ?? null,
      fullName: mapped.fullName,
      phone: mapped.phone,
      email: mapped.email,
      answers: mapped.answers,
      whatsappConsent: mapped.whatsappConsent,
      leadCreatedAt: details.created_time ? new Date(details.created_time) : undefined,
      updatedAt: now,
    })
    .where(eq(metaAdLeadsTable.id, leadId));

  // ── 5. Primer contacto por WhatsApp ────────────────────────────────────────
  let whatsappStatus: string;
  if (!mapped.phone) {
    whatsappStatus = "no_phone";
  } else if (!mapped.whatsappConsent) {
    whatsappStatus = "no_consent";
  } else {
    const [org] = await db.select({ name: organizationsTable.name }).from(organizationsTable)
      .where(eq(organizationsTable.id, orgId)).limit(1);
    const firstName = (mapped.fullName ?? "").split(" ")[0] || "hola";
    let sent = false;
    try {
      sent = await sendApprovedWhatsAppTemplate(orgId, mapped.phone, "ad_lead_welcome", [firstName, org?.name ?? ""]);
    } catch (err) {
      logger.warn({ orgId, leadId, err }, "[meta-leads] error enviando la plantilla de WhatsApp");
    }
    whatsappStatus = sent ? "sent" : "not_sent";
  }

  const contacted = whatsappStatus === "sent";
  const contactAt = new Date();
  await db.update(metaAdLeadsTable)
    .set({
      status: contacted ? "contacted" : "pending_contact",
      whatsappStatus,
      firstContactAt: contacted ? contactAt : null,
      updatedAt: contactAt,
    })
    .where(eq(metaAdLeadsTable.id, leadId));

  if (contacted) {
    await db.update(clientsTable)
      .set({ firstContactAt: contactAt, lastContactAt: contactAt, updatedAt: contactAt })
      .where(eq(clientsTable.id, clientId));
    await db.insert(messagesTable).values({
      orgId,
      clientId,
      content: "[Plantilla de bienvenida enviada automáticamente — lead de anuncio de Meta]",
      direction: "outbound",
      channel: "whatsapp",
      isAi: false,
      status: "sent",
    }).catch((err) => logger.warn({ err, leadId }, "[meta-leads] no se pudo registrar el mensaje saliente"));
  }

  logIntegrationEvent({
    orgId,
    integrationSlug: META_LEAD_ADS_SLUG,
    direction: "inbound",
    eventType: "lead_received",
    status: "processed",
    summary: `Nuevo lead de anuncio${details.campaign_name ? ` (${details.campaign_name})` : ""} → cliente #${clientId}, WhatsApp: ${whatsappStatus}`,
  });
  logger.info({ orgId, leadId, clientId, whatsappStatus, deduplicated: !!existing }, "[meta-leads] lead procesado");

  return { outcome: "processed", leadId, clientId, whatsappStatus };
}
