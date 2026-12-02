// ═══════════════════════════════════════════════════════════════════════════
//  Ava V2 — Recruitment Skills (modo reclutamiento)
//
//  Solo se ofrecen en el catálogo "recruitment" (ver skills/index.ts), que es
//  el que usan WhatsApp/Telegram cuando la conversación está en modo
//  reclutamiento. Nunca crean clientes en el CRM.
//
//   - get_interview_slots → huecos libres para entrevistas (L-V, Madrid).
//   - register_candidate  → guarda la ficha del candidato en el estado de la
//                           conversación y avisa a Paco por Telegram.
// ═══════════════════════════════════════════════════════════════════════════

import { db, appointmentsTable, orgIntegrationsTable, orgMembersTable } from "@workspace/db";
import { and, asc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { SkillContext, SkillDefinition } from "./types";
import { madridLocalToUTC, apptDateDisplay, apptTimeDisplay } from "../utils/timezone";
import { decryptCredentials } from "../utils/integrationCreds";
import { getConversationState, mergeConversationData, findActiveInterview, type AvaChannel, type RecruitmentRole } from "../recruitment/recruitmentMode";

// ── Configuración de entrevistas ────────────────────────────────────────────
const DEFAULT_INTERVIEW_HOURS = ["10:00", "11:00", "12:00", "17:00", "18:00"];
const INTERVIEW_DURATION_MIN  = 30;
const MIN_NOTICE_MS           = 2 * 60 * 60 * 1000; // no ofrecer huecos a menos de 2 h

export function getInterviewHours(): string[] {
  const raw = process.env["RECRUITMENT_INTERVIEW_HOURS"];
  if (!raw) return DEFAULT_INTERVIEW_HOURS;
  const hours = raw.split(",").map((h) => h.trim()).filter((h) => /^\d{1,2}:\d{2}$/.test(h));
  return hours.length > 0 ? hours.map((h) => h.padStart(5, "0")) : DEFAULT_INTERVIEW_HOURS;
}

/** Fecha de hoy en Madrid como YYYY-MM-DD. */
function madridToday(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
}

function isWeekday(dateStr: string): boolean {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dow = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  return dow >= 1 && dow <= 5;
}

export interface InterviewSlot { date: string; start_time: string; label: string; }

/**
 * Cálculo puro de huecos: días laborables desde hoy, horas configuradas,
 * descartando los ya ocupados y los que empiezan con menos de 2 h de margen.
 * Como mucho `perDay` huecos por día para dar variedad.
 */
export function computeInterviewSlots(params: {
  now: Date;
  daysAhead: number;
  hours: string[];
  busy: Array<{ start: Date; end: Date }>;
  limit: number;
  perDay?: number;
}): InterviewSlot[] {
  const { now, daysAhead, hours, busy, limit, perDay = 2 } = params;
  const slots: InterviewSlot[] = [];
  const today = madridToday(now);

  for (let i = 0; i <= daysAhead && slots.length < limit; i++) {
    const date = addDays(today, i);
    if (!isWeekday(date)) continue;
    let takenToday = 0;
    for (const hour of hours) {
      if (slots.length >= limit || takenToday >= perDay) break;
      const start = madridLocalToUTC(date, hour);
      const end   = new Date(start.getTime() + INTERVIEW_DURATION_MIN * 60_000);
      if (start.getTime() < now.getTime() + MIN_NOTICE_MS) continue;
      const overlaps = busy.some((b) => b.start < end && b.end > start);
      if (overlaps) continue;
      slots.push({ date, start_time: hour, label: `${apptDateDisplay(start)} a las ${apptTimeDisplay(start)}` });
      takenToday++;
    }
  }
  return slots;
}

async function getInterviewSlots(
  params: Record<string, unknown>,
  orgId: number,
): Promise<string> {
  const daysAhead = Math.min(Math.max(Number(params["days_ahead"] ?? 7) || 7, 1), 21);
  const limit     = Math.min(Math.max(Number(params["limit"] ?? 6) || 6, 1), 10);
  const now       = new Date();
  const horizon   = new Date(now.getTime() + (daysAhead + 1) * 24 * 60 * 60 * 1000);

  // Cualquier cita activa del workspace bloquea el hueco (Paco no puede
  // estar en una entrevista y en otra cita a la vez).
  const busyRows = await db.select({ start: appointmentsTable.startTime, end: appointmentsTable.endTime })
    .from(appointmentsTable)
    .where(and(
      eq(appointmentsTable.orgId, orgId),
      inArray(appointmentsTable.status, ["pending", "confirmed"]),
      gte(appointmentsTable.endTime, now),
      lt(appointmentsTable.startTime, horizon),
    ))
    .orderBy(asc(appointmentsTable.startTime));

  const slots = computeInterviewSlots({ now, daysAhead, hours: getInterviewHours(), busy: busyRows, limit });

  if (slots.length === 0) {
    return JSON.stringify({
      success: true,
      slots: [],
      message: "No hay huecos libres para entrevistas en los próximos días. Ofrece dejarle en la lista de espera (register_candidate con status lista_espera).",
    });
  }
  return JSON.stringify({
    success: true,
    durationMinutes: INTERVIEW_DURATION_MIN,
    slots,
    message: "Ofrece 2-3 de estos huecos. Al reservar usa exactamente su date y start_time.",
  });
}

// ── Aviso a Paco por Telegram ────────────────────────────────────────────────
async function resolveAdminTelegramToken(orgId: number): Promise<string | null> {
  // 1) Bot dedicado a los avisos de reclutamiento (p. ej. "Avisos Montaje").
  const dedicated = process.env["RECRUITMENT_ADMIN_TELEGRAM_BOT_TOKEN"];
  if (dedicated) return dedicated;
  // 2) Bot de Telegram conectado al workspace. 3) TELEGRAM_BOT_TOKEN global.
  try {
    const [conn] = await db.select()
      .from(orgIntegrationsTable)
      .where(and(eq(orgIntegrationsTable.orgId, orgId), eq(orgIntegrationsTable.integrationSlug, "telegram")));
    if (conn?.credentialsEnc) {
      const creds = decryptCredentials(conn.credentialsEnc);
      if (creds["botToken"]) return String(creds["botToken"]);
    }
  } catch (err) {
    console.error("[Recruitment] No se pudo leer el token de Telegram del workspace:", err);
  }
  return process.env["TELEGRAM_BOT_TOKEN"] ?? null;
}

export async function sendAdminTelegram(orgId: number, text: string): Promise<{ sent: boolean; reason?: string }> {
  const chatId = process.env["RECRUITMENT_ADMIN_TELEGRAM_CHAT_ID"];
  if (!chatId) return { sent: false, reason: "RECRUITMENT_ADMIN_TELEGRAM_CHAT_ID no configurado" };
  const token = await resolveAdminTelegramToken(orgId);
  if (!token) return { sent: false, reason: "sin token de bot de Telegram" };
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ chat_id: chatId, text }),
    });
    const body = await res.json() as { ok?: boolean; description?: string };
    if (!body.ok) return { sent: false, reason: body.description ?? `HTTP ${res.status}` };
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: String(err) };
  }
}

