// Modo reclutamiento — simulación de conversaciones COMPLETAS de candidato
// por WhatsApp y por Telegram, a través del pipeline real de entrada
// (processIncomingMessage / processIncomingTelegramMessage), el Skill Engine
// real y un Postgres real desechable.
//
// Lo único simulado: el LLM (un guion determinista que responde como lo
// haría el modelo y emite las tool calls), el envío a Meta (IntegrationManager)
// y la API de Telegram (fetch). Así se comprueba lo que depende de NUESTRO
// código: qué prompt y qué catálogo recibe el modelo, que el modo persiste,
// que la cita es de invitado, que no se crea ningún cliente/lead, que "vale"
// no se interpreta como aceptar un presupuesto, que Paco recibe el resumen
// por Telegram y que el flujo comercial sigue igual.
//
// Requiere DATABASE_URL real (ver vitest.config.ts) — se salta si no.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { eq, and } from "drizzle-orm";

// ── Mocks (antes de importar las rutas) ──────────────────────────────────────
const waSendMock = vi.hoisted(() => vi.fn(async () => ({ success: true, providerId: "wamid.test" })));
vi.mock("../../hub", () => ({ IntegrationManager: { send: waSendMock } }));

interface Captured { system: string; tools: string[] }
const llm = vi.hoisted(() => ({ calls: [] as Array<{ system: string; tools: string[] }> }));

type Msg = { role: string; content: unknown; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>; tool_call_id?: string };

function lastToolCallName(messages: Msg[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant" && m.tool_calls?.length) return m.tool_calls[0]!.function.name;
  }
  return null;
}
function lastToolResult(messages: Msg[]): Record<string, unknown> {
  const m = [...messages].reverse().find((x) => x.role === "tool");
  return m ? JSON.parse(String(m.content)) as Record<string, unknown> : {};
}
function findSlots(messages: Msg[]): Array<{ date: string; start_time: string; label: string }> {
  for (const m of messages) {
    if (m.role !== "tool") continue;
    try {
      const parsed = JSON.parse(String(m.content)) as { slots?: Array<{ date: string; start_time: string; label: string }> };
      if (parsed.slots?.length) return parsed.slots;
    } catch { /* not json */ }
  }
  return [];
}
let toolSeq = 0;
const call = (name: string, args: Record<string, unknown>) => ({
  text: "",
  toolCalls: [{ id: `call_${++toolSeq}`, type: "function" as const, function: { name, arguments: JSON.stringify(args) } }],
});
const say = (text: string) => ({ text });

