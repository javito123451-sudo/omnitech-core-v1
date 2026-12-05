/**
 * Meta Lead Ads — leads recibidos desde formularios de anuncios de
 * Facebook/Instagram (webhook `leadgen` de la página del tenant).
 *
 * La conexión por tenant (page_id + page access token cifrado) vive en
 * `org_integrations` con integration_slug = "meta_lead_ads" — mismo patrón que
 * WhatsApp/Telegram. Esta tabla guarda cada lead recibido:
 *   - `leadgen_id` ÚNICO → idempotencia: Meta reenvía eventos y nunca debe
 *     crearse dos veces el mismo lead.
 *   - `client_id` → ficha CRM (clients) creada o reutilizada para el lead.
 *   - estado del primer contacto por WhatsApp (plantilla aprobada).
 */

import {
  pgTable, serial, integer, text, jsonb, boolean, timestamp, index, uniqueIndex,
} from "drizzle-orm/pg-core";
import { organizationsTable } from "./organizations";
import { clientsTable } from "./clients";

export const metaAdLeadsTable = pgTable("meta_ad_leads", {
  id:             serial("id").primaryKey(),
  orgId:          integer("org_id").notNull().references(() => organizationsTable.id, { onDelete: "cascade" }),
  clientId:       integer("client_id").references(() => clientsTable.id, { onDelete: "set null" }),

  // Identificadores de Meta
  leadgenId:      text("leadgen_id").notNull(),
  pageId:         text("page_id").notNull(),
  formId:         text("form_id"),
  adId:           text("ad_id"),
  adName:         text("ad_name"),
  adsetId:        text("adset_id"),
  campaignId:     text("campaign_id"),
  campaignName:   text("campaign_name"),

  // Datos del lead
  fullName:       text("full_name"),
  phone:          text("phone"),          // E.164 (+34...)
  email:          text("email"),
  answers:        jsonb("answers").notNull().default({}),   // resto de respuestas del formulario
  whatsappConsent: boolean("whatsapp_consent").notNull().default(false),

  // Estado del procesamiento / primer contacto
  // new → contacted | pending_contact | error
  status:         text("status").notNull().default("new"),
  // not_requested | sent | not_sent | no_consent | no_phone
  whatsappStatus: text("whatsapp_status").notNull().default("not_requested"),
  errorMessage:   text("error_message"),

  leadCreatedAt:  timestamp("lead_created_at"),            // created_time de Meta
  receivedAt:     timestamp("received_at").notNull().defaultNow(),
  firstContactAt: timestamp("first_contact_at"),
  updatedAt:      timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("meta_ad_leads_leadgen_id_uq").on(t.leadgenId),
  index("meta_ad_leads_org_id_idx").on(t.orgId),
  index("meta_ad_leads_client_id_idx").on(t.clientId),
  index("meta_ad_leads_org_received_idx").on(t.orgId, t.receivedAt),
]);

export type MetaAdLead = typeof metaAdLeadsTable.$inferSelect;
export type InsertMetaAdLead = typeof metaAdLeadsTable.$inferInsert;
