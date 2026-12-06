// ═══════════════════════════════════════════════════════════════════════════
//  AVA — modo "Paco" (administrador) en Telegram
//
//  El bot de Telegram de AVA es público: a cualquiera lo trata como cliente y
//  solo le enseña SUS citas. Pero cuando quien escribe es Paco (su chat_id es
//  RECRUITMENT_ADMIN_TELEGRAM_CHAT_ID, el mismo donde recibe los avisos de
//  candidatos), AVA pasa a ser su asistente y puede consultar la agenda de
//  entrevistas completa, ordenada, y anular una entrevista.
//
//  La identidad se ancla SOLO al chat_id configurado en el servidor: nadie
//  más puede entrar en este modo diciendo que es Paco.
// ═══════════════════════════════════════════════════════════════════════════

import { db, appointmentsTable, avaConversationStateTable, messagesTable } from "@workspace/db";
import { and, asc, desc, eq, gte, ilike, inArray, lt, sql } from "drizzle-orm";
import { getProviderSingleton, type Message, type ToolDefinition } from "../ai/types";
import { lastInboundAt, isInsideWindow, describeLast } from "./deliveryFailures";
import { INTERVIEW_TITLES, roleFromTitle } from "./recruitmentMode";

export function isAdminChat(chatId: number | string): boolean {
  const admin = process.env["RECRUITMENT_ADMIN_TELEGRAM_CHAT_ID"]?.trim();
  return !!admin && admin === String(chatId).trim();
}

type Scope = "proximas" | "hoy" | "manana" | "semana";