// Guion: responde según el último mensaje del usuario o el resultado de la
// última herramienta — igual que haría el modelo con el prompt de reclutamiento.
// Huecos que el "modelo" ofreció por canal (el real los tiene en su propio
// mensaje anterior: "lunes, 30 de noviembre de 2026 a las 12:00").
const OFFERED: Record<string, Array<{ date: string; start_time: string; label: string }>> = {};
const CANDIDATE: Record<string, { name: string; zone: string; exp: string; tools: string; license: string; avail: string }> = {};
function scriptedReply(messages: Msg[]) {
  const system = String(messages[0]?.content ?? "");
  const isRecruitment = system.includes("equipo de montaje");
  const last = messages[messages.length - 1]!;

  if (system.includes("puesto de COMERCIAL")) {
    const lastText = String(last.content).toLowerCase();
    if (last.role === "tool") {
      const tool = lastToolCallName(messages);
      const result = lastToolResult(messages);
      if (tool === "get_interview_slots") { OFFERED["sales"] = findSlots(messages); return say(`Te propongo ${OFFERED["sales"]![0]!.label}.`); }
      if (tool === "create_appointment") return call("register_candidate", { role: "comercial", name: "Laura", zone: "Chamberí", experience: "3 años en telefonía", sales_type: "puerta fría", availability: "completa", vehicle: "sí", status: "entrevista_agendada", appointment_id: result["appointmentId"] });
      return say("¡Hecho! Paco te espera en la entrevista.");
    }
    if (lastText.includes("software")) return say("Vendemos AVA, un asistente con IA para negocios. ¿Cuál es tu experiencia en ventas?");
    if (lastText.includes("listo")) return call("get_interview_slots", {});
    if (lastText.includes("primero")) {
      const slot = OFFERED["sales"]![0]!;
      return call("create_appointment", { guest_name: "Laura", title: "Entrevista comercial", type: "interview", duration_minutes: 30, date: slot.date, start_time: slot.start_time, description: "Chamberí · telefonía · puerta fría" });
    }
    return say("¡Gracias por tu interés en el puesto de comercial! ¿Cómo te llamas?");
  }

  if (!isRecruitment) {
    return say("¡Hola! Te cuento cómo podemos ayudar a tu negocio. ¿Qué tipo de negocio tienes?");
  }

  if (last.role === "tool") {
    const tool = lastToolCallName(messages);
    const result = lastToolResult(messages);
    if (tool === "get_interview_slots") {
      const slots = findSlots(messages);
      OFFERED[system.includes("WhatsApp") ? "wa" : "tg"] = slots;
      return say(`Esta semana estamos haciendo entrevistas. Te propongo día y hora: ${slots[0]!.label} o ${slots[1]!.label}. ¿Cuál te va mejor?`);
    }
    if (tool === "create_appointment") {
      const c = CANDIDATE[system.includes("WhatsApp") ? "wa" : "tg"]!;
      return call("register_candidate", {
        name: c.name, zone: c.zone, experience: c.exp, power_tools: c.tools,
        driving_license: c.license, availability: c.avail,
        status: "entrevista_agendada", appointment_id: result["appointmentId"],
      });
    }
    if (tool === "register_candidate") {
      return say("¡Hecho! Te esperamos en la entrevista con Paco. Cualquier cosa me escribes por aquí.");
    }
  }

  const text = String(last.content).toLowerCase();
  const channel = system.includes("WhatsApp") ? "wa" : "tg";
  const c = CANDIDATE[channel]!;
  if (text.includes("anuncio") || text.includes("puesto")) return say("¡Gracias por tu interés en el puesto de ayudante de montaje de cocinas y carpintería en Madrid! ¿Cómo te llamas?");
  if (text === c.name.toLowerCase()) return say(`Encantado, ${c.name.split(" ")[0]}. ¿En qué zona vives?`);
  if (text === c.zone.toLowerCase()) return say("¿Tienes experiencia en montaje de cocinas, muebles o carpintería? Si no, no pasa nada.");
  if (text === c.exp.toLowerCase()) return say("¿Manejas herramienta eléctrica? Taladro, atornillador, caladora, ingletadora…");
  if (text === c.tools.toLowerCase()) return say("¿Tienes carnet de conducir B?");
  if (text === c.license.toLowerCase()) return say("¿Qué disponibilidad tienes? Es jornada completa de lunes a viernes.");
  if (text.includes("sueldo")) return say("Eso lo vemos en la entrevista con Paco");
  if (text === c.avail.toLowerCase()) return call("get_interview_slots", {});
  if (text === "ok") {
    const slot = OFFERED[channel]![0]!;
    return call("create_appointment", {
      guest_name: c.name, title: "Entrevista ayudante montador", type: "interview",
      duration_minutes: 30, date: slot.date, start_time: slot.start_time, description: "repetida",
    });
  }
  if (text.includes("primero")) {
    const slot = OFFERED[channel]![0]!;
    return call("create_appointment", {
      guest_name: c.name, title: "Entrevista ayudante montador", type: "interview",
      duration_minutes: 30, date: slot.date, start_time: slot.start_time,
      description: `Zona: ${c.zone} · Experiencia: ${c.exp} · Herramienta: ${c.tools} · Carnet: ${c.license} · Disponibilidad: ${c.avail}`,
    });
  }
  return say("Perfecto, ¿algo más que quieras saber?");
}

