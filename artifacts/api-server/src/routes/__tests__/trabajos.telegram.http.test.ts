// Omni Trabajos × Telegram: vinculación de grupos/admin por código y avisos en
// asignación, reasignación, cambio de fecha, cancelación, borrado y cierre.
// Telegram se simula interceptando fetch a api.telegram.org. Necesita Postgres
// desechable (DATABASE_URL); sin él se omite.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { eq, inArray } from "drizzle-orm";
import { db, usersTable, orgMembersTable, workTeamsTable, workNotifySettingsTable } from "@workspace/db";
import { trabajosRouter } from "../trabajos";
import { trabajosBotWebhookRouter, processTrabajosBotUpdate } from "../trabajosBotWebhook";
import { handleTrabajosTelegramMessage, flushWorkNotifications } from "../../services/trabajosTelegram";
import { createTempOrgs, deleteTempOrgs } from "../../test-utils/tempOrgs";

const hasRealDb = !process.env.DATABASE_URL?.includes("placeholder");

interface Identity { orgId: number; role: string; userId: number }
let id: Identity = { orgId: 0, role: "owner", userId: 0 };
let server: Server;
let base = "";

// ── Telegram simulado ────────────────────────────────────────────────────────
interface Sent { chat_id: string; text: string; token: string }
let sent: Sent[] = [];
let telegramDown = false;
const webhookCalls: { token: string; method: string; url?: string }[] = [];
// Bots simulados: el de AVA (TELEGRAM_BOT_TOKEN) y bots propios de Trabajos.
const AVISOS_TOKEN = "111111:" + "A".repeat(35);
const AVA_CLONE_TOKEN = "222222:" + "B".repeat(35); // otro token del MISMO bot que AVA
const BOTS: Record<string, { id: number; username: string }> = {
  "test-token": { id: 1, username: "OmniTestBot" },
  [AVISOS_TOKEN]: { id: 2, username: "AvisosTestBot" },
  [AVA_CLONE_TOKEN]: { id: 1, username: "OmniTestBot" },
};
const realFetch = globalThis.fetch;