function madridParts(d: Date) {
  const f = new Intl.DateTimeFormat("es-ES", {
    timeZone: "Europe/Madrid", weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(d);
  const g = (t: string) => f.find((p) => p.type === t)?.value ?? "";
  return { weekday: g("weekday").replace(".", ""), day: g("day"), month: g("month"), time: `${g("hour")}:${g("minute")}` };
}

function madridDateKey(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(d);
}

/** Inicio del día de Madrid (en UTC) desplazado `offset` días. */
function startOfMadridDay(now: Date, offset: number): Date {
  const key = madridDateKey(new Date(now.getTime() + offset * 86_400_000));
  // Buscar el instante UTC cuya fecha de Madrid cambia a `key` (±2 h de margen DST).
  const guess = new Date(`${key}T00:00:00Z`);
  for (let h = -3; h <= 3; h++) {
    const t = new Date(guess.getTime() + h * 3_600_000);
    if (madridDateKey(t) === key && madridDateKey(new Date(t.getTime() - 3_600_000)) !== key) return t;
  }
  return guess;
}

export async function listInterviews(orgId: number, scope: Scope, now = new Date()) {
  let from = now;
  let to: Date | null = null;
  if (scope === "hoy")    { from = startOfMadridDay(now, 0); to = startOfMadridDay(now, 1); }
  if (scope === "manana") { from = startOfMadridDay(now, 1); to = startOfMadridDay(now, 2); }
  if (scope === "semana") { to = startOfMadridDay(now, 7); }

  const conds = [
    eq(appointmentsTable.orgId, orgId),
    inArray(appointmentsTable.title, INTERVIEW_TITLES),
    inArray(appointmentsTable.status, ["pending", "confirmed"]),
    gte(appointmentsTable.startTime, from),
  ];
  if (to) conds.push(lt(appointmentsTable.startTime, to));

  return db.select().from(appointmentsTable).where(and(...conds)).orderBy(asc(appointmentsTable.startTime));
}

export function formatInterviewList(rows: Array<{
  id: number; startTime: Date; guestName: string | null; guestPhone: string | null; description: string | null; title?: string | null;
}>, scope: Scope): string {
  const label = { proximas: "Próximas entrevistas", hoy: "Entrevistas de hoy", manana: "Entrevistas de mañana", semana: "Entrevistas de los próximos 7 días" }[scope];
  if (rows.length === 0) return `${label}: no hay ninguna. 🗓️`;
  const lines = rows.map((r, i) => {
    const p = madridParts(r.startTime);
    const phone = r.guestPhone && /^\d{9,15}$/.test(r.guestPhone) ? `+${r.guestPhone}` : (r.guestPhone ?? "—");
    return [
      `${i + 1}. ${p.weekday} ${p.day}/${p.month} · ${p.time} — ${r.guestName ?? "Sin nombre"} · ${roleFromTitle(r.title) === "comercial" ? "💼 Comercial" : "🧰 Montador"} (#${r.id})`,
      `   📞 ${phone}`,
      ...(r.description ? [`   ${r.description}`] : []),
    ].join("\n");
  });
  return [`🗓️ ${label} (${rows.length}), de la más próxima a la más lejana:`, "", lines.join("\n\n")].join("\n");
}

async function cancelInterview(orgId: number, id: number): Promise<string> {
  const [row] = await db.update(appointmentsTable)
    .set({ status: "cancelled" })
    .where(and(
      eq(appointmentsTable.id, id),
      eq(appointmentsTable.orgId, orgId),
      inArray(appointmentsTable.title, INTERVIEW_TITLES),
    ))
    .returning({ id: appointmentsTable.id, guestName: appointmentsTable.guestName, startTime: appointmentsTable.startTime });
  if (!row) return JSON.stringify({ success: false, error: `No existe la entrevista #${id}.` });
  const p = madridParts(row.startTime);
  return JSON.stringify({ success: true, message: `Entrevista #${row.id} (${row.guestName ?? "sin nombre"}, ${p.weekday} ${p.day}/${p.month} ${p.time}) anulada.` });
}

// ── Memoria del chat de Paco ────────────────────────────────────────────────
// Se guarda en ava_conversation_state (canal telegram, su chat_id, modo
// "admin"): los últimos mensajes y el envío pendiente de confirmar.
const HISTORY_MAX = 12;
const PENDING_TTL_MS = 30 * 60 * 1000;
type Turn = { role: "user" | "assistant"; content: string };
interface PendingSend { phone: string; name: string | null; appointmentId: number | null; text: string; createdAt: string }

async function loadAdminState(orgId: number, chatId: string) {
  const [row] = await db.select().from(avaConversationStateTable)
    .where(and(eq(avaConversationStateTable.orgId, orgId), eq(avaConversationStateTable.channel, "telegram"), eq(avaConversationStateTable.externalId, chatId)))
    .limit(1);
  const data = (row?.data ?? {}) as Record<string, unknown>;
  return {
    history: (Array.isArray(data["adminHistory"]) ? data["adminHistory"] : []) as Turn[],
    pending: (data["pendingSend"] ?? null) as PendingSend | null,
  };
}

async function saveAdminState(orgId: number, chatId: string, patch: Record<string, unknown>) {
  const json = JSON.stringify(patch);
  await db.insert(avaConversationStateTable)
    .values({ orgId, channel: "telegram", externalId: chatId, mode: "admin", data: patch })
    .onConflictDoUpdate({
      target: [avaConversationStateTable.orgId, avaConversationStateTable.channel, avaConversationStateTable.externalId],
      set: { mode: "admin", data: sql`${avaConversationStateTable.data} || ${json}::jsonb`, updatedAt: new Date() },
    });
}

// ── Responder a un candidato ────────────────────────────────────────────────
/** Busca al candidato por nº de entrevista o por nombre (entre sus entrevistas). */
async function findCandidate(orgId: number, args: Record<string, unknown>) {
  const id = Number(args["appointment_id"]);
  if (Number.isInteger(id) && id > 0) {
    const [a] = await db.select().from(appointmentsTable)
      .where(and(eq(appointmentsTable.id, id), eq(appointmentsTable.orgId, orgId), inArray(appointmentsTable.title, INTERVIEW_TITLES)))
      .limit(1);
    return a ? { match: a, options: [] } : { match: null, options: [] };
  }
  const name = String(args["name"] ?? "").trim();
  if (!name) return { match: null, options: [] };
  const rows = await db.select().from(appointmentsTable)
    .where(and(eq(appointmentsTable.orgId, orgId), inArray(appointmentsTable.title, INTERVIEW_TITLES), ilike(appointmentsTable.guestName, `%${name}%`)))
    .orderBy(desc(appointmentsTable.startTime))
    .limit(5);
  const phones = new Set(rows.map((r) => r.guestPhone));
  return phones.size === 1 ? { match: rows[0]!, options: [] } : { match: null, options: rows };
}

/** Palabras con las que Paco autoriza el envío. Se comprueba en código. */
// Sin \b al final: en JS la "í" no es carácter de palabra y "sí" no casaba.
const CONFIRM_RE = /^\s*(s[ií]|ok|vale|dale|env[ií]a(lo)?|m[aá]nda(lo)?|adelante|perfecto|correcto)(?=$|[\s,.!¡?¿])/i;
export function isSendConfirmation(text: string): boolean {
  const t = text.trim();
  // Corto y sin peros: "vale, pero cambia la hora" NO es confirmar.
  if (t.length > 30 || /\b(pero|cambia|cambiale|quita|pon|antes)\b/i.test(t)) return false;
  return CONFIRM_RE.test(t);
}

async function prepareMessage(orgId: number, chatId: string, args: Record<string, unknown>): Promise<string> {
  // Un borrador nuevo sustituye SIEMPRE al anterior: un "envía" nunca debe
  // mandar un borrador viejo de otro candidato.
  await saveAdminState(orgId, chatId, { pendingSend: null });
  const text = String(args["text"] ?? "").trim();
  if (!text) return JSON.stringify({ error: "Falta el texto del mensaje." });
  const { match, options } = await findCandidate(orgId, args);
  if (!match) {
    if (options.length > 1) {
      return JSON.stringify({ error: "Hay varios candidatos con ese nombre. Pregunta a Paco cuál.", options: options.map((o) => `#${o.id} ${o.guestName} +${o.guestPhone}`) });
    }
    return JSON.stringify({ error: "No encuentro a ese candidato entre las entrevistas. Pide a Paco el número de entrevista (#)." });
  }
  if (!match.guestPhone) return JSON.stringify({ error: "Ese candidato no tiene teléfono guardado." });
  // Solo candidatos que hablaron por WhatsApp (canal de reclutamiento).
  const [conv] = await db.select({ channel: avaConversationStateTable.channel }).from(avaConversationStateTable)
    .where(and(eq(avaConversationStateTable.orgId, orgId), eq(avaConversationStateTable.externalId, match.guestPhone)))
    .limit(1);
  if (conv?.channel !== "whatsapp") return JSON.stringify({ error: "Ese candidato no escribió por WhatsApp; no puedo enviarle desde aquí." });

  // Ventana de 24 h de WhatsApp: fuera de ella Meta acepta el envío pero NO
  // lo entrega (pasó el 06/12 con Antonio). Se avisa antes de ofrecerlo.
  const last = await lastInboundAt(orgId, match.guestPhone);
  if (!isInsideWindow(last)) {
    return JSON.stringify({
      success: false,
      outsideWindow: true,
      draft: text,
      message: `NO se puede enviar desde AVA: ${match.guestName ?? "el candidato"} ${describeLast(last)} y WhatsApp solo entrega mensajes libres en las 24 h siguientes a su último mensaje. Dale a Paco el borrador para que se lo mande él desde su móvil al +${match.guestPhone}, y NO le preguntes si lo envías.`,
    });
  }

  const pending: PendingSend = { phone: match.guestPhone, name: match.guestName, appointmentId: match.id, text, createdAt: new Date().toISOString() };
  await saveAdminState(orgId, chatId, { pendingSend: pending });
  return JSON.stringify({
    success: true,
    preview: `Para ${match.guestName ?? "el candidato"} (+${match.guestPhone}, entrevista #${match.id}):\n\n"${text}"`,
    message: "Enséñale a Paco el borrador tal cual y pregúntale: ¿Lo envío? (responde «envía» o dime qué cambio). NO digas que está enviado.",
  });
}

async function sendPending(orgId: number, chatId: string, userText: string): Promise<string> {
  const { pending } = await loadAdminState(orgId, chatId);
  if (!pending) return JSON.stringify({ error: "No hay ningún mensaje preparado. Prepara primero el mensaje con prepare_message_to_candidate." });
  // Los borradores caducan a los 30 min.
  if (Date.now() - new Date(pending.createdAt).getTime() > PENDING_TTL_MS) {
    await saveAdminState(orgId, chatId, { pendingSend: null });
    return JSON.stringify({ error: "El borrador ha caducado (más de 30 min). Pregunta a Paco si quiere prepararlo de nuevo." });
  }
  // Doble seguro: el envío solo se hace si el mensaje ACTUAL de Paco es una confirmación.
  if (!isSendConfirmation(userText)) {
    return JSON.stringify({ error: "Paco no ha confirmado el envío en este mensaje. Pregúntale si lo envías." });
  }
  // Puede haber pasado tiempo desde el borrador: se comprueba otra vez.
  if (!isInsideWindow(await lastInboundAt(orgId, pending.phone))) {
    await saveAdminState(orgId, chatId, { pendingSend: null });
    return JSON.stringify({ success: false, message: `Ya no se puede enviar: han pasado más de 24 h desde el último mensaje de ${pending.name ?? "el candidato"}. Que Paco se lo mande desde su móvil al +${pending.phone}.` });
  }
  const { sendAutoReply } = await import("../routes/whatsapp");
  const ok = await sendAutoReply(orgId, pending.phone, pending.text).catch(() => false);
  await saveAdminState(orgId, chatId, { pendingSend: null });
  if (!ok) {
    return JSON.stringify({
      success: false,
      message: `WhatsApp no dejó enviarlo a +${pending.phone}. Lo más probable: han pasado más de 24 h desde su último mensaje y Meta solo permite plantillas aprobadas. Dile a Paco que le escriba él directamente.`,
    });
  }
  // Queda en el historial del candidato para que AVA sepa lo que se le dijo.
  await db.insert(messagesTable).values({
    orgId, clientId: null, externalId: pending.phone, externalName: pending.name,
    content: pending.text, direction: "outbound", channel: "whatsapp", status: "sent",
  }).catch((err) => console.error("[AVA Paco] No se guardó en el historial:", err));
  console.log(`[AVA Paco] ✅ Mensaje enviado a +${pending.phone} por orden de Paco`);
  return JSON.stringify({ success: true, message: `Enviado a ${pending.name ?? "el candidato"} (+${pending.phone}).` });
}

const TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "list_interviews",
      description: "Lista las entrevistas de candidatos (montador y comercial), ordenadas de la más próxima a la más lejana.",
      parameters: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["proximas", "hoy", "manana", "semana"], description: "proximas = todas las futuras (por defecto)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_interview",
      description: "Anula una entrevista por su número (#id). Solo si Paco lo pide claramente.",
      parameters: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
    },
  },
  {
    type: "function",
    function: {
      name: "prepare_message_to_candidate",
      description: "Prepara (NO envía) un mensaje de WhatsApp para un candidato. Identifícalo por número de entrevista o por nombre. Devuelve el borrador para que Paco lo confirme.",
      parameters: {
        type: "object",
        properties: {
          appointment_id: { type: "number", description: "Número de entrevista (#)" },
          name:           { type: "string", description: "Nombre del candidato, si no hay número" },
          text:           { type: "string", description: "Texto final del mensaje, en nombre del equipo, tuteando, breve" },
        },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_pending_message",
      description: "Envía el mensaje preparado. SOLO cuando Paco acaba de confirmar (envía / sí / mándalo).",
      parameters: { type: "object", properties: {} },
    },
  },
] as ToolDefinition[];

