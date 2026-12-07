/**
 * Omni Trabajos — fichas de trabajo (montajes, reformas, instalaciones).
 *
 * Permisos:
 *   trabajos.read     ver fichas
 *   trabajos.execute  marcar checklist, añadir ítems, subir adjuntos, comentar
 *                     y mover el estado operativo (en curso / bloqueado / completado)
 *   trabajos.write    gestión completa (crear, editar, asignar, borrar, equipos)
 *
 * Quien NO tiene trabajos.write (p. ej. rol "tecnico") solo ve y toca las fichas
 * asignadas a un equipo del que es miembro. El filtro se aplica aquí, en
 * backend, en TODOS los endpoints — la UI solo refleja lo que esto permite.
 *
 * work_order_activity se escribe exclusivamente desde este router, en la misma
 * transacción que la mutación que registra.
 */
import { Router, type Request } from "express";
import multer from "multer";
import {
  db, workOrdersTable, workTeamsTable, workTeamMembersTable, workOrderChecklistsTable,
  workTechniciansTable, workTeamTechniciansTable,
  workOrderChecklistItemsTable, workOrderAttachmentsTable, workOrderActivityTable,
  clientsTable, usersTable, orgMembersTable, WORK_ORDER_STATUSES, WORK_CHECKLIST_TEMPLATES,
} from "@workspace/db";
import { and, asc, desc, eq, gte, ilike, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import { requirePermission, hasPermission } from "../middlewares/permissions";
import { logAudit } from "../utils/auditLogger";
import {
  notifyWork, buildWorkNotifyMessage, sendTelegramHtml, getBotUsername, getOrgTelegramToken,
  createTeamLinkCode, createAdminLinkCode, getTrabajosBot, setTrabajosBot, removeTrabajosBot, publicAppUrl,
  createTechnicianLinkCode,
  type WorkNotifyEvent,
} from "../services/trabajosTelegram";
import { workNotifySettingsTable } from "@workspace/db";

export const trabajosRouter = Router();

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Status = (typeof WORK_ORDER_STATUSES)[number];

/** Estados que puede fijar alguien con trabajos.execute pero sin trabajos.write. */
const FIELD_STATUSES: readonly Status[] = ["en_curso", "bloqueado", "completado"];

const ALLOWED_MIME = new Set([
  "application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif",
]);
const MAX_FILE_BYTES = 10 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES },
  fileFilter(_req, file, cb) {
    if (ALLOWED_MIME.has(file.mimetype)) cb(null, true);
    else cb(new Error("invalid_file_type"));
  },
});

// ── Helpers ──────────────────────────────────────────────────────────────────

const isStatus = (v: unknown): v is Status => typeof v === "string" && (WORK_ORDER_STATUSES as readonly string[]).includes(v);
const toInt = (v: unknown): number | null => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const str = (v: unknown, max = 2000): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const escapeLike = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);
const canManage = (req: Request) => hasPermission(req, "trabajos.write");

function parseDate(v: unknown): Date | null | undefined {
  if (v === null || v === "") return null;
  if (v === undefined) return undefined;
  if (typeof v !== "string") return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function isHttpUrl(v: string): boolean {
  try { const u = new URL(v); return u.protocol === "https:" || u.protocol === "http:"; } catch { return false; }
}

/** Equipos del usuario actual dentro de este workspace. */
async function myTeamIds(req: Request): Promise<number[]> {
  // Técnico sin cuenta (Mini App de Telegram): sus equipos vienen de work_team_technicians.
  if (req.trabajosTechnicianId) {
    const rows = await db
      .select({ id: workTeamsTable.id })
      .from(workTeamTechniciansTable)
      .innerJoin(workTeamsTable, eq(workTeamTechniciansTable.teamId, workTeamsTable.id))
      .where(and(eq(workTeamTechniciansTable.technicianId, req.trabajosTechnicianId), eq(workTeamsTable.orgId, req.orgId!)));
    return rows.map((r) => r.id);
  }
  if (!req.userId) return [];
  const rows = await db
    .select({ id: workTeamsTable.id })
    .from(workTeamMembersTable)
    .innerJoin(workTeamsTable, eq(workTeamMembersTable.teamId, workTeamsTable.id))
    .where(and(eq(workTeamMembersTable.userId, req.userId), eq(workTeamsTable.orgId, req.orgId!)));
  return rows.map((r) => r.id);
}

/**
 * Condición de visibilidad de fichas para la petición actual:
 * gestores ven todo el workspace; el resto, solo las de sus equipos.
 */
async function visibilityWhere(req: Request): Promise<SQL | null> {
  const orgCond = eq(workOrdersTable.orgId, req.orgId!);
  if (canManage(req)) return orgCond;
  const teams = await myTeamIds(req);
  if (teams.length === 0) return null; // no ve nada
  return and(orgCond, inArray(workOrdersTable.assignedTeamId, teams))!;
}

async function loadVisibleOrder(req: Request, orderId: number) {
  const where = await visibilityWhere(req);
  if (!where) return null;
  const [row] = await db.select().from(workOrdersTable).where(and(where, eq(workOrdersTable.id, orderId)));
  return row ?? null;
}

async function orderIdForChecklist(checklistId: number): Promise<number | null> {
  const [r] = await db.select({ id: workOrderChecklistsTable.workOrderId }).from(workOrderChecklistsTable).where(eq(workOrderChecklistsTable.id, checklistId));
  return r?.id ?? null;
}
async function orderIdForItem(itemId: number): Promise<number | null> {
  const [r] = await db
    .select({ id: workOrderChecklistsTable.workOrderId })
    .from(workOrderChecklistItemsTable)
    .innerJoin(workOrderChecklistsTable, eq(workOrderChecklistItemsTable.checklistId, workOrderChecklistsTable.id))
    .where(eq(workOrderChecklistItemsTable.id, itemId));
  return r?.id ?? null;
}
async function orderIdForAttachment(attachmentId: number): Promise<number | null> {
  const [r] = await db.select({ id: workOrderAttachmentsTable.workOrderId }).from(workOrderAttachmentsTable).where(eq(workOrderAttachmentsTable.id, attachmentId));
  return r?.id ?? null;
}

/** Autor de una acción: usuario con cuenta o técnico de Telegram. */
const actor = (req: Request) => ({ actorUserId: req.userId ?? null, actorTechnicianId: req.trabajosTechnicianId ?? null });

async function logActivity(tx: Tx, req: Request, workOrderId: number, action: string, payload: Record<string, unknown> = {}) {
  await tx.insert(workOrderActivityTable).values({ workOrderId, ...actor(req), action, payload });
  await tx.update(workOrdersTable).set({ updatedAt: new Date() }).where(eq(workOrdersTable.id, workOrderId));
}

async function teamBelongsToOrg(orgId: number, teamId: number): Promise<boolean> {
  const [t] = await db.select({ id: workTeamsTable.id }).from(workTeamsTable).where(and(eq(workTeamsTable.id, teamId), eq(workTeamsTable.orgId, orgId)));
  return !!t;
}
async function clientBelongsToOrg(orgId: number, clientId: number): Promise<boolean> {
  const [c] = await db.select({ id: clientsTable.id }).from(clientsTable).where(and(eq(clientsTable.id, clientId), eq(clientsTable.orgId, orgId)));
  return !!c;
}

async function openItemsCount(orderId: number): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(workOrderChecklistItemsTable)
    .innerJoin(workOrderChecklistsTable, eq(workOrderChecklistItemsTable.checklistId, workOrderChecklistsTable.id))
    .where(and(eq(workOrderChecklistsTable.workOrderId, orderId), eq(workOrderChecklistItemsTable.done, false)));
  return r?.n ?? 0;
}

