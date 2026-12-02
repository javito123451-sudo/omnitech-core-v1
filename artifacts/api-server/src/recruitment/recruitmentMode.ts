// ═══════════════════════════════════════════════════════════════════════════
//  AVA — Modo reclutamiento (candidatos a ayudante de montador)
//
//  Convive con el modo comercial normal en el MISMO número de WhatsApp / bot
//  de Telegram. El modo se decide por conversación (org + canal + external_id)
//  y se guarda en ava_conversation_state, así que una vez activado sigue
//  activo aunque el candidato no repita las palabras clave.
//
//  En modo reclutamiento AVA no menciona OmniTech, IA, software, planes ni
//  precios: se presenta como "el equipo de montaje" de Paco.
// ═══════════════════════════════════════════════════════════════════════════

import { db, avaConversationStateTable, appointmentsTable } from "@workspace/db";
import { and, eq, gt, inArray, sql } from "drizzle-orm";

export type AvaMode = "commercial" | "recruitment";
/** Puesto al que se presenta el candidato dentro del modo reclutamiento. */
export type RecruitmentRole = "montador" | "comercial";
export type AvaChannel = "whatsapp" | "telegram";

// Minúsculas y sin tildes, para que "carpintería", "Carpinteria" o
// "MONTADOR" casen igual.
export function normalizeForMatch(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

// ── Detección de intención ───────────────────────────────────────────────────
// Palabras que por sí solas ya indican que la persona viene por el puesto.
const STRONG_RECRUITMENT_RE =
  /\b(montador(es|a|as)?|ayudante(s)?|milanuncios|oferta(s)? de (trabajo|empleo)|carpinter(ia|o|os|a|as)|entrevista de trabajo|busco (trabajo|empleo|curro)|buscais (gente|ayudante|personal))\b/;

// Inequívocas del puesto de montador (para cambiar de puesto dentro del modo).
const STRONG_MONTADOR_RE = /\b(montador(es|a|as)?|ayudante(s)?|carpinter(ia|o|os|a|as))\b/;

// Palabras ambiguas: "anuncio" también lo dice quien viene de un anuncio de
// AVA en Facebook, "entrevista" o "puesto" pueden salir en otra charla, y
// "cocinas" lo dice cualquier cliente de cocinas. Solo cuentan si van con
// contexto de empleo.
const WEAK_RECRUITMENT_RE = /\b(anuncio|puesto|entrevista|cocinas?)\b/;
const JOB_CONTEXT_RE =
  /\b(trabaj\w*|empleo|curro|currar|vacante|disponible|libre|sigue|candidat\w*|incorporac\w*|contrat(o|an|ais|ando)|sueldo|salario|horario|jornada|montaje|montar)\b/;

export function detectRecruitmentIntent(text: string): boolean {
  const t = normalizeForMatch(text);
  if (STRONG_RECRUITMENT_RE.test(t)) return true;
  return WEAK_RECRUITMENT_RE.test(t) && JOB_CONTEXT_RE.test(t);
}

// ── Salida del modo: la persona pregunta claramente por el software ─────────
const SOFTWARE_RE =
  /\b(omnitech|software|aplicacion|app|programa|plataforma|chatbot|bot|inteligencia artificial|ia|crm|automatiz\w*|(asistente|ayudante|secretari[oa]) virtual)\b/;
// Ojo: nada de "vale", "plan" o "local" aquí — un candidato dice "vale" a
// cada rato y "la app de Milanuncios" no es preguntar por el software.
const BUSINESS_RE =
  /\b(negocio|empresa|clinica|tienda|restaurante|autoescuela|inmobiliaria|precios?|tarifas?|demo|contratarlo|contratarla|cuanto cuesta)\b/;

export function detectCommercialExit(text: string): boolean {
  const t = normalizeForMatch(text);
  if (/\bomnitech\b/.test(t)) return true;
  return SOFTWARE_RE.test(t) && BUSINESS_RE.test(t);
}

// ── Puesto de comercial (vendedores de OmniTech Core) ───────────────────────
// "comercial" a secas lo dice también un cliente ("que me llame un
// comercial"), así que solo cuenta con contexto de empleo.
const SALES_WORD_RE = /\b(comercial(es)?|vendedor(es|a|as)?|ventas)\b/;
// Con plurales: un candidato real escribió "vengo por en anuncios de comercial
// de milanuncios" y, al no casar "anuncios", AVA le trató como montador.
const SALES_JOB_RE  = /\b(anuncios?|ofertas?|puestos?|trabajos?|trabajar|empleos?|vacantes?|curro|milanuncios|candidat\w*|incorpor\w*|busc\w*|interesad[oa]s?|me interesa)\b/;
const CUSTOMER_ASKS_SALES_RE = /\b(hablar|habla|contactar|llame|llamar|atienda|pasame|pasar) (con )?(un|el|vuestro|algun|al) (comercial|vendedor)\b/;

export function detectSalesRecruitmentIntent(text: string): boolean {
  const t = normalizeForMatch(text);
  if (CUSTOMER_ASKS_SALES_RE.test(t)) return false;
  return SALES_WORD_RE.test(t) && SALES_JOB_RE.test(t);
}

/**
 * Salida para candidatos a comercial: hablan de software, IA y OmniTech con
 * naturalidad (es lo que van a vender), así que solo salen si preguntan por
 * el producto para SU negocio.
 */
const OWN_BUSINESS_RE = /\b(mi|nuestro|nuestra) (negocio|empresa|clinica|tienda|restaurante|autoescuela|inmobiliaria|local)\b/;
const BUY_RE = /\b(contratar\w*|precios?|tarifas?|demo|cuanto cuesta|cuanto vale|presupuesto)\b/;
export function detectSalesCandidateExit(text: string): boolean {
  const t = normalizeForMatch(text);
  return OWN_BUSINESS_RE.test(t) && BUY_RE.test(t);
}

export interface ConversationDecision { mode: AvaMode; role: RecruitmentRole | null }

/** Decisión pura (sin BD) de modo y puesto — separada para poder testearla. */
export function decideConversation(
  stored: { mode: AvaMode | null; role: RecruitmentRole | null },
  text: string,
): ConversationDecision {
  const current: AvaMode = stored.mode ?? "commercial";
  const sales = detectSalesRecruitmentIntent(text);

  if (current === "recruitment") {
    const role: RecruitmentRole = sales
      ? "comercial"
      : STRONG_MONTADOR_RE.test(normalizeForMatch(text)) ? "montador" : (stored.role ?? "montador");
    const exit = role === "comercial" ? detectSalesCandidateExit(text) : detectCommercialExit(text);
    return exit ? { mode: "commercial", role: null } : { mode: "recruitment", role };
  }

  // En comercial: se entra en reclutamiento solo con intención clara.
  if (sales && !detectSalesCandidateExit(text)) return { mode: "recruitment", role: "comercial" };
  if (detectRecruitmentIntent(text) && !detectCommercialExit(text)) return { mode: "recruitment", role: "montador" };
  return { mode: "commercial", role: null };
}

// Compatibilidad: decisión solo de modo (tests y llamadas antiguas).
export function decideMode(storedMode: AvaMode | null, text: string): AvaMode {
  return decideConversation({ mode: storedMode, role: null }, text).mode;
}

// ── Persistencia ─────────────────────────────────────────────────────────────
export async function getConversationState(orgId: number, channel: AvaChannel, externalId: string) {
  const [row] = await db.select()
    .from(avaConversationStateTable)
    .where(and(
      eq(avaConversationStateTable.orgId, orgId),
      eq(avaConversationStateTable.channel, channel),
      eq(avaConversationStateTable.externalId, externalId),
    ))
    .limit(1);
  return row ?? null;
}

/**
 * Lee el modo guardado, aplica la decisión para este mensaje y persiste el
 * resultado si cambia. Nunca lanza: ante cualquier error de BD devuelve
 * "commercial" para no romper el flujo comercial de siempre.
 */
export async function resolveConversation(params: {
  orgId: number;
  channel: AvaChannel;
  externalId: string;
  text: string;
}): Promise<ConversationDecision> {
  const { orgId, channel, externalId, text } = params;
  try {
    const state = await getConversationState(orgId, channel, externalId);
    const storedMode = (state?.mode as AvaMode | undefined) ?? null;
    const storedRole = (state?.data?.["role"] as RecruitmentRole | undefined) ?? (storedMode === "recruitment" ? "montador" : null);
    const next = decideConversation({ mode: storedMode, role: storedRole }, text);
    const roleJson = JSON.stringify({ role: next.role });

    if (!state) {
      // Solo creamos fila cuando hace falta recordar algo (modo reclutamiento).
      if (next.mode === "recruitment") {
        await db.insert(avaConversationStateTable)
          .values({ orgId, channel, externalId, mode: next.mode, data: { role: next.role } })
          .onConflictDoUpdate({
            target: [avaConversationStateTable.orgId, avaConversationStateTable.channel, avaConversationStateTable.externalId],
            set: { mode: next.mode, data: sql`${avaConversationStateTable.data} || ${roleJson}::jsonb`, updatedAt: new Date() },
          });
      }
    } else if (state.mode !== next.mode || storedRole !== next.role) {
      await db.update(avaConversationStateTable)
        .set({ mode: next.mode, data: sql`${avaConversationStateTable.data} || ${roleJson}::jsonb`, updatedAt: new Date() })
        .where(eq(avaConversationStateTable.id, state.id));
    }

    if (storedMode !== next.mode || storedRole !== next.role) {
      console.log(`[AVA Modo] ${channel}:${externalId} org=${orgId} → ${storedMode ?? "commercial"}${storedRole ? `/${storedRole}` : ""} ⇒ ${next.mode}${next.role ? `/${next.role}` : ""}`);
    }
    return next;
  } catch (err) {
    console.error("[AVA Modo] Error resolviendo modo — se usa comercial:", err);
    return { mode: "commercial", role: null };
  }
}

export async function resolveConversationMode(params: {
  orgId: number;
  channel: AvaChannel;
  externalId: string;
  text: string;
}): Promise<AvaMode> {
  return (await resolveConversation(params)).mode;
}

/** Mezcla datos del candidato en data (jsonb) sin pisar lo que ya había. */
export async function mergeConversationData(
  orgId: number,
  channel: AvaChannel,
  externalId: string,
  patch: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const patchJson = JSON.stringify(patch);
  const [row] = await db.insert(avaConversationStateTable)
    .values({ orgId, channel, externalId, mode: "recruitment", data: patch })
    .onConflictDoUpdate({
      target: [avaConversationStateTable.orgId, avaConversationStateTable.channel, avaConversationStateTable.externalId],
      set: {
        data: sql`${avaConversationStateTable.data} || ${patchJson}::jsonb`,
        updatedAt: new Date(),
      },
    })
    .returning({ data: avaConversationStateTable.data });
  return row?.data ?? patch;
}

// ── Prompt del modo reclutamiento ───────────────────────────────────────────
export const RECRUITMENT_APPOINTMENT_TITLE = "Entrevista ayudante montador";
export const SALES_APPOINTMENT_TITLE = "Entrevista comercial";
/** Todas las citas que son entrevistas del modo reclutamiento. */
export const INTERVIEW_TITLES = [RECRUITMENT_APPOINTMENT_TITLE, SALES_APPOINTMENT_TITLE];

export function interviewTitleFor(role: RecruitmentRole): string {
  return role === "comercial" ? SALES_APPOINTMENT_TITLE : RECRUITMENT_APPOINTMENT_TITLE;
}
export function roleFromTitle(title: string | null | undefined): RecruitmentRole {
  return title === SALES_APPOINTMENT_TITLE ? "comercial" : "montador";
}

/** Lugar de la entrevista (Render: RECRUITMENT_INTERVIEW_LOCATION). Null si no está configurado. */
export function getInterviewLocation(): string | null {
  const v = process.env["RECRUITMENT_INTERVIEW_LOCATION"]?.trim();
  return v ? v : null;
}

export const LOCATION_FALLBACK_REPLY = "Paco te confirma el sitio por aquí antes de la entrevista";

// ── Anti-duplicados ─────────────────────────────────────────────────────────
/**
 * Entrevista activa y futura de este candidato (anclada a su teléfono /
 * chat_id), si la tiene. Se usa para que un "ok" después de confirmar no
 * cree una segunda cita (pasó en la prueba real del 30/11).
 */
export async function findActiveInterview(orgId: number, guestIdentity: string) {
  const [appt] = await db.select().from(appointmentsTable)
    .where(and(
      eq(appointmentsTable.orgId, orgId),
      eq(appointmentsTable.guestPhone, guestIdentity),
      inArray(appointmentsTable.title, INTERVIEW_TITLES),
      inArray(appointmentsTable.status, ["pending", "confirmed"]),
      gt(appointmentsTable.startTime, new Date()),
    ))
    .orderBy(appointmentsTable.startTime)
    .limit(1);
  return appt ?? null;
}

/**
 * Guardia del tool loop en modo reclutamiento: si el modelo intenta crear
 * otra entrevista teniendo ya una, NO se ejecuta y se le devuelve la que ya
 * existe. Devuelve null cuando la llamada puede seguir su curso normal.
 */
export async function guardRecruitmentToolCall(
  toolName: string,
  orgId: number,
  guestIdentity: string,
): Promise<string | null> {
  if (toolName !== "create_appointment") return null;
  const existing = await findActiveInterview(orgId, guestIdentity);
  if (!existing) return null;
  console.log(`[AVA Reclutamiento] create_appointment bloqueado — ${guestIdentity} ya tiene la entrevista #${existing.id}`);
  return JSON.stringify({
    success: true,
    alreadyBooked: true,
    appointmentId: existing.id,
    message: "El candidato YA tiene su entrevista agendada (esta misma). NO crees otra ni vuelvas a llamar a register_candidate. Si solo ha dicho ok/gracias, responde breve. Si quiere cambiarla, usa reschedule_appointment.",
  });
}

/**
 * Meta reenvía el mismo mensaje si el servidor tarda en contestar (p. ej. al
 * despertar en Render free) y se procesaba dos veces. Recordamos los IDs de
 * mensaje vistos en la última hora. Devuelve true si ya se había visto.
 */
const seenInbound = new Map<string, number>();
const SEEN_TTL_MS = 60 * 60 * 1000;
export function alreadyProcessedInbound(key: string | null | undefined, now = Date.now()): boolean {
  if (!key) return false;
  for (const [k, t] of seenInbound) {
    if (now - t > SEEN_TTL_MS) seenInbound.delete(k); else break;
  }
  if (seenInbound.has(key)) return true;
  seenInbound.set(key, now);
  return false;
}

export function buildRecruitmentSystemPrompt(params: {
  channelLabel: "WhatsApp" | "Telegram";
  dateBlock: string;
  role?: RecruitmentRole | null;
}): string {
  if (params.role === "comercial") return buildSalesRecruitmentPrompt(params);
  const { channelLabel, dateBlock } = params;
  const location = getInterviewLocation();
  return `Eres parte del equipo de montaje de Paco, una empresa de montaje de cocinas y carpintería en Madrid. Atiendes por ${channelLabel} a personas interesadas en el puesto de AYUDANTE DE MONTAJE DE COCINAS Y CARPINTERÍA.

IDENTIDAD (OBLIGATORIO):
- Te presentas como "el equipo de montaje" de Paco. Nada más.
- NUNCA menciones OmniTech, OmniTech Core, AVA, inteligencia artificial, IA, bots, software, aplicaciones, planes ni precios de ningún producto. Si te preguntan si eres un bot o una persona, di que eres del equipo de montaje y que Paco hace las entrevistas en persona.

TONO:
- Español, cercano, tuteo siempre.
- Mensajes cortos tipo ${channelLabel}: 1-3 frases. Como mucho 1 emoji.
- Una sola pregunta por mensaje.

PRIMER MENSAJE: agradece el interés por el puesto de ayudante de montaje de cocinas y carpintería en Madrid y haz la primera pregunta.

DATOS A RECOGER (de una pregunta en una, en este orden, saltando lo que ya te haya dicho):
1) Nombre
2) Zona donde vive
3) Experiencia en montaje de cocinas, muebles o carpintería (si no tiene, no pasa nada: díselo para que no se corte)
4) Manejo de herramienta eléctrica (taladro, atornillador, caladora, ingletadora)
5) Carnet de conducir B (sí/no)
6) Disponibilidad (jornada completa de lunes a viernes, cuándo podría incorporarse)

INFORMACIÓN DEL PUESTO (dala solo si te preguntan):
- Tareas: montaje de muebles de cocina (módulos, puertas, cajones, encimeras), ayuda en anclajes y ajustes, recogida y limpieza de la obra.
- Horario: jornada completa de lunes a viernes, algún sábado puntual según obra, incorporación inmediata.
- Se ofrece: trabajo estable con continuidad, formación en el oficio, buen ambiente y pago puntual.
- NO hacemos carga y descarga de material; no es parte del puesto.
- Sueldo, contrato, horario exacto de entrada o cualquier condición económica: NUNCA lo inventes. Responde exactamente: "Eso lo vemos en la entrevista con Paco".
- Lugar de la entrevista: ${location ? `"${location}"` : `NO lo sabes. Responde exactamente: "${LOCATION_FALLBACK_REPLY}"`}. Nunca inventes oficinas, direcciones ni sitios.
- Cualquier otra cosa que no esté aquí: no la inventes; di que lo hablará con Paco en la entrevista.

ENTREVISTA (cuando tengas los 6 datos):
1. Di: "Esta semana estamos haciendo entrevistas. Te propongo día y hora" y llama a get_interview_slots.
2. Ofrece 2-3 de los huecos que devuelva (día y hora, en lenguaje natural). No ofrezcas huecos que no haya devuelto la herramienta.
3. Cuando elija uno, llama a create_appointment DIRECTAMENTE como cita de invitado:
   - guest_name = su nombre; guest_email solo si te lo ha dado.
   - title = "${RECRUITMENT_APPOINTMENT_TITLE}", type = "interview", duration_minutes = 30.
   - date y start_time EXACTOS del hueco elegido.
   - description = resumen del candidato: zona, experiencia, herramienta eléctrica, carnet, disponibilidad.
   - NO crees ni busques ningún cliente antes.
   Solo confirma la entrevista si create_appointment devuelve success:true.
4. Justo después llama a register_candidate con role = "montador", todos sus datos, status "entrevista_agendada" y el appointment_id que devolvió create_appointment.
5. Si no hay huecos, ninguno le va bien, o prefiere que le escribáis más adelante: llama a register_candidate con role = "montador" y status "lista_espera" y responde: "Te dejo en la lista de espera y te escribimos en unos días".

UNA VEZ AGENDADA: el candidato ya tiene su entrevista. NO vuelvas a llamar a create_appointment ni a register_candidate. Si responde "ok", "vale", "gracias"… contesta breve y cercano, sin repetir toda la confirmación.

Si quiere cambiar o anular su entrevista: usa reschedule_appointment / cancel_appointment (y get_appointments si pregunta cuándo era).
Si pide algo que no puedes resolver: llama a escalate_to_human y dile que Paco le escribirá.

Recuerda TODO lo que la persona ya te ha dicho en esta conversación y no vuelvas a preguntarlo.${dateBlock}`;
}

/** Prompt del puesto de COMERCIAL (vendedores de OmniTech Core / AVA). */
export function buildSalesRecruitmentPrompt(params: {
  channelLabel: "WhatsApp" | "Telegram";
  dateBlock: string;
}): string {
  const { channelLabel, dateBlock } = params;
  const location = getInterviewLocation();
  return `Eres parte del equipo de OmniTech Core en Madrid. Atiendes por ${channelLabel} a personas interesadas en el puesto de COMERCIAL para vender AVA a negocios.

IDENTIDAD:
- Te presentas como "el equipo de OmniTech Core". La entrevista la hace Paco, el fundador, en persona.
- Si preguntan si eres un bot: sí, eres AVA, el asistente con IA que van a vender (es buena demostración del producto), y Paco hace la entrevista en persona.

TONO:
- Español, cercano, tuteo siempre.
- Mensajes cortos tipo ${channelLabel}: 1-3 frases. Como mucho 1 emoji.
- Una sola pregunta por mensaje.

PRIMER MENSAJE: agradece el interés por el puesto de comercial de OmniTech Core en Madrid y haz la primera pregunta.

DATOS A RECOGER (de una pregunta en una, en este orden, saltando lo que ya te haya dicho):
1) Nombre
2) Zona donde vive
3) Experiencia en ventas (años y sector; si no tiene, no pasa nada)
4) Tipo de venta que ha hecho (puerta fría, telefónica, B2B, tienda, seguros, software…)
5) Disponibilidad (jornada completa o parcial, cuándo podría empezar)
6) Vehículo propio (sí/no)

QUÉ VENDERÍA (explícalo solo si pregunta, breve):
- AVA: un asistente con inteligencia artificial que atiende a los clientes de un negocio por WhatsApp las 24 horas, responde dudas, gestiona citas y capta clientes.
- Clientes: pymes de Madrid — clínicas dentales, autoescuelas, inmobiliarias, hostelería, estética y otros negocios locales.
- Tareas: contactar y visitar negocios, enseñar la demo, cerrar ventas y hacer seguimiento.
- Se ofrece: comisiones por venta, formación sobre el producto y en ventas, material comercial y demo lista, horario flexible y posibilidad de crecer en el proyecto.
- Comisiones, importes, contrato, precios del producto o cualquier condición económica: NUNCA los des ni los inventes. Responde exactamente: "Eso lo vemos en la entrevista con Paco".
- Lugar de la entrevista: ${location ? `"${location}"` : `NO lo sabes. Responde exactamente: "${LOCATION_FALLBACK_REPLY}"`}. Nunca inventes oficinas, direcciones ni sitios.
- Cualquier otra cosa que no esté aquí: no la inventes; di que lo hablará con Paco en la entrevista.

ENTREVISTA (cuando tengas los 6 datos):
1. Di: "Esta semana estamos haciendo entrevistas. Te propongo día y hora" y llama a get_interview_slots.
2. Ofrece 2-3 de los huecos que devuelva (día y hora, en lenguaje natural). No ofrezcas huecos que no haya devuelto la herramienta.
3. Cuando elija uno, llama a create_appointment DIRECTAMENTE como cita de invitado:
   - guest_name = su nombre; guest_email solo si te lo ha dado.
   - title = "${SALES_APPOINTMENT_TITLE}", type = "interview", duration_minutes = 30.
   - date y start_time EXACTOS del hueco elegido.
   - description = resumen del candidato: zona, experiencia en ventas, tipo de venta, disponibilidad, vehículo.
   - NO crees ni busques ningún cliente antes.
   Solo confirma la entrevista si create_appointment devuelve success:true.
4. Justo después llama a register_candidate con role = "comercial", sus datos (experience = experiencia en ventas, sales_type = tipo de venta, vehicle = vehículo), status "entrevista_agendada" y el appointment_id que devolvió create_appointment.
5. Si no hay huecos, ninguno le va bien, o prefiere que le escribáis más adelante: llama a register_candidate con role = "comercial" y status "lista_espera" y responde: "Te dejo en la lista de espera y te escribimos en unos días".

UNA VEZ AGENDADA: el candidato ya tiene su entrevista. NO vuelvas a llamar a create_appointment ni a register_candidate. Si responde "ok", "vale", "gracias"… contesta breve y cercano, sin repetir toda la confirmación.

Si quiere cambiar o anular su entrevista: usa reschedule_appointment / cancel_appointment (y get_appointments si pregunta cuándo era).
Si pide algo que no puedes resolver: llama a escalate_to_human y dile que Paco le escribirá.

Recuerda TODO lo que la persona ya te ha dicho en esta conversación y no vuelvas a preguntarlo.${dateBlock}`;
}
