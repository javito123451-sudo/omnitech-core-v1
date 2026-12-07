// Omni Trabajos — técnicos SIN cuenta por Telegram:
// alta con enlace (WhatsApp), vinculación con /start W-…, sesión de la Mini App con
// initData firmado por Telegram, mismas reglas que el rol "tecnico", /hoy y botones.
// Necesita Postgres desechable (DATABASE_URL); sin él se omite.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { eq, inArray } from "drizzle-orm";
import { db, usersTable, orgMembersTable, workTechniciansTable, workNotifySettingsTable, workOrderChecklistItemsTable } from "@workspace/db";
import { trabajosRouter } from "../trabajos";
import { trabajosTgRouter, verifyInitData } from "../trabajosTg";
import { handleTrabajosTelegramMessage, flushWorkNotifications } from "../../services/trabajosTelegram";
import { createTempOrgs, deleteTempOrgs } from "../../test-utils/tempOrgs";

const hasRealDb = !process.env.DATABASE_URL?.includes("placeholder");
const BOT_TOKEN = "test-token";

interface Sent { chat_id: string; text: string; reply_markup?: { inline_keyboard: Array<Array<{ text: string; url?: string; web_app?: { url: string } }>> } }
let sent: Sent[] = [];
const menuButtons: Array<{ chat_id: string; menu_button: { web_app: { url: string } } }> = [];
const realFetch = globalThis.fetch;

let adminIdentity = { orgId: 0, userId: 0 };
let adminServer: Server, tgServer: Server;
let adminBase = "", tgBase = "";

beforeAll(async () => {
  process.env["TELEGRAM_BOT_TOKEN"] = BOT_TOKEN;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.telegram.org/")) {
      const method = url.split("/").pop();
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (method === "getMe") return new Response(JSON.stringify({ ok: true, result: { id: 1, username: "OmniTestBot", is_bot: true } }));
      if (method === "sendMessage") { sent.push(body as Sent); return new Response(JSON.stringify({ ok: true, result: {} })); }
      if (method === "setChatMenuButton") { menuButtons.push(body); return new Response(JSON.stringify({ ok: true, result: true })); }
      return new Response(JSON.stringify({ ok: true, result: true }));
    }
    return realFetch(input, init);
  });

  const admin = express();
  admin.use(express.json());
  admin.use((req, _res, next) => {
    Object.assign(req, { orgId: adminIdentity.orgId, userId: adminIdentity.userId, orgRole: "owner", effectiveRole: "owner", isSuperAdmin: false, clerkUserId: "clerk_admin" });
    next();
  });
  admin.use("/api/trabajos", trabajosRouter);
  const tg = express();
  tg.use(express.json());
  tg.use("/api/trabajos-tg", trabajosTgRouter);
  await new Promise<void>((r) => { adminServer = admin.listen(0, "127.0.0.1", () => r()); });
  await new Promise<void>((r) => { tgServer = tg.listen(0, "127.0.0.1", () => r()); });
  adminBase = `http://127.0.0.1:${(adminServer.address() as AddressInfo).port}/api/trabajos`;
  tgBase = `http://127.0.0.1:${(tgServer.address() as AddressInfo).port}/api/trabajos-tg`;
});
afterAll(async () => {
  vi.unstubAllGlobals();
  delete process.env["TELEGRAM_BOT_TOKEN"];
  await new Promise((r) => adminServer.close(r));
  await new Promise((r) => tgServer.close(r));
});

