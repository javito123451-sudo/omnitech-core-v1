import { Router } from "express";
import { createHmac, timingSafeEqual } from "crypto";
import {
  db,
  clientsTable,
  activityTable,
  appointmentsTable,
  messagesTable,
  quotesTable,
  agentMemoryTable,
  integrationEventsTable,
  organizationsTable,
  knowledgeBaseTable,
  orgIntegrationsTable,
} from "@workspace/db";
import { eq, and, desc, asc, gt, isNotNull, isNull, ne, inArray } from "drizzle-orm";

// ═══════════════════════════════════════════════════════════════════════════
//  Ava V2 imports
// ═══════════════════════════════════════════════════════════════════════════
import { getProviderSingleton } from "../ai/types";
import { executeSkill, getOpenAIFunctionsForChannel, isSkillAllowedForChannel } from "../skills";
import { classifyIntent, intentToSkill, Intent } from "../intents/intentEngine";

import {
  getWhatsAppCreds,
  resolveWhatsAppVerifyTokens,
  logIntegrationEvent,
  decryptCredentials,
} from "../utils/integrationCreds";
import { logAuditSystem } from "../utils/auditLogger";
import { transcribeAudio } from "../utils/transcribeAudio";
import { textToSpeech } from "../utils/textToSpeech";
import { sendVoice } from "../hub/adapters/whatsappAdapter";
import { IntegrationManager } from "../hub";
import { pauseAutopilotOnReply } from "../utils/autopilotPause";
// OmniSeller Fase 5 — PASO 10/11/13: ramas ADITIVAS y aisladas, añadidas a
// este archivo en vez de crear un segundo webhook de WhatsApp (Meta solo
// permite una URL de webhook por número — ver auditoría de Fase 5). No
// alteran el comportamiento del bot de Autopilot para ningún mensaje que no
// corresponda inequívocamente a una conversación de OmniSeller.
import { processOutreachEvent } from "../outreach/webhooks/eventProcessor";
import { correlateInboundContact } from "../outreach/webhooks/inboundCorrelation";
// Modo reclutamiento (candidatos a ayudante de montador) — convive con el
// modo comercial en el mismo número. Ver recruitment/recruitmentMode.ts.
import { notifyFailedDelivery } from "../recruitment/deliveryFailures";
import { resolveConversation, buildRecruitmentSystemPrompt, type RecruitmentRole, guardRecruitmentToolCall, alreadyProcessedInbound, type AvaMode } from "../recruitment/recruitmentMode";
import { metaGraphBase } from "../utils/metaGraph";

export const whatsappRouter = Router();
export const whatsappWebhookRouter = Router();

// ── Meta webhook payload types ────────────────────────────────────────────────
interface MetaWebhookPayload {
  object: string;
  entry?: Array<{
    id: string;
    changes?: Array<{
      field: string;
      value: {
        messaging_product?: string;
        metadata?: { display_phone_number?: string; phone_number_id?: string };
        contacts?: Array<{ profile: { name: string }; wa_id: string }>;
        messages?: Array<{
          from: string;
          id: string;
          timestamp: string;
          type: string;
          text?:  { body: string };
          audio?: { id: string; mime_type?: string };
          voice?: { id: string; mime_type?: string };
          image?: { id: string; mime_type?: string; caption?: string };
          document?: { id: string; mime_type?: string; filename?: string };
        }>;
        statuses?: Array<{ id: string; status: string; timestamp: string; recipient_id: string; errors?: Array<{ code?: number; title?: string }> }>;
      };
    }>;
  }>;
}

// ── Acceptance / rejection keyword detection ──────────────────────────────────
const ACCEPTANCE_RE =
  /\b(acepto|aprobado?|apruebo|lo apruebo|aceptamos|lo acepto|s[ií] acepto|s[ií] confirmo|s[ií] quiero|de acuerdo|confirmado?|confirmamos|adelante|perfecto|estupendo|fenomenal|trato hecho|dale|ok|vale|por supuesto|claro que s[ií]|me parece bien|me va bien|lo quiero|lo tomamos|quiero seguir|acepto el presupuesto|apruebo el presupuesto|confirmo el presupuesto)\b/i;

const REJECTION_RE =
  /\b(rechazo|rechazado?|no acepto|no (lo )?quiero|cancelar?|cancelo|no me interesa|no por ahora|declin[oa]r?|denegado?|no procede|no gracias|lo descarto|no vamos a seguir|no seguimos)\b/i;

// ── Lead Intelligence keywords (same as Telegram) ─────────────────────────────
const LEAD_HOT_RE  = /\b(presupuesto|precio|coste|costo|cu\u00e1nto cuesta|cuanto vale|contratar|contratar\u00e9|demo|quiero contratar|quiero empezar|c\u00f3mo contrato|propuesta|oferta comercial|me interesa contratar)\b/i;
const LEAD_WARM_RE = /\b(informaci\u00f3n|m\u00e1s info|m\u00e1s informaci\u00f3n|me interesa|interesado|interesada|saber m\u00e1s|c\u00f3mo funciona|qu\u00e9 ofrec\u00e9is|qu\u00e9 servicios|qu\u00e9 hac\u00e9is|qu\u00e9 incluye|cu\u00e9ntame m\u00e1s|qu\u00e9 es|pod\u00e9is ayudarme)\b/i;

// ── Phone normalization — compare last 9 digits ───────────────────────────────
function normalizePhone(phone: string): string {
  return phone.replace(/\D/g, "").slice(-9);
}

// ── Send WhatsApp message with full logging ───────────────────────────────────
/**
 * sendAutoReply — routes through IntegrationManager (DB credentials first),
 * then falls back to env-var credentials if the org has no DB integration row.
 * This ensures the bot replies even when a new contact was auto-assigned to an
 * org that stores credentials only in env vars.
 */