vi.mock("../../ai/types", async (orig) => {
  const actual = await orig<typeof import("../../ai/types")>();
  const provider = {
    id: "scripted", name: "scripted",
    async generate(messages: Msg[], options?: { tools?: Array<{ function: { name: string } }> }) {
      llm.calls.push({
        system: String(messages[0]?.content ?? ""),
        tools: (options?.tools ?? []).map((t) => t.function.name),
      });
      return { ...scriptedReply(messages), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    },
  };
  return { ...actual, getProviderSingleton: () => provider };
});

// Telegram (respuestas al candidato + aviso a Paco) y cualquier otro fetch.
const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { body?: string }) => {
  fetchCalls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) as Record<string, unknown> : {} });
  return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) };
}));

const { db, appointmentsTable, clientsTable, orgIntegrationsTable, avaConversationStateTable, messagesTable } = await import("@workspace/db");
const { encryptCredentials } = await import("../../utils/integrationCreds");
const { processIncomingWhatsAppMessageForTests } = await import("../../routes/whatsapp");
const { processIncomingTelegramMessageForTests } = await import("../../routes/telegram");
const { createTempOrgs, deleteTempOrgs } = await import("../../test-utils/tempOrgs");

const hasRealDb = !process.env.DATABASE_URL?.includes("placeholder");
const FORBIDDEN = /omnitech|\bava\b|inteligencia artificial|software|chatbot/i;