// ── Meta ─────────────────────────────────────────────────────────────────────

trabajosRouter.get("/meta", requirePermission("trabajos.read"), async (req, res) => {
  const teams = canManage(req)
    ? await db.select({ id: workTeamsTable.id, name: workTeamsTable.name, color: workTeamsTable.color }).from(workTeamsTable).where(eq(workTeamsTable.orgId, req.orgId!)).orderBy(asc(workTeamsTable.name))
    : await (async () => {
        const ids = await myTeamIds(req);
        return ids.length
          ? db.select({ id: workTeamsTable.id, name: workTeamsTable.name, color: workTeamsTable.color }).from(workTeamsTable).where(inArray(workTeamsTable.id, ids)).orderBy(asc(workTeamsTable.name))
          : [];
      })();
  res.json({
    statuses: WORK_ORDER_STATUSES,
    templates: Object.entries(WORK_CHECKLIST_TEMPLATES).map(([key, t]) => ({ key, label: t.label, items: t.items })),
    teams,
    canManage: canManage(req),
    canExecute: hasPermission(req, "trabajos.execute"),
    userId: req.userId ?? null,
    technicianId: req.trabajosTechnicianId ?? null,
  });
});

// ── Equipos ──────────────────────────────────────────────────────────────────

trabajosRouter.get("/teams", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const teams = await db.select().from(workTeamsTable).where(eq(workTeamsTable.orgId, orgId)).orderBy(asc(workTeamsTable.name));
  const ids = teams.map((t) => t.id);
  const members = ids.length
    ? await db
        .select({ teamId: workTeamMembersTable.teamId, userId: usersTable.id, name: usersTable.name, email: usersTable.email })
        .from(workTeamMembersTable)
        .innerJoin(usersTable, eq(workTeamMembersTable.userId, usersTable.id))
        .where(inArray(workTeamMembersTable.teamId, ids))
    : [];
  const techs = ids.length
    ? await db.select({ teamId: workTeamTechniciansTable.teamId, id: workTechniciansTable.id, name: workTechniciansTable.name, linked: sql<boolean>`${workTechniciansTable.telegramUserId} is not null` })
        .from(workTeamTechniciansTable)
        .innerJoin(workTechniciansTable, eq(workTeamTechniciansTable.technicianId, workTechniciansTable.id))
        .where(inArray(workTeamTechniciansTable.teamId, ids))
    : [];
  const now = Date.now();
  res.json(teams.map((t) => ({
    id: t.id, orgId: t.orgId, name: t.name, color: t.color, createdAt: t.createdAt,
    technicians: techs.filter((x) => x.teamId === t.id).map(({ teamId: _t, ...x }) => x),
    telegram: {
      linked: !!t.telegramChatId,
      chatTitle: t.telegramChatTitle,
      linkedAt: t.telegramLinkedAt,
      pendingCode: t.telegramLinkCode && t.telegramLinkCodeExpiresAt && t.telegramLinkCodeExpiresAt.getTime() > now ? t.telegramLinkCode : null,
    },
    members: members.filter((m) => m.teamId === t.id).map(({ teamId: _t, ...m }) => m),
  })));
});

/** Personas del workspace asignables a equipos. */
trabajosRouter.get("/members", requirePermission("trabajos.write"), async (req, res) => {
  const rows = await db
    .select({ userId: usersTable.id, name: usersTable.name, email: usersTable.email, role: orgMembersTable.role })
    .from(orgMembersTable)
    .innerJoin(usersTable, eq(orgMembersTable.userId, usersTable.id))
    .where(and(eq(orgMembersTable.orgId, req.orgId!), eq(orgMembersTable.isSuspended, false)))
    .orderBy(asc(usersTable.name));
  res.json(rows);
});

async function validMemberIds(orgId: number, raw: unknown): Promise<number[] | null> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const ids = [...new Set(raw.map(toInt).filter((n): n is number => n !== null))];
  if (ids.length === 0) return [];
  const rows = await db.select({ userId: orgMembersTable.userId }).from(orgMembersTable)
    .where(and(eq(orgMembersTable.orgId, orgId), inArray(orgMembersTable.userId, ids)));
  return rows.length === ids.length ? ids : null;
}

async function validTechnicianIds(orgId: number, raw: unknown): Promise<number[] | null> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const ids = [...new Set(raw.map(toInt).filter((n): n is number => n !== null))];
  if (ids.length === 0) return [];
  const rows = await db.select({ id: workTechniciansTable.id }).from(workTechniciansTable)
    .where(and(eq(workTechniciansTable.orgId, orgId), inArray(workTechniciansTable.id, ids)));
  return rows.length === ids.length ? ids : null;
}

async function validTeamIds(orgId: number, raw: unknown): Promise<number[] | null> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const ids = [...new Set(raw.map(toInt).filter((n): n is number => n !== null))];
  if (ids.length === 0) return [];
  const rows = await db.select({ id: workTeamsTable.id }).from(workTeamsTable)
    .where(and(eq(workTeamsTable.orgId, orgId), inArray(workTeamsTable.id, ids)));
  return rows.length === ids.length ? ids : null;
}

trabajosRouter.post("/teams", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const name = str(req.body?.name, 80);
  if (!name) { res.status(400).json({ error: "name_required" }); return; }
  const color = typeof req.body?.color === "string" && /^#[0-9a-fA-F]{6}$/.test(req.body.color) ? req.body.color : "#3b82f6";
  const memberIds = await validMemberIds(orgId, req.body?.memberIds);
  if (!memberIds) { res.status(400).json({ error: "invalid_members" }); return; }
  const technicianIds = await validTechnicianIds(orgId, req.body?.technicianIds);
  if (!technicianIds) { res.status(400).json({ error: "invalid_members" }); return; }
  const team = await db.transaction(async (tx) => {
    const [t] = await tx.insert(workTeamsTable).values({ orgId, name, color }).returning();
    if (memberIds.length) await tx.insert(workTeamMembersTable).values(memberIds.map((userId) => ({ teamId: t!.id, userId })));
    if (technicianIds.length) await tx.insert(workTeamTechniciansTable).values(technicianIds.map((technicianId) => ({ teamId: t!.id, technicianId })));
    return t!;
  });
  res.status(201).json(team);
});