const SYSTEM = `Eres AVA hablando con Paco, tu jefe, por Telegram. Él gestiona las entrevistas de candidatos a ayudante de montador de cocinas y a comercial de OmniTech Core.
- Si pide ver, ordenar o repasar sus citas/entrevistas/agenda, llama a list_interviews (scope según lo que pida; por defecto "proximas") y devuelve la lista TAL CUAL te la da la herramienta, sin resumirla ni reordenarla.
- Si pide anular una entrevista, llama a cancel_interview con su número y confirma.
- Si quiere responder o escribir a un candidato (o te pega un mensaje de un candidato para contestarle): redacta la respuesta y llama a prepare_message_to_candidate con el número de entrevista o el nombre. Enseña el borrador y pregunta "¿Lo envío?". Si no sabes a qué candidato, pregúntaselo.
- Solo cuando Paco confirme (envía, sí, mándalo…), llama a send_pending_message. Nunca digas que algo está enviado si la herramienta no devolvió success:true.
- Si prepare_message_to_candidate devuelve outsideWindow, explícale a Paco que WhatsApp no lo entregaría y dale el texto para que lo mande él.
- Si pide cambios en el borrador, vuelve a llamar a prepare_message_to_candidate con el texto nuevo.
- No puedes hacer nada más fuera de esto: si te pide otra cosa, dile con claridad qué sí puedes hacer.
- Contesta breve, en español y tuteando. Recuerda lo que Paco te ha dicho en esta conversación.`;

