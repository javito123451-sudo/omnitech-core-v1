/**
 * Omni Trabajos — fichas de trabajo (órdenes de trabajo tipo tarjeta) para
 * negocios de servicios a domicilio: montajes, reformas, instalaciones…
 *
 * Una ficha (work_order) lleva: equipo asignado, hora y dirección, cliente
 * del CRM o invitado (mismo patrón que appointments), checklists, adjuntos
 * (enlaces o archivos) y un registro de actividad que solo escribe el
 * backend. Los técnicos (rol "tecnico") solo ven las fichas de los equipos
 * de los que son miembros.
 *
 * Los archivos se guardan en base64 en work_order_attachments.file_data
 * (mismo enfoque que tax_documents): sin bucket externo; el contrato de
 * descarga (/attachments/:id/file) permite migrar a un bucket más adelante.
 */

import {
  pgTable, serial, integer, text, timestamp, boolean, jsonb, index, uniqueIndex, primaryKey,
} from "drizzle-orm/pg-core";
import { organizationsTable, usersTable } from "./organizations";
import { clientsTable } from "./clients";

export const workTeamsTable = pgTable("work_teams", {
  id:        serial("id").primaryKey(),
  orgId:     integer("org_id").notNull().references(() => organizationsTable.id, { onDelete: "cascade" }),
  name:      text("name").notNull(),
  color:     text("color").notNull().default("#3b82f6"),
  // Grupo de Telegram del equipo (avisos de asignación). Se vincula con un
  // código de un solo uso que el bot del workspace recibe por /vincular o /start.
  telegramChatId:            text("telegram_chat_id"),
  telegramChatTitle:         text("telegram_chat_title"),
  telegramLinkedAt:          timestamp("telegram_linked_at", { withTimezone: true }),
  telegramLinkCode:          text("telegram_link_code"),
  telegramLinkCodeExpiresAt: timestamp("telegram_link_code_expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("idx_work_teams_org").on(t.orgId),
  uniqueIndex("uq_work_teams_telegram_link_code").on(t.telegramLinkCode),
]);

/**
 * Ajustes de avisos de Omni Trabajos por workspace:
 *  - Bot propio de Trabajos (opcional): si está, todos los avisos y vinculaciones
 *    van por él y no por el bot de AVA. Token cifrado; webhook con secreto propio.
 *  - Chat donde el responsable recibe los avisos que no son de un equipo
 *    (p. ej. «trabajo completado»).
 */
export const workNotifySettingsTable = pgTable("work_notify_settings", {
  orgId:                     integer("org_id").primaryKey().references(() => organizationsTable.id, { onDelete: "cascade" }),
  botTokenEnc:               text("bot_token_enc"),
  botUsername:               text("bot_username"),
  botWebhookSecret:          text("bot_webhook_secret"),
  adminChatId:               text("admin_chat_id"),
  adminChatTitle:            text("admin_chat_title"),
  adminLinkedAt:             timestamp("admin_linked_at", { withTimezone: true }),
  adminLinkCode:             text("admin_link_code"),
  adminLinkCodeExpiresAt:    timestamp("admin_link_code_expires_at", { withTimezone: true }),
  updatedAt:                 timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("uq_work_notify_admin_link_code").on(t.adminLinkCode),
  uniqueIndex("uq_work_notify_bot_webhook_secret").on(t.botWebhookSecret),
]);

export const workTeamMembersTable = pgTable("work_team_members", {
  teamId: integer("team_id").notNull().references(() => workTeamsTable.id, { onDelete: "cascade" }),
  userId: integer("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
}, (t) => [
  primaryKey({ columns: [t.teamId, t.userId] }),
  index("idx_work_team_members_user").on(t.userId),
]);

/**
 * Técnicos de campo SIN cuenta de OmniTech: se dan de alta con nombre y teléfono
 * y se identifican por su Telegram (código W-XXXXXX de un solo uso que el bot de
 * Trabajos recibe por «/start»). Trabajan las fichas desde la Mini App de Telegram
 * con los mismos permisos que el rol "tecnico" (solo las fichas de sus equipos).
 */
export const workTechniciansTable = pgTable("work_technicians", {
  id:                 serial("id").primaryKey(),
  orgId:              integer("org_id").notNull().references(() => organizationsTable.id, { onDelete: "cascade" }),
  name:               text("name").notNull(),
  phone:              text("phone"),
  telegramUserId:     text("telegram_user_id"),
  telegramUsername:   text("telegram_username"),
  telegramLinkedAt:   timestamp("telegram_linked_at", { withTimezone: true }),
  linkCode:           text("link_code"),
  linkCodeExpiresAt:  timestamp("link_code_expires_at", { withTimezone: true }),
  active:             boolean("active").notNull().default(true),
  createdAt:          timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("idx_work_technicians_org").on(t.orgId),
  uniqueIndex("uq_work_technicians_link_code").on(t.linkCode),
  uniqueIndex("uq_work_technicians_org_tg_user").on(t.orgId, t.telegramUserId),
]);

export const workTeamTechniciansTable = pgTable("work_team_technicians", {
  teamId:       integer("team_id").notNull().references(() => workTeamsTable.id, { onDelete: "cascade" }),
  technicianId: integer("technician_id").notNull().references(() => workTechniciansTable.id, { onDelete: "cascade" }),
}, (t) => [
  primaryKey({ columns: [t.teamId, t.technicianId] }),
  index("idx_work_team_technicians_tech").on(t.technicianId),
]);

export const workOrdersTable = pgTable("work_orders", {
  id:             serial("id").primaryKey(),
  orgId:          integer("org_id").notNull().references(() => organizationsTable.id, { onDelete: "cascade" }),
  title:          text("title").notNull(),
  // pendiente -> programado -> en_curso -> (bloqueado) -> completado | cancelado
  status:         text("status").notNull().default("pendiente"),
  scheduledAt:    timestamp("scheduled_at", { withTimezone: true }),
  durationMin:    integer("duration_min"),
  address:        text("address"),
  clientId:       integer("client_id").references(() => clientsTable.id, { onDelete: "set null" }),
  guestName:      text("guest_name"),
  guestPhone:     text("guest_phone"),
  assignedTeamId: integer("assigned_team_id").references(() => workTeamsTable.id, { onDelete: "set null" }),
  notes:          text("notes"),
  createdBy:      integer("created_by").references(() => usersTable.id, { onDelete: "set null" }),
  completedAt:    timestamp("completed_at", { withTimezone: true }),
  createdAt:      timestamp("created_at").notNull().defaultNow(),
  updatedAt:      timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  index("idx_work_orders_org_status").on(t.orgId, t.status),
  index("idx_work_orders_org_scheduled").on(t.orgId, t.scheduledAt),
  index("idx_work_orders_team").on(t.assignedTeamId),
]);

export const workOrderChecklistsTable = pgTable("work_order_checklists", {
  id:          serial("id").primaryKey(),
  workOrderId: integer("work_order_id").notNull().references(() => workOrdersTable.id, { onDelete: "cascade" }),
  title:       text("title").notNull().default("Checklist"),
  position:    integer("position").notNull().default(0),
  createdAt:   timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("idx_work_order_checklists_order").on(t.workOrderId)]);

export const workOrderChecklistItemsTable = pgTable("work_order_checklist_items", {
  id:          serial("id").primaryKey(),
  checklistId: integer("checklist_id").notNull().references(() => workOrderChecklistsTable.id, { onDelete: "cascade" }),
  text:        text("text").notNull(),
  done:        boolean("done").notNull().default(false),
  doneBy:      integer("done_by").references(() => usersTable.id, { onDelete: "set null" }),
  doneByTechnicianId: integer("done_by_technician_id").references(() => workTechniciansTable.id, { onDelete: "set null" }),
  doneAt:      timestamp("done_at", { withTimezone: true }),
  position:    integer("position").notNull().default(0),
}, (t) => [index("idx_work_order_items_checklist").on(t.checklistId)]);

export const workOrderAttachmentsTable = pgTable("work_order_attachments", {
  id:          serial("id").primaryKey(),
  workOrderId: integer("work_order_id").notNull().references(() => workOrdersTable.id, { onDelete: "cascade" }),
  kind:        text("kind").notNull(), // link | file
  title:       text("title").notNull(),
  url:         text("url"),            // solo kind=link
  mime:        text("mime"),
  sizeBytes:   integer("size_bytes"),
  fileData:    text("file_data"),      // base64, solo kind=file — nunca se devuelve en listados
  uploadedBy:  integer("uploaded_by").references(() => usersTable.id, { onDelete: "set null" }),
  uploadedByTechnicianId: integer("uploaded_by_technician_id").references(() => workTechniciansTable.id, { onDelete: "set null" }),
  createdAt:   timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("idx_work_order_attachments_order").on(t.workOrderId)]);

export const workOrderActivityTable = pgTable("work_order_activity", {
  id:          serial("id").primaryKey(),
  workOrderId: integer("work_order_id").notNull().references(() => workOrdersTable.id, { onDelete: "cascade" }),
  actorUserId: integer("actor_user_id").references(() => usersTable.id, { onDelete: "set null" }),
  actorTechnicianId: integer("actor_technician_id").references(() => workTechniciansTable.id, { onDelete: "set null" }),
  action:      text("action").notNull(),
  payload:     jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
  createdAt:   timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("idx_work_order_activity_order").on(t.workOrderId, t.createdAt)]);

export type WorkOrder = typeof workOrdersTable.$inferSelect;
export type WorkTeam = typeof workTeamsTable.$inferSelect;
export type WorkTechnician = typeof workTechniciansTable.$inferSelect;

export const WORK_ORDER_STATUSES = [
  "pendiente", "programado", "en_curso", "bloqueado", "completado", "cancelado",
] as const;

export const WORK_ACTIVITY_ACTIONS = [
  "created", "updated", "status_changed", "assigned", "rescheduled",
  "checklist_added", "checklist_removed", "item_added", "item_removed", "item_checked", "item_unchecked",
  "attachment_added", "attachment_removed", "comment",
] as const;

/** Plantillas de checklist predefinidas (se aplican al crear la ficha). */
export const WORK_CHECKLIST_TEMPLATES: Record<string, { label: string; items: string[] }> = {
  montaje_cocina: {
    label: "Montaje de cocina",
    items: [
      "Verificar medidas con el plano",
      "Comprobar que están todas las piezas del pedido",
      "Nivelar y fijar muebles bajos",
      "Colgar y fijar muebles altos",
      "Montar encimera y cortes",
      "Instalar electrodomésticos",
      "Ajustar puertas y cajones",
      "Limpieza final y retirada de embalajes",
    ],
  },
  lavadero: {
    label: "Lavadero",
    items: [
      "Refuerzo de pared",
      "Cambiar a enchufes dobles",
      "Cambiar llave de agua fría a doble (fregadero y lavadora)",
      "Corte de rodapié para acoplar el panel al suelo",
    ],
  },
  armario: {
    label: "Montaje de armario",
    items: [
      "Montar estructura",
      "Anclar a pared",
      "Montar puertas y ajustar bisagras",
      "Montar interiores (baldas, barras, cajones)",
      "Retirada de embalajes",
    ],
  },
};