beforeAll(async () => {
  process.env["TELEGRAM_BOT_TOKEN"] = "test-token";
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.telegram.org/")) {
      const m = url.match(/\/bot([^/]+)\/(\w+)$/)!;
      const token = m[1]!, method = m[2]!;
      if (method === "getMe") {
        const bot = BOTS[token];
        return new Response(JSON.stringify(bot ? { ok: true, result: { ...bot, is_bot: true } } : { ok: false, description: "Unauthorized" }));
      }
      if (method === "setWebhook" || method === "deleteWebhook") {
        const b = init?.body ? JSON.parse(String(init.body)) as { url?: string } : {};
        webhookCalls.push({ token, method, url: b.url });
        return new Response(JSON.stringify({ ok: true, result: true }));
      }
      if (method === "sendMessage") {
        if (telegramDown) return new Response(JSON.stringify({ ok: false, description: "Forbidden: bot was kicked" }));
        const b = JSON.parse(String(init?.body)) as Sent;
        sent.push({ chat_id: String(b.chat_id), text: b.text, token });
        return new Response(JSON.stringify({ ok: true, result: {} }));
      }
    }
    return realFetch(input, init);
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { orgId: id.orgId, userId: id.userId, orgRole: id.role, effectiveRole: id.role, isSuperAdmin: false, clerkUserId: `clerk_${id.userId}` });
    next();
  });
  app.use("/api/trabajos", trabajosRouter);
  app.use("/api/trabajos-bot", trabajosBotWebhookRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/trabajos`;
});
afterAll(async () => {
  vi.unstubAllGlobals();
  delete process.env["TELEGRAM_BOT_TOKEN"];
  await new Promise((r) => server.close(r));
});

const call = async (method: string, path: string, body?: unknown) => {
  const res = await realFetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json: any = {};
  try { json = await res.json(); } catch { /* */ }
  return { status: res.status, body: json as Record<string, any> };
};
const settle = async () => { await new Promise((r) => setTimeout(r, 20)); await flushWorkNotifications(); };
const to = (chat: string) => sent.filter((m) => m.chat_id === chat).map((m) => m.text);

describe.skipIf(!hasRealDb)("Omni Trabajos × Telegram (Postgres real)", () => {
  let orgA = 0, orgB = 0, admin = 0, tec = 0, teamA = 0, teamB = 0;
  const users: number[] = [];
  const GROUP_A = "-1001111", GROUP_B = "-1002222", ADMIN_CHAT = "555";

  beforeAll(async () => {
    [orgA, orgB] = await createTempOrgs(2, "trabajos-tg") as [number, number];
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const rows = await db.insert(usersTable).values([
      { clerkId: `tg-admin-${tag}`, email: `a-${tag}@t.test`, name: "Paco" },
      { clerkId: `tg-tec-${tag}`, email: `t-${tag}@t.test`, name: "Javy" },
    ]).returning({ id: usersTable.id });
    [admin, tec] = rows.map((r) => r.id) as [number, number];
    users.push(admin, tec);
    await db.insert(orgMembersTable).values([
      { orgId: orgA, userId: admin, role: "owner" },
      { orgId: orgA, userId: tec, role: "tecnico" },
    ]);
  });
  afterAll(async () => {
    await deleteTempOrgs([orgA, orgB]);
    if (users.length) await db.delete(usersTable).where(inArray(usersTable.id, users));
  });
  beforeEach(() => { sent = []; telegramDown = false; id = { orgId: orgA, role: "owner", userId: admin }; });

  it("vincula el grupo de un equipo con el enlace startgroup (/start@bot CÓDIGO)", async () => {
    teamA = (await call("POST", "/teams", { name: "EQUIPO JAVY", memberIds: [tec] })).body["id"];
    teamB = (await call("POST", "/teams", { name: "EQUIPO RUBÉN" })).body["id"];

    const link = await call("POST", `/teams/${teamA}/telegram/link`);
    expect(link.status).toBe(200);
    expect(link.body["code"]).toMatch(/^T-[A-Z2-9]{6}$/);
    expect(link.body["url"]).toBe(`https://t.me/OmniTestBot?startgroup=${link.body["code"]}`);

    // Un código de este workspace no vale desde el bot de otro workspace.
    expect(await handleTrabajosTelegramMessage(orgB, { text: `/vincular ${link.body["code"]}`, chat: { id: -999, type: "group", title: "Intruso" } })).toBe(true);
    const [still] = await db.select().from(workTeamsTable).where(eq(workTeamsTable.id, teamA));
    expect(still!.telegramChatId).toBeNull();

    const handled = await handleTrabajosTelegramMessage(orgA, { text: `/start@OmniTestBot ${link.body["code"]}`, chat: { id: GROUP_A, type: "supergroup", title: "Montadores Javy" } });
    expect(handled).toBe(true);
    expect(to(GROUP_A)[0]).toContain("EQUIPO JAVY");

    const teams = await call("GET", "/teams");
    const t = teams.body.find((x: any) => x.id === teamA);
    expect(t.telegram).toMatchObject({ linked: true, chatTitle: "Montadores Javy", pendingCode: null });
    expect(t).not.toHaveProperty("telegramChatId");

    // El código es de un solo uso.
    sent = [];
    await handleTrabajosTelegramMessage(orgA, { text: `/vincular ${link.body["code"]}`, chat: { id: "-777", type: "group" } });
    expect(to("-777")[0]).toContain("no válido");

    // Segundo equipo con /vincular escrito a mano.
    const l2 = await call("POST", `/teams/${teamB}/telegram/link`);
    await handleTrabajosTelegramMessage(orgA, { text: `/vincular ${l2.body["code"].toLowerCase()}`, chat: { id: GROUP_B, type: "group", title: "Rubén" } });
    expect((await call("GET", "/teams")).body.find((x: any) => x.id === teamB).telegram.linked).toBe(true);
  });

  it("los mensajes de grupos nunca van a AVA; los privados normales sí", async () => {
    expect(await handleTrabajosTelegramMessage(orgA, { text: "¿a qué hora vamos?", chat: { id: GROUP_A, type: "supergroup" } })).toBe(true);
    expect(await handleTrabajosTelegramMessage(orgA, { text: "Hola, quiero un presupuesto", chat: { id: 42, type: "private" } })).toBe(false);
    expect(await handleTrabajosTelegramMessage(orgA, { text: "/start", chat: { id: 42, type: "private" } })).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("vincula el chat privado del responsable con ?start=", async () => {
    const link = await call("POST", "/telegram/admin/link");
    expect(link.body["url"]).toBe(`https://t.me/OmniTestBot?start=${link.body["code"]}`);
    expect(await handleTrabajosTelegramMessage(orgA, { text: `/start ${link.body["code"]}`, chat: { id: ADMIN_CHAT, type: "private", first_name: "Paco" } })).toBe(true);
    const st = await call("GET", "/telegram/status");
    expect(st.body).toMatchObject({ botConfigured: true, botUsername: "OmniTestBot", admin: { linked: true, chatTitle: "Chat con Paco" } });
  });

  let orderId = 0;
  it("al crear una ficha con equipo avisa a su grupo con los datos y el enlace", async () => {
    const r = await call("POST", "/orders", {
      title: "Lavadero <Ikea> & detalles", scheduledAt: "2026-12-09T08:30:00.000Z", durationMin: 180,
      address: "C. de Eslovenia, 11, Madrid", guestName: "Patricia", guestPhone: "600111222",
      assignedTeamId: teamA, template: "lavadero",
    });
    orderId = r.body["id"];
    await settle();
    const [msg] = to(GROUP_A);
    expect(msg).toContain("Nuevo trabajo para EQUIPO JAVY");
    expect(msg).toContain("Lavadero &lt;Ikea&gt; &amp; detalles");
    expect(msg).toContain("09:30");            // hora de Madrid
    expect(msg).toContain("Patricia · 600111222");
    expect(msg).toContain("Checklist: 4 tareas");
    expect(msg).toContain(`/trabajos/${orderId}`);
    expect(to(GROUP_B)).toHaveLength(0);
  });

  it("al cambiar la fecha avisa del antes y el después", async () => {
    await call("PATCH", `/orders/${orderId}`, { scheduledAt: "2026-12-10T15:00:00.000Z" });
    await settle();
    const [msg] = to(GROUP_A);
    expect(msg).toContain("Cambio de fecha");
    expect(msg).toContain("09:30");
    expect(msg).toContain("16:00");
  });

  it("al reasignar avisa al equipo antiguo y al nuevo", async () => {
    await call("PATCH", `/orders/${orderId}`, { assignedTeamId: teamB });
    await settle();
    expect(to(GROUP_A)[0]).toContain("Ahora lo hace EQUIPO RUBÉN");
    expect(to(GROUP_B)[0]).toContain("Nuevo trabajo para EQUIPO RUBÉN");
  });

  it("al cancelar avisa solo de la cancelación", async () => {
    await call("PATCH", `/orders/${orderId}`, { status: "cancelado" });
    await settle();
    expect(to(GROUP_B)).toEqual([expect.stringContaining("Trabajo cancelado")]);
    expect(to(GROUP_A)).toHaveLength(0);
  });

  it("al completar avisa al responsable, no al grupo", async () => {
    const o = await call("POST", "/orders", { title: "Armario PAX", assignedTeamId: teamA, checklistItems: ["Anclar a pared"] });
    await settle(); sent = [];
    id = { orgId: orgA, role: "tecnico", userId: tec };
    const d = await call("GET", `/orders/${o.body["id"]}`);
    await call("PATCH", `/items/${d.body["checklists"][0]["items"][0]["id"]}`, { done: true });
    expect((await call("PATCH", `/orders/${o.body["id"]}`, { status: "completado" })).status).toBe(200);
    await settle();
    expect(to(ADMIN_CHAT)[0]).toContain("Trabajo completado");
    expect(to(ADMIN_CHAT)[0]).toContain("cerrado por Javy");
    expect(to(GROUP_A)).toHaveLength(0);
  });

  it("borrar una ficha pendiente avisa al grupo como cancelada", async () => {
    const o = await call("POST", "/orders", { title: "Instalar campana", assignedTeamId: teamA });
    await settle(); sent = [];
    await call("DELETE", `/orders/${o.body["id"]}`);
    await settle();
    expect(to(GROUP_A)[0]).toContain("Trabajo cancelado");
    expect(to(GROUP_A)[0]).toContain("Instalar campana");
  });

  it("si Telegram falla, la ficha se guarda igual", async () => {
    telegramDown = true;
    const r = await call("POST", "/orders", { title: "Sin aviso", assignedTeamId: teamA });
    await settle();
    expect(r.status).toBe(201);
    expect(sent).toHaveLength(0);
  });

  it("un técnico no puede generar códigos ni desvincular; /desvincular en el grupo sí funciona", async () => {
    id = { orgId: orgA, role: "tecnico", userId: tec };
    expect((await call("POST", `/teams/${teamA}/telegram/link`)).status).toBe(403);
    expect((await call("DELETE", `/teams/${teamA}/telegram`)).status).toBe(403);
    expect((await call("POST", "/telegram/admin/link")).status).toBe(403);
    asAdminUnlink: {
      expect(await handleTrabajosTelegramMessage(orgA, { text: "/desvincular@OmniTestBot", chat: { id: GROUP_A, type: "supergroup" } })).toBe(true);
      id = { orgId: orgA, role: "owner", userId: admin };
      expect((await call("GET", "/teams")).body.find((x: any) => x.id === teamA).telegram.linked).toBe(false);
      break asAdminUnlink;
    }
    // Sin grupo vinculado no hay aviso, pero tampoco error.
    sent = [];
    await call("POST", "/orders", { title: "Sin grupo", assignedTeamId: teamA });
    await settle();
    expect(to(GROUP_A)).toHaveLength(0);
  });
});

