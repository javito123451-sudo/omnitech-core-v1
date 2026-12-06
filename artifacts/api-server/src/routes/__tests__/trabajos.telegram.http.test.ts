// Omni Trabajos × Telegram: vinculación de grupos/admin por código y avisos en
// asignación, reasignación, cambio de fecha, cancelación, borrado y cierre.
// Telegram se simula interceptando fetch a api.telegram.org. Necesita Postgres
// desechable (DATABASE_URL); sin él se omite.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { eq, inArray } from "drizzle-orm";
import { db, usersTable, orgMembersTable, workTeamsTable } from "@workspace/db";
import { trabajosRouter } from "../trabajos";
import { handleTrabajosTelegramMessage, flushWorkNotifications } from "../../services/trabajosTelegram";
import { createTempOrgs, deleteTempOrgs } from "../../test-utils/tempOrgs";

const hasRealDb = !process.env.DATABASE_URL?.includes("placeholder");

interface Identity { orgId: number; role: string; userId: number }
let id: Identity = { orgId: 0, role: "owner", userId: 0 };
let server: Server;
let base = "";

// ── Telegram simulado ────────────────────────────────────────────────────────
interface Sent { chat_id: string; text: string }
let sent: Sent[] = [];
let telegramDown = false;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  process.env["TELEGRAM_BOT_TOKEN"] = "test-token";
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.telegram.org/")) {
      if (url.endsWith("/getMe")) return new Response(JSON.stringify({ ok: true, result: { username: "OmniTestBot" } }));
      if (url.endsWith("/sendMessage")) {
        if (telegramDown) return new Response(JSON.stringify({ ok: false, description: "Forbidden: bot was kicked" }));
        const b = JSON.parse(String(init?.body)) as Sent;
        sent.push({ chat_id: String(b.chat_id), text: b.text });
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
