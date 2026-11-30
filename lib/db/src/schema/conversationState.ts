/**
 * AVA — estado por conversación de canal externo (WhatsApp / Telegram).
 *
 * Una fila por (org, canal, external_id) — external_id es el teléfono en
 * WhatsApp y el chat_id en Telegram, igual que messages.external_id.
 *
 * `mode` decide qué "personalidad" y qué catálogo de skills usa AVA con esa
 * persona:
 *   - "commercial"  → asistente comercial normal (comportamiento de siempre).
 *   - "recruitment" → modo reclutamiento (candidatos a ayudante de montador).
 * El modo persiste entre mensajes: una vez que un candidato menciona el
 * puesto, el resto de la conversación sigue en reclutamiento aunque no
 * repita las palabras clave.
 *
 * `data` guarda datos propios del modo (en reclutamiento: la ficha del
 * candidato y si ya se avisó a Paco), sin crear nada en el CRM.
 */

import { pgTable, serial, integer, text, timestamp, jsonb, uniqueIndex } from "drizzle-orm/pg-core";
import { organizationsTable } from "./organizations";

export const avaConversationStateTable = pgTable("ava_conversation_state", {
  id:         serial("id").primaryKey(),
  orgId:      integer("org_id").notNull().references(() => organizationsTable.id, { onDelete: "cascade" }),
  channel:    text("channel").notNull(),
  externalId: text("external_id").notNull(),
  mode:       text("mode").notNull().default("commercial"),
  data:       jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
  createdAt:  timestamp("created_at").notNull().defaultNow(),
  updatedAt:  timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("ava_conversation_state_org_channel_external_uq").on(t.orgId, t.channel, t.externalId),
]);

export type AvaConversationState = typeof avaConversationStateTable.$inferSelect;