/**
 * Responde a un mensaje de Paco. Devuelve el texto a enviar.
 * Sin IA disponible, cae a la lista de próximas entrevistas.
 */
export async function handleAdminMessage(
  orgId: number,
  text: string,
  opts: { chatId?: string; now?: Date } = {},
): Promise<string> {
  const now = opts.now ?? new Date();
  const chatId = opts.chatId ?? process.env["RECRUITMENT_ADMIN_TELEGRAM_CHAT_ID"] ?? "admin";
  const fallback = async () => formatInterviewList(await listInterviews(orgId, "proximas", now), "proximas");
  if (!process.env["OPENAI_API_KEY"]) return fallback();

  const { history, pending } = await loadAdminState(orgId, chatId).catch(() => ({ history: [] as Turn[], pending: null }));
  const pendingNote = pending && Date.now() - new Date(pending.createdAt).getTime() <= PENDING_TTL_MS
    ? `\n\nHAY UN MENSAJE PREPARADO SIN ENVIAR para ${pending.name ?? "un candidato"} (+${pending.phone}): "${pending.text}". Si Paco confirma, llama a send_pending_message.`
    : "";

  const messages: Message[] = [
    { role: "system", content: SYSTEM + pendingNote },
    ...history.map((h) => ({ role: h.role, content: h.content }) as Message),
    { role: "user", content: text },
  ];

  let reply: string | null = null;
  try {
    const ai = getProviderSingleton();
    for (let round = 0; round < 4 && reply === null; round++) {
      const res = await ai.generate(messages, { model: "gpt-4o-mini", temperature: 0.3, maxTokens: 900, tools: TOOLS, toolChoice: "auto" });
      if (!res.toolCalls?.length) { reply = res.text || null; break; }
      messages.push({ role: "assistant", content: res.text ?? "", tool_calls: res.toolCalls } as Message);
      for (const tc of res.toolCalls) {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>; } catch { /* vacío */ }
        let out: string;
        switch (tc.function.name) {
          case "list_interviews": {
            const scope = (["proximas", "hoy", "manana", "semana"].includes(String(args["scope"])) ? args["scope"] : "proximas") as Scope;
            out = formatInterviewList(await listInterviews(orgId, scope, now), scope);
            break;
          }
          case "cancel_interview":              out = await cancelInterview(orgId, Number(args["id"])); break;
          case "prepare_message_to_candidate":  out = await prepareMessage(orgId, chatId, args); break;
          case "send_pending_message":          out = await sendPending(orgId, chatId, text); break;
          default:                              out = JSON.stringify({ error: "Herramienta no disponible" });
        }
        messages.push({ role: "tool", tool_call_id: tc.id, content: out } as Message);
      }
    }
  } catch (err) {
    console.error("[AVA Paco] Error con la IA, se envía la agenda:", err);
  }
  const final = reply ?? await fallback();

  const newHistory = [...history, { role: "user", content: text }, { role: "assistant", content: final }].slice(-HISTORY_MAX);
  await saveAdminState(orgId, chatId, { adminHistory: newHistory })
    .catch((err) => console.error("[AVA Paco] No se guardó la memoria:", err));
  return final;
}