trabajosRouter.patch("/teams/:id", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const id = toInt(req.params["id"]);
  if (!id || !(await teamBelongsToOrg(orgId, id))) { res.status(404).json({ error: "team_not_found" }); return; }
  const name = req.body?.name !== undefined ? str(req.body.name, 80) : undefined;
  if (name === null) { res.status(400).json({ error: "name_required" }); return; }
  const color = typeof req.body?.color === "string" && /^#[0-9a-fA-F]{6}$/.test(req.body.color) ? req.body.color : undefined;
  const memberIds = req.body?.memberIds !== undefined ? await validMemberIds(orgId, req.body.memberIds) : undefined;
  if (memberIds === null) { res.status(400).json({ error: "invalid_members" }); return; }
  const technicianIds = req.body?.technicianIds !== undefined ? await validTechnicianIds(orgId, req.body.technicianIds) : undefined;
  if (technicianIds === null) { res.status(400).json({ error: "invalid_members" }); return; }
  await db.transaction(async (tx) => {
    if (name || color) await tx.update(workTeamsTable).set({ ...(name ? { name } : {}), ...(color ? { color } : {}) }).where(eq(workTeamsTable.id, id));
    if (memberIds) {
      await tx.delete(workTeamMembersTable).where(eq(workTeamMembersTable.teamId, id));
      if (memberIds.length) await tx.insert(workTeamMembersTable).values(memberIds.map((userId) => ({ teamId: id, userId })));
    }
    if (technicianIds) {
      await tx.delete(workTeamTechniciansTable).where(eq(workTeamTechniciansTable.teamId, id));
      if (technicianIds.length) await tx.insert(workTeamTechniciansTable).values(technicianIds.map((technicianId) => ({ teamId: id, technicianId })));
    }
  });
  res.json({ ok: true });
});

trabajosRouter.delete("/teams/:id", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const id = toInt(req.params["id"]);
  if (!id || !(await teamBelongsToOrg(orgId, id))) { res.status(404).json({ error: "team_not_found" }); return; }
  await db.delete(workTeamsTable).where(eq(workTeamsTable.id, id));
  res.json({ ok: true });
});

// ── Telegram: vinculación de grupos de equipo y chat del responsable ─────────

trabajosRouter.get("/telegram/status", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const bot = await getTrabajosBot(orgId);
  const botUsername = bot ? await getBotUsername(orgId) : null;
  const [s] = await db.select().from(workNotifySettingsTable).where(eq(workNotifySettingsTable.orgId, orgId));
  const now = Date.now();
  res.json({
    botConfigured: !!bot,
    botSource: bot?.source ?? null, // "trabajos" = bot propio · "ava" = el de AVA
    botUsername,
    admin: {
      linked: !!s?.adminChatId,
      chatTitle: s?.adminChatTitle ?? null,
      linkedAt: s?.adminLinkedAt ?? null,
      pendingCode: s?.adminLinkCode && s.adminLinkCodeExpiresAt && s.adminLinkCodeExpiresAt.getTime() > now ? s.adminLinkCode : null,
    },
  });
});

/** Configura (o cambia) el bot propio de Trabajos con el token de @BotFather. */
trabajosRouter.put("/telegram/bot", requirePermission("trabajos.write"), async (req, res) => {
  const token = typeof req.body?.token === "string" ? req.body.token : "";
  const r = await setTrabajosBot(req.orgId!, token, publicAppUrl());
  if (!r.ok) { res.status(400).json({ error: r.error, detail: r.detail }); return; }
  await logAudit({ actorClerkId: req.clerkUserId!, action: "trabajos_bot_set", resource: "work_notify_settings", resourceId: String(req.orgId), orgId: req.orgId!, details: { username: r.username }, req });
  res.json(r);
});

/** Deja de usar el bot propio: Trabajos vuelve al bot de AVA. */
trabajosRouter.delete("/telegram/bot", requirePermission("trabajos.write"), async (req, res) => {
  const r = await removeTrabajosBot(req.orgId!);
  await logAudit({ actorClerkId: req.clerkUserId!, action: "trabajos_bot_removed", resource: "work_notify_settings", resourceId: String(req.orgId), orgId: req.orgId!, details: {}, req });
  res.json({ ok: true, ...r });
});

async function linkPayload(orgId: number, code: string, expiresAt: Date, kind: "group" | "private") {
  const botUsername = await getBotUsername(orgId);
  return {
    code, expiresAt, botUsername,
    command: `/vincular ${code}`,
    url: botUsername ? `https://t.me/${botUsername}?${kind === "group" ? "startgroup" : "start"}=${code}` : null,
  };
}

trabajosRouter.post("/teams/:id/telegram/link", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const id = toInt(req.params["id"]);
  if (!id || !(await teamBelongsToOrg(orgId, id))) { res.status(404).json({ error: "team_not_found" }); return; }
  if (!(await getOrgTelegramToken(orgId))) { res.status(409).json({ error: "telegram_not_configured" }); return; }
  const { code, expiresAt } = await createTeamLinkCode(id);
  res.json(await linkPayload(orgId, code, expiresAt, "group"));
});

trabajosRouter.delete("/teams/:id/telegram", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const id = toInt(req.params["id"]);
  if (!id || !(await teamBelongsToOrg(orgId, id))) { res.status(404).json({ error: "team_not_found" }); return; }
  await db.update(workTeamsTable).set({ telegramChatId: null, telegramChatTitle: null, telegramLinkedAt: null, telegramLinkCode: null, telegramLinkCodeExpiresAt: null })
    .where(eq(workTeamsTable.id, id));
  res.json({ ok: true });
});

trabajosRouter.post("/teams/:id/telegram/test", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const id = toInt(req.params["id"]);
  const [team] = id ? await db.select().from(workTeamsTable).where(and(eq(workTeamsTable.id, id), eq(workTeamsTable.orgId, orgId))) : [];
  if (!team) { res.status(404).json({ error: "team_not_found" }); return; }
  if (!team.telegramChatId) { res.status(409).json({ error: "telegram_not_linked" }); return; }
  const r = await sendTelegramHtml(orgId, team.telegramChatId, `🔔 Prueba de avisos de Omni Trabajos para <b>${team.name.replace(/[<>&]/g, "")}</b>. ¡Funciona!`, `trabajos: prueba ${team.name}`);
  if (!r.ok) { res.status(502).json({ error: "telegram_send_failed", detail: r.error }); return; }
  res.json({ ok: true });
});

trabajosRouter.post("/telegram/admin/link", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  if (!(await getOrgTelegramToken(orgId))) { res.status(409).json({ error: "telegram_not_configured" }); return; }
  const { code, expiresAt } = await createAdminLinkCode(orgId);
  res.json(await linkPayload(orgId, code, expiresAt, "private"));
});

trabajosRouter.delete("/telegram/admin", requirePermission("trabajos.write"), async (req, res) => {
  await db.update(workNotifySettingsTable).set({ adminChatId: null, adminChatTitle: null, adminLinkedAt: null, adminLinkCode: null, adminLinkCodeExpiresAt: null, updatedAt: new Date() })
    .where(eq(workNotifySettingsTable.orgId, req.orgId!));
  res.json({ ok: true });
});

