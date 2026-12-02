// ═══════════════════════════════════════════════════════════════════════════
//  Modo reclutamiento — recordatorio de entrevista por WhatsApp
//
//  La tarde anterior (desde las 18:00, hora de Madrid) se escribe a cada
//  candidato con entrevista al día siguiente. Si la entrevista es hoy y no
//  se le recordó ayer (p. ej. el tick no corrió), se le recuerda por la
//  mañana con al menos 1 h de margen.
//
//  - Cada cita se "reclama" de forma atómica (reminder_sent_at) antes de
//    enviar, así que aunque el tick corra a la vez en el proceso y por cron
//    externo, el recordatorio sale UNA sola vez.
//  - Primero mensaje normal (válido si el candidato escribió en las últimas
//    24 h). Si Meta lo rechaza, plantilla WHATSAPP_TEMPLATE_INTERVIEW_REMINDER
//    si está configurada. Si tampoco, se avisa a Paco para que le escriba.
//  - Solo candidatos de WhatsApp (el reclutamiento se hace por WhatsApp).
// ═══════════════════════════════════════════════════════════════════════════

import cron from "node-cron";
import { db, appointmentsTable, avaConversationStateTable, messagesTable } from "@workspace/db";
import { and, eq, gt, inArray, isNull, lt } from "drizzle-orm";
import { apptDateDisplay, apptTimeDisplay } from "../utils/timezone";
import { sendApprovedWhatsAppTemplate } from "../utils/approvedWhatsAppTemplates";
import { INTERVIEW_TITLES, getInterviewLocation, roleFromTitle, type RecruitmentRole } from "./recruitmentMode";
import { sendAdminTelegram } from "../skills/recruitmentSkills";

const EVENING_HOUR = 18;           // desde esta hora se recuerda la entrevista de mañana
const MORNING_HOUR = 8;            // si no se recordó ayer, desde esta hora el mismo día
const MIN_LEAD_MS  = 60 * 60_000;  // no recordar con menos de 1 h de margen
const FRESH_MS     = 3 * 60 * 60_000; // recién agendada (< 3 h): no hace falta recordar

function madridParts(d: Date): { date: string; hour: number } {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(d);
  const get = (t: string) => f.find((p) => p.type === t)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

function nextDate(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + 1)).toISOString().slice(0, 10);
}

/** Decisión pura: ¿toca recordar ahora esta entrevista? */
export function isReminderDue(appt: { startTime: Date; createdAt: Date }, now: Date): boolean {
  if (appt.startTime.getTime() - now.getTime() < MIN_LEAD_MS) return false;
  if (now.getTime() - appt.createdAt.getTime() < FRESH_MS) return false;
  const n = madridParts(now);
  const s = madridParts(appt.startTime);
  if (s.date === nextDate(n.date)) return n.hour >= EVENING_HOUR;          // mañana → desde las 18:00
  if (s.date === n.date) {                                                 // hoy → solo si es de antes de hoy
    const created = madridParts(appt.createdAt);
    return n.hour >= MORNING_HOUR && created.date !== n.date;
  }
  return false;
}

export function buildReminderText(name: string | null, startTime: Date, role: RecruitmentRole = "montador"): string {
  const first = name?.trim().split(/\s+/)[0];
  const location = getInterviewLocation();
  return [
    `¡Hola${first ? `, ${first}` : ""}! 👋 Te recordamos tu entrevista para el puesto de ${role === "comercial" ? "comercial de OmniTech Core" : "ayudante de montaje de cocinas"}: ${apptDateDisplay(startTime)} a las ${apptTimeDisplay(startTime)}${location ? `, en ${location}` : ""}.`,
    location ? "" : "Paco te confirma el sitio por aquí antes de la entrevista.",
    "Si no puedes venir, avísanos por aquí y la cambiamos.",
  ].filter(Boolean).join("\n");
}

export interface ReminderTickResult { checked: number; sent: number; template: number; failed: number }

