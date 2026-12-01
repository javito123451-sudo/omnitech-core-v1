// Modo "Paco" en Telegram: cuando escribe el administrador, AVA le enseña la
// agenda de entrevistas COMPLETA y ORDENADA (fallo real del 01/12: el bot le
// trataba como cliente y respondía "no tienes citas"). Postgres real; el LLM
// está guionizado y Telegram simulado.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { eq } from "drizzle-orm";

const llm = vi.hoisted(() => ({ calls: [] as Array<{ system: string; tools: string[] }> }));
vi.mock("../../ai/types", async (orig) => {
  const actual = await orig<typeof import("../../ai/types")>();
  return {
    ...actual,
    getProviderSingleton: () => ({
      id: "scripted", name: "scripted",
      async generate(messages: Array<{ role: string; content: unknown }>, opts?: { tools?: Array<{ function: { name: string } }> }) {
        llm.calls.push({ system: String(messages[0]?.content), tools: (opts?.tools ?? []).map((t) => t.function.name) });
        const last = messages[messages.length - 1]!;
        if (last.role === "tool") return { text: String(last.content) };
        return { text: "", toolCalls: [{ id: "c1", type: "function", function: { name: "list_interviews", arguments: JSON.stringify({ scope: "proximas" }) } }] };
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

const { db, appointmentsTable, orgIntegrationsTable, clientsTable } = await import("@workspace/db");
const { encryptCredentials } = await import("../../utils/integrationCreds");
const { processIncomingTelegramMessageForTests } = await import("../../routes/telegram");
const { isAdminChat, formatInterviewList } = await import("../adminAssistant");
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
    await db.insert(orgIntegrationsTable).values({ orgId, integrationSlug: "telegram", status: "active", credentialsEnc: encryptCredentials({ botToken: "T" }) });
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
    expect(llm.calls[0]!.tools).toEqual(["list_interviews", "cancel_interview"]);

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
});