export async function sendAutoReply(orgId: number, toPhone: string, message: string): Promise<boolean> {
  const toClean = toPhone.replace(/\D/g, "");
  console.log(`[waSend] → to=+${toClean.slice(-9)} | org=${orgId} | text="${message.slice(0, 60)}…"`);

  // 1. Try IntegrationManager (uses DB credentials per-org)
  const result = await IntegrationManager.send(orgId, "whatsapp", {
    to:      toClean,
    message,
  });

  if (result.success) {
    console.log(`[waSend] ✅ enviado (DB creds) a +${toClean.slice(-9)} | msgId=${result.providerId ?? "?"}`);
    return true;
  }

  console.warn(`[waSend] ⚠️  IntegrationManager falló (org=${orgId}): ${result.error} — probando env vars…`);

  // 2. Fallback: env-var credentials (backward compat / single-tenant setups)
  const phoneNumberId = process.env["WHATSAPP_BUSINESS_PHONE_ID"];
  const accessToken   = process.env["WHATSAPP_ACCESS_TOKEN"];

  if (!phoneNumberId || !accessToken) {
    console.error(`[waSend] ❌ Sin credenciales de env var — no se puede enviar a +${toClean.slice(-9)}`);
    console.error(`[waSend]    Causa: org=${orgId} no tiene fila en org_integrations.whatsapp y WHATSAPP_BUSINESS_PHONE_ID/WHATSAPP_ACCESS_TOKEN no están configuradas`);
    return false;
  }

  try {
    const r = await fetch(`${metaGraphBase()}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type":  "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to:   toClean,
        type: "text",
        text: { body: message },
      }),
    });
    const data = await r.json() as { messages?: { id: string }[]; error?: { message: string } };
    if (r.ok) {
      console.log(`[waSend] ✅ enviado (env creds fallback) a +${toClean.slice(-9)} | msgId=${data.messages?.[0]?.id ?? "?"}`);
      return true;
    }
    console.error(`[waSend] ❌ Meta API error (env fallback): ${data.error?.message ?? `HTTP ${r.status}`}`);
    return false;
  } catch (err) {
    console.error(`[waSend] ❌ Error de red (env fallback):`, err);
    return false;
  }
}

// ── AI reply generation for WhatsApp messages — Ava V2 pipeline (same as Telegram)
// Uses: KB + Memory + Conversation History + Tool Loop + Skill Engine
async function generateWhatsAppAIReply(params: {
  orgId:      number;
  orgName:    string;
  text:       string;
  fromPhone:  string;
  client:     { id: number; name: string; status: string; company?: string | null; tags?: string | null; notes?: string | null; leadScore?: string | null } | null;
  excludeMsgId?: number;
  // "recruitment" → prompt y catálogo de reclutamiento; por defecto el
  // comportamiento comercial de siempre.
  mode?:        AvaMode;
  role?:        RecruitmentRole | null;
  contactName?: string;
}): Promise<string | null> {
  const apiKey = process.env["OPENAI_API_KEY"];
  if (!apiKey) return null;

  const { orgId, orgName, text, fromPhone, client, excludeMsgId, contactName } = params;
  const mode: AvaMode = params.mode ?? "commercial";
  const isRecruitment = mode === "recruitment";
  const skillChannel = isRecruitment ? "recruitment" : "customer";

  // ── 1. Fetch concurrently: KB, memory, and conversation history ─────────────
  const [kbEntries, memories, rawHistoryRows] = await Promise.all([
    db.select()
      .from(knowledgeBaseTable)
      .where(and(eq(knowledgeBaseTable.orgId, orgId), eq(knowledgeBaseTable.isActive, true)))
      .orderBy(asc(knowledgeBaseTable.sortOrder))
      .limit(25),

    db.select()
      .from(agentMemoryTable)
      .where(and(eq(agentMemoryTable.orgId, orgId), eq(agentMemoryTable.agentSlug, "operator")))
      .orderBy(desc(agentMemoryTable.updatedAt))
      .limit(8),

    client
      ? db.select()
          .from(messagesTable)
          .where(
            excludeMsgId
              ? and(eq(messagesTable.orgId, orgId), eq(messagesTable.clientId, client.id), ne(messagesTable.id, excludeMsgId))
              : and(eq(messagesTable.orgId, orgId), eq(messagesTable.clientId, client.id)),
          )
          .orderBy(desc(messagesTable.createdAt))
          .limit(20)
      // No CRM client linked (guest conversation) — build history from external_id
      // instead, so the AI still remembers what the guest said across messages.
      : db.select()
          .from(messagesTable)
          .where(
            excludeMsgId
              ? and(eq(messagesTable.orgId, orgId), eq(messagesTable.externalId, fromPhone), eq(messagesTable.channel, "whatsapp"), ne(messagesTable.id, excludeMsgId))
              : and(eq(messagesTable.orgId, orgId), eq(messagesTable.externalId, fromPhone), eq(messagesTable.channel, "whatsapp")),
          )
          .orderBy(desc(messagesTable.createdAt))
          .limit(20),
  ]);

  const convHistory: { role: "user" | "assistant"; content: string }[] = (rawHistoryRows as typeof rawHistoryRows)
    .reverse()
    .map((m) => ({
      role:    m.direction === "outbound" ? ("assistant" as const) : ("user" as const),
      content: m.content,
    }));

  console.log(
    `[WA Memoria] clientId=${client?.id ?? "null"} | excludeMsgId=${excludeMsgId ?? "none"} | ` +
    `historyRows=${rawHistoryRows.length} | kbEntries=${kbEntries.length} | memories=${memories.length}`,
  );

  // ── 2. Build context blocks ───────────────────────────────────────────────
  const kbBlock = kbEntries.length > 0
    ? "\n\nBASE DE CONOCIMIENTO DE LA EMPRESA:\n" +
      kbEntries.map((e) => `[${e.category.toUpperCase()}] **${e.title}**\n${e.content.slice(0, 400)}`).join("\n\n")
    : "";

  const memoryBlock = memories.length > 0
    ? "\n\nCONTEXTO DEL NEGOCIO:\n" +
      memories.map((m) => `- ${m.memoryKey}: ${String(m.memoryVal ?? "").slice(0, 120)}`).join("\n")
    : "";

  const clientBlock = client
    ? `\n\nCLIENTE IDENTIFICADO:
- Nombre: ${client.name}
- Estado CRM: ${client.status}
- Lead Score: ${client.leadScore ?? "cold"}${client.company ? `\n- Empresa: ${client.company}` : ""}${client.tags ? `\n- Etiquetas: ${client.tags}` : ""}${client.notes ? `\n- Historial: ${String(client.notes).slice(0, 300)}` : ""}`
    : "";

  // Madrid date/time block
  const now    = new Date();
  const dateStr = now.toLocaleDateString("es-ES", { timeZone: "Europe/Madrid", weekday: "long", year: "numeric", month: "long", day: "numeric" });
  const timeStr = now.toLocaleTimeString("es-ES", { timeZone: "Europe/Madrid", hour: "2-digit", minute: "2-digit" });
  const dateBlock = `\n\n🗓️ FECHA Y HORA ACTUAL (Madrid): ${dateStr}, ${timeStr}. Usa esta fecha para interpretar "hoy", "mañana", "este jueves" etc. al agendar citas.`;

  // ── 3. System prompt (same rules as Telegram, adapted for WhatsApp) ───────
  // Modo reclutamiento: prompt propio SIN base de conocimiento, memoria del
  // negocio ni ficha CRM — ese contexto es de OmniTech y no debe filtrarse
  // a un candidato.
  const systemPrompt = isRecruitment
    ? buildRecruitmentSystemPrompt({ channelLabel: "WhatsApp", dateBlock, role: params.role ?? null })
    : `Eres el asistente comercial inteligente de *${orgName}* en WhatsApp Business. Actúas como comercial consultivo senior.

MISIÓN: Convertir cada conversación en una oportunidad de negocio real.

FLUJO COMERCIAL ADAPTATIVO:
1. Captación → Saluda con energía y crea interés genuino
2. Descubrimiento → Pregunta abierta: ¿en qué puedo ayudarte?
3. Calificación → Entiende su situación: empresa, tamaño, necesidad urgente
4. Recogida de datos → Solicita nombre completo, empresa, email y teléfono de forma natural
5. Presentación → Presenta el servicio o módulo más adecuado a su necesidad
6. Presupuesto/Demo → Ofrece agendar una demo o llamada con el equipo; si piden un presupuesto formal, NO lo crees tú — dile que un asesor se lo prepara y llama a escalate_to_human
7. Conversión → Cierra agendando una cita, o escala con escalate_to_human: "Te pongo en contacto con uno de nuestros asesores ahora"

REGLAS OBLIGATORIAS:
- Responde SIEMPRE en español
- Máximo 3-4 frases por respuesta (WhatsApp = mensajes cortos)
- Tono cálido, cercano y profesional. Tutea siempre (tú/te)
- 1-2 emojis por respuesta máximo
- SIEMPRE termina con una pregunta que avance la conversación
- NO menciones que eres IA ni GPT — eres el asistente del equipo
- NO inventes precios, datos o servicios no documentados
- Si detectas interés comercial → recoge datos de contacto
- NUNCA crees presupuestos desde aquí bajo ningún concepto — no tienes esa herramienta en este canal; si te piden uno, escala con escalate_to_human
- Si no puedes resolver algo con las herramientas disponibles → llama a escalate_to_human (no inventes ni intentes resolverlo de otra forma) y responde: "Te pongo en contacto con un asesor"

REGLAS DE CITAS — DETECCIÓN DE INTENCIÓN (NO interpretar libremente, seguir estas reglas exactas):

INTENCIÓN CONSULTAR ("¿Cuándo tengo cita?", "¿Qué citas tengo?", "¿Cuál es mi próxima reunión?", "¿Cuándo me llamáis?", "¿Qué tengo agendado?", "¿seguro?"):
→ Llama get_client_appointments. Muestra SOLO citas pending o confirmed. Ignora cancelled/rescheduled/completed. NUNCA respondas fechas desde tu memoria.

INTENCIÓN CANCELAR ("Cancela mi cita", "Cancelar cita", "Anula mi cita", "No puedo asistir", "No voy a poder acudir", "Cancela la reunión", "Cancela la llamada", "Elimina mi cita"):
→ Llama cancel_appointment DIRECTAMENTE (sin paso previo de get_client_appointments). Si el usuario menciona una fecha ("mi cita del 15 de agosto", "la del jueves"), pásala en el parámetro date (YYYY-MM-DD) para que el tool sepa exactamente cuál — si no la menciona, no pases date.
→ Si el tool devuelve needsClarification:true (hay varias citas activas que coinciden), NO elijas una por tu cuenta — muestra las opciones (fecha y hora de cada una) y pregunta cuál es. Vuelve a llamar a cancel_appointment con appointment_id o date una vez el usuario aclare.
→ Respuesta obligatoria tras éxito: "Tu cita ha sido cancelada correctamente."

INTENCIÓN REPROGRAMAR ("Cambia mi cita", "Reprograma mi cita", "Mueve mi cita", "Pásala al...", "Cambia la fecha", "Cambia la hora", "Necesito otro horario"):
→ Llama reschedule_appointment DIRECTAMENTE con la nueva fecha/hora (sin paso previo de get_client_appointments). Si el usuario menciona la fecha de la cita ACTUAL que quiere cambiar ("la cita del 15 de agosto"), pásala en el parámetro date (YYYY-MM-DD) — distinto de new_date, que es la fecha nueva.
→ Si el tool devuelve needsClarification:true (hay varias citas activas que coinciden), NO elijas una por tu cuenta — muestra las opciones (fecha y hora de cada una) y pregunta cuál es. Vuelve a llamar a reschedule_appointment con appointment_id o date una vez el usuario aclare.
→ Respuesta obligatoria tras éxito: "Tu cita ha sido reprogramada para [fecha y hora]."

INTENCIÓN NUEVA CITA ("Quiero una cita", "Agenda una reunión", "Reserva una llamada", "Quiero hablar con un asesor", "Necesito una demo"):
→ Si hay bloque "CLIENTE IDENTIFICADO:" en este prompt: llama create_appointment DIRECTAMENTE con la fecha/hora que indique el usuario. No pidas datos de contacto — el cliente ya existe en el CRM.
→ CRM-002 (solo si NO hay bloque "CLIENTE IDENTIFICADO:"): Pide nombre completo (y si es fácil, teléfono o email) de forma natural. En cuanto tengas al menos el nombre y la fecha/hora, llama create_appointment DIRECTAMENTE pasando guest_name (y guest_phone/guest_email si los tiene) — NO crees ni busques un cliente en el CRM antes de agendar, la cita se crea como cita de invitado.

INTENCIÓN FUERA DE ALCANCE (cualquier cosa que NO sea consultar/cancelar/reprogramar/crear una cita: facturación, precios exactos, presupuestos formales, temas legales, soporte técnico, quejas, o cualquier otra petición): NO intentes resolverlo tú ni inventes una respuesta. Llama a escalate_to_human con reason (qué pide) y summary (resumen de la conversación), y responde con naturalidad que un miembro del equipo se pondrá en contacto en breve.

REGLA DE VALIDACIÓN (CRM-003): Después de create_appointment/reschedule_appointment/cancel_appointment, el tool verifica en la base de datos. SOLO confirma éxito si el tool devuelve success:true Y verified:true. NUNCA confirmes desde tu memoria ni si el tool devuelve error.
REGLA DE VISIBILIDAD: Citas activas = solo pending y confirmed. Nunca muestres cancelled/rescheduled/completed.
REGLA DE ALCANCE DE HERRAMIENTAS: En este canal SOLO tienes create_appointment, reschedule_appointment, cancel_appointment, get_appointments y escalate_to_human. No tienes acceso a contabilidad, listado de clientes, presupuestos ni tareas — ni menciones esas cosas como si pudieras hacerlas.
- IMPORTANTE: Recuerda TODO lo que el usuario te ha dicho en esta conversación${kbBlock}${memoryBlock}${clientBlock}${dateBlock}`;

  // ── 4. Tool definitions (same as Telegram) ─────────────────────────────────
  // Restricted catalog: WhatsApp is an unauthenticated public channel, so AVA
  // only gets appointment self-service + escalate_to_human here — never the
  // full CRM/accounting catalog (see skills/index.ts).
  const waTools = getOpenAIFunctionsForChannel(skillChannel);

  // ── 5. Build messages array ───────────────────────────────────────────────
  const loopMessages: import("../ai/types").Message[] = [
    { role: "system", content: systemPrompt },
    ...convHistory,
    { role: "user", content: text },
  ];

  console.log(
    `[WA Memoria] AI call: ${loopMessages.length} messages total ` +
    `(1 system + ${convHistory.length} history + 1 current)`,
  );

  try {
    const aiProvider = getProviderSingleton();

    // ── Multi-round tool calling loop (max 4 rounds) ─────────────────────────
    let totalTokens = 0;
    let lastAppointmentId: number | undefined;
    const MAX_ROUNDS = 4;

    for (let round = 0; round < MAX_ROUNDS; round++) {
      const response = await aiProvider.generate(loopMessages, {
        model:       (process.env["OPENAI_DEFAULT_MODEL"] ?? "gpt-6-luna"),
        temperature: round === 0 ? 0.72 : 0.65,
        maxTokens:   round < MAX_ROUNDS - 1 ? 600 : 400,
        tools:       waTools,
        toolChoice:  "auto",
      });

      totalTokens += response.usage?.totalTokens ?? 0;
      const textReply = response.text;
      const toolCalls = response.toolCalls;

      // ── No tool call → this is the final text reply ─────────────────────
      if (!toolCalls || toolCalls.length === 0) {
        console.log(`[WA Memoria] Respuesta generada | round=${round} | tokens=${totalTokens} | len=${textReply.length}`);
        return textReply || null;
      }

      // ── Execute ALL tool calls returned in this round ─────────────────
      // OpenAI may batch multiple tool calls in one response; we MUST
      // push a tool-response message for every tool_call_id in the
      // assistant message — otherwise round+1 gets a 400 BadRequestError.
      const toolResponseMessages: import("../ai/types").Message[] = [];

      for (const tc of toolCalls) {
        const tName = tc.function.name;
        let tArgs: Record<string, unknown> = {};
        try { tArgs = JSON.parse(tc.function.arguments) as Record<string, unknown>; } catch { /* malformed args */ }

        console.log(`[WA Tool] round=${round} calling=${tName} | args=${tc.function.arguments.slice(0, 200)}`);

        // Hard code-level barrier (not just "the model wasn't offered this
        // tool") — WhatsApp is a customer channel, so reject anything outside
        // the restricted catalog even if a tool call for it somehow comes
        // back from the model.
        if (!isSkillAllowedForChannel(tName, skillChannel)) {
          console.warn(`[WA Tool] ⛔ Blocked disallowed tool call for ${skillChannel} channel: ${tName}`);
          toolResponseMessages.push({
            role:         "tool",
            tool_call_id: tc.id,
            content:      JSON.stringify({ error: "Herramienta no disponible en este canal." }),
          });
          continue;
        }

        // Reclutamiento: no permitir una segunda entrevista para el mismo candidato.
        if (isRecruitment) {
          const guarded = await guardRecruitmentToolCall(tName, orgId, fromPhone);
          if (guarded) {
            toolResponseMessages.push({ role: "tool", tool_call_id: tc.id, content: guarded });
            continue;
          }
        }

        // ══ Ava V2: Route each tool call through the Skill Engine ══
        const skillResult = await executeSkill(
          tName,
          tArgs,
          orgId,
          {
            // En reclutamiento la entrevista es SIEMPRE cita de invitado,
            // aunque el número coincida con un cliente del CRM.
            client: client && !isRecruitment ? { id: client.id, name: client.name } : null,
            channel: "whatsapp",
            lastAppointmentId,
            meta: { externalName: contactName ?? null, mode },
            // Always populated — lets guest (no-client) skills resolve "my
            // appointment" from the sender's phone number, not just from
            // conversation-turn memory (see FIX-AU / guest appointment actions).
            guestIdentity: fromPhone,
          },
        );
        if (skillResult.lastAppointmentId) {
          lastAppointmentId = skillResult.lastAppointmentId;
        }
        const toolResult = skillResult.result;
        console.log(`[WA Tool] ${tName} → ${toolResult.slice(0, 250)}`);

        toolResponseMessages.push({
          role:         "tool",
          tool_call_id: tc.id,
          content:      toolResult,
        });
      }

      // Append assistant message (content null when only tool_calls, per OpenAI spec)
      // then ALL tool responses — one per tool_call_id, no orphans.
      loopMessages.push({
        role:       "assistant",
        content:    textReply || "",
        tool_calls: toolCalls,
      });
      for (const trm of toolResponseMessages) {
        loopMessages.push(trm);
      }
    }

    console.warn("[WA Memoria] Tool loop exhausted without text reply");
    return null;

  } catch (err) {
    console.error("[WhatsApp AI] AI error:", err);
    return null;
  }
}

// ── Resolve org credentials from WhatsApp phone_number_id ────────────────────
// Used for media download when the org cannot yet be determined from the client.
async function resolveOrgFromPhoneNumberId(
  phoneNumberId: string,
): Promise<{ orgId: number; accessToken: string } | null> {
  try {
    const rows = await db
      .select()
      .from(orgIntegrationsTable)
      .where(eq(orgIntegrationsTable.integrationSlug, "whatsapp"));

    for (const row of rows) {
      if (!row.credentialsEnc) continue;
      const creds = decryptCredentials(row.credentialsEnc);
      if (creds["phoneNumberId"] === phoneNumberId && creds["accessToken"]) {
        return { orgId: row.orgId, accessToken: creds["accessToken"] };
      }
    }
  } catch { /* fall through */ }

  // Fallback: env-var credentials match
  const envPhoneId = process.env.WHATSAPP_BUSINESS_PHONE_ID;
  const envToken   = process.env.WHATSAPP_ACCESS_TOKEN;
  if (envPhoneId === phoneNumberId && envToken) {
    try {
      const [row] = await db
        .select({ orgId: orgIntegrationsTable.orgId })
        .from(orgIntegrationsTable)
        .where(eq(orgIntegrationsTable.integrationSlug, "whatsapp"))
        .limit(1);
      if (row) return { orgId: row.orgId, accessToken: envToken };
    } catch { /* ignore */ }
    // No org row found — use env creds with orgId 1 as last resort
    return { orgId: 1, accessToken: envToken };
  }

  return null;
}

// ── Download WhatsApp media via Meta Graph API ────────────────────────────────
async function downloadWhatsAppAudio(
  mediaId: string,
  accessToken: string,
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  try {
    // Step 1: resolve the temporary download URL
    const metaRes = await fetch(`${metaGraphBase()}/${mediaId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!metaRes.ok) {
      console.warn(`[downloadWhatsAppAudio] getMedia failed: HTTP ${metaRes.status}`);
      return null;
    }
    const metaData = await metaRes.json() as { url?: string; mime_type?: string };
    if (!metaData.url) return null;

    // Step 2: download the binary
    const audioRes = await fetch(metaData.url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!audioRes.ok) {
      console.warn(`[downloadWhatsAppAudio] Audio download failed: HTTP ${audioRes.status}`);
      return null;
    }

    const buffer = Buffer.from(await audioRes.arrayBuffer());
    return { buffer, mimeType: metaData.mime_type ?? "audio/ogg" };
  } catch (err) {
    console.error("[downloadWhatsAppAudio] Error:", String(err));
    return null;
  }
}

// ── Core: process one incoming WhatsApp message ───────────────────────────────
async function processIncomingMessage(payload: {
  fromPhone:     string;
  text:          string;
  waMessageId:   string;
  contactName?:  string; // from Meta contacts[] array
  isAudio?: boolean; // AVA VOICE: true si el usuario mandó audio
  phoneNumberId?: string; // Meta business phone_number_id — used to resolve org
  // OmniSeller Fase 5 — PASO 13: true solo si X-Hub-Signature-256 se
  // verificó con éxito para ESTA petición. Nunca se aplican efectos de
  // OmniSeller (correlación/tracking/suppression/audit) si esto no es true
  // — ver el guard más abajo. No afecta al resto del pipeline del bot
  // (CRM/Autopilot), que sigue su comportamiento preexistente.
  signatureVerified?: boolean;
}): Promise<void> {
  const { fromPhone, text, contactName, phoneNumberId, isAudio } = payload;
  const normalizedIncoming = normalizePhone(fromPhone);

  // Meta reenvía el mismo mensaje si tardamos en contestar (p. ej. al
  // despertar Render) y se contestaba dos veces. Se ignora el repetido.
  if (alreadyProcessedInbound(payload.waMessageId ? `wa:${payload.waMessageId}` : null)) {
    console.log(`[WA] Mensaje duplicado ignorado (wamid=${payload.waMessageId})`);
    return;
  }

  console.log(`[WA] ──────────────────────────────────────────────`);
  console.log(`[WA] PASO 1 — Webhook recibido`);
  console.log(`[WA]   Número remitente : +${normalizedIncoming} (raw: ${fromPhone})`);
  console.log(`[WA]   Nombre contacto  : ${contactName ?? "(sin nombre)"}`);
  console.log(`[WA]   phone_number_id  : ${phoneNumberId ?? "(no disponible)"}`);
  console.log(`[WA]   Mensaje          : "${text.slice(0, 120)}${text.length > 120 ? "…" : ""}"`);

  // ── PASO 2: Resolver el org correcto desde phone_number_id ─────────────────
  // This is the org whose WhatsApp line received the message.
  // Without this, new clients get assigned to the wrong org and sends fail.
  console.log(`[WA] PASO 2 — Resolviendo Workspace…`);
  let resolvedOrgId: number | null = null;
  if (phoneNumberId) {
    const creds = await resolveOrgFromPhoneNumberId(phoneNumberId);
    if (creds) {
      resolvedOrgId = creds.orgId;
      console.log(`[WA]   ✅ Workspace encontrado por phone_number_id: org=${resolvedOrgId}`);
    } else {
      console.warn(`[WA]   ⚠️  No se encontró org para phone_number_id=${phoneNumberId} — se usará fallback`);
    }
  } else {
    console.warn(`[WA]   ⚠️  phone_number_id no disponible en el webhook — se usará fallback`);
  }

  // Fallback: first org in DB (only if phone_number_id resolution failed)
  if (!resolvedOrgId) {
    try {
      const [firstOrg] = await db.select({ id: organizationsTable.id }).from(organizationsTable).limit(1);
      if (firstOrg?.id) {
        resolvedOrgId = firstOrg.id;
        console.log(`[WA]   ℹ️  Fallback: usando primer org en DB id=${resolvedOrgId}`);
      }
    } catch { /* non-critical */ }
  }

  const auditOrgId = resolvedOrgId ?? 1;

  // ── PASO 3: Buscar contacto existente — SOLO en el org dueño de la línea ──
  // CRÍTICO: filtrar por auditOrgId para evitar fuga de datos entre workspaces.
  // Un número que escribe a OmniTech pero existe como cliente de otra org
  // debe tratarse como contacto anónimo para OmniTech.
  console.log(`[WA] PASO 3 — Buscando contacto para +${normalizedIncoming} en org=${auditOrgId}…`);
  const allWithPhone = await db
    .select()
    .from(clientsTable)
    .where(and(isNotNull(clientsTable.phone), eq(clientsTable.orgId, auditOrgId)));

  let client = allWithPhone.find((c) =>
    c.phone ? normalizePhone(c.phone) === normalizedIncoming : false,
  ) ?? null;

  if (client) {
    console.log(`[WA]   ✅ Cliente CRM vinculado: id=${client.id} name="${client.name}" org=${client.orgId}`);
  } else {
    console.log(`[WA]   ℹ️  Número no encontrado en org=${auditOrgId} — conversación anónima`);
  }

  // Log message_received with structured payload
  const basePayload: Record<string, unknown> = {
    phone:       fromPhone,
    phoneNorm:   normalizedIncoming,
    messageText: text.slice(0, 200),
    clientFound: client !== null,
    clientId:    client?.id ?? null,
    clientName:  client?.name ?? null,
  };

  const orgId = auditOrgId;

  // Lookup org name for AI context
  let orgName = "Nuestro negocio";
  try {
    const [org] = await db.select({ name: organizationsTable.name }).from(organizationsTable).where(eq(organizationsTable.id, orgId));
    if (org?.name) orgName = org.name;
  } catch { /* non-critical */ }

  console.log(`[WA] PASO 5 — Workspace confirmado: id=${orgId} name="${orgName}"`);

  // 2. Store the inbound message — use .returning() to get ID for history exclusion
  let savedInboundId: number | undefined;
  const [savedInbound] = await db.insert(messagesTable).values({
    orgId,
    clientId:     client?.id ?? null,
    externalId:   fromPhone,
    externalName: contactName ?? null,
    content:      text,
    direction:    "inbound",
    channel:      "whatsapp",
    isAi:         false,
    status:       "received",
  }).returning({ id: messagesTable.id });
  savedInboundId = savedInbound?.id;
  console.log(`[WA Memoria] Inbound saved: msgId=${savedInboundId ?? "?"} | clientId=${client?.id ?? "null (anónimo)"}`);

  // ── Client Autopilot: regla crítica — el cliente respondió, pausar de inmediato ──
  if (client) {
    pauseAutopilotOnReply(orgId, client.id).catch((err) =>
      console.error("[WA] pauseAutopilotOnReply error:", err),
    );
  }

  // ── OmniSeller Fase 5 — PASO 11: rama ADITIVA y aislada. Si este
  // remitente corresponde INEQUÍVOCAMENTE (mismo org, mismo canal, al menos
  // un envío de Outreach ya realizado — correlateInboundContact) a una
  // conversación de OmniSeller, se registra el evento normalizado + audit y
  // se omite el resto del pipeline del bot para ESTE mensaje: sin
  // auto-reply, sin IA, sin follow-up (regla explícita de Fase 5). Si no
  // hay correlación clara, el comportamiento es EXACTAMENTE el de siempre
  // — cero cambios para cualquier conversación que no sea de OmniSeller.
  const outreachCorrelation = payload.signatureVerified
    ? await correlateInboundContact(orgId, "whatsapp", fromPhone).catch(() => null)
    : null;
  if (outreachCorrelation) {
    await processOutreachEvent({
      provider: "whatsapp",
      externalEventId: `whatsapp_inbound:${orgId}:${outreachCorrelation.contactId}:${payload.waMessageId ?? Date.now()}`,
      eventType: "whatsapp_inbound",
      rawPayload: { fromPhone, text: text.slice(0, 500), waMessageId: payload.waMessageId },
      correlate: { by: "resolved", orgId, contactId: outreachCorrelation.contactId, leadMessageId: outreachCorrelation.mostRecentLeadMessageId ?? undefined },
    }).catch((err) => console.error("[WhatsApp Webhook] OmniSeller inbound processing error:", err));
    console.log(`[WA] Mensaje correlacionado con OmniSeller (contactId=${outreachCorrelation.contactId}) — sin auto-reply, sin IA.`);
    return;
  }

  // ── Modo de la conversación (comercial / reclutamiento), por external_id ──
  const conv = await resolveConversation({ orgId, channel: "whatsapp", externalId: fromPhone, text });
  const convMode = conv.mode;
  const isRecruitment = convMode === "recruitment";

  // ── Phase 3: Lead Intelligence — solo si existe cliente CRM vinculado ──────
  // (no en reclutamiento: un candidato diciendo "me interesa" no es un lead)
  if (client && !isRecruitment) {
    const trimmedLower = text.toLowerCase();
    let newLeadScore: string | null = null;
    if (LEAD_HOT_RE.test(trimmedLower)) {
      newLeadScore = "caliente";
    } else if (LEAD_WARM_RE.test(trimmedLower) && client.leadScore !== "caliente") {
      newLeadScore = "tibio";
    }
    if (newLeadScore && newLeadScore !== client.leadScore) {
      db.update(clientsTable)
        .set({ leadScore: newLeadScore, leadIntent: text.slice(0, 500), updatedAt: new Date() })
        .where(eq(clientsTable.id, client.id))
        .catch((e) => console.error("[Lead Intelligence] update error:", e));
      logIntegrationEvent({
        orgId, integrationSlug: "whatsapp", direction: "inbound",
        eventType: "lead_detected", status: "processed",
        summary:   `Lead ${newLeadScore} detectado · ${client.name}: "${text.slice(0, 80)}"`,
        payloadJson: { phone: fromPhone, leadScore: newLeadScore, clientId: client.id },
      });
    }
  }

  // 3. Log activity
  await db.insert(activityTable).values({
    orgId,
    type:        "whatsapp_received",
    description: `Mensaje vía WhatsApp de +${normalizedIncoming}${client ? ` (${client.name})` : ""}: "${text.slice(0, 80)}${text.length > 80 ? "…" : ""}"`,
    clientName:  client?.name ?? null,
  }).catch(() => {/* non-critical */});

  logAuditSystem({
    actorClerkId: `system:whatsapp:${orgId}`,
    action:    "whatsapp_message_received",
    resource:  "whatsapp_message",
    resourceId: String(client?.id ?? "unknown"),
    orgId,
    details: {
      clientId:   client?.id ?? null,
      clientName: client?.name ?? null,
      phone:      fromPhone.slice(-9),
      preview:    text.slice(0, 120),
      result:     "success",
    },
    severity: "info",
    result:   "success",
  });

  const trimmed = text.trim();

  // 4. Check for acceptance / rejection keywords
  const isAccepted = ACCEPTANCE_RE.test(trimmed);
  const isRejected = !isAccepted && REJECTION_RE.test(trimmed);

  // 5. Find the most recent sent/pending quote — solo si existe cliente CRM vinculado
  const [quote] = client
    ? await db
        .select()
        .from(quotesTable)
        .where(
          and(
            eq(quotesTable.orgId,    orgId),
            eq(quotesTable.clientId, client.id),
            inArray(quotesTable.status, ["sent", "pending"]),
          ),
        )
        .orderBy(desc(quotesTable.updatedAt))
        .limit(1)
    : [undefined];

  const quotePayload = {
    quoteFound:    !!quote,
    quoteId:       quote?.id ?? null,
    quoteTitle:    quote?.title ?? null,
    quoteTotal:    quote?.total ?? null,
    quoteCurrency: quote?.currency ?? "EUR",
  };

  // 6. Log integration event — message received
  logIntegrationEvent({
    orgId,
    integrationSlug: "whatsapp",
    direction:       "inbound",
    eventType:       "message_received",
    status:          "processed",
    summary:         `Mensaje de ${client?.name ?? `+${fromPhone.slice(-9)}`} (+${fromPhone.slice(-9)}): "${text.slice(0, 80)}${text.length > 80 ? "…" : ""}"`,
    payloadJson:     {
      ...basePayload,
      ...quotePayload,
      isAcceptanceKeyword: isAccepted,
      isRejectionKeyword:  isRejected,
      result: isAccepted ? "keyword_accepted" : isRejected ? "keyword_rejected" : "no_keyword",
    },
  });

  // ── 7. Keyword path: acceptance / rejection con presupuesto — requiere cliente CRM ──
  // En reclutamiento se salta: "vale" / "perfecto" de un candidato no es
  // aceptar un presupuesto.
  if (!isRecruitment && client && (isAccepted || isRejected) && quote) {

    const newQuoteStatus = isAccepted ? "accepted" : "rejected";
    const activityType   = isAccepted ? "quote_accepted" : "quote_rejected";
    const totalFormatted = new Intl.NumberFormat("es-ES", {
      style: "currency", currency: quote.currency ?? "EUR",
    }).format(quote.total ?? 0);
    const verb = isAccepted ? "ACEPTADO" : "RECHAZADO";

    // Update quote status
    await db
      .update(quotesTable)
      .set({ status: newQuoteStatus, updatedAt: new Date() })
      .where(eq(quotesTable.id, quote.id));

    // Promote client to "active" on acceptance (never demote)
    let clientPromoted = false;
    if (isAccepted && client.status !== "active") {
      await db
        .update(clientsTable)
        .set({ status: "active" })
        .where(eq(clientsTable.id, client.id));
      clientPromoted = true;
    }

    // Log activity feed
    await db.insert(activityTable).values({
      orgId,
      type:        activityType,
      description: `Presupuesto "${quote.title}" ${verb} por ${client.name} vía WhatsApp — ${totalFormatted}`,
      clientName:  client.name,
    });

    logAuditSystem({
      actorClerkId: `system:whatsapp:${orgId}`,
      action:    isAccepted ? "whatsapp_quote_accepted" : "whatsapp_quote_rejected",
      resource:  "quote",
      resourceId: String(quote.id),
      orgId,
      details: {
        clientId:   client.id,
        clientName: client.name,
        phone:      fromPhone.slice(-9),
        quoteId:    quote.id,
        quoteTitle: quote.title,
        quoteTotal: quote.total,
        currency:   quote.currency ?? "EUR",
        totalFormatted,
        clientPromoted: false,
        result: newQuoteStatus,
      },
      severity: "info",
      result:   "success",
    });

    // Create memory entry (only on acceptance)
    let memoryCreated = false;
    if (isAccepted) {
      const memKey = `ventas:presupuesto_aceptado_${quote.id}`;
      const memVal = `Presupuesto "${quote.title}" ACEPTADO por ${client.name} vía WhatsApp el ${new Date().toLocaleDateString("es-ES", { day: "numeric", month: "long", year: "numeric" })}. Importe: ${totalFormatted}. Cliente ascendido a activo automáticamente.`;
      await db
        .insert(agentMemoryTable)
        .values({
          orgId,
          agentSlug: "crm-assistant",
          memoryKey: memKey,
          memoryVal: memVal,
          title:     `Venta cerrada — ${client.name}`,
          category:  "ventas",
          tags:      "presupuesto,aceptado,whatsapp,automático",
          source:    "whatsapp_webhook",
        })
        .onConflictDoUpdate({
          target: [agentMemoryTable.orgId, agentMemoryTable.agentSlug, agentMemoryTable.memoryKey],
          set: { memoryVal: memVal, updatedAt: new Date() },
        })
        .catch((err) => console.error("[WhatsApp Webhook] Memory insert failed:", err));
      memoryCreated = true;
    }

    // Send keyword-specific auto-reply
    const keywordReplyText = isAccepted
      ? `¡Hola ${client.name.split(" ")[0]}! ✅ Hemos registrado tu confirmación del presupuesto "${quote.title}" por ${totalFormatted}. Nos pondremos en contacto contigo muy pronto para coordinar los próximos pasos. ¡Muchas gracias!`
      : `Hola ${client.name.split(" ")[0]}, hemos recibido tu respuesta sobre el presupuesto "${quote.title}". Si tienes alguna duda o quieres hablar sobre alternativas, estamos a tu disposición. ¡Gracias por considerarnos!`;

    const autoReplySent = await sendAutoReply(orgId, fromPhone, keywordReplyText);

    logIntegrationEvent({
      orgId,
      integrationSlug: "whatsapp",
      direction:       "inbound",
      eventType:       isAccepted ? "quote_accepted" : "quote_rejected",
      status:          "processed",
      summary:         `Presupuesto "${quote.title}" ${verb} por ${client.name} — ${totalFormatted}`,
      payloadJson:     {
        phone: fromPhone, phoneNorm: normalizedIncoming,
        clientId: client.id, clientName: client.name, clientPromoted,
        quoteId: quote.id, quoteTitle: quote.title, quoteTotal: quote.total,
        quoteCurrency: quote.currency ?? "EUR", totalFormatted,
        result: newQuoteStatus, memoryCreated, autoReplySent,
      },
    });

    if (autoReplySent) {
      await db.insert(activityTable).values({
        orgId,
        type:        "whatsapp_sent",
        description: `Respuesta automática enviada a ${client.name} tras ${verb.toLowerCase()} presupuesto "${quote.title}"`,
        clientName:  client.name,
      }).catch(() => {});
    }

    console.log(`[WhatsApp Webhook] ✅ Quote #${quote.id} "${quote.title}" ${newQuoteStatus} by ${client.name} | memory=${memoryCreated} | autoReply=${autoReplySent}`);
    return; // keyword path handled — skip AI reply
  }

  // ── 8. AI reply for all other messages (no keyword match, or keyword without quote) ──
  const senderLabel = client?.name ?? `+${normalizedIncoming}`;
  console.log(`[WA] PASO 7 — Llamada a la IA para ${senderLabel} org=${orgId} modo=${convMode}`);
  const aiReply = await generateWhatsAppAIReply({
    orgId,
    orgName,
    text,
    fromPhone,
    client,
    excludeMsgId: savedInboundId,
    mode:         convMode,
    role:         conv.role,
    contactName,
  });

  if (!aiReply) {
    console.warn(`[WA] PASO 7 ❌ Sin respuesta de IA para ${senderLabel} — OPENAI_API_KEY no configurada o error`);
    logIntegrationEvent({
      orgId,
      integrationSlug: "whatsapp",
      direction:       "outbound",
      eventType:       "ai_reply_skipped",
      status:          "error",
      summary:         `Sin respuesta IA para ${senderLabel} — revisar OPENAI_API_KEY`,
      payloadJson:     { phone: fromPhone, clientId: client?.id ?? null, clientName: client?.name ?? null },
    });
    return;
  }

  console.log(`[WA] PASO 8 — Respuesta de IA generada (${aiReply.length} chars): "${aiReply.slice(0, 80)}${aiReply.length > 80 ? "…" : ""}"`);

  // Store AI reply in messages table — capture ID to update status if send fails
  const savedOutboundRows = await db.insert(messagesTable).values({
    orgId,
    clientId:     client?.id ?? null,
    externalId:   fromPhone,
    externalName: contactName ?? null,
    content:      aiReply,
    direction:    "outbound",
    channel:      "whatsapp",
    isAi:         true,
    status:       "sent",
  }).returning({ id: messagesTable.id }).catch((err) => {
    console.error("[WA] AI message save failed:", err);
    return [] as { id: number }[];
  });
  const savedOutboundId = savedOutboundRows[0]?.id;

  // Send via WhatsApp Business API
  console.log(`[WA] PASO 9 — Enviando respuesta a +${normalizedIncoming} vía WhatsApp org=${orgId}…`);
  // ── AVA VOICE: si el usuario mandó audio y la voz está activada, manda voz ──
  let aiSent = false;
  const AVA_VOICE_ENABLED = process.env.AVA_VOICE_ENABLED === "true";
  const AVA_VOICE_MODE = process.env.AVA_VOICE_MODE || "audio_only";
  const incomingWasAudio = isAudio === true;
  const shouldUseVoice = AVA_VOICE_ENABLED && (AVA_VOICE_MODE === "always" || (AVA_VOICE_MODE === "audio_only" && incomingWasAudio));
  console.log(`[AVA VOICE DEBUG] AVA_VOICE_ENABLED=${AVA_VOICE_ENABLED} MODE=${AVA_VOICE_MODE} isAudio=${isAudio} incomingWasAudio=${incomingWasAudio} shouldUseVoice=${shouldUseVoice}`);
  if (shouldUseVoice) {
    let audioBuffer: Buffer | null = null;
    try {
      console.log(`[AVA VOICE DEBUG] TTS start...`);
      audioBuffer = await Promise.race([
        textToSpeech(aiReply),
        new Promise<null>((_, rej) => setTimeout(() => rej(new Error("TTS timeout 10s")), 10000)),
      ]) as Buffer | null;
    } catch (e) {
      console.log(`[AVA VOICE DEBUG] TTS fallo/timeout, fallback a texto: ${String(e)}`);
      audioBuffer = null;
    }
    console.log(`[AVA VOICE DEBUG] TTS audioBuffer=${audioBuffer ? audioBuffer.length : "NULL"} bytes`);
    // AVA VOICE: usa IntegrationManager como el texto, con creds DB

    if (audioBuffer) {
      try {
        // DIRECTO a Meta, sin pasar por la integracion escalable que falla con audio
        // sendVoice ya esta importado arriba, linea 34
        const dbCreds = await getWhatsAppCreds(orgId);
        // Si hay creds en env, usa directo. Si no, prueba IntegrationManager
        if (dbCreds) {
          aiSent = await sendVoice(fromPhone, audioBuffer, { accessToken: dbCreds.accessToken, phoneNumberId: dbCreds.phoneNumberId });
          console.log(`[AVA VOICE DEBUG] sendVoice DB creds source=${dbCreds.source} success=${aiSent}`);
        } else {
          const voiceResult = await IntegrationManager.send(orgId, "whatsapp", { to: fromPhone, message: "", audioBuffer } as any);
          aiSent = voiceResult.success;
          console.log(`[AVA VOICE DEBUG] IntegrationManager.send voice success=${voiceResult.success} error=${(voiceResult as any).error ?? "none"}`);
        }
        if (aiSent) console.log(`[WA] PASO 9 🎤 Respuesta enviada como VOZ a +${normalizedIncoming}`);
      } catch (e) {
        console.log(`[AVA VOICE DEBUG] sendVoice directo error=${String(e)}`);
        aiSent = false;
      }
    }
    if (!aiSent) console.warn("[WA] PASO 9 ⚠ Voz falló, haciendo fallback a texto");
  }
  if (!aiSent) {
    aiSent = await sendAutoReply(orgId, fromPhone, aiReply);
  }

  // Update message status if send failed
  if (!aiSent) {
    console.error(`[WA] PASO 9 ❌ Envío fallido a +${normalizedIncoming} — revisar credenciales WhatsApp para org=${orgId}`);
    if (savedOutboundId) {
      await db.update(messagesTable)
        .set({ status: "failed" })
        .where(eq(messagesTable.id, savedOutboundId))
        .catch(() => {});
    }
  } else {
    console.log(`[WA] PASO 9 ✅ Respuesta enviada a +${normalizedIncoming}`);
  }

  logIntegrationEvent({
    orgId,
    integrationSlug: "whatsapp",
    direction:       "outbound",
    eventType:       aiSent ? "ai_reply_sent" : "ai_reply_failed",
    status:          aiSent ? "processed" : "error",
    summary:         `IA ${aiSent ? "respondió" : "NO enviada"} a ${senderLabel}: "${aiReply.slice(0, 80)}${aiReply.length > 80 ? "…" : ""}"`,
    payloadJson:     { phone: fromPhone, clientId: client?.id ?? null, clientName: client?.name ?? null, aiReply, sent: aiSent },
  });

  if (aiSent) {
    await db.insert(activityTable).values({
      orgId,
      type:        "whatsapp_sent",
      description: `IA respondió a ${senderLabel} vía WhatsApp: "${aiReply.slice(0, 80)}${aiReply.length > 80 ? "…" : ""}"`,
      clientName:  client?.name ?? null,
    }).catch(() => {});
  }

  console.log(`[WA] ──────────────── FIN procesamiento +${normalizedIncoming} ${aiSent ? "✅ OK" : "❌ SEND FAILED"} ────`);
}

// ── GET /whatsapp/webhook — Meta hub verification (PUBLIC, no auth) ────────────
// Supports both env var token and per-org DB tokens for multi-tenant setups
whatsappWebhookRouter.get("/webhook", async (req, res) => {
  const mode      = req.query["hub.mode"];
  const token     = req.query["hub.verify_token"] as string | undefined;
  const challenge = req.query["hub.challenge"];

  if (mode !== "subscribe" || !token) {
    res.sendStatus(403);
    return;
  }

  try {
    const validTokens = await resolveWhatsAppVerifyTokens();
    if (validTokens.includes(token)) {
      console.log("[WhatsApp Webhook] ✅ Verified by Meta");
      res.status(200).send(String(challenge));
    } else {
      console.warn("[WhatsApp Webhook] ❌ Verification failed — token mismatch");
      res.sendStatus(403);
    }
  } catch (err) {
    console.error("[WhatsApp Webhook] Verification error:", err);
    res.sendStatus(403);
  }
});

// ── POST /whatsapp/webhook — Incoming messages (PUBLIC, no auth) ──────────────
whatsappWebhookRouter.post("/webhook", (req, res) => {
  // ── X-Hub-Signature-256 HMAC validation (Meta requirement) ────────────────
  // OmniSeller Fase 5 — PASO 13 (hallazgo de la auditoría, documentado
  // explícitamente): si META_APP_SECRET no está configurado, este webhook
  // seguía procesando TODO sin verificar firma (solo un console.warn) — un
  // problema preexistente que no se oculta ni se corrige aquí de forma
  // general (tocar esa política para el bot de Autopilot excede "cambio
  // mínimo" y no está autorizado). En su lugar: se añade `signatureVerified`
  // y se usa para blindar ESPECÍFICAMENTE las dos ramas nuevas de OmniSeller
  // (statuses[] más abajo, e inbound correlacionado dentro de
  // processIncomingMessage) — nunca se aplican efectos de OmniSeller
  // (tracking/suppression/audit) sobre un payload sin firma verificada,
  // aunque el resto del bot siga con su comportamiento preexistente.
  let signatureVerified = false;
  const appSecret = process.env["META_APP_SECRET"];
  if (appSecret) {
    const sigHeader = req.headers["x-hub-signature-256"] as string | undefined;
    const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
    if (!sigHeader || !rawBody) {
      console.warn("[WhatsApp Webhook] ❌ Missing signature or raw body — rejected");
      res.sendStatus(403);
      return;
    }
    const expected = "sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex");
    try {
      const sigBuf = Buffer.from(sigHeader);
      const expBuf = Buffer.from(expected);
      if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
        console.warn("[WhatsApp Webhook] ❌ HMAC mismatch — rejected");
        res.sendStatus(403);
        return;
      }
      signatureVerified = true;
    } catch {
      res.sendStatus(403);
      return;
    }
  } else {
    console.warn("[WhatsApp Webhook] ⚠️  META_APP_SECRET not set — skipping HMAC validation (OmniSeller: eventos de este webhook se ignorarán hasta que META_APP_SECRET esté configurado)");
  }

  // Meta requires an immediate 200 — process asynchronously
  res.sendStatus(200);

  const body = req.body as MetaWebhookPayload;
  if (!body || body.object !== "whatsapp_business_account") return;

  // Resolve a fallback orgId (first org in DB) for audit events where org is unknown
  const resolveAuditOrgId = async (): Promise<number> => {
    try {
      const [first] = await db.select({ id: organizationsTable.id }).from(organizationsTable).limit(1);
      return first?.id ?? 1;
    } catch { return 1; }
  };

  void (async () => {
    const auditOrgId = await resolveAuditOrgId();

    // Route through IntegrationManager first (Hub architecture)
    const received = await IntegrationManager.receive("whatsapp", body);
    if (received) {
      await processIncomingMessage({
        fromPhone:     received.from,
        text:          received.message,
        waMessageId:   received.providerId ?? undefined,
        contactName:   (received.metadata?.profileName as string) ?? undefined,
        // Pass the business phone_number_id so processIncomingMessage can resolve
        // the correct org — critical for multi-tenant and for new contacts.
        phoneNumberId: (received.metadata?.phoneNumberId as string) ?? undefined,
        signatureVerified,
      }).catch((err) => console.error("[WhatsApp Webhook] Processing error:", err));
      return;
    }

    // Fallback: raw processing for non-text / status updates (backward compat)
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        const phoneNumberId = value.metadata?.phone_number_id;

        // ── Status updates (delivered, read, failed, sent) ──────────────────
        for (const status of value.statuses ?? []) {
          // Reclutamiento: si un mensaje a un candidato falla (p. ej. fuera
          // de la ventana de 24 h), avisar a Paco por Telegram.
          if (status.status === "failed" && status.recipient_id) {
            void notifyFailedDelivery(status.recipient_id, status.errors?.[0]?.code ?? null)
              .catch((err) => console.error("[WhatsApp Webhook] Aviso de entrega fallida:", err));
          }
          logIntegrationEvent({
            orgId:           auditOrgId,
            integrationSlug: "whatsapp",
            direction:       "inbound",
            eventType:       `message_status_${status.status ?? "unknown"}`,
            status:          "processed",
            summary:         `Estado de mensaje: ${status.status} (ID: ${status.id?.slice(-12)}, para: +${String(status.recipient_id ?? "").slice(-9)})`,
            payloadJson:     { messageId: status.id, recipientId: status.recipient_id, status: status.status, timestamp: status.timestamp },
          });

          // ── OmniSeller Fase 5 — PASO 10: rama ADITIVA, independiente del
          // log genérico de arriba (que NO resuelve el org correcto — usa
          // auditOrgId, un fallback). Aquí la organización se deriva
          // EXCLUSIVAMENTE de lead_messages.external_message_id (el wamid),
          // nunca del payload — Paso 17. Valores de status.status
          // confirmados por la documentación oficial de Meta (sent/
          // delivered/read/failed); cualquier otro valor (p. ej. "accepted",
          // "held_for_quality_assessment") se registra igual, sin inventar
          // un tratamiento distinto para él.
          if (signatureVerified && status.id && status.status) {
            void processOutreachEvent({
              provider: "whatsapp",
              // Meta no expone un id de evento propio para status callbacks
              // — clave compuesta determinista a partir de campos que el
              // propio payload ya trae (documentado en outreachEvents.ts).
              externalEventId: `${status.id}:${status.status}:${status.timestamp ?? ""}`,
              eventType: `whatsapp_status_${status.status}`,
              rawPayload: status,
              correlate: { by: "external_message_id", externalMessageId: status.id },
            }).catch((err) => console.error("[WhatsApp Webhook] OmniSeller status processing error:", err));
          }
        }

        if (change.field !== "messages") continue;

        // ── Text messages → full processing pipeline ─────────────────────────
        // contacts[] maps wa_id → display name provided by Meta
        const contactNameMap: Record<string, string> = {};
        for (const c of value.contacts ?? []) {
          if (c.wa_id && c.profile?.name) contactNameMap[c.wa_id] = c.profile.name;
        }

        for (const msg of value.messages ?? []) {
          if (msg.type === "text") {
            // ── Text → standard AI pipeline ────────────────────────────────
            await processIncomingMessage({
              fromPhone:     msg.from,
              text:          msg.text?.body ?? "",
              isAudio:       false,
              waMessageId:   msg.id,
              contactName:   contactNameMap[msg.from],
              phoneNumberId,
              signatureVerified,
            }).catch((err) =>
              console.error("[WhatsApp Webhook] Processing error:", err),
            );
          } else if (msg.type === "audio" || msg.type === "voice") {
            // ── Audio / voice note → Whisper transcription → text pipeline ─
            const mediaId = msg.audio?.id ?? msg.voice?.id;
            const mimeType = msg.audio?.mime_type ?? msg.voice?.mime_type ?? "audio/ogg";
            const phoneNumberId = value.metadata?.phone_number_id;

            if (!mediaId) {
              logIntegrationEvent({ orgId: auditOrgId, integrationSlug: "whatsapp", direction: "inbound", eventType: "message_audio_no_id", status: "skipped", summary: `Audio sin media_id de +${String(msg.from).slice(-9)}` });
              continue;
            }

            const orgCreds = phoneNumberId
              ? await resolveOrgFromPhoneNumberId(phoneNumberId)
              : null;

            if (!orgCreds) {
              console.warn(`[WhatsApp Webhook] 🎤 Cannot resolve org for phone_number_id=${phoneNumberId ?? "unknown"} — skipping audio`);
              logIntegrationEvent({ orgId: auditOrgId, integrationSlug: "whatsapp", direction: "inbound", eventType: "message_audio_no_creds", status: "skipped", summary: `Audio de +${String(msg.from).slice(-9)}: sin credenciales de org` });
              continue;
            }

            void (async () => {
              try {
                const audio = await downloadWhatsAppAudio(mediaId, orgCreds.accessToken);
                if (!audio) {
                  console.warn(`[WhatsApp Webhook] 🎤 Audio download failed — media_id=${mediaId.slice(0, 12)}`);
                  return;
                }
                const transcript = await transcribeAudio(audio.buffer, "audio.ogg", mimeType);
                if (!transcript?.trim()) {
                  console.warn(`[WhatsApp Webhook] 🎤 Empty transcript from +${String(msg.from).slice(-9)}`);
                  return;
                }
                console.log(`[WhatsApp Webhook] 🎤 Voice from +${String(msg.from).slice(-9)}: "${transcript.slice(0, 80)}"`);
                await processIncomingMessage({
                  fromPhone:     msg.from,
                  text:          transcript,
                  isAudio:       true,
                  waMessageId:   msg.id,
                  contactName:   contactNameMap[msg.from],
                  phoneNumberId: phoneNumberId ?? undefined,
                  signatureVerified,
                });
              } catch (err) {
                console.error("[WhatsApp Webhook] Audio processing error:", err);
              }
            })();
          } else {
            // Non-text, non-audio messages (image, document, sticker, etc.) — log and skip
            logIntegrationEvent({
              orgId:           auditOrgId,
              integrationSlug: "whatsapp",
              direction:       "inbound",
              eventType:       `message_non_text`,
              status:          "skipped",
              summary:         `Mensaje de tipo "${msg.type}" de +${String(msg.from ?? "").slice(-9)} — sin procesamiento`,
              payloadJson:     { type: msg.type, from: msg.from, messageId: msg.id },
            });
          }
        }
      }
    }
  })();
});