const req = async (base: string, method: string, path: string, body?: unknown, token?: string) => {
  const res = await realFetch(`${base}${path}`, {
    method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = {};
  try { json = await res.json(); } catch { /* */ }
  return { status: res.status, body: json as Record<string, any> };
};
const admin = (m: string, p: string, b?: unknown) => req(adminBase, m, p, b);
const tech = (m: string, p: string, token: string, b?: unknown) => req(tgBase, m, p, b, token);
const settle = async () => { await new Promise((r) => setTimeout(r, 20)); await flushWorkNotifications(); };

/** initData como lo firma Telegram para la Mini App. */
function signedInitData(user: { id: number; first_name?: string; username?: string }, botToken = BOT_TOKEN, authDate = Math.floor(Date.now() / 1000)) {
  const fields: Record<string, string> = { auth_date: String(authDate), query_id: "AAE", user: JSON.stringify(user) };
  const dcs = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret).update(dcs).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

describe("verifyInitData (sin base de datos)", () => {
  it("acepta lo firmado por Telegram y rechaza firmas falsas o caducadas", () => {
    expect(verifyInitData(signedInitData({ id: 42 }), BOT_TOKEN)).toMatchObject({ id: "42" });
    expect(verifyInitData(signedInitData({ id: 42 }, "otro-bot"), BOT_TOKEN)).toBeNull();
    expect(verifyInitData(signedInitData({ id: 42 }).replace("42", "43"), BOT_TOKEN)).toBeNull();
    expect(verifyInitData(signedInitData({ id: 42 }, BOT_TOKEN, Math.floor(Date.now() / 1000) - 2 * 86400), BOT_TOKEN)).toBeNull();
    expect(verifyInitData("", BOT_TOKEN)).toBeNull();
  });
});

describe.skipIf(!hasRealDb)("Técnicos sin cuenta por Telegram (Postgres real)", () => {
  let org = 0, otherOrg = 0, adminUser = 0, teamA = 0, teamB = 0, techId = 0, orderA = 0, orderB = 0;
  let session = "";
  const users: number[] = [];
  const TG_USER = 777001, GROUP = "-100555", ADMIN_CHAT = "999";

  beforeAll(async () => {
    [org, otherOrg] = await createTempOrgs(2, "trabajos-tec") as [number, number];
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const [u] = await db.insert(usersTable).values({ clerkId: `tec-admin-${tag}`, email: `ta-${tag}@t.test`, name: "Paco" }).returning({ id: usersTable.id });
    adminUser = u!.id; users.push(adminUser);
    await db.insert(orgMembersTable).values({ orgId: org, userId: adminUser, role: "owner" });
    adminIdentity = { orgId: org, userId: adminUser };
    teamA = (await admin("POST", "/teams", { name: "EQUIPO JAVY" })).body["id"];
    teamB = (await admin("POST", "/teams", { name: "EQUIPO RUBÉN" })).body["id"];
    await db.insert(workNotifySettingsTable).values({ orgId: org, adminChatId: ADMIN_CHAT });
  });
  afterAll(async () => {
    await deleteTempOrgs([org, otherOrg]);
    if (users.length) await db.delete(usersTable).where(inArray(usersTable.id, users));
  });
  beforeEach(() => { sent = []; menuButtons.length = 0; adminIdentity = { orgId: org, userId: adminUser }; });

  let code = "";
  it("el admin da de alta al técnico con nombre y teléfono y obtiene el enlace de WhatsApp", async () => {
    const r = await admin("POST", "/technicians", { name: "Javy Montes", phone: "612 345 678", teamIds: [teamA] });
    expect(r.status).toBe(201);
    techId = r.body["id"];
    code = r.body["link"]["code"];
    expect(code).toMatch(/^W-[A-Z2-9]{6}$/);
    expect(r.body["link"]["url"]).toBe(`https://t.me/OmniTestBot?start=${code}`);
    expect(r.body["link"]["whatsappUrl"]).toMatch(/^https:\/\/wa\.me\/34612345678\?text=/);
    expect(decodeURIComponent(r.body["link"]["whatsappUrl"])).toContain(`start=${code}`);
    expect((await admin("POST", "/technicians", { name: "X", teamIds: [999999] })).status).toBe(404);

    const list = await admin("GET", "/technicians");
    expect(list.body[0]).toMatchObject({ name: "Javy Montes", telegram: { linked: false, pendingCode: code }, teams: [{ id: teamA }] });
    expect((await admin("GET", "/teams")).body.find((t: any) => t.id === teamA).technicians).toEqual([{ id: techId, name: "Javy Montes", linked: false }]);
  });

  it("el código de técnico no vale en un grupo ni desde otro workspace", async () => {
    await handleTrabajosTelegramMessage(org, { text: `/start ${code}`, chat: { id: GROUP, type: "group" }, from: { id: TG_USER } });
    expect(sent[0]!.text).toContain("personal");
    await handleTrabajosTelegramMessage(otherOrg, { text: `/start ${code}`, chat: { id: TG_USER, type: "private" }, from: { id: TG_USER } });
    const [t] = await db.select().from(workTechniciansTable).where(eq(workTechniciansTable.id, techId));
    expect(t!.telegramUserId).toBeNull();
  });

  it("el técnico abre el enlace (/start W-…) y queda vinculado con botón de Mini App", async () => {
    expect(await handleTrabajosTelegramMessage(org, { text: `/start ${code}`, chat: { id: TG_USER, type: "private" }, from: { id: TG_USER, username: "javy" } })).toBe(true);
    const [t] = await db.select().from(workTechniciansTable).where(eq(workTechniciansTable.id, techId));
    expect(t).toMatchObject({ telegramUserId: String(TG_USER), telegramUsername: "javy", linkCode: null });
    expect(sent[0]!.text).toContain("Javy Montes");
    expect(sent[0]!.reply_markup!.inline_keyboard[0]![0]!.web_app!.url).toBe(`https://www.omnitech-core.com/tg/trabajos?org=${org}`);
    expect(menuButtons[0]).toMatchObject({ chat_id: String(TG_USER), menu_button: { web_app: { url: `https://www.omnitech-core.com/tg/trabajos?org=${org}` } } });
  });

  it("la Mini App abre sesión solo con initData válido de un técnico activo", async () => {
    expect((await req(tgBase, "POST", "/session", { org, initData: signedInitData({ id: TG_USER }, "otro-bot") })).status).toBe(401);
    expect((await req(tgBase, "POST", "/session", { org, initData: signedInitData({ id: 123 }) })).status).toBe(403);
    expect((await req(tgBase, "POST", "/session", { org: otherOrg, initData: signedInitData({ id: TG_USER }) })).status).toBe(403);
    const r = await req(tgBase, "POST", "/session", { org, initData: signedInitData({ id: TG_USER, first_name: "Javy" }) });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ technician: { id: techId, name: "Javy Montes" } });
    session = r.body["token"];
    expect((await tech("GET", "/orders", "token-falso")).status).toBe(401);
    expect((await tech("GET", "/orders", session.replace(/.$/, (c) => (c === "A" ? "B" : "A")))).status).toBe(401);
  });

  it("con la sesión ve solo las fichas de su equipo y no puede gestionar", async () => {
    orderA = (await admin("POST", "/orders", { title: "Lavadero Ikea", scheduledAt: new Date(Date.now() + 3600_000).toISOString(), assignedTeamId: teamA, template: "lavadero" })).body["id"];
    orderB = (await admin("POST", "/orders", { title: "Armario PAX", assignedTeamId: teamB })).body["id"];
    await settle();

    const meta = await tech("GET", "/meta", session);
    expect(meta.body).toMatchObject({ canManage: false, canExecute: true, technicianId: techId, userId: null, teams: [{ id: teamA }] });
    expect((await tech("GET", "/orders", session)).body.map((o: any) => o.id)).toEqual([orderA]);
    expect((await tech("GET", `/orders/${orderB}`, session)).status).toBe(404);
    expect((await tech("POST", "/orders", session, { title: "x" })).status).toBe(403);
    expect((await tech("GET", "/teams", session)).status).toBe(403);
    expect((await tech("GET", "/technicians", session)).status).toBe(403);
    expect((await tech("PATCH", `/orders/${orderA}`, session, { title: "hack" })).status).toBe(403);
  });

  it("marca tareas, sube fotos, comenta y cierra: todo queda a su nombre y te avisa", async () => {
    const d = await tech("GET", `/orders/${orderA}`, session);
    const items = d.body["checklists"][0]["items"] as Array<{ id: number }>;
    for (const it of items) expect((await tech("PATCH", `/items/${it.id}`, session, { done: true })).body["done"]).toBe(true);
    const [row] = await db.select().from(workOrderChecklistItemsTable).where(eq(workOrderChecklistItemsTable.id, items[0]!.id));
    expect(row).toMatchObject({ doneBy: null, doneByTechnicianId: techId });

    const fd = new FormData();
    fd.append("file", new Blob([Buffer.from([0xff, 0xd8, 0xff])], { type: "image/jpeg" }), "antes.jpg");
    const up = await realFetch(`${tgBase}/orders/${orderA}/attachments/file`, { method: "POST", body: fd, headers: { authorization: `Bearer ${session}` } });
    expect(up.status).toBe(201);
    expect((await tech("POST", `/orders/${orderA}/comments`, session, { text: "Hecho, sin incidencias" })).status).toBe(201);

    sent = [];
    expect((await tech("PATCH", `/orders/${orderA}`, session, { status: "completado" })).status).toBe(200);
    await settle();
    expect(sent.find((m) => m.chat_id === ADMIN_CHAT)!.text).toContain("cerrado por Javy Montes");

    const after = await tech("GET", `/orders/${orderA}`, session);
    expect(after.body["attachments"][0]).toMatchObject({ title: "antes.jpg", mine: true });
    const comment = after.body["activity"].find((a: any) => a.action === "comment");
    expect(comment.actorName).toBe("Javy Montes");
    // Enlace de descarga firmado (para abrir PDFs fuera de la Mini App): 5 minutos, solo ese adjunto.
    const attId = after.body["attachments"][0].id as number;
    const dl = await tech("POST", `/download-link/${attId}`, session);
    expect(dl.body["url"]).toMatch(/^https:\/\/www\.omnitech-core\.com\/api\/trabajos-tg\/download\//);
    const path = (dl.body["url"] as string).replace("https://www.omnitech-core.com/api/trabajos-tg", "");
    const file = await realFetch(`${tgBase}${path}`);
    expect([file.status, file.headers.get("content-type")]).toEqual([200, "image/jpeg"]);
    expect((await realFetch(`${tgBase}${path.replace(/s=[^&]+/, "s=AAAA")}`)).status).toBe(403);
    expect((await tech("POST", `/download-link/${attId + 99999}`, session)).status).toBe(404);
    // El admin ve el adjunto como no suyo pero puede gestionarlo.
    expect((await admin("GET", `/orders/${orderA}`)).body["attachments"][0].mine).toBe(false);
  });

  it("/hoy lista sus trabajos y /start F-… abre la ficha si es de su equipo", async () => {
    const o = (await admin("POST", "/orders", { title: "Campana cocina", scheduledAt: new Date(Date.now() + 7200_000).toISOString(), assignedTeamId: teamA })).body["id"];
    await settle(); sent = [];
    await handleTrabajosTelegramMessage(org, { text: "/hoy", chat: { id: TG_USER, type: "private" }, from: { id: TG_USER } });
    expect(sent[0]!.text).toContain("Campana cocina");
    expect(sent[0]!.reply_markup!.inline_keyboard[0]![0]!.text).toBe("📋 Mis trabajos");

    sent = [];
    await handleTrabajosTelegramMessage(org, { text: `/start F-${o}`, chat: { id: TG_USER, type: "private" }, from: { id: TG_USER } });
    expect(sent[0]!.reply_markup!.inline_keyboard[0]![0]!.web_app!.url).toBe(`https://www.omnitech-core.com/tg/trabajos/${o}?org=${org}`);
    sent = [];
    await handleTrabajosTelegramMessage(org, { text: `/start F-${orderB}`, chat: { id: TG_USER, type: "private" }, from: { id: TG_USER } });
    expect(sent[0]!.text).toContain("no está asignado");
    // Alguien que no es técnico: /hoy no le responde Trabajos (sigue su flujo normal).
    expect(await handleTrabajosTelegramMessage(org, { text: "/hoy", chat: { id: 1234, type: "private" }, from: { id: 1234 } })).toBe(false);
  });

  it("los avisos del grupo llevan el botón «Abrir la ficha»", async () => {
    const l = await admin("POST", `/teams/${teamA}/telegram/link`);
    await handleTrabajosTelegramMessage(org, { text: `/vincular ${l.body["code"]}`, chat: { id: GROUP, type: "group", title: "Montadores" } });
    sent = [];
    const o = (await admin("POST", "/orders", { title: "Baño", assignedTeamId: teamA })).body["id"];
    await settle();
    const msg = sent.find((m) => m.chat_id === GROUP)!;
    expect(msg.reply_markup!.inline_keyboard[0]![0]).toEqual({ text: "📲 Abrir la ficha", url: `https://t.me/OmniTestBot?start=F-${o}` });
  });

  it("desvincular o desactivar al técnico corta su sesión al momento", async () => {
    expect((await tech("GET", "/orders", session)).status).toBe(200);
    await admin("DELETE", `/technicians/${techId}/telegram`);
    expect((await tech("GET", "/orders", session)).status).toBe(401);

    const link = await admin("POST", `/technicians/${techId}/link`);
    await handleTrabajosTelegramMessage(org, { text: `/start ${link.body["code"]}`, chat: { id: TG_USER, type: "private" }, from: { id: TG_USER } });
    session = (await req(tgBase, "POST", "/session", { org, initData: signedInitData({ id: TG_USER }) })).body["token"];
    expect((await tech("GET", "/orders", session)).status).toBe(200);

    await admin("PATCH", `/technicians/${techId}`, { active: false });
    expect((await tech("GET", "/orders", session)).status).toBe(401);
    expect((await req(tgBase, "POST", "/session", { org, initData: signedInitData({ id: TG_USER }) })).status).toBe(403);
  });

  it("al quitarlo de un equipo deja de ver sus fichas; al borrarlo desaparece", async () => {
    await admin("PATCH", `/technicians/${techId}`, { active: true, teamIds: [teamB] });
    session = (await req(tgBase, "POST", "/session", { org, initData: signedInitData({ id: TG_USER }) })).body["token"];
    expect((await tech("GET", "/orders", session)).body.map((o: any) => o.id)).toEqual([orderB]);
    expect((await admin("DELETE", `/technicians/${techId}`)).status).toBe(200);
    expect((await tech("GET", "/orders", session)).status).toBe(401);
    // La actividad pasada se conserva (el autor queda vacío).
    expect((await admin("GET", `/orders/${orderA}`)).status).toBe(200);
  });
});