trabajosRouter.post("/telegram/admin/test", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const [s] = await db.select().from(workNotifySettingsTable).where(eq(workNotifySettingsTable.orgId, orgId));
  if (!s?.adminChatId) { res.status(409).json({ error: "telegram_not_linked" }); return; }
  const r = await sendTelegramHtml(orgId, s.adminChatId, "🔔 Prueba: aquí recibirás los trabajos completados.", "trabajos: prueba admin");
  if (!r.ok) { res.status(502).json({ error: "telegram_send_failed", detail: r.error }); return; }
  res.json({ ok: true });
});

// ── Técnicos sin cuenta (Telegram) ───────────────────────────────────────────

const onlyDigits = (v: string) => v.replace(/\D/g, "");

/** Enlace de alta del técnico: abre el bot de Trabajos con «/start W-XXXXXX». */
async function technicianLinkPayload(orgId: number, tech: { name: string; phone: string | null }, code: string, expiresAt: Date) {
  const botUsername = await getBotUsername(orgId);
  const url = botUsername ? `https://t.me/${botUsername}?start=${code}` : null;
  const text = `Hola ${tech.name.split(" ")[0]}, para ver tus trabajos en Telegram abre este enlace y pulsa «Iniciar»: ${url ?? `(escribe /start ${code} al bot)`}`;
  const digits = tech.phone ? onlyDigits(tech.phone) : "";
  const waPhone = digits.length === 9 ? `34${digits}` : digits; // móvil español sin prefijo
  return {
    code, expiresAt, botUsername, url,
    whatsappUrl: `https://wa.me/${waPhone}?text=${encodeURIComponent(text)}`,
    message: text,
  };
}

trabajosRouter.get("/technicians", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const techs = await db.select().from(workTechniciansTable).where(eq(workTechniciansTable.orgId, orgId)).orderBy(asc(workTechniciansTable.name));
  const ids = techs.map((t) => t.id);
  const links = ids.length
    ? await db.select({ technicianId: workTeamTechniciansTable.technicianId, teamId: workTeamsTable.id, teamName: workTeamsTable.name, color: workTeamsTable.color })
        .from(workTeamTechniciansTable).innerJoin(workTeamsTable, eq(workTeamTechniciansTable.teamId, workTeamsTable.id))
        .where(inArray(workTeamTechniciansTable.technicianId, ids))
    : [];
  const now = Date.now();
  res.json(techs.map((t) => ({
    id: t.id, name: t.name, phone: t.phone, active: t.active, createdAt: t.createdAt,
    telegram: {
      linked: !!t.telegramUserId, username: t.telegramUsername, linkedAt: t.telegramLinkedAt,
      pendingCode: t.linkCode && t.linkCodeExpiresAt && t.linkCodeExpiresAt.getTime() > now ? t.linkCode : null,
    },
    teams: links.filter((l) => l.technicianId === t.id).map((l) => ({ id: l.teamId, name: l.teamName, color: l.color })),
  })));
});

trabajosRouter.post("/technicians", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const name = str(req.body?.name, 80);
  if (!name) { res.status(400).json({ error: "name_required" }); return; }
  const phone = str(req.body?.phone, 30);
  const teamIds = await validTeamIds(orgId, req.body?.teamIds);
  if (!teamIds) { res.status(404).json({ error: "team_not_found" }); return; }
  const tech = await db.transaction(async (tx) => {
    const [t] = await tx.insert(workTechniciansTable).values({ orgId, name, phone }).returning();
    if (teamIds.length) await tx.insert(workTeamTechniciansTable).values(teamIds.map((teamId) => ({ teamId, technicianId: t!.id })));
    return t!;
  });
  const { code, expiresAt } = await createTechnicianLinkCode(tech.id);
  res.status(201).json({ id: tech.id, name: tech.name, phone: tech.phone, link: await technicianLinkPayload(orgId, tech, code, expiresAt) });
});

async function loadTechnician(orgId: number, raw: unknown) {
  const id = toInt(raw);
  if (!id) return null;
  const [t] = await db.select().from(workTechniciansTable).where(and(eq(workTechniciansTable.id, id), eq(workTechniciansTable.orgId, orgId)));
  return t ?? null;
}

trabajosRouter.patch("/technicians/:id", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const tech = await loadTechnician(orgId, req.params["id"]);
  if (!tech) { res.status(404).json({ error: "not_found" }); return; }
  const b = (req.body ?? {}) as Record<string, unknown>;
  const name = b["name"] !== undefined ? str(b["name"], 80) : undefined;
  if (name === null) { res.status(400).json({ error: "name_required" }); return; }
  const teamIds = b["teamIds"] !== undefined ? await validTeamIds(orgId, b["teamIds"]) : undefined;
  if (teamIds === null) { res.status(404).json({ error: "team_not_found" }); return; }
  await db.transaction(async (tx) => {
    const patch: Partial<typeof workTechniciansTable.$inferInsert> = {};
    if (name) patch.name = name;
    if (b["phone"] !== undefined) patch.phone = str(b["phone"], 30);
    if (typeof b["active"] === "boolean") patch.active = b["active"];
    if (Object.keys(patch).length) await tx.update(workTechniciansTable).set(patch).where(eq(workTechniciansTable.id, tech.id));
    if (teamIds) {
      await tx.delete(workTeamTechniciansTable).where(eq(workTeamTechniciansTable.technicianId, tech.id));
      if (teamIds.length) await tx.insert(workTeamTechniciansTable).values(teamIds.map((teamId) => ({ teamId, technicianId: tech.id })));
    }
  });
  res.json({ ok: true });
});

/** Nuevo enlace de alta (caduca en 7 días). */
trabajosRouter.post("/technicians/:id/link", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const tech = await loadTechnician(orgId, req.params["id"]);
  if (!tech) { res.status(404).json({ error: "not_found" }); return; }
  if (!(await getOrgTelegramToken(orgId))) { res.status(409).json({ error: "telegram_not_configured" }); return; }
  const { code, expiresAt } = await createTechnicianLinkCode(tech.id);
  res.json(await technicianLinkPayload(orgId, tech, code, expiresAt));
});

/** Desvincula su Telegram (p. ej. cambió de móvil). Su sesión deja de valer al momento. */
trabajosRouter.delete("/technicians/:id/telegram", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const tech = await loadTechnician(orgId, req.params["id"]);
  if (!tech) { res.status(404).json({ error: "not_found" }); return; }
  await db.update(workTechniciansTable).set({ telegramUserId: null, telegramUsername: null, telegramLinkedAt: null }).where(eq(workTechniciansTable.id, tech.id));
  res.json({ ok: true });
});

trabajosRouter.delete("/technicians/:id", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const tech = await loadTechnician(orgId, req.params["id"]);
  if (!tech) { res.status(404).json({ error: "not_found" }); return; }
  await db.delete(workTechniciansTable).where(eq(workTechniciansTable.id, tech.id));
  await logAudit({ actorClerkId: req.clerkUserId!, action: "work_technician_deleted", resource: "work_technician", resourceId: String(tech.id), orgId, details: { name: tech.name }, req });
  res.json({ ok: true });
});

// ── Clientes (buscador para el alta) ─────────────────────────────────────────

