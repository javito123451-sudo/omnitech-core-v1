// ═══════════════════════════════════════════════════════════════════════════
//  Reclutamiento — ventana de 24 h de WhatsApp y avisos de entrega fallida
//
//  Meta solo entrega mensajes libres si el destinatario escribió en las
//  últimas 24 h. Fuera de esa ventana ACEPTA la llamada (devuelve wamid) y
//  segundos después manda un estado "failed" (error 131047). Pasó el 06/12
//  con Antonio: AVA dijo "enviado" y no le llegó.
//
//  - lastInboundAt / isInsideWindow: comprobar ANTES de ofrecer un envío.
//  - notifyFailedDelivery: si llega un estado "failed" para un candidato,
//    avisar a Paco por Telegram para que le escriba él.
// ═══════════════════════════════════════════════════════════════════════════

import { db, messagesTable, avaConversationStateTable } from "@workspace/db";
import { and, desc, eq } from "drizzle-orm";
import { sendAdminTelegram } from "../skills/recruitmentSkills";

const WINDOW_MS = 24 * 60 * 60 * 1000;
const SAFETY_MS = 10 * 60 * 1000; // margen: no apurar hasta el último minuto

export async function lastInboundAt(orgId: number, phone: string): Promise<Date | null> {
  const [row] = await db.select({ createdAt: messagesTable.createdAt }).from(messagesTable)
    .where(and(
      eq(messagesTable.orgId, orgId),
      eq(messagesTable.externalId, phone),
      eq(messagesTable.direction, "inbound"),
      eq(messagesTable.channel, "whatsapp"),
    ))
    .orderBy(desc(messagesTable.createdAt))
    .limit(1);
  return row?.createdAt ?? null;
}

export function isInsideWindow(last: Date | null, now = new Date()): boolean {
  return !!last && now.getTime() - last.getTime() < WINDOW_MS - SAFETY_MS;
}

export function describeLast(last: Date | null): string {
  if (!last) return "nunca ha escrito por WhatsApp";
  return `escribió por última vez el ${new Intl.DateTimeFormat("es-ES", {
    timeZone: "Europe/Madrid", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit",
  }).format(last)}`;
}

/**
 * Estado "failed" de Meta. Si el destinatario es un candidato del modo
 * reclutamiento, avisa a Paco. Devuelve true si avisó.
 */
export async function notifyFailedDelivery(recipientId: string, errorCode?: number | null): Promise<boolean> {
  const phone = recipientId.replace(/\D/g, "");
  const [conv] = await db.select().from(avaConversationStateTable)
    .where(and(eq(avaConversationStateTable.channel, "whatsapp"), eq(avaConversationStateTable.externalId, phone)))
    .limit(1);
  if (!conv || conv.mode !== "recruitment") return false;

  const name = ((conv.data?.["candidate"] as { name?: string } | undefined)?.name) ?? null;
  const reason = errorCode === 131047
    ? "Han pasado más de 24 h desde su último mensaje y WhatsApp solo permite plantillas aprobadas."
    : `WhatsApp lo rechazó${errorCode ? ` (error ${errorCode})` : ""}.`;
  const r = await sendAdminTelegram(conv.orgId, [
    "⚠️ Un mensaje a un candidato NO se ha entregado",
    "",
    `${name ?? "Candidato"} · +${phone}`,
    reason,
    "",
    "Escríbele tú directamente desde tu móvil.",
  ].join("\n"));
  return r.sent;
}