/** Copia en el panel (campana de notificaciones) para el owner/admin. */
async function notifyDashboard(orgId: number, title: string, body: string): Promise<void> {
  const [target] = await db
    .select({ userId: orgMembersTable.userId })
    .from(orgMembersTable)
    .where(and(eq(orgMembersTable.orgId, orgId), inArray(orgMembersTable.role, ["owner", "admin"])))
    .orderBy(sql`CASE WHEN ${orgMembersTable.role} = 'owner' THEN 0 ELSE 1 END`, asc(orgMembersTable.joinedAt))
    .limit(1);
  if (!target) return;
  // notifications no tiene esquema Drizzle — mismo insert que escalationSkills.
  await db.execute(sql`
    INSERT INTO notifications (org_id, target_user_id, title, body, link, level, is_read, created_at)
    VALUES (${orgId}, ${target.userId}, ${title}, ${body}, ${null}, 'info', false, NOW())
  `);
}

// ── register_candidate ───────────────────────────────────────────────────────
const CANDIDATE_STATUSES = ["entrevista_agendada", "lista_espera"] as const;
type CandidateStatus = typeof CANDIDATE_STATUSES[number];

function str(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s.length > 0 ? s : null;
}

export function formatCandidateSummary(c: {
  role?: RecruitmentRole;
  salesType?: string | null;
  vehicle?: string | null;
  name: string;
  contact: string;
  channelLabel: string;
  zone: string | null;
  experience: string | null;
  powerTools: string | null;
  drivingLicense: string | null;
  availability: string | null;
  email: string | null;
  status: CandidateStatus;
  appointmentLabel: string | null;
}): string {
  const estado = c.status === "entrevista_agendada"
    ? `✅ Entrevista agendada${c.appointmentLabel ? ` — ${c.appointmentLabel}` : ""}`
    : "⏳ Lista de espera";
  const roleLines = c.role === "comercial"
    ? [
        `Experiencia en ventas: ${c.experience ?? "—"}`,
        `Tipo de venta: ${c.salesType ?? "—"}`,
        `Disponibilidad: ${c.availability ?? "—"}`,
        `Vehículo propio: ${c.vehicle ?? "—"}`,
      ]
    : [
        `Experiencia: ${c.experience ?? "—"}`,
        `Herramienta eléctrica: ${c.powerTools ?? "—"}`,
        `Carnet B: ${c.drivingLicense ?? "—"}`,
        `Disponibilidad: ${c.availability ?? "—"}`,
      ];
  return [
    c.role === "comercial" ? "💼 Nuevo candidato — Comercial" : "🧰 Nuevo candidato — Ayudante de montador",
    "",
    `Nombre: ${c.name}`,
    `Contacto: ${c.contact} (${c.channelLabel})`,
    `Zona: ${c.zone ?? "—"}`,
    ...roleLines,
    ...(c.email ? [`Email: ${c.email}`] : []),
    "",
    `Estado: ${estado}`,
  ].join("\n");
}