trabajosRouter.get("/clients", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const q = typeof req.query["q"] === "string" ? req.query["q"].trim() : "";
  const like = `%${escapeLike(q)}%`;
  const where = q
    ? and(eq(clientsTable.orgId, orgId), or(ilike(clientsTable.name, like), ilike(clientsTable.phone, like), ilike(clientsTable.email, like)))
    : eq(clientsTable.orgId, orgId);
  const rows = await db.select({ id: clientsTable.id, name: clientsTable.name, phone: clientsTable.phone, email: clientsTable.email })
    .from(clientsTable).where(where).orderBy(clientsTable.name).limit(20);
  res.json(rows);
});

// ── Fichas: listado ──────────────────────────────────────────────────────────

trabajosRouter.get("/orders", requirePermission("trabajos.read"), async (req, res) => {
  const base = await visibilityWhere(req);
  if (!base) { res.json([]); return; }

  const conds: SQL[] = [base];
  const status = req.query["status"];
  if (typeof status === "string" && status) {
    if (!isStatus(status)) { res.status(400).json({ error: "invalid_status" }); return; }
    conds.push(eq(workOrdersTable.status, status));
  }
  const teamId = toInt(req.query["teamId"]);
  if (teamId) conds.push(eq(workOrdersTable.assignedTeamId, teamId));
  const from = parseDate(req.query["from"]);
  const to = parseDate(req.query["to"]);
  if (from) conds.push(gte(workOrdersTable.scheduledAt, from));
  if (to) conds.push(lte(workOrdersTable.scheduledAt, to));
  if (req.query["mine"] === "1") {
    const mine = await myTeamIds(req);
    if (!mine.length) { res.json([]); return; }
    conds.push(inArray(workOrdersTable.assignedTeamId, mine));
  }
  const q = typeof req.query["q"] === "string" ? req.query["q"].trim() : "";
  if (q) {
    const like = `%${escapeLike(q)}%`;
    conds.push(or(ilike(workOrdersTable.title, like), ilike(workOrdersTable.address, like), ilike(clientsTable.name, like), ilike(workOrdersTable.guestName, like))!);
  }

  const rows = await db
    .select({
      id: workOrdersTable.id,
      title: workOrdersTable.title,
      status: workOrdersTable.status,
      scheduledAt: workOrdersTable.scheduledAt,
      durationMin: workOrdersTable.durationMin,
      address: workOrdersTable.address,
      clientId: workOrdersTable.clientId,
      clientName: clientsTable.name,
      guestName: workOrdersTable.guestName,
      assignedTeamId: workOrdersTable.assignedTeamId,
      teamName: workTeamsTable.name,
      teamColor: workTeamsTable.color,
      updatedAt: workOrdersTable.updatedAt,
      itemsTotal: sql<number>`(select count(*)::int from work_order_checklist_items i join work_order_checklists c on c.id = i.checklist_id where c.work_order_id = ${workOrdersTable.id})`,
      itemsDone: sql<number>`(select count(*)::int from work_order_checklist_items i join work_order_checklists c on c.id = i.checklist_id where c.work_order_id = ${workOrdersTable.id} and i.done)`,
      attachmentsCount: sql<number>`(select count(*)::int from work_order_attachments a where a.work_order_id = ${workOrdersTable.id})`,
    })
    .from(workOrdersTable)
    .leftJoin(clientsTable, eq(workOrdersTable.clientId, clientsTable.id))
    .leftJoin(workTeamsTable, eq(workOrdersTable.assignedTeamId, workTeamsTable.id))
    .where(and(...conds))
    .orderBy(sql`${workOrdersTable.scheduledAt} asc nulls last`, desc(workOrdersTable.createdAt))
    .limit(500);

  res.json(rows);
});

// ── Fichas: detalle ──────────────────────────────────────────────────────────

trabajosRouter.get("/orders/:id", requirePermission("trabajos.read"), async (req, res) => {
  const id = toInt(req.params["id"]);
  const order = id ? await loadVisibleOrder(req, id) : null;
  if (!order) { res.status(404).json({ error: "not_found" }); return; }

  const [client] = order.clientId
    ? await db.select({ id: clientsTable.id, name: clientsTable.name, phone: clientsTable.phone, email: clientsTable.email }).from(clientsTable).where(eq(clientsTable.id, order.clientId))
    : [];
  const [team] = order.assignedTeamId
    ? await db.select({ id: workTeamsTable.id, name: workTeamsTable.name, color: workTeamsTable.color }).from(workTeamsTable).where(eq(workTeamsTable.id, order.assignedTeamId))
    : [];

  const checklists = await db.select().from(workOrderChecklistsTable)
    .where(eq(workOrderChecklistsTable.workOrderId, order.id)).orderBy(asc(workOrderChecklistsTable.position), asc(workOrderChecklistsTable.id));
  const items = checklists.length
    ? await db.select().from(workOrderChecklistItemsTable)
        .where(inArray(workOrderChecklistItemsTable.checklistId, checklists.map((c) => c.id)))
        .orderBy(asc(workOrderChecklistItemsTable.position), asc(workOrderChecklistItemsTable.id))
    : [];

  const attachments = await db
    .select({
      id: workOrderAttachmentsTable.id, kind: workOrderAttachmentsTable.kind, title: workOrderAttachmentsTable.title,
      url: workOrderAttachmentsTable.url, mime: workOrderAttachmentsTable.mime, sizeBytes: workOrderAttachmentsTable.sizeBytes,
      uploadedBy: workOrderAttachmentsTable.uploadedBy, uploadedByTechnicianId: workOrderAttachmentsTable.uploadedByTechnicianId,
      createdAt: workOrderAttachmentsTable.createdAt,
    })
    .from(workOrderAttachmentsTable)
    .where(eq(workOrderAttachmentsTable.workOrderId, order.id))
    .orderBy(desc(workOrderAttachmentsTable.createdAt));

  const activity = await db
    .select({
      id: workOrderActivityTable.id, action: workOrderActivityTable.action, payload: workOrderActivityTable.payload,
      createdAt: workOrderActivityTable.createdAt,
      actorName: sql<string | null>`coalesce(${usersTable.name}, ${workTechniciansTable.name})`,
      actorEmail: usersTable.email,
    })
    .from(workOrderActivityTable)
    .leftJoin(usersTable, eq(workOrderActivityTable.actorUserId, usersTable.id))
    .leftJoin(workTechniciansTable, eq(workOrderActivityTable.actorTechnicianId, workTechniciansTable.id))
    .where(eq(workOrderActivityTable.workOrderId, order.id))
    .orderBy(desc(workOrderActivityTable.createdAt))
    .limit(200);

  res.json({
    ...order,
    client: client ?? null,
    team: team ?? null,
    checklists: checklists.map((c) => ({ ...c, items: items.filter((i) => i.checklistId === c.id) })),
    attachments: attachments.map(({ uploadedByTechnicianId, ...a }) => ({
      ...a,
      mine: req.trabajosTechnicianId ? uploadedByTechnicianId === req.trabajosTechnicianId : !!req.userId && a.uploadedBy === req.userId,
    })),
    activity,
  });
});

// ── Fichas: alta / edición / borrado ─────────────────────────────────────────