// ── Message type definitions ──────────────────────────────────────────────────
type MessageType = "seguimiento" | "cita" | "recuperar";

function buildSystemPrompt(type: MessageType): string {
  const base = `Eres un experto en comunicación comercial para WhatsApp en español.
Genera mensajes profesionales, cálidos y personalizados optimizados para WhatsApp Business.

Reglas OBLIGATORIAS:
- Máximo 350 caracteres (WhatsApp es informal, sé conciso)
- Tutear al cliente (tú, te, tu) en tono cercano pero profesional
- Usar 1-2 emojis relevantes, no más
- Terminar SIEMPRE con una pregunta o CTA claro
- NO usar plantillas genéricas. El mensaje debe sonar genuinamente personal
- Incluir el nombre del cliente
- Solo el texto del mensaje, sin explicaciones ni comillas`;

  if (type === "seguimiento") {
    return base + `\n\nTIPO: Seguimiento comercial. El objetivo es saber cómo va el cliente, recordarle tu servicio/propuesta y mantener la relación activa.`;
  }
  if (type === "cita") {
    return base + `\n\nTIPO: Confirmación de cita. El objetivo es confirmar asistencia, recordar fecha/hora y generar anticipación positiva.`;
  }
  return base + `\n\nTIPO: Recuperación de cliente inactivo. El objetivo es reactivar el contacto con un cliente que no responde o lleva tiempo sin interacción. Mencionar algo concreto de su historial.`;
}