describe.skipIf(!hasRealDb)("AVA modo reclutamiento — conversaciones completas", () => {
  let orgId: number;
  const tag = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const phoneNumberId = `PNID-recruit-${tag}`;
  const waPhone = `3460${tag.slice(-7)}`;
  const tgChatId = Number(`77${tag.slice(-8)}`);
  const ADMIN_CHAT = "999000111";

  CANDIDATE["wa"] = { name: "Juan Pérez", zone: "Vallecas", exp: "Dos años montando cocinas", tools: "Sí, todas", license: "Sí", avail: "Jornada completa, puedo empezar ya" };
  CANDIDATE["tg"] = { name: "Lucía Gómez", zone: "Getafe", exp: "No tengo experiencia", tools: "Taladro y atornillador", license: "No", avail: "Lunes a viernes, desde la semana que viene" };

  const wa = (text: string, i: number) => processIncomingWhatsAppMessageForTests({
    fromPhone: waPhone, text, waMessageId: `wamid.${tag}.${i}`, contactName: "Juan", phoneNumberId,
  });
  const tg = (text: string, i: number) => processIncomingTelegramMessageForTests(orgId, {
    message_id: i, from: { id: tgChatId, first_name: "Lucía" }, chat: { id: tgChatId }, text,
  });

  const waOutbound = () => waSendMock.mock.calls.map((c) => String((c as unknown[])[2] && ((c as unknown[])[2] as { message: string }).message));
  const tgToCandidate = () => fetchCalls.filter((f) => f.url.includes("/sendMessage") && String(f.body["chat_id"]) === String(tgChatId)).map((f) => String(f.body["text"]));
  const tgToAdmin = () => fetchCalls.filter((f) => f.url.includes("/sendMessage") && String(f.body["chat_id"]) === ADMIN_CHAT).map((f) => String(f.body["text"]));

  beforeAll(async () => {
    process.env["RECRUITMENT_ADMIN_TELEGRAM_CHAT_ID"] = ADMIN_CHAT;
    [orgId] = await createTempOrgs(1, "recruitment");
    await db.insert(orgIntegrationsTable).values([
      { orgId, integrationSlug: "whatsapp", status: "active", credentialsEnc: encryptCredentials({ phoneNumberId, accessToken: "test-token" }) },
      { orgId, integrationSlug: "telegram", status: "active", credentialsEnc: encryptCredentials({ botToken: "TEST-BOT-TOKEN" }) },
    ]);
  });

  afterAll(async () => {
    await db.delete(appointmentsTable).where(eq(appointmentsTable.orgId, orgId));
    await db.delete(messagesTable).where(eq(messagesTable.orgId, orgId));
    await deleteTempOrgs([orgId]);
    delete process.env["RECRUITMENT_ADMIN_TELEGRAM_CHAT_ID"];
  });

  it("WhatsApp: candidato completo → entrevista como invitado + resumen a Paco por Telegram", async () => {
    const c = CANDIDATE["wa"]!;
    const script = [
      "Hola, vengo por el anuncio de ayudante de montador",
      c.name, c.zone, c.exp, c.tools, c.license,
      "¿Y cuánto es el sueldo?",
      c.avail,
      "Vale, me va bien el primero",
      "Ok", // en producción esto creó una segunda cita
    ];
    llm.calls.length = 0;
    for (const [i, msg] of script.entries()) await wa(msg, i);

    // Todas las llamadas al modelo usaron el prompt y el catálogo de reclutamiento.
    expect(llm.calls.length).toBeGreaterThanOrEqual(script.length);
    for (const call of llm.calls) {
      expect(call.system).toContain("equipo de montaje");
      expect(call.system).not.toContain("BASE DE CONOCIMIENTO");
      expect(new Set(call.tools)).toEqual(new Set([
        "get_interview_slots", "create_appointment", "reschedule_appointment",
        "cancel_appointment", "get_appointments", "register_candidate", "escalate_to_human",
      ]));
    }

    // Ningún mensaje enviado al candidato menciona el producto.
    const sent = waOutbound();
    expect(sent.length).toBe(script.length);
    for (const m of sent) expect(m).not.toMatch(FORBIDDEN);
    expect(sent).toContain("Eso lo vemos en la entrevista con Paco");

    // Modo persistido por external_id.
    const [state] = await db.select().from(avaConversationStateTable)
      .where(and(eq(avaConversationStateTable.orgId, orgId), eq(avaConversationStateTable.externalId, waPhone)));
    expect(state?.mode).toBe("recruitment");
    expect((state?.data["candidate"] as { name: string }).name).toBe(c.name);

    // Cita de invitado, sin cliente en el CRM.
    const appts = await db.select().from(appointmentsTable)
      .where(and(eq(appointmentsTable.orgId, orgId), eq(appointmentsTable.guestPhone, waPhone)));
    expect(appts).toHaveLength(1);
    expect(appts[0]!.clientId).toBeNull();
    expect(appts[0]!.guestName).toBe(c.name);
    expect(appts[0]!.title).toBe("Entrevista ayudante montador");
    expect(appts[0]!.description).toContain("Vallecas");
    expect(appts[0]!.endTime.getTime() - appts[0]!.startTime.getTime()).toBe(30 * 60_000);
    expect(await db.select().from(clientsTable).where(eq(clientsTable.orgId, orgId))).toHaveLength(0);

    // Resumen a Paco por Telegram.
    const admin = tgToAdmin();
    expect(admin).toHaveLength(1);
    expect(admin[0]).toContain("Nuevo candidato — Ayudante de montador");
    expect(admin[0]).toContain(c.name);
    expect(admin[0]).toContain(`+${waPhone} (WhatsApp)`);
    expect(admin[0]).toContain("Vallecas");
    expect(admin[0]).toContain("✅ Entrevista agendada");
    expect(admin[0]).toContain(`cita #${appts[0]!.id}`);
  });

  it("Telegram: candidato completo — sin lead en el CRM y 'vale' no dispara el flujo de presupuestos", async () => {
    const c = CANDIDATE["tg"]!;
    const before = tgToAdmin().length;
    const script = [
      "Buenas, ¿sigue disponible el puesto de ayudante?",
      c.name, c.zone, c.exp, c.tools, c.license, c.avail,
      "vale, el primero me va bien", // "vale" → ACCEPTANCE_RE en comercial
    ];
    llm.calls.length = 0;
    for (const [i, msg] of script.entries()) await tg(msg, 100 + i);

    for (const call of llm.calls) expect(call.system).toContain("equipo de montaje");

    const sent = tgToCandidate();
    expect(sent.length).toBe(script.length);
    for (const m of sent) {
      expect(m).not.toMatch(FORBIDDEN);
      expect(m).not.toMatch(/No encontramos tu registro/);
    }

    const appts = await db.select().from(appointmentsTable)
      .where(and(eq(appointmentsTable.orgId, orgId), eq(appointmentsTable.guestPhone, String(tgChatId))));
    expect(appts).toHaveLength(1);
    expect(appts[0]!.clientId).toBeNull();
    expect(appts[0]!.title).toBe("Entrevista ayudante montador");

    // "entrevista"/"puesto" ya no crean un lead (CRM-LEAD-003) en reclutamiento.
    expect(await db.select().from(clientsTable).where(eq(clientsTable.orgId, orgId))).toHaveLength(0);

    const admin = tgToAdmin().slice(before);
    expect(admin).toHaveLength(1);
    expect(admin[0]).toContain(c.name);
    expect(admin[0]).toContain(`chat_id ${tgChatId}`);
    expect(admin[0]).toContain("Getafe");
  });

  it("Telegram: si pregunta por el software vuelve al modo comercial", async () => {
    llm.calls.length = 0;
    await tg("Por cierto, ¿cuánto cuesta vuestro software para mi negocio?", 200);
    expect(llm.calls[0]!.system).toContain("asistente comercial");
    expect(llm.calls[0]!.tools).not.toContain("register_candidate");
    const [state] = await db.select().from(avaConversationStateTable)
      .where(and(eq(avaConversationStateTable.orgId, orgId), eq(avaConversationStateTable.externalId, String(tgChatId))));
    expect(state?.mode).toBe("commercial");
  });

  it("WhatsApp: el flujo comercial normal no cambia para un cliente que no viene por el puesto", async () => {
    llm.calls.length = 0;
    await processIncomingWhatsAppMessageForTests({
      fromPhone: `3461${tag.slice(-7)}`, text: "Hola, vi vuestro anuncio en Facebook y quiero info para mi clínica",
      waMessageId: `wamid.${tag}.commercial`, contactName: "Clínica", phoneNumberId,
    });
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]!.system).toContain("asistente comercial");
    expect(new Set(llm.calls[0]!.tools)).toEqual(new Set([
      "create_appointment", "reschedule_appointment", "cancel_appointment",
      "get_appointments", "escalate_to_human", "get_repair_status",
    ]));
    // Sin fila de estado: el modo comercial no deja rastro.
    const rows = await db.select().from(avaConversationStateTable)
      .where(and(eq(avaConversationStateTable.orgId, orgId), eq(avaConversationStateTable.externalId, `3461${tag.slice(-7)}`)));
    expect(rows).toHaveLength(0);
  });

  it("register_candidate no repite el aviso a Paco si AVA lo llama dos veces", async () => {
    const { executeSkill } = await import("../../skills");
    const before = tgToAdmin().length;
    const [appt] = await db.select().from(appointmentsTable)
      .where(and(eq(appointmentsTable.orgId, orgId), eq(appointmentsTable.guestPhone, waPhone)));
    const res = await executeSkill("register_candidate",
      { name: "Juan Pérez", status: "entrevista_agendada", appointment_id: appt!.id },
      orgId, { channel: "whatsapp", guestIdentity: waPhone });
    expect(JSON.parse(res.result).alreadyNotified).toBe(true);
    expect(tgToAdmin().length).toBe(before);
  });

  it("un mensaje reenviado por Meta (mismo wamid) solo se contesta una vez", async () => {
    const before = waSendMock.mock.calls.length;
    const payload = { fromPhone: waPhone, text: "¿Hay parking?", waMessageId: `wamid.${tag}.dup`, contactName: "Juan", phoneNumberId };
    await Promise.all([processIncomingWhatsAppMessageForTests(payload), processIncomingWhatsAppMessageForTests(payload)]);
    expect(waSendMock.mock.calls.length - before).toBe(1);
  });

  it("recordatorio: la tarde anterior se manda una sola vez y queda en el historial", async () => {
    const { runInterviewReminderTick } = await import("../interviewReminders");
    const [appt] = await db.select().from(appointmentsTable)
      .where(and(eq(appointmentsTable.orgId, orgId), eq(appointmentsTable.guestPhone, waPhone)));
    // Agendada hace días; "ahora" = día anterior a las 19:00 Madrid.
    await db.update(appointmentsTable).set({ createdAt: new Date(appt!.startTime.getTime() - 4 * 24 * 3600_000) })
      .where(eq(appointmentsTable.id, appt!.id));
    const madridDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(appt!.startTime);
    const [y, m, d] = madridDate.split("-").map(Number);
    const dayBefore = new Date(Date.UTC(y!, m! - 1, d! - 1)).toISOString().slice(0, 10);
    const { madridLocalToUTC } = await import("../../utils/timezone");
    const now = madridLocalToUTC(dayBefore, "19:00");

    const before = waSendMock.mock.calls.length;
    const r1 = await runInterviewReminderTick(now);
    expect(r1.sent).toBe(1);
    const sent = waOutbound().slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Te recordamos tu entrevista");
    expect(sent[0]).toContain("¡Hola, Juan!");
    expect(sent[0]).not.toMatch(FORBIDDEN);

    // Segundo tick (o el cron externo a la vez): no repite.
    const r2 = await runInterviewReminderTick(now);
    expect(r2.sent).toBe(0);
    expect(waSendMock.mock.calls.length - before).toBe(1);

    const [after] = await db.select().from(appointmentsTable).where(eq(appointmentsTable.id, appt!.id));
    expect(after!.reminderSentAt).not.toBeNull();
    const history = await db.select().from(messagesTable)
      .where(and(eq(messagesTable.orgId, orgId), eq(messagesTable.externalId, waPhone), eq(messagesTable.direction, "outbound")));
    expect(history.some((h) => h.content.includes("Te recordamos tu entrevista"))).toBe(true);
  });

  it("WhatsApp: candidato a COMERCIAL — prompt propio, pregunta por el software sin salir, entrevista y aviso", async () => {
    const salesPhone = `3462${tag.slice(-7)}`;
    const before = tgToAdmin().length;
    llm.calls.length = 0;
    const script = ["Hola, vengo por el anuncio de comercial", "¿Qué software vendéis?", "Ya está, listo", "El primero"];
    for (const [i, text] of script.entries()) {
      await processIncomingWhatsAppMessageForTests({ fromPhone: salesPhone, text, waMessageId: `wamid.${tag}.sales.${i}`, contactName: "Laura", phoneNumberId });
    }
    for (const c of llm.calls) {
      expect(c.system).toContain("puesto de COMERCIAL");
      expect(c.tools).toContain("register_candidate");
    }
    const [appt] = await db.select().from(appointmentsTable)
      .where(and(eq(appointmentsTable.orgId, orgId), eq(appointmentsTable.guestPhone, salesPhone)));
    expect(appt!.title).toBe("Entrevista comercial");
    expect(appt!.clientId).toBeNull();
    const admin = tgToAdmin().slice(before);
    expect(admin).toHaveLength(1);
    expect(admin[0]).toContain("💼 Nuevo candidato — Comercial");
    expect(admin[0]).toContain("Tipo de venta: puerta fría");
    const [state] = await db.select().from(avaConversationStateTable)
      .where(and(eq(avaConversationStateTable.orgId, orgId), eq(avaConversationStateTable.externalId, salesPhone)));
    expect(state!.mode).toBe("recruitment");
    expect(state!.data["role"]).toBe("comercial");
  });
});