trabajosRouter.post("/orders", requirePermission("trabajos.write"), async (req, res) => {
  const orgId = req.orgId!;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const title = str(b["title"], 200);
  if (!title) { res.status(400).json({ error: "title_required" }); return; }
  const status = b["status"] === undefined ? undefined : b["status"];
  if (status !== undefined && !isStatus(status)) { res.status(400).json({ error: "invalid_status" }); return; }
  const scheduledAt = parseDate(b["scheduledAt"]);
  if (b["scheduledAt"] !== undefined && scheduledAt === undefined) { res.status(400).json({ error: "invalid_date" }); return; }
  const durationMin = b["durationMin"] == null ? null : toInt(b["durationMin"]);
  const clientId = b["clientId"] == null ? null : toInt(b["clientId"]);
  if (clientId && !(await clientBelongsToOrg(orgId, clientId))) { res.status(404).json({ error: "client_not_found" }); return; }
  const teamId = b["assignedTeamId"] == null ? null : toInt(b["assignedTeamId"]);
  if (teamId && !(await teamBelongsToOrg(orgId, teamId))) { res.status(404).json({ error: "team_not_found" }); return; }
  const templateKey = typeof b["template"] === "string" ? b["template"] : null;
  const template = templateKey ? WORK_CHECKLIST_TEMPLATES[templateKey] : undefined;
  if (templateKey && !template) { res.status(400).json({ error: "invalid_template" }); return; }
  const extraItems = Array.isArray(b["checklistItems"]) ? (b["checklistItems"] as unknown[]).map((x) => str(x, 300)).filter((x): x is string => !!x) : [];

  const finalStatus: Status = status ?? (scheduledAt ? "programado" : "pendiente");

  const order = await db.transaction(async (tx) => {
    const [o] = await tx.insert(workOrdersTable).values({
      orgId, title, status: finalStatus,
      scheduledAt: scheduledAt ?? null, durationMin,
      address: str(b["address"], 300),
      clientId,
      guestName: clientId ? null : str(b["guestName"], 120),
      guestPhone: clientId ? null : str(b["guestPhone"], 40),
      assignedTeamId: teamId,
      notes: str(b["notes"], 5000),
      createdBy: req.userId ?? null,
    }).returning();
    await tx.insert(workOrderActivityTable).values({ workOrderId: o!.id, ...actor(req), action: "created", payload: { title } });

    const items = [...(template?.items ?? []), ...extraItems];
    if (items.length) {
      const [cl] = await tx.insert(workOrderChecklistsTable).values({ workOrderId: o!.id, title: template?.label ?? "Checklist" }).returning();
      await tx.insert(workOrderChecklistItemsTable).values(items.map((text, position) => ({ checklistId: cl!.id, text, position })));
      await tx.insert(workOrderActivityTable).values({ workOrderId: o!.id, ...actor(req), action: "checklist_added", payload: { title: cl!.title } });
    }
    return o!;
  });

  await logAudit({ actorClerkId: req.clerkUserId!, action: "work_order_created", resource: "work_order", resourceId: String(order.id), orgId, details: { title }, req });
  if (order.assignedTeamId) void notifyWork(orgId, [{ kind: "assigned", orderId: order.id, teamId: order.assignedTeamId }]);
  res.status(201).json(order);
});

trabajosRouter.patch("/orders/:id", requirePermission("trabajos.execute"), async (req, res) => {
  const orgId = req.orgId!;
  const id = toInt(req.params["id"]);
  const order = id ? await loadVisibleOrder(req, id) : null;
  if (!order) { res.status(404).json({ error: "not_found" }); return; }
  const manage = canManage(req);
  const b = (req.body ?? {}) as Record<string, unknown>;

  // Sin trabajos.write solo se puede cambiar el estado operativo.
  if (!manage) {
    const keys = Object.keys(b).filter((k) => k !== "status");
    if (keys.length) { res.status(403).json({ error: "permission_denied" }); return; }
  }

  const patch: Partial<typeof workOrdersTable.$inferInsert> = {};
  const events: Array<[string, Record<string, unknown>]> = [];

  if (b["status"] !== undefined) {
    if (!isStatus(b["status"])) { res.status(400).json({ error: "invalid_status" }); return; }
    const next = b["status"];
    if (!manage && !FIELD_STATUSES.includes(next)) { res.status(403).json({ error: "permission_denied" }); return; }
    if (next === "completado" && order.status !== "completado") {
      const open = await openItemsCount(order.id);
      if (open > 0 && !(manage && b["force"] === true)) { res.status(409).json({ error: "checklist_incomplete", open }); return; }
    }
    if (next !== order.status) {
      patch.status = next;
      patch.completedAt = next === "completado" ? new Date() : null;
      events.push(["status_changed", { from: order.status, to: next }]);
    }
  }

  if (manage) {
    if (b["title"] !== undefined) {
      const t = str(b["title"], 200);
      if (!t) { res.status(400).json({ error: "title_required" }); return; }
      if (t !== order.title) { patch.title = t; events.push(["updated", { field: "title", value: t }]); }
    }
    if (b["scheduledAt"] !== undefined) {
      const d = parseDate(b["scheduledAt"]);
      if (d === undefined) { res.status(400).json({ error: "invalid_date" }); return; }
      if ((d?.getTime() ?? null) !== (order.scheduledAt?.getTime() ?? null)) {
        patch.scheduledAt = d;
        events.push(["rescheduled", { from: order.scheduledAt, to: d }]);
      }
    }
    if (b["durationMin"] !== undefined) patch.durationMin = b["durationMin"] === null ? null : toInt(b["durationMin"]);
    if (b["address"] !== undefined) { patch.address = str(b["address"], 300); events.push(["updated", { field: "address" }]); }
    if (b["notes"] !== undefined) { patch.notes = str(b["notes"], 5000); events.push(["updated", { field: "notes" }]); }
    if (b["clientId"] !== undefined) {
      const c = b["clientId"] === null ? null : toInt(b["clientId"]);
      if (c && !(await clientBelongsToOrg(orgId, c))) { res.status(404).json({ error: "client_not_found" }); return; }
      patch.clientId = c;
      if (c) { patch.guestName = null; patch.guestPhone = null; }
    }
    if (b["guestName"] !== undefined) patch.guestName = str(b["guestName"], 120);
    if (b["guestPhone"] !== undefined) patch.guestPhone = str(b["guestPhone"], 40);
    if (b["assignedTeamId"] !== undefined) {
      const t = b["assignedTeamId"] === null ? null : toInt(b["assignedTeamId"]);
      if (t && !(await teamBelongsToOrg(orgId, t))) { res.status(404).json({ error: "team_not_found" }); return; }
      if (t !== order.assignedTeamId) {
        patch.assignedTeamId = t;
        const [team] = t ? await db.select({ name: workTeamsTable.name }).from(workTeamsTable).where(eq(workTeamsTable.id, t)) : [];
        events.push(["assigned", { teamId: t, teamName: team?.name ?? null }]);
      }
    }
  }

  if (Object.keys(patch).length === 0) { res.json(order); return; }

  const updated = await db.transaction(async (tx) => {
    const [u] = await tx.update(workOrdersTable).set({ ...patch, updatedAt: new Date() }).where(eq(workOrdersTable.id, order.id)).returning();
    for (const [action, payload] of events) {
      await tx.insert(workOrderActivityTable).values({ workOrderId: order.id, ...actor(req), action, payload });
    }
    return u!;
  });

  // Avisos por Telegram (tras el commit; nunca bloquean la respuesta).
  const notes: WorkNotifyEvent[] = [];
  const oldTeam = order.assignedTeamId, newTeam = updated.assignedTeamId;
  const becameCancelled = updated.status === "cancelado" && order.status !== "cancelado";
  if (oldTeam !== newTeam) {
    if (oldTeam && !becameCancelled) {
      const [nt] = newTeam ? await db.select({ name: workTeamsTable.name }).from(workTeamsTable).where(eq(workTeamsTable.id, newTeam)) : [];
      notes.push({ kind: "unassigned", orderId: order.id, teamId: oldTeam, newTeamName: nt?.name ?? null });
    }
    if (newTeam && !becameCancelled && updated.status !== "completado") notes.push({ kind: "assigned", orderId: order.id, teamId: newTeam });
  } else if (newTeam && !becameCancelled && (order.scheduledAt?.getTime() ?? null) !== (updated.scheduledAt?.getTime() ?? null)) {
    notes.push({ kind: "rescheduled", orderId: order.id, teamId: newTeam, from: order.scheduledAt });
  }
  if (becameCancelled && (oldTeam ?? newTeam)) notes.push({ kind: "cancelled", orderId: order.id, teamId: (oldTeam ?? newTeam)! });
  if (updated.status === "completado" && order.status !== "completado") notes.push({ kind: "completed", orderId: order.id, byUserId: req.userId ?? null, byTechnicianId: req.trabajosTechnicianId ?? null });
  void notifyWork(orgId, notes);

  res.json(updated);
});