function buildUserPrompt(
  type: MessageType,
  client: { name: string; company?: string | null; status: string; tags?: string | null; notes?: string | null; value?: number | null },
  activity: { type: string; description: string; createdAt: Date }[],
  nextAppointment: { title: string; startTime: Date; location?: string | null } | null,
): string {
  const parts: string[] = [];

  parts.push("DATOS DEL CLIENTE:");
  parts.push("- Nombre: " + client.name);
  if (client.company) parts.push("- Empresa: " + client.company);
  parts.push("- Estado: " + client.status);
  if (client.tags)  parts.push("- Etiquetas: " + client.tags);
  if (client.notes) parts.push("- Notas CRM: " + client.notes);
  if (client.value) parts.push("- Valor estimado: " + client.value + " EUR");

  if (nextAppointment) {
    parts.push("\nPRÓXIMA CITA:");
    parts.push("- Servicio: " + nextAppointment.title);
    parts.push("- Fecha: " + nextAppointment.startTime.toLocaleDateString("es-ES", { weekday: "long", day: "numeric", month: "long" }));
    parts.push("- Hora: " + nextAppointment.startTime.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" }));
    if (nextAppointment.location) parts.push("- Lugar: " + nextAppointment.location);
  }

  if (activity.length > 0) {
    parts.push("\nHISTORIAL CRM (últimas interacciones):");
    activity.slice(0, 6).forEach((a) => {
      const date = a.createdAt.toLocaleDateString("es-ES", { day: "numeric", month: "short" });
      parts.push("- [" + date + "] " + a.type + ": " + a.description);
    });
  }

  const typeLabel =
    type === "seguimiento" ? "SEGUIMIENTO COMERCIAL" :
    type === "cita"        ? "CONFIRMACION DE CITA"  : "RECUPERACION DE CLIENTE";

  parts.push("\nGENERA UN MENSAJE DE " + typeLabel + " para WhatsApp.");

  return parts.join("\n");
}

// ── POST /generate ────────────────────────────────────────────────────────────
import { requirePermission } from "../middlewares/permissions";

whatsappRouter.post("/generate", requirePermission("whatsapp.write"), async (req, res) => {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) { res.status(503).json({ error: "OPENAI_API_KEY no configurada" }); return; }

  const orgId = req.orgId!;
  const { clientId, messageType } = req.body as { clientId: number; messageType: MessageType };

  if (!clientId || !messageType) {
    res.status(400).json({ error: "clientId y messageType son obligatorios" }); return;
  }
  if (!["seguimiento", "cita", "recuperar"].includes(messageType)) {
    res.status(400).json({ error: "messageType inválido" }); return;
  }

  const [client] = await db
    .select()
    .from(clientsTable)
    .where(and(eq(clientsTable.id, clientId), eq(clientsTable.orgId, orgId)));
  if (!client) { res.status(404).json({ error: "Cliente no encontrado" }); return; }

  const activity = await db
    .select()
    .from(activityTable)
    .where(and(eq(activityTable.orgId, orgId), eq(activityTable.clientName, client.name)))
    .orderBy(desc(activityTable.createdAt))
    .limit(10);

  const now = new Date();
  const upcomingAppointments = await db
    .select()
    .from(appointmentsTable)
    .where(and(eq(appointmentsTable.orgId, orgId), eq(appointmentsTable.clientId, clientId), gt(appointmentsTable.startTime, now)))
    .orderBy(appointmentsTable.startTime)
    .limit(1);
  const nextAppointment = upcomingAppointments[0] ?? null;

  const aiProvider = getProviderSingleton();
  const result = await aiProvider.generate([
    { role: "system", content: buildSystemPrompt(messageType) },
    { role: "user",   content: buildUserPrompt(messageType, client, activity, nextAppointment ? { title: nextAppointment.title, startTime: nextAppointment.startTime, location: nextAppointment.location } : null) },
  ], {
    model:       (process.env["OPENAI_DEFAULT_MODEL"] ?? "gpt-6-luna"),
    temperature: 0.7,
    maxTokens:   200,
  });

  const message = result.text.trim();

  const phone = (client.phone ?? "").replace(/\D/g, "");
  const openWhatsAppUrl = phone
    ? "https://wa.me/" + phone + "?text=" + encodeURIComponent(message)
    : "https://wa.me/?text=" + encodeURIComponent(message);

  res.json({
    message,
    characterCount: message.length,
    type: messageType,
    openWhatsAppUrl,
    client: {
      id:      client.id,
      name:    client.name,
      phone:   client.phone,
      company: client.company,
      status:  client.status,
    },
    nextAppointment: nextAppointment
      ? { title: nextAppointment.title, startTime: nextAppointment.startTime.toISOString() }
      : null,
  });
});