describe.skipIf(!hasRealDb)("Omni Trabajos × bot propio de Telegram (Postgres real)", () => {
  let org = 0, admin = 0, teamId = 0;
  const users: number[] = [];
  const GROUP = "-100777";

  beforeAll(async () => {
    [org] = await createTempOrgs(1, "trabajos-bot") as [number];
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const [u] = await db.insert(usersTable).values({ clerkId: `bot-admin-${tag}`, email: `b-${tag}@t.test`, name: "Paco" }).returning({ id: usersTable.id });
    admin = u!.id; users.push(admin);
    await db.insert(orgMembersTable).values({ orgId: org, userId: admin, role: "owner" });
  });
  afterAll(async () => {
    await deleteTempOrgs([org]);
    if (users.length) await db.delete(usersTable).where(inArray(usersTable.id, users));
  });
  beforeEach(() => { sent = []; webhookCalls.length = 0; telegramDown = false; id = { orgId: org, role: "owner", userId: admin }; });

  const waitUntil = async (cond: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 50; i++) { if (await cond()) return; await new Promise((r) => setTimeout(r, 40)); }
    throw new Error("timeout");
  };

  it("sin bot propio usa el de AVA; un grupo vinculado por AVA se desvincula al poner bot propio", async () => {
    teamId = (await call("POST", "/teams", { name: "EQUIPO JAVY" })).body["id"];
    expect((await call("GET", "/telegram/status")).body).toMatchObject({ botSource: "ava", botUsername: "OmniTestBot" });
    const l = await call("POST", `/teams/${teamId}/telegram/link`);
    await handleTrabajosTelegramMessage(org, { text: `/vincular ${l.body["code"]}`, chat: { id: "-100old", type: "group", title: "Viejo" } });
    expect((await call("GET", "/teams")).body[0].telegram.linked).toBe(true);
  });

  it("rechaza tokens inválidos y el token del propio bot de AVA", async () => {
    expect((await call("PUT", "/telegram/bot", { token: "hola" })).body["error"]).toBe("invalid_token");
    expect((await call("PUT", "/telegram/bot", { token: "333333:" + "C".repeat(35) })).body["error"]).toBe("invalid_token");
    expect((await call("PUT", "/telegram/bot", { token: AVA_CLONE_TOKEN })).body["error"]).toBe("same_as_ava_bot");
    expect(webhookCalls).toHaveLength(0); // nunca toca el webhook de AVA
  });

  it("configura el bot propio: registra su webhook y pasa a ser el bot de Trabajos", async () => {
    const r = await call("PUT", "/telegram/bot", { token: AVISOS_TOKEN });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, username: "AvisosTestBot", unlinkedChats: 1 });
    expect(webhookCalls[0]).toMatchObject({ token: AVISOS_TOKEN, method: "setWebhook" });
    expect(webhookCalls[0]!.url).toMatch(/^https:\/\/www\.omnitech-core\.com\/api\/trabajos-bot\/webhook\/[a-f0-9]{48}$/);
    expect((await call("GET", "/telegram/status")).body).toMatchObject({ botSource: "trabajos", botUsername: "AvisosTestBot" });
    expect((await call("GET", "/teams")).body[0].telegram.linked).toBe(false);
    // El token nunca vuelve a la app.
    expect(JSON.stringify((await call("GET", "/telegram/status")).body)).not.toContain(AVISOS_TOKEN);
  });

  it("no deja usar en otro workspace un bot que ya es de este (le quitaría el webhook)", async () => {
    const [other] = await createTempOrgs(1, "trabajos-bot-otro") as [number];
    try {
      id = { orgId: other, role: "owner", userId: admin };
      webhookCalls.length = 0;
      const r = await call("PUT", "/telegram/bot", { token: AVISOS_TOKEN });
      expect(r.status).toBe(400);
      expect(r.body["error"]).toBe("bot_in_use_other_workspace");
      expect(webhookCalls).toEqual([]);
    } finally {
      id = { orgId: org, role: "owner", userId: admin };
      await deleteTempOrgs([other]);
    }
  });

  it("con bot propio, el bot de AVA ya no vincula (los grupos siguen fuera de AVA)", async () => {
    const l = await call("POST", `/teams/${teamId}/telegram/link`);
    expect(l.body["url"]).toBe(`https://t.me/AvisosTestBot?startgroup=${l.body["code"]}`);
    expect(await handleTrabajosTelegramMessage(org, { text: `/vincular ${l.body["code"]}`, chat: { id: GROUP, type: "group" } })).toBe(true);
    expect(await handleTrabajosTelegramMessage(org, { text: `/start ${l.body["code"]}`, chat: { id: 9, type: "private" } })).toBe(false);
    expect((await call("GET", "/teams")).body[0].telegram.linked).toBe(false);
  });

  it("el webhook del bot propio vincula el grupo y los avisos salen por ese bot", async () => {
    const l = await call("POST", `/teams/${teamId}/telegram/link`);
    const secret = (await db.select().from(workNotifySettingsTable).where(eq(workNotifySettingsTable.orgId, org)))[0]!.botWebhookSecret!;
    // Secreto incorrecto: no hace nada.
    await realFetch(`${base.replace("/api/trabajos", "/api/trabajos-bot")}/webhook/${"0".repeat(48)}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: { text: `/start@AvisosTestBot ${l.body["code"]}`, chat: { id: GROUP, type: "supergroup", title: "Montadores" } } }),
    });
    await new Promise((r) => setTimeout(r, 150));
    expect((await call("GET", "/teams")).body[0].telegram.linked).toBe(false);

    const res = await realFetch(`${base.replace("/api/trabajos", "/api/trabajos-bot")}/webhook/${secret}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: { text: `/start@AvisosTestBot ${l.body["code"]}`, chat: { id: GROUP, type: "supergroup", title: "Montadores" } } }),
    });
    expect(res.status).toBe(200);
    await waitUntil(async () => (await call("GET", "/teams")).body[0].telegram.linked === true);
    expect(sent.find((m) => m.chat_id === GROUP)).toMatchObject({ token: AVISOS_TOKEN });

    sent = [];
    await call("POST", "/orders", { title: "Lavadero", assignedTeamId: teamId });
    await settle();
    expect(sent).toEqual([expect.objectContaining({ chat_id: GROUP, token: AVISOS_TOKEN })]);
  });

  it("el responsable vincula su chat privado con el bot propio y a otros mensajes privados responde con ayuda", async () => {
    const l = await call("POST", "/telegram/admin/link");
    expect(l.body["url"]).toBe(`https://t.me/AvisosTestBot?start=${l.body["code"]}`);
    await processTrabajosBotUpdate(org, { message: { text: `/start ${l.body["code"]}`, chat: { id: 555, type: "private", first_name: "Paco" } } });
    expect((await call("GET", "/telegram/status")).body.admin).toMatchObject({ linked: true, chatTitle: "Chat con Paco" });
    sent = [];
    await processTrabajosBotUpdate(org, { message: { text: "¿qué trabajos hay hoy?", chat: { id: 555, type: "private" } } });
    expect(sent[0]!.text).toContain("bot de avisos de <b>Omni Trabajos</b>");
    sent = [];
    await processTrabajosBotUpdate(org, { message: { text: "buenos días", chat: { id: GROUP, type: "supergroup" } } });
    expect(sent).toHaveLength(0);
  });

  it("quitar el bot propio borra su webhook, vuelve al de AVA y desvincula los chats", async () => {
    const r = await call("DELETE", "/telegram/bot");
    expect(r.body).toMatchObject({ ok: true, unlinkedChats: 2 });
    expect(webhookCalls).toEqual([expect.objectContaining({ token: AVISOS_TOKEN, method: "deleteWebhook" })]);
    expect((await call("GET", "/telegram/status")).body).toMatchObject({ botSource: "ava", admin: { linked: false } });
  });
});