trabajosRouter.delete("/orders/:id", requirePermission("trabajos.write"), async (req, res) => {
  const id = toInt(req.params["id"]);
  const order = id ? await loadVisibleOrder(req, id) : null;
  if (!order) { res.status(404).json({ error: "not_found" }); return; }
  // Si el equipo tenía el trabajo pendiente, se le avisa como cancelado (el texto se
  // prepara antes de borrar la ficha).
  const pendingForTeam = order.assignedTeamId && !["completado", "cancelado"].includes(order.status);
  const cancelMsg = pendingForTeam ? await buildWorkNotifyMessage(req.orgId!, { kind: "cancelled", orderId: order.id, teamId: order.assignedTeamId! }).catch(() => null) : null;
  await db.delete(workOrdersTable).where(eq(workOrdersTable.id, order.id));
  if (cancelMsg) void sendTelegramHtml(req.orgId!, cancelMsg.chatId, cancelMsg.html, cancelMsg.summary).catch(() => {});
  await logAudit({ actorClerkId: req.clerkUserId!, action: "work_order_deleted", resource: "work_order", resourceId: String(order.id), orgId: req.orgId!, details: { title: order.title }, req });
  res.json({ ok: true });
});

// ── Checklists ───────────────────────────────────────────────────────────────

trabajosRouter.post("/orders/:id/checklists", requirePermission("trabajos.write"), async (req, res) => {
  const id = toInt(req.params["id"]);
  const order = id ? await loadVisibleOrder(req, id) : null;
  if (!order) { res.status(404).json({ error: "not_found" }); return; }
  const title = str(req.body?.title, 120) ?? "Checklist";
  const templateKey = typeof req.body?.template === "string" ? req.body.template : null;
  const template = templateKey ? WORK_CHECKLIST_TEMPLATES[templateKey] : undefined;
  if (templateKey && !template) { res.status(400).json({ error: "invalid_template" }); return; }
  const items = Array.isArray(req.body?.items) ? (req.body.items as unknown[]).map((x) => str(x, 300)).filter((x): x is string => !!x) : [];

  const cl = await db.transaction(async (tx) => {
    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(workOrderChecklistsTable).where(eq(workOrderChecklistsTable.workOrderId, order.id)) as [{ n: number }];
    const [c] = await tx.insert(workOrderChecklistsTable).values({ workOrderId: order.id, title: template?.label ?? title, position: n }).returning();
    const all = [...(template?.items ?? []), ...items];
    if (all.length) await tx.insert(workOrderChecklistItemsTable).values(all.map((text, position) => ({ checklistId: c!.id, text, position })));
    await logActivity(tx, req, order.id, "checklist_added", { title: c!.title });
    return c!;
  });
  res.status(201).json(cl);
});

trabajosRouter.delete("/checklists/:id", requirePermission("trabajos.write"), async (req, res) => {
  const id = toInt(req.params["id"]);
  const orderId = id ? await orderIdForChecklist(id) : null;
  const order = orderId ? await loadVisibleOrder(req, orderId) : null;
  if (!order || !id) { res.status(404).json({ error: "not_found" }); return; }
  await db.transaction(async (tx) => {
    const [c] = await tx.delete(workOrderChecklistsTable).where(eq(workOrderChecklistsTable.id, id)).returning();
    await logActivity(tx, req, order.id, "checklist_removed", { title: c?.title ?? null });
  });
  res.json({ ok: true });
});

trabajosRouter.post("/checklists/:id/items", requirePermission("trabajos.execute"), async (req, res) => {
  const id = toInt(req.params["id"]);
  const orderId = id ? await orderIdForChecklist(id) : null;
  const order = orderId ? await loadVisibleOrder(req, orderId) : null;
  if (!order || !id) { res.status(404).json({ error: "not_found" }); return; }
  const text = str(req.body?.text, 300);
  if (!text) { res.status(400).json({ error: "text_required" }); return; }
  const item = await db.transaction(async (tx) => {
    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(workOrderChecklistItemsTable).where(eq(workOrderChecklistItemsTable.checklistId, id)) as [{ n: number }];
    const [i] = await tx.insert(workOrderChecklistItemsTable).values({ checklistId: id, text, position: n }).returning();
    await logActivity(tx, req, order.id, "item_added", { text });
    return i!;
  });
  res.status(201).json(item);
});

trabajosRouter.patch("/items/:id", requirePermission("trabajos.execute"), async (req, res) => {
  const id = toInt(req.params["id"]);
  const orderId = id ? await orderIdForItem(id) : null;
  const order = orderId ? await loadVisibleOrder(req, orderId) : null;
  if (!order || !id) { res.status(404).json({ error: "not_found" }); return; }
  const b = (req.body ?? {}) as Record<string, unknown>;
  if (b["text"] !== undefined && !canManage(req)) { res.status(403).json({ error: "permission_denied" }); return; }

  const [current] = await db.select().from(workOrderChecklistItemsTable).where(eq(workOrderChecklistItemsTable.id, id));
  if (!current) { res.status(404).json({ error: "not_found" }); return; }

  const item = await db.transaction(async (tx) => {
    const patch: Partial<typeof workOrderChecklistItemsTable.$inferInsert> = {};
    if (typeof b["done"] === "boolean" && b["done"] !== current.done) {
      patch.done = b["done"];
      patch.doneBy = b["done"] ? req.userId ?? null : null;
      patch.doneByTechnicianId = b["done"] ? req.trabajosTechnicianId ?? null : null;
      patch.doneAt = b["done"] ? new Date() : null;
      await logActivity(tx, req, order.id, b["done"] ? "item_checked" : "item_unchecked", { text: current.text });
    }
    if (b["text"] !== undefined) {
      const t = str(b["text"], 300);
      if (t) patch.text = t;
    }
    if (typeof b["position"] === "number" && Number.isInteger(b["position"])) patch.position = b["position"];
    if (Object.keys(patch).length === 0) return current;
    const [u] = await tx.update(workOrderChecklistItemsTable).set(patch).where(eq(workOrderChecklistItemsTable.id, id)).returning();
    return u!;
  });
  res.json(item);
});