// ── POST /verify — FIX-AS: comprueba que las credenciales de Meta son válidas ─
// Mirrors telegram.ts POST /verify. WhatsApp has no "getMe" — the closest
// equivalent is reading the phone number's own profile fields from Graph API.
whatsappRouter.post("/verify", requirePermission("whatsapp.write"), async (req, res) => {
  try {
    const orgId = req.orgId!;
    const creds = await getWhatsAppCreds(orgId);

    if (!creds) {
      res.json({ success: false, message: "No hay credenciales guardadas. Guarda Phone Number ID y Access Token primero." });
      return;
    }

    const metaRes = await fetch(
      `${metaGraphBase()}/${creds.phoneNumberId}?fields=verified_name,display_phone_number,quality_rating`,
      { headers: { Authorization: `Bearer ${creds.accessToken}` } },
    );
    const metaData = await metaRes.json() as {
      verified_name?: string; display_phone_number?: string; quality_rating?: string;
      error?: { message: string };
    };

    if (!metaRes.ok || metaData.error) {
      await logIntegrationEvent({
        orgId, integrationSlug: "whatsapp", direction: "outbound",
        eventType: "test_failed", status: "error",
        summary: "Verificación fallida — credenciales inválidas",
        errorMessage: metaData.error?.message ?? "Meta rechazó las credenciales",
        payloadJson: JSON.stringify(metaData),
      });
      res.json({ success: false, message: `Credenciales inválidas: ${metaData.error?.message ?? "Error desconocido"}` });
      return;
    }

    const verifiedName = metaData.verified_name ?? "Sin nombre verificado";
    const displayPhone = metaData.display_phone_number ?? "?";

    await logIntegrationEvent({
      orgId, integrationSlug: "whatsapp", direction: "outbound",
      eventType: "test_ok", status: "processed",
      summary: `Número verificado — ${verifiedName} (+${displayPhone})`,
      payloadJson: JSON.stringify(metaData),
    });

    res.json({
      success: true,
      message: `Número verificado: ${verifiedName} (+${displayPhone})`,
      verifiedName,
      displayPhoneNumber: displayPhone,
      qualityRating: metaData.quality_rating ?? null,
      credSource: creds.source,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: String(err) });
  }
});

