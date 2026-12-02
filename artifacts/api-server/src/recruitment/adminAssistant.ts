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

import { db, appointmentsTable } from "@workspace/db";
import { and, asc, eq, gte, inArray, lt } from "drizzle-orm";
import { getProviderSingleton, type Message, type ToolDefinition } from "../ai/types";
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
] as ToolDefinition[];

const SYSTEM = `Eres AVA hablando con Paco, tu jefe, por Telegram. Él gestiona las entrevistas de candidatos a ayudante de montador de cocinas y a comercial de OmniTech Core.
- Si pide ver, ordenar o repasar sus citas/entrevistas/agenda, llama a list_interviews (scope según lo que pida; por defecto "proximas") y devuelve la lista TAL CUAL te la da la herramienta, sin resumirla ni reordenarla.
- Si pide anular una entrevista, llama a cancel_interview con su número y confirma.
- Para cualquier otra cosa, contesta breve y útil, en español y tuteando.`;

/**
 * Responde a un mensaje de Paco. Devuelve el texto a enviar.
 * Sin IA disponible, cae a la lista de próximas entrevistas.
 */
export async function handleAdminMessage(orgId: number, text: string, now = new Date()): Promise<string> {
  const fallback = async () => formatInterviewList(await listInterviews(orgId, "proximas", now), "proximas");
  if (!process.env["OPENAI_API_KEY"]) return fallback();

  const messages: Message[] = [
    { role: "system", content: SYSTEM },
    { role: "user", content: text },
  ];
  try {
    const ai = getProviderSingleton();
    for (let round = 0; round < 3; round++) {
      const res = await ai.generate(messages, { model: "gpt-4o-mini", temperature: 0.3, maxTokens: 900, tools: TOOLS, toolChoice: "auto" });
      if (!res.toolCalls?.length) return res.text || fallback();
      messages.push({ role: "assistant", content: res.text ?? "", tool_calls: res.toolCalls } as Message);
      for (const tc of res.toolCalls) {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>; } catch { /* vacío */ }
        let out: string;
        if (tc.function.name === "list_interviews") {
          const scope = (["proximas", "hoy", "manana", "semana"].includes(String(args["scope"])) ? args["scope"] : "proximas") as Scope;
          out = formatInterviewList(await listInterviews(orgId, scope, now), scope);
        } else if (tc.function.name === "cancel_interview") {
          out = await cancelInterview(orgId, Number(args["id"]));
        } else {
          out = JSON.stringify({ error: "Herramienta no disponible" });
        }
        messages.push({ role: "tool", tool_call_id: tc.id, content: out } as Message);
      }
    }
    return fallback();
  } catch (err) {
    console.error("[AVA Paco] Error con la IA, se envía la agenda:", err);
    return fallback();
  }
}
