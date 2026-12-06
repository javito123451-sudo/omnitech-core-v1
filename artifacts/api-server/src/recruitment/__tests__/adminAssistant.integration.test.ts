// Modo "Paco" en Telegram: cuando escribe el administrador, AVA le enseña la
// agenda de entrevistas COMPLETA y ORDENADA (fallo real del 01/12: el bot le
// trataba como cliente y respondía "no tienes citas"). Postgres real; el LLM
// está guionizado y Telegram simulado.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";

const llm = vi.hoisted(() => ({ calls: [] as Array<{ system: string; tools: string[]; history: number }> }));
const waSend = vi.hoisted(() => vi.fn(async () => ({ success: true, providerId: "wamid.x" })));
vi.mock("../../hub", () => ({ IntegrationManager: { send: waSend } }));
vi.mock("../../ai/types", async (orig) => {
  const actual = await orig<typeof import("../../ai/types")>();
  const call = (name: string, args: Record<string, unknown>) => ({ text: "", toolCalls: [{ id: `c-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
  return {
    ...actual,
    getProviderSingleton: () => ({
      id: "scripted", name: "scripted",
      async generate(messages: Array<{ role: string; content: unknown }>, opts?: { tools?: Array<{ function: { name: string } }> }) {
        llm.calls.push({ system: String(messages[0]?.content), tools: (opts?.tools ?? []).map((t) => t.function.name), history: messages.length });
        const last = messages[messages.length - 1]!;
        if (last.role === "tool") return { text: String(last.content) };
        const userText = String(last.content).toLowerCase();
        if (userText.startsWith("dile a daniel")) return call("prepare_message_to_candidate", { name: "Daniel", text: "Hola Daniel, la entrevista se pasa a las 18:00. ¡Nos vemos!" });
        if (userText.startsWith("mándaselo ya a maicol")) return call("send_pending_message", {});
        if (userText.startsWith("dile a antonio")) return call("prepare_message_to_candidate", { name: "Antonio", text: "Hola Antonio, disculpa el retraso." });
        if (userText === "envía") return call("send_pending_message", {});
        return call("list_interviews", { scope: "proximas" });
      },
    }),
  };
});

const sent: Array<{ chat: string; text: string }> = [];
vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: { body?: string }) => {
  const b = init?.body ? JSON.parse(init.body) as { chat_id: unknown; text: string } : { chat_id: "", text: "" };
  sent.push({ chat: String(b.chat_id), text: b.text });
  return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) };
}));

const { db, appointmentsTable, orgIntegrationsTable, clientsTable, avaConversationStateTable, messagesTable } = await import("@workspace/db");
const { encryptCredentials } = await import("../../utils/integrationCreds");
const { processIncomingTelegramMessageForTests } = await import("../../routes/telegram");
const { isAdminChat, formatInterviewList, isSendConfirmation } = await import("../adminAssistant");
const { createTempOrgs, deleteTempOrgs } = await import("../../test-utils/tempOrgs");

const hasRealDb = !process.env.DATABASE_URL?.includes("placeholder");
const ADMIN = "8999196249";

describe("isAdminChat", () => {
  it("solo el chat_id configurado", () => {
    process.env["RECRUITMENT_ADMIN_TELEGRAM_CHAT_ID"] = ADMIN;
    expect(isAdminChat(8999196249)).toBe(true);
    expect(isAdminChat("123")).toBe(false);
    delete process.env["RECRUITMENT_ADMIN_TELEGRAM_CHAT_ID"];
    expect(isAdminChat(8999196249)).toBe(false);
  });
  it("confirmación de envío: solo mensajes cortos y sin peros", () => {
    for (const t of ["envía", "Envíalo", "sí", "Si", "ok", "dale", "mándalo"]) expect(isSendConfirmation(t)).toBe(true);
    for (const t of ["vale, pero cambia la hora", "no", "espera", "dile a Daniel que venga antes"]) expect(isSendConfirmation(t)).toBe(false);
  });
  it("lista vacía", () => {
    expect(formatInterviewList([], "hoy")).toContain("no hay ninguna");
  });
});

describe.skipIf(!hasRealDb)("AVA modo Paco — agenda ordenada", () => {
  let orgId: number;
  const h = (hours: number) => new Date(Date.now() + hours * 3_600_000);

  beforeAll(async () => {
    process.env["RECRUITMENT_ADMIN_TELEGRAM_CHAT_ID"] = ADMIN;
    [orgId] = await createTempOrgs(1, "paco");
    await db.insert(orgIntegrationsTable).values([
      { orgId, integrationSlug: "telegram", status: "active", credentialsEnc: encryptCredentials({ botToken: "T" }) },
      { orgId, integrationSlug: "whatsapp", status: "active", credentialsEnc: encryptCredentials({ phoneNumberId: `PN-${Date.now()}`, accessToken: "x" }) },
    ]);
    // Daniel escribió hace 2 h (dentro de la ventana de 24 h). Antonio hace 4 días.
    await db.insert(messagesTable).values([
      { orgId, clientId: null, externalId: "34642301921", externalName: "Daniel", content: "Ok gracias", direction: "inbound", channel: "whatsapp", status: "received", createdAt: h(-2) },
      { orgId, clientId: null, externalId: "34695356365", externalName: "Antonio", content: "Muchas gracias", direction: "inbound", channel: "whatsapp", status: "received", createdAt: h(-96) },
    ]);
    await db.insert(appointmentsTable).values({ orgId, title: "Entrevista comercial", type: "interview", status: "pending", clientId: null, guestName: "Antonio", guestPhone: "34695356365", startTime: h(-48), endTime: h(-47.5) });
    // Daniel, Maicol y Antonio hablaron por WhatsApp (modo reclutamiento).
    await db.insert(avaConversationStateTable).values([
      { orgId, channel: "whatsapp", externalId: "34642301921", mode: "recruitment", data: { role: "montador" } },
      { orgId, channel: "whatsapp", externalId: "34742011918", mode: "recruitment", data: { role: "montador" } },
      { orgId, channel: "whatsapp", externalId: "34695356365", mode: "recruitment", data: { role: "comercial", candidate: { name: "Antonio" } } },
    ]);
    const base = { orgId, title: "Entrevista ayudante montador", type: "interview", status: "pending", clientId: null };
    // Insertadas desordenadas a propósito; una pasada y una anulada no deben salir.
    await db.insert(appointmentsTable).values([
      { ...base, guestName: "Wilson", guestPhone: "34651717407", startTime: h(48), endTime: h(48.5) },
      { ...base, guestName: "Daniel", guestPhone: "34642301921", startTime: h(4),  endTime: h(4.5) },
      { ...base, guestName: "Maicol", guestPhone: "34742011918", startTime: h(5),  endTime: h(5.5) },
      { ...base, guestName: "Pasada", guestPhone: "34600000000", startTime: h(-3), endTime: h(-2.5) },
      { ...base, guestName: "Anulada", guestPhone: "34600000001", startTime: h(6), endTime: h(6.5), status: "cancelled" },
    ]);
  });

  afterAll(async () => {
    await db.delete(messagesTable).where(eq(messagesTable.orgId, orgId));
    await db.delete(appointmentsTable).where(eq(appointmentsTable.orgId, orgId));
    await deleteTempOrgs([orgId]);
    delete process.env["RECRUITMENT_ADMIN_TELEGRAM_CHAT_ID"];
  });

  it("'Pónmelos en orden las más próximas primero' → todas, ordenadas, a su chat", async () => {
    sent.length = 0;
    await processIncomingTelegramMessageForTests(orgId, {
      message_id: 1, from: { id: Number(ADMIN), first_name: "F.J." }, chat: { id: Number(ADMIN) },
      text: "Pónmelos en orden las más próximas primero",
    });
    expect(llm.calls[0]!.system).toContain("hablando con Paco");
    expect(llm.calls[0]!.tools).toEqual(["list_interviews", "cancel_interview", "prepare_message_to_candidate", "send_pending_message"]);

    const reply = sent.find((s) => s.chat === ADMIN)!.text;
    const order = ["Daniel", "Maicol", "Wilson"].map((n) => reply.indexOf(n));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(reply).not.toContain("Pasada");
    expect(reply).not.toContain("Anulada");
    expect(reply).toContain("+34642301921");

    // No se ha registrado a Paco como lead/cliente.
    expect(await db.select().from(clientsTable).where(eq(clientsTable.orgId, orgId))).toHaveLength(0);
  });

  it("otra persona en el mismo bot NO entra en modo Paco", async () => {
    llm.calls.length = 0;
    await processIncomingTelegramMessageForTests(orgId, {
      message_id: 2, from: { id: 5551234, first_name: "Cliente" }, chat: { id: 5551234 },
      text: "Ponme las citas en orden",
    });
    for (const c of llm.calls) expect(c.system).not.toContain("hablando con Paco");
  });

  const fromPaco = (text: string, id: number) => processIncomingTelegramMessageForTests(orgId, {
    message_id: id, from: { id: Number(ADMIN), first_name: "F.J." }, chat: { id: Number(ADMIN) }, text,
  });

  it("responder a un candidato: borrador → no se envía → 'envía' → se envía por WhatsApp y queda en su historial", async () => {
    sent.length = 0; waSend.mockClear();
    await fromPaco("Dile a Daniel que la entrevista se pasa a las 18", 10);
    expect(waSend).not.toHaveBeenCalled();
    const draft = sent.find((s) => s.chat === ADMIN)!.text;
    expect(draft).toContain("Hola Daniel, la entrevista se pasa a las 18:00");
    expect(draft).toContain("+34642301921");

    llm.calls.length = 0;
    await fromPaco("Envía", 11);
    // Recordó la conversación anterior (memoria) y vio el envío pendiente.
    expect(llm.calls[0]!.history).toBeGreaterThan(2);
    expect(llm.calls[0]!.system).toContain("HAY UN MENSAJE PREPARADO SIN ENVIAR");
    expect(waSend).toHaveBeenCalledTimes(1);
    const [, , payload] = waSend.mock.calls[0] as unknown as [number, string, { to: string; message: string }];
    expect(payload.to.replace(/\D/g, "")).toBe("34642301921");
    expect(payload.message).toContain("la entrevista se pasa a las 18:00");

    const hist = await db.select().from(messagesTable)
      .where(and(eq(messagesTable.orgId, orgId), eq(messagesTable.externalId, "34642301921")));
    expect(hist.some((h) => h.direction === "outbound" && h.content.includes("18:00"))).toBe(true);
  });

  it("sin confirmación de Paco NO se envía aunque la IA lo intente", async () => {
    waSend.mockClear();
    // Prepara un mensaje y la IA intenta enviarlo en un mensaje que no es una confirmación.
    await fromPaco("Dile a Daniel que la entrevista se pasa a las 18", 12);
    await fromPaco("Mándaselo ya a Maicol también y cambia la hora", 13);
    expect(waSend).not.toHaveBeenCalled();
  });

  it("fuera de la ventana de 24 h: AVA NO ofrece enviar y da el texto para que lo mande Paco", async () => {
    // Queda un borrador pendiente para Daniel del test anterior: no debe salir.
    sent.length = 0; waSend.mockClear();
    await fromPaco("Dile a Antonio que le llamamos la semana que viene", 20);
    await fromPaco("Envía", 21);
    expect(waSend).not.toHaveBeenCalled();
    const replies = sent.filter((s) => s.chat === ADMIN).map((s) => s.text).join("\n");
    expect(replies).toContain("outsideWindow");
    expect(replies).toContain("+34695356365");
  });

  it("un borrador caducado (> 30 min) no se envía", async () => {
    waSend.mockClear();
    await fromPaco("Dile a Daniel que la entrevista se pasa a las 18", 30);
    await db.execute(sql`UPDATE ava_conversation_state SET data = jsonb_set(data, '{pendingSend,createdAt}', to_jsonb((now() - interval '31 minutes')::text)) WHERE org_id = ${orgId} AND external_id = ${ADMIN}`);
    await fromPaco("Envía", 31);
    expect(waSend).not.toHaveBeenCalled();
  });

  it("estado 'failed' de Meta para un candidato → aviso a Paco por Telegram", async () => {
    const { notifyFailedDelivery } = await import("../deliveryFailures");
    sent.length = 0;
    expect(await notifyFailedDelivery("34695356365", 131047)).toBe(true);
    const alert = sent.find((s) => s.chat === ADMIN)!.text;
    expect(alert).toContain("NO se ha entregado");
    expect(alert).toContain("Antonio");
    expect(alert).toContain("24 h");
    // Un número que no es candidato no genera aviso.
    expect(await notifyFailedDelivery("34999999999", 131047)).toBe(false);
  });
});