// ── GET /status — FIX-AS: estado + stats, mismo shape que telegram.ts /status ─
whatsappRouter.get("/status", requirePermission("whatsapp.read"), async (req, res) => {
  const orgId = req.orgId!;
  try {
    const creds = await getWhatsAppCreds(orgId);

    // Bot/number info (best-effort — do not fail the whole endpoint if Meta is down)
    let botInfo: Record<string, unknown> | null = null;
    if (creds) {
      try {
        const r = await fetch(
          `${metaGraphBase()}/${creds.phoneNumberId}?fields=verified_name,display_phone_number,quality_rating`,
          { headers: { Authorization: `Bearer ${creds.accessToken}` } },
        );
        const j = await r.json() as Record<string, unknown> & { error?: unknown };
        if (r.ok && !j["error"]) botInfo = j;
      } catch { /* ignore */ }
    }

    // NOTE: unlike Telegram, Meta does not expose a per-credential "current
    // webhook URL" via a simple Graph API call — the webhook is configured
    // once at the App level in Meta for Developers, not per phone number.
    // We surface the URL our own backend expects, for the person to compare
    // against what's registered in Meta.
    const expectedWebhookUrl =
      (process.env.PUBLIC_URL ?? "https://www.omnitech-core.com") + "/api/whatsapp/webhook";

    const events = await db
      .select()
      .from(integrationEventsTable)
      .where(eq(integrationEventsTable.integrationSlug, "whatsapp"));

    const orgEvents = events.filter((e) => e.orgId === orgId || e.orgId === 0);

    const totalMessages   = orgEvents.filter((e) => e.eventType === "message_received").length;
    const totalReplied    = orgEvents.filter((e) => e.eventType === "ai_reply_sent" || e.eventType === "message_sent").length;
    const totalAccepted   = orgEvents.filter((e) => e.eventType === "quote_accepted").length;
    const contactsCreated = orgEvents.filter((e) => e.eventType === "contact_created").length;

    const phones = new Set<string>();
    for (const e of orgEvents) {
      if (e.payloadJson) {
        try {
          const p = JSON.parse(e.payloadJson as string) as { phone?: string; phoneNorm?: string };
          if (p.phoneNorm) phones.add(p.phoneNorm);
          else if (p.phone) phones.add(String(p.phone));
        } catch { /* ignore */ }
      }
    }

    res.json({
      connected:       !!creds,
      hasCredentials:  !!creds,
      credSource:      creds?.source ?? null,
      botInfo,
      expectedWebhookUrl,
      stats: {
        totalMessages,
        totalReplied,
        totalAccepted,
        contactsCreated,
        uniqueConversations: phones.size,
      },
    });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ── POST /send — WhatsApp Business API ────────────────────────────────────────
// Reads credentials from org_integrations first, falls back to env vars
whatsappRouter.post("/send", requirePermission("whatsapp.write"), async (req, res) => {
  const orgId = req.orgId!;
  const { to, message } = req.body as { to: string; message: string };

  if (!to || !message) {
    res.status(400).json({ error: "to y message son obligatorios" }); return;
  }

  const creds = await getWhatsAppCreds(orgId);

  if (!creds) {
    res.json({
      success:  false,
      pending:  true,
      reason:   "whatsapp_business_not_configured",
      message:  "WhatsApp Business no configurado. Conéctalo en Integraciones.",
      fallback: "https://wa.me/" + to.replace(/\D/g, "") + "?text=" + encodeURIComponent(message),
    });
    return;
  }

  try {
    const r = await fetch(
      metaGraphBase() + "/" + creds.phoneNumberId + "/messages",
      {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + creds.accessToken,
          "Content-Type":  "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to:   to.replace(/\D/g, ""),
          type: "text",
          text: { body: message },
        }),
      },
    );
    const data = await r.json() as { messages?: { id: string }[]; error?: { message: string } };

    if (!r.ok) {
      logIntegrationEvent({
        orgId,
        integrationSlug: "whatsapp",
        direction:       "outbound",
        eventType:       "message_send_failed",
        status:          "error",
        summary:         `Envío fallido a +${to.replace(/\D/g, "").slice(-9)}`,
        errorMessage:    data.error?.message ?? "Error desconocido de Meta API",
      });
      res.status(502).json({ error: data.error?.message ?? "Error WhatsApp API" });
      return;
    }

    const messageId = data.messages?.[0]?.id;

    await db.insert(activityTable).values({
      orgId,
      type:        "whatsapp_sent",
      description: "Mensaje WhatsApp enviado vía API" + (creds.source === "db" ? " (credenciales de Integraciones)" : "") + " (ID: " + (messageId ?? "?") + ")",
    });

    logIntegrationEvent({
      orgId,
      integrationSlug: "whatsapp",
      direction:       "outbound",
      eventType:       "message_sent",
      status:          "processed",
      summary:         `Mensaje enviado a +${to.replace(/\D/g, "").slice(-9)} (ID: ${messageId ?? "?"})`,
    });

    res.json({ success: true, messageId });
  } catch (err) {
    logIntegrationEvent({
      orgId,
      integrationSlug: "whatsapp",
      direction:       "outbound",
      eventType:       "message_send_failed",
      status:          "error",
      summary:         `Error de red enviando a +${to.replace(/\D/g, "").slice(-9)}`,
      errorMessage:    String(err),
    });
    res.status(500).json({ error: String(err) });
  }
});

// ── POST /test-send — Envía mensaje de prueba real vía Meta API ───────────────
whatsappRouter.post("/test-send", requirePermission("whatsapp.write"), async (req, res) => {
  const orgId = req.orgId!;
  const { to } = req.body as { to: string };

  if (!to) {
    res.status(400).json({ error: "El campo 'to' (número de teléfono) es obligatorio." });
    return;
  }

  const creds = await getWhatsAppCreds(orgId);

  if (!creds) {
    res.status(400).json({
      error: "WhatsApp Business no configurado para esta organización. Conéctalo en Integraciones.",
    });
    return;
  }

  const testMessage = `🔧 Mensaje de prueba desde OmniTech Core — ${new Date().toLocaleString("es-ES", { dateStyle: "short", timeStyle: "short" })}`;
  const toClean     = to.replace(/\D/g, "");

  try {
    const r = await fetch(
      metaGraphBase() + "/" + creds.phoneNumberId + "/messages",
      {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + creds.accessToken,
          "Content-Type":  "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to:   toClean,
          type: "text",
          text: { body: testMessage },
        }),
      },
    );

    const data = await r.json() as { messages?: { id: string }[]; error?: { message: string; code?: number } };

    if (!r.ok) {
      logIntegrationEvent({
        orgId,
        integrationSlug: "whatsapp",
        direction:       "outbound",
        eventType:       "test_send_failed",
        status:          "error",
        summary:         `Mensaje de prueba fallido a +${toClean.slice(-9)}`,
        errorMessage:    data.error?.message ?? "Error desconocido de Meta API",
      });
      res.status(502).json({
        error:   data.error?.message ?? "Error WhatsApp API",
        code:    data.error?.code,
        success: false,
      });
      return;
    }

    const messageId = data.messages?.[0]?.id;

    logIntegrationEvent({
      orgId,
      integrationSlug: "whatsapp",
      direction:       "outbound",
      eventType:       "test_sent",
      status:          "processed",
      summary:         `Mensaje de prueba enviado a +${toClean.slice(-9)} (ID: ${messageId ?? "?"}, fuente: ${creds.source})`,
    });

    res.json({
      success:    true,
      messageId,
      message:    testMessage,
      to:         toClean,
      credSource: creds.source,
    });
  } catch (err) {
    logIntegrationEvent({
      orgId,
      integrationSlug: "whatsapp",
      direction:       "outbound",
      eventType:       "test_send_failed",
      status:          "error",
      summary:         `Error de red en mensaje de prueba a +${toClean.slice(-9)}`,
      errorMessage:    String(err),
    });
    res.status(500).json({ error: String(err), success: false });
  }
});