async function registerCandidate(
  params: Record<string, unknown>,
  orgId: number,
  context: SkillContext,
): Promise<string> {
  const name = str(params["name"]);
  const statusRaw = str(params["status"]) ?? "";
  if (!name) return JSON.stringify({ error: "Falta el nombre del candidato." });
  if (!CANDIDATE_STATUSES.includes(statusRaw as CandidateStatus)) {
    return JSON.stringify({ error: `status debe ser uno de: ${CANDIDATE_STATUSES.join(", ")}` });
  }
  const status = statusRaw as CandidateStatus;

  const channel = context.channel === "whatsapp" || context.channel === "telegram"
    ? (context.channel as AvaChannel) : null;
  const identity = context.guestIdentity ?? null;
  const externalName = str(context.meta?.["externalName"]);

  // Solo aceptamos una cita que sea de este workspace y de ESTE candidato
  // (anclada a su teléfono/chat_id), para no avisar con datos de otra cita.
  let appointmentId: number | null = null;
  let appointmentLabel: string | null = null;
  const rawApptId = Number(params["appointment_id"]);
  if (status === "entrevista_agendada" && Number.isInteger(rawApptId) && rawApptId > 0) {
    const [appt] = await db.select().from(appointmentsTable)
      .where(and(eq(appointmentsTable.id, rawApptId), eq(appointmentsTable.orgId, orgId)))
      .limit(1);
    if (appt && (!identity || appt.guestPhone === identity)) {
      appointmentId = appt.id;
      appointmentLabel = `${apptDateDisplay(appt.startTime)} a las ${apptTimeDisplay(appt.startTime)} (cita #${appt.id})`;
    }
  }

  // Si el modelo no pasa appointment_id pero el candidato ya tiene su
  // entrevista, la usamos: así el resumen sale completo y el aviso no se
  // duplica (en la prueba real del 30/11 se avisaba dos veces).
  if (status === "entrevista_agendada" && appointmentId === null && identity) {
    const active = await findActiveInterview(orgId, identity);
    if (active) {
      appointmentId = active.id;
      appointmentLabel = `${apptDateDisplay(active.startTime)} a las ${apptTimeDisplay(active.startTime)} (cita #${active.id})`;
    }
  }

  // Puesto: el que indique el modelo o, si no, el guardado en la conversación.
  let role: RecruitmentRole = str(params["role"]) === "comercial" ? "comercial" : "montador";
  if (!str(params["role"]) && channel && identity) {
    const st = await getConversationState(orgId, channel, identity);
    if (st?.data?.["role"] === "comercial") role = "comercial";
  }

  const candidate = {
    role,
    salesType:      str(params["sales_type"]),
    vehicle:        str(params["vehicle"]),
    name,
    zone:           str(params["zone"]),
    experience:     str(params["experience"]),
    powerTools:     str(params["power_tools"]),
    drivingLicense: str(params["driving_license"]),
    availability:   str(params["availability"]),
    email:          str(params["email"]),
    status,
    appointmentId,
  };

  // Idempotencia: si AVA vuelve a llamar con el mismo estado y la misma
  // cita, no repetimos el aviso a Paco.
  const notifyKey = `${status}:${appointmentId ?? "none"}`;
  if (channel && identity) {
    const state = await getConversationState(orgId, channel, identity);
    const prev = state?.data?.["notifiedKey"];
    await mergeConversationData(orgId, channel, identity, { candidate, updatedAt: new Date().toISOString() });
    if (prev === notifyKey) {
      return JSON.stringify({ success: true, alreadyNotified: true, message: "Candidato ya registrado y Paco ya avisado." });
    }
  }

  const contact = channel === "whatsapp" && identity
    ? `+${identity.replace(/^\+/, "")}`
    : channel === "telegram" && identity
      ? `${externalName ?? "Telegram"} · chat_id ${identity}`
      : identity ?? "desconocido";
  const channelLabel = channel === "whatsapp" ? "WhatsApp" : channel === "telegram" ? "Telegram" : (context.channel ?? "canal desconocido");

  const summary = formatCandidateSummary({ ...candidate, contact, channelLabel, appointmentLabel });

  const telegram = await sendAdminTelegram(orgId, summary);
  if (!telegram.sent) console.warn(`[Recruitment] Aviso por Telegram no enviado: ${telegram.reason}`);
  await notifyDashboard(orgId, role === "comercial" ? "Nuevo candidato — Comercial" : "Nuevo candidato — Ayudante de montador", summary)
    .catch((err) => console.error("[Recruitment] Notificación de panel fallida:", err));

  // Solo se marca como avisado si Telegram lo aceptó: si falló (bot sin
  // /start, chat_id mal…), la próxima llamada vuelve a intentarlo.
  if (channel && identity && telegram.sent) {
    await mergeConversationData(orgId, channel, identity, {
      notifiedKey: notifyKey,
      notifiedAt: new Date().toISOString(),
    });
  }

  return JSON.stringify({
    success: true,
    dbVerified: true,
    status,
    appointmentId,
    adminNotifiedTelegram: telegram.sent,
    message: status === "entrevista_agendada"
      ? "Candidato registrado y Paco avisado."
      : "Candidato en lista de espera y Paco avisado. Responde: \"Te dejo en la lista de espera y te escribimos en unos días\".",
  });
}