trabajosRouter.delete("/items/:id", requirePermission("trabajos.write"), async (req, res) => {
  const id = toInt(req.params["id"]);
  const orderId = id ? await orderIdForItem(id) : null;
  const order = orderId ? await loadVisibleOrder(req, orderId) : null;
  if (!order || !id) { res.status(404).json({ error: "not_found" }); return; }
  await db.transaction(async (tx) => {
    const [i] = await tx.delete(workOrderChecklistItemsTable).where(eq(workOrderChecklistItemsTable.id, id)).returning();
    await logActivity(tx, req, order.id, "item_removed", { text: i?.text ?? null });
  });
  res.json({ ok: true });
});

// ── Adjuntos ─────────────────────────────────────────────────────────────────

trabajosRouter.post("/orders/:id/attachments/link", requirePermission("trabajos.execute"), async (req, res) => {
  const id = toInt(req.params["id"]);
  const order = id ? await loadVisibleOrder(req, id) : null;
  if (!order) { res.status(404).json({ error: "not_found" }); return; }
  const url = str(req.body?.url, 2000);
  if (!url || !isHttpUrl(url)) { res.status(400).json({ error: "invalid_url" }); return; }
  const title = str(req.body?.title, 200) ?? new URL(url).hostname;
  const att = await db.transaction(async (tx) => {
    const [a] = await tx.insert(workOrderAttachmentsTable).values({ workOrderId: order.id, kind: "link", title, url, uploadedBy: req.userId ?? null, uploadedByTechnicianId: req.trabajosTechnicianId ?? null }).returning({
      id: workOrderAttachmentsTable.id, kind: workOrderAttachmentsTable.kind, title: workOrderAttachmentsTable.title, url: workOrderAttachmentsTable.url, createdAt: workOrderAttachmentsTable.createdAt,
    });
    await logActivity(tx, req, order.id, "attachment_added", { kind: "link", title });
    return a!;
  });
  res.status(201).json(att);
});

trabajosRouter.post("/orders/:id/attachments/file", requirePermission("trabajos.execute"), (req, res, next) => {
  upload.single("file")(req, res, (err: unknown) => {
    if (!err) { next(); return; }
    const code = err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE" ? "file_too_large" : "invalid_file_type";
    res.status(400).json({ error: code });
  });
}, async (req, res) => {
  const id = toInt(req.params["id"]);
  const order = id ? await loadVisibleOrder(req, id) : null;
  if (!order) { res.status(404).json({ error: "not_found" }); return; }
  const file = req.file;
  if (!file) { res.status(400).json({ error: "file_required" }); return; }
  const title = str(req.body?.title, 200) ?? file.originalname.slice(0, 200);
  const att = await db.transaction(async (tx) => {
    const [a] = await tx.insert(workOrderAttachmentsTable).values({
      workOrderId: order.id, kind: "file", title, mime: file.mimetype, sizeBytes: file.size,
      fileData: file.buffer.toString("base64"), uploadedBy: req.userId ?? null, uploadedByTechnicianId: req.trabajosTechnicianId ?? null,
    }).returning({
      id: workOrderAttachmentsTable.id, kind: workOrderAttachmentsTable.kind, title: workOrderAttachmentsTable.title,
      mime: workOrderAttachmentsTable.mime, sizeBytes: workOrderAttachmentsTable.sizeBytes, createdAt: workOrderAttachmentsTable.createdAt,
    });
    await logActivity(tx, req, order.id, "attachment_added", { kind: "file", title });
    return a!;
  });
  res.status(201).json(att);
});

trabajosRouter.get("/attachments/:id/file", requirePermission("trabajos.read"), async (req, res) => {
  const id = toInt(req.params["id"]);
  const orderId = id ? await orderIdForAttachment(id) : null;
  const order = orderId ? await loadVisibleOrder(req, orderId) : null;
  if (!order || !id) { res.status(404).json({ error: "not_found" }); return; }
  const [a] = await db.select({ title: workOrderAttachmentsTable.title, mime: workOrderAttachmentsTable.mime, fileData: workOrderAttachmentsTable.fileData })
    .from(workOrderAttachmentsTable).where(eq(workOrderAttachmentsTable.id, id));
  if (!a?.fileData) { res.status(404).json({ error: "not_found" }); return; }
  res.setHeader("Content-Type", a.mime ?? "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(a.title)}"`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(Buffer.from(a.fileData, "base64"));
});

trabajosRouter.delete("/attachments/:id", requirePermission("trabajos.execute"), async (req, res) => {
  const id = toInt(req.params["id"]);
  const orderId = id ? await orderIdForAttachment(id) : null;
  const order = orderId ? await loadVisibleOrder(req, orderId) : null;
  if (!order || !id) { res.status(404).json({ error: "not_found" }); return; }
  const [a] = await db.select({ uploadedBy: workOrderAttachmentsTable.uploadedBy, uploadedByTechnicianId: workOrderAttachmentsTable.uploadedByTechnicianId, title: workOrderAttachmentsTable.title })
    .from(workOrderAttachmentsTable).where(eq(workOrderAttachmentsTable.id, id));
  // Un técnico solo puede quitar lo que subió él.
  const isMine = req.trabajosTechnicianId ? a?.uploadedByTechnicianId === req.trabajosTechnicianId : !!req.userId && a?.uploadedBy === req.userId;
  if (!canManage(req) && !isMine) { res.status(403).json({ error: "permission_denied" }); return; }
  await db.transaction(async (tx) => {
    await tx.delete(workOrderAttachmentsTable).where(eq(workOrderAttachmentsTable.id, id));
    await logActivity(tx, req, order.id, "attachment_removed", { title: a?.title ?? null });
  });
  res.json({ ok: true });
});

// ── Comentarios ──────────────────────────────────────────────────────────────

trabajosRouter.post("/orders/:id/comments", requirePermission("trabajos.execute"), async (req, res) => {
  const id = toInt(req.params["id"]);
  const order = id ? await loadVisibleOrder(req, id) : null;
  if (!order) { res.status(404).json({ error: "not_found" }); return; }
  const text = str(req.body?.text, 2000);
  if (!text) { res.status(400).json({ error: "text_required" }); return; }
  await db.transaction(async (tx) => { await logActivity(tx, req, order.id, "comment", { text }); });
  res.status(201).json({ ok: true });
});