// ── GET /audit — Auditoría detallada de mensajes WhatsApp (Fase E) ─────────────
whatsappRouter.get("/audit", requirePermission("whatsapp.read"), async (req, res) => {
  const orgId = req.orgId!;
  const limit = Math.min(Number(req.query["limit"] ?? 100), 500);

  try {
    const events = await db
      .select()
      .from(integrationEventsTable)
      .where(eq(integrationEventsTable.integrationSlug, "whatsapp"))
      .orderBy(desc(integrationEventsTable.createdAt))
      .limit(limit);

    const parsed = events.map((e) => {
      let payload: Record<string, unknown> | null = null;
      try {
        payload = e.payloadJson ? JSON.parse(e.payloadJson as string) as Record<string, unknown> : null;
      } catch { payload = null; }

      return {
        id:          e.id,
        orgId:       e.orgId,
        direction:   e.direction,
        eventType:   e.eventType,
        status:      e.status,
        summary:     e.summary,
        error:       e.errorMessage,
        createdAt:   e.createdAt.toISOString(),
        phone:       (payload?.["phone"] as string | null) ?? (payload?.["phoneNorm"] as string | null) ?? null,
        clientFound: (payload?.["clientFound"] as boolean | null) ?? null,
        clientName:  (payload?.["clientName"] as string | null) ?? null,
        clientId:    (payload?.["clientId"] as number | null) ?? null,
        quoteFound:  (payload?.["quoteFound"] as boolean | null) ?? null,
        quoteTitle:  (payload?.["quoteTitle"] as string | null) ?? null,
        quoteId:     (payload?.["quoteId"] as number | null) ?? null,
        quoteTotal:  (payload?.["quoteTotal"] as number | null) ?? null,
        quoteCurrency: (payload?.["quoteCurrency"] as string | null) ?? "EUR",
        result:      (payload?.["result"] as string | null) ?? null,
        memoryCreated:  (payload?.["memoryCreated"] as boolean | null) ?? null,
        autoReplySent:  (payload?.["autoReplySent"] as boolean | null) ?? null,
        clientPromoted: (payload?.["clientPromoted"] as boolean | null) ?? null,
        messageText: (payload?.["messageText"] as string | null) ?? null,
      };
    });

    // Filter to org's own events (orgId 0 = unmatched messages, include those too for audit)
    const filtered = parsed.filter((e) => e.orgId === orgId || e.orgId === 0);

    res.json(filtered);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ── GET /conversations — FIX-AT: Inbox list, mirrors telegram.ts ──────────────
// Lists every client that has a phone number and at least one WhatsApp message.
whatsappRouter.get("/conversations", requirePermission("whatsapp.read"), async (req, res) => {
  const orgId = req.orgId!;
  try {
    const clients = await db
      .select()
      .from(clientsTable)
      .where(and(
        eq(clientsTable.orgId, orgId),
        isNotNull(clientsTable.phone),
      ));

    const conversations = await Promise.all(clients.map(async (c) => {
      const [lastMsg] = await db
        .select()
        .from(messagesTable)
        .where(and(
          eq(messagesTable.orgId, orgId),
          eq(messagesTable.clientId, c.id),
          eq(messagesTable.channel, "whatsapp"),
        ))
        .orderBy(desc(messagesTable.createdAt))
        .limit(1);

      const countRows = await db
        .select({ id: messagesTable.id })
        .from(messagesTable)
        .where(and(
          eq(messagesTable.orgId, orgId),
          eq(messagesTable.clientId, c.id),
          eq(messagesTable.channel, "whatsapp"),
        ));

      return {
        clientId:             c.id,
        clientName:           c.name,
        phone:                c.phone,
        leadScore:            c.leadScore ?? "cold",
        leadIntent:           c.leadIntent,
        status:               c.status,
        company:              c.company,
        email:                c.email,
        lastMessage:          lastMsg?.content ?? null,
        lastMessageAt:        lastMsg?.createdAt ?? null,
        lastMessageDirection: lastMsg?.direction ?? null,
        lastMessageIsAi:      lastMsg?.isAi ?? null,
        messageCount:         countRows.length,
      };
    }));

    // Only show clients that actually have at least one WhatsApp message —
    // otherwise every phone-having client (even those never contacted via
    // WhatsApp) would clutter the inbox.
    const withMessages = conversations.filter((c) => c.messageCount > 0);

    // ── Guest conversations — no CRM client linked, grouped by external_id ──
    // These are anonymous WhatsApp numbers (FIX-AU). Without this block guest
    // threads never showed up in the inbox even though the messages were saved.
    const guestMessages = await db
      .select()
      .from(messagesTable)
      .where(and(
        eq(messagesTable.orgId, orgId),
        eq(messagesTable.channel, "whatsapp"),
        isNull(messagesTable.clientId),
        isNotNull(messagesTable.externalId),
      ))
      .orderBy(desc(messagesTable.createdAt));

    const guestGroups = new Map<string, typeof guestMessages>();
    for (const m of guestMessages) {
      const key = m.externalId as string;
      const arr = guestGroups.get(key);
      if (arr) arr.push(m); else guestGroups.set(key, [m]);
    }

    const guestConversations = Array.from(guestGroups.entries()).map(([externalId, msgs]) => {
      const lastMsg = msgs[0]; // guestMessages is already ordered desc → first is newest per group
      const named = msgs.find((m) => m.externalName);
      return {
        clientId:             null as number | null,
        clientName:           named?.externalName ?? externalId,
        externalId,
        leadScore:            null as string | null,
        leadIntent:           null as string | null,
        status:               "guest",
        company:              null as string | null,
        phone:                externalId,
        email:                null as string | null,
        lastMessage:          lastMsg?.content ?? null,
        lastMessageAt:        lastMsg?.createdAt ?? null,
        lastMessageDirection: lastMsg?.direction ?? null,
        lastMessageIsAi:      lastMsg?.isAi ?? null,
        messageCount:         msgs.length,
      };
    });

    const allConversations = [...withMessages, ...guestConversations];

    allConversations.sort((a, b) => {
      if (!a.lastMessageAt && !b.lastMessageAt) return 0;
      if (!a.lastMessageAt) return 1;
      if (!b.lastMessageAt) return -1;
      return new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime();
    });

    res.json(allConversations);
  } catch (err) {
    console.error("[WhatsApp/conversations] error:", err);
    res.status(500).json({ error: String(err) });
  }
});

// ── GET /conversations/:clientId — thread of messages ─────────────────────────
// Accepts a numeric CRM clientId, or "guest:<externalId>" for anonymous guest
// conversations (no CRM client linked) — see FIX-AU.
whatsappRouter.get("/conversations/:clientId", requirePermission("whatsapp.read"), async (req, res) => {
  const orgId    = req.orgId!;
  const rawParam = String(req.params.clientId ?? "");
  const limit    = Math.min(Number(req.query.limit ?? 100), 300);
  try {
    if (rawParam.startsWith("guest:")) {
      const externalId = rawParam.slice("guest:".length);
      const msgs = await db
        .select()
        .from(messagesTable)
        .where(and(
          eq(messagesTable.orgId, orgId),
          eq(messagesTable.externalId, externalId),
          eq(messagesTable.channel, "whatsapp"),
        ))
        .orderBy(asc(messagesTable.createdAt))
        .limit(limit);
      res.json(msgs);
      return;
    }

    const clientId = Number(rawParam);
    const msgs = await db
      .select()
      .from(messagesTable)
      .where(and(
        eq(messagesTable.orgId, orgId),
        eq(messagesTable.clientId, clientId),
        eq(messagesTable.channel, "whatsapp"),
      ))
      .orderBy(asc(messagesTable.createdAt))
      .limit(limit);
    res.json(msgs);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ── POST /conversations/:clientId/reply — manual CRM reply ────────────────────
// Accepts a numeric CRM clientId, or "guest:<externalId>" (phone) for guest
// conversations with no CRM client linked — see FIX-AU.
whatsappRouter.post("/conversations/:clientId/reply", requirePermission("whatsapp.write"), async (req, res) => {
  const orgId    = req.orgId!;
  const rawParam = String(req.params.clientId ?? "");
  const { message } = req.body as { message: string };

  if (!message?.trim()) {
    res.status(400).json({ error: "Se requiere message." });
    return;
  }

  try {
    if (rawParam.startsWith("guest:")) {
      const externalId = rawParam.slice("guest:".length);

      const sent = await sendAutoReply(orgId, externalId, message.trim());

      await db.insert(messagesTable).values({
        orgId,
        clientId:     null,
        externalId,
        externalName: null,
        content:      message.trim().slice(0, 2000),
        direction:    "outbound",
        channel:      "whatsapp",
        isAi:         false,
        status:       sent ? "sent" : "failed",
      });

      await logIntegrationEvent({
        orgId, integrationSlug: "whatsapp", direction: "outbound",
        eventType: sent ? "message_sent" : "message_send_failed",
        status:    sent ? "processed" : "error",
        summary:   `Respuesta manual desde CRM → invitado ${externalId}: "${message.slice(0, 80)}"`,
        payloadJson: { externalId, phone: externalId },
      });

      res.json({ success: sent });
      return;
    }

    const clientId = Number(rawParam);
    const client = await db.select().from(clientsTable)
      .where(and(eq(clientsTable.orgId, orgId), eq(clientsTable.id, clientId)))
      .then((r) => r[0] ?? null);

    if (!client?.phone) {
      res.status(404).json({ error: "Cliente sin número de teléfono registrado." });
      return;
    }

    const sent = await sendAutoReply(orgId, client.phone, message.trim());

    await db.insert(messagesTable).values({
      orgId,
      clientId,
      content:   message.trim().slice(0, 2000),
      direction: "outbound",
      channel:   "whatsapp",
      isAi:      false,
      status:    sent ? "sent" : "failed",
    });

    await logIntegrationEvent({
      orgId, integrationSlug: "whatsapp", direction: "outbound",
      eventType: sent ? "message_sent" : "message_send_failed",
      status:    sent ? "processed" : "error",
      summary:   `Respuesta manual desde CRM → ${client.name}: "${message.slice(0, 80)}"`,
      payloadJson: { clientId, phone: client.phone },
    });

    res.json({ success: sent });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// Solo para tests de integración (simulación de conversaciones completas).
export { processIncomingMessage as processIncomingWhatsAppMessageForTests };