// ── Definiciones ─────────────────────────────────────────────────────────────
export const getInterviewSlotsSkill: SkillDefinition = {
  id: "get_interview_slots",
  name: "Huecos para entrevista",
  description: "Devuelve los próximos huecos libres (lunes a viernes, hora de Madrid) para entrevistas de candidatos a ayudante de montador.",
  params: [
    { name: "days_ahead", type: "number", description: "Cuántos días hacia delante buscar (por defecto 7)", default: 7 },
    { name: "limit",      type: "number", description: "Máximo de huecos a devolver (por defecto 6)", default: 6 },
  ],
  execute: (params, orgId) => getInterviewSlots(params, orgId),
};

export const registerCandidateSkill: SkillDefinition = {
  id: "register_candidate",
  name: "Registrar candidato",
  description: "Guarda la ficha de un candidato (ayudante de montador o comercial) sin crear cliente en el CRM y avisa a Paco por Telegram. Llamar al cerrar al candidato: con entrevista agendada o en lista de espera.",
  params: [
    { name: "role",            type: "string", description: "Puesto: montador | comercial" },
    { name: "name",            type: "string", description: "Nombre del candidato", required: true },
    { name: "status",          type: "string", description: "entrevista_agendada | lista_espera", required: true },
    { name: "zone",            type: "string", description: "Zona donde vive" },
    { name: "experience",      type: "string", description: "Experiencia en montaje de cocinas, muebles o carpintería" },
    { name: "power_tools",     type: "string", description: "Manejo de herramienta eléctrica (taladro, atornillador, caladora, ingletadora)" },
    { name: "driving_license", type: "string", description: "Carnet de conducir B: sí/no" },
    { name: "availability",    type: "string", description: "Disponibilidad e incorporación" },
    { name: "sales_type",      type: "string", description: "Solo comercial: tipo de venta que ha hecho" },
    { name: "vehicle",         type: "string", description: "Solo comercial: vehículo propio sí/no" },
    { name: "email",           type: "string", description: "Email, solo si lo dio" },
    { name: "appointment_id",  type: "number", description: "ID devuelto por create_appointment, si se agendó entrevista" },
  ],
  execute: registerCandidate,
};