export async function runInterviewReminderTick(now = new Date()): Promise<ReminderTickResult> {
  const result: ReminderTickResult = { checked: 0, sent: 0, template: 0, failed: 0 };
  const horizon = new Date(now.getTime() + 36 * 60 * 60_000);

  const rows = await db.select().from(appointmentsTable)
    .where(and(
      inArray(appointmentsTable.title, INTERVIEW_TITLES),
      inArray(appointmentsTable.status, ["pending", "confirmed"]),
      isNull(appointmentsTable.reminderSentAt),
      gt(appointmentsTable.startTime, now),
      lt(appointmentsTable.startTime, horizon),
    ));

  for (const appt of rows) {
    result.checked++;
    if (!appt.guestPhone || !isReminderDue(appt, now)) continue;

    // Solo candidatos que hablaron por WhatsApp.
    const [conv] = await db.select({ channel: avaConversationStateTable.channel })
      .from(avaConversationStateTable)
      .where(and(eq(avaConversationStateTable.orgId, appt.orgId), eq(avaConversationStateTable.externalId, appt.guestPhone)))
      .limit(1);
    if (conv?.channel !== "whatsapp") continue;

    // Reclamo atómico: si otro tick ya la cogió, no hacemos nada.
    const claimed = await db.update(appointmentsTable)
      .set({ reminderSentAt: now })
      .where(and(eq(appointmentsTable.id, appt.id), isNull(appointmentsTable.reminderSentAt)))
      .returning({ id: appointmentsTable.id });
    if (claimed.length === 0) continue;

    const text = buildReminderText(appt.guestName, appt.startTime, roleFromTitle(appt.title));
    // Import diferido: routes/whatsapp arrastra todo el pipeline de AVA.
    const { sendAutoReply } = await import("../routes/whatsapp");
    let ok = await sendAutoReply(appt.orgId, appt.guestPhone, text).catch(() => false);
    if (ok) {
      result.sent++;
    } else {
      ok = await sendApprovedWhatsAppTemplate(appt.orgId, appt.guestPhone, "interview_reminder", [
        appt.guestName ?? "",
        `${apptDateDisplay(appt.startTime)} a las ${apptTimeDisplay(appt.startTime)}`,
      ]).catch(() => false);
      if (ok) result.template++;
    }

    if (ok) {
      // Queda en el historial para que AVA sepa que ya se le recordó.
      await db.insert(messagesTable).values({
        orgId:        appt.orgId,
        clientId:     null,
        externalId:   appt.guestPhone,
        externalName: appt.guestName,
        content:      text,
        direction:    "outbound",
        channel:      "whatsapp",
        status:       "sent",
      }).catch((err) => console.error("[Recordatorio] No se pudo guardar en el historial:", err));
      console.log(`[Recordatorio] ✅ Entrevista #${appt.id} recordada a +${appt.guestPhone}`);
    } else {
      result.failed++;
      console.warn(`[Recordatorio] ❌ No se pudo recordar la entrevista #${appt.id} a +${appt.guestPhone}`);
      await sendAdminTelegram(appt.orgId, [
        "⚠️ No he podido mandar el recordatorio de entrevista",
        "",
        `${appt.guestName ?? "Candidato"} · +${appt.guestPhone}`,
        `${apptDateDisplay(appt.startTime)} a las ${apptTimeDisplay(appt.startTime)} (cita #${appt.id})`,
        "",
        "WhatsApp no deja escribirle (han pasado más de 24 h desde su último mensaje). Escríbele tú.",
      ].join("\n")).catch(() => undefined);
    }
  }
  return result;
}

let started = false;
/** Tick residente cada 15 min (cuando Render está despierto). */
export function startInterviewReminderScheduler(): void {
  if (started) return;
  started = true;
  cron.schedule("*/15 * * * *", async () => {
    try {
      const r = await runInterviewReminderTick();
      if (r.sent || r.template || r.failed) console.log("[Recordatorio] Tick:", r);
    } catch (err) {
      console.error("[Recordatorio] Tick falló:", err);
    }
  });
  console.log("[Recordatorio] Scheduler de recordatorios de entrevista activo (cada 15 min)");
}
