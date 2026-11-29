// Omni Trabajos — contrato HTTP del router real (trabajosRouter) con identidad simulada.
//  · Permisos y validación: no tocan la base de datos, se ejecutan siempre.
//  · Visibilidad por equipo, checklist, adjuntos y actividad: necesitan Postgres
//    desechable (DATABASE_URL); se omiten limpiamente sin ella.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { inArray } from "drizzle-orm";
import { db, usersTable, orgMembersTable } from "@workspace/db";
import { trabajosRouter } from "../trabajos";
import { createTempOrgs, deleteTempOrgs } from "../../test-utils/tempOrgs";

const hasRealDb = !process.env.DATABASE_URL?.includes("placeholder");

interface Identity { orgId: number; role: string; userId: number }
let id: Identity = { orgId: 1, role: "admin", userId: 42 };
let server: Server;
let base = "";

beforeAll(async () => {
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
afterAll(async () => { await new Promise((r) => server.close(r)); });

const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json: any = {};
  try { json = await res.json(); } catch { /* sin cuerpo */ }
  return { status: res.status, body: json as Record<string, any> };
};

describe("permisos (sin base de datos)", () => {
  beforeEach(() => { id = { orgId: 1, role: "admin", userId: 42 }; });

  it("un técnico no puede crear, borrar fichas ni gestionar equipos", async () => {
    id = { orgId: 1, role: "tecnico", userId: 42 };
    expect((await call("POST", "/orders", { title: "x" })).status).toBe(403);
    expect((await call("DELETE", "/orders/1")).status).toBe(403);
    expect((await call("GET", "/teams")).status).toBe(403);
    expect((await call("POST", "/teams", { name: "x" })).status).toBe(403);
    expect((await call("GET", "/clients")).status).toBe(403);
  });

  it("read_only no puede ejecutar (marcar, comentar, adjuntar)", async () => {
    id = { orgId: 1, role: "read_only", userId: 42 };
    expect((await call("PATCH", "/items/1", { done: true })).status).toBe(403);
    expect((await call("POST", "/orders/1/comments", { text: "hola" })).status).toBe(403);
    expect((await call("POST", "/orders/1/attachments/link", { url: "https://a.b" })).status).toBe(403);
  });

  it("vendedor no tiene acceso al módulo", async () => {
    id = { orgId: 1, role: "vendedor", userId: 42 };
    expect((await call("GET", "/orders")).status).toBe(403);
  });

  it("alta sin título → 400", async () => {
    const r = await call("POST", "/orders", { title: "  " });
    expect([r.status, r.body["error"]]).toEqual([400, "title_required"]);
  });
});

describe.skipIf(!hasRealDb)("fichas de trabajo (Postgres real)", () => {
  let orgA = 0, orgB = 0;
  const users: number[] = [];
  let admin = 0, tecA = 0, tecB = 0;

  beforeAll(async () => {
    [orgA, orgB] = await createTempOrgs(2, "trabajos") as [number, number];
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const rows = await db.insert(usersTable).values([
      { clerkId: `t-admin-${tag}`, email: `admin-${tag}@t.test`, name: "Admin" },
      { clerkId: `t-teca-${tag}`, email: `teca-${tag}@t.test`, name: "Javy" },
      { clerkId: `t-tecb-${tag}`, email: `tecb-${tag}@t.test`, name: "Otro" },
    ]).returning({ id: usersTable.id });
    [admin, tecA, tecB] = rows.map((r) => r.id) as [number, number, number];
    users.push(admin, tecA, tecB);
    await db.insert(orgMembersTable).values([
      { orgId: orgA, userId: admin, role: "owner" },
      { orgId: orgA, userId: tecA, role: "tecnico" },
      { orgId: orgA, userId: tecB, role: "tecnico" },
    ]);
  });
  afterAll(async () => {
    await deleteTempOrgs([orgA, orgB]);
    if (users.length) await db.delete(usersTable).where(inArray(usersTable.id, users));
  });

  const asAdmin = () => { id = { orgId: orgA, role: "owner", userId: admin }; };
  const asTecA = () => { id = { orgId: orgA, role: "tecnico", userId: tecA }; };
  const asTecB = () => { id = { orgId: orgA, role: "tecnico", userId: tecB }; };

  let teamId = 0, orderId = 0, itemIds: number[] = [];

  it("el admin crea un equipo y una ficha de invitado con plantilla", async () => {
    asAdmin();
    const t = await call("POST", "/teams", { name: "EQUIPO JAVY", memberIds: [tecA] });
    expect(t.status).toBe(201);
    teamId = t.body["id"];

    const o = await call("POST", "/orders", {
      title: "Lavadero Ikea Detalles", scheduledAt: new Date().toISOString(),
      address: "C. de Eslovenia, 11, 28760 Madrid", guestName: "Patricia", guestPhone: "600000000",
      assignedTeamId: teamId, template: "lavadero",
    });
    expect(o.status).toBe(201);
    expect(o.body["status"]).toBe("programado");
    orderId = o.body["id"];

    const d = await call("GET", `/orders/${orderId}`);
    expect(d.body["guestName"]).toBe("Patricia");
    expect(d.body["checklists"]).toHaveLength(1);
    expect(d.body["checklists"][0]["items"]).toHaveLength(4);
    itemIds = d.body["checklists"][0]["items"].map((i: any) => i.id);
    expect(d.body["activity"].map((a: any) => a.action)).toEqual(expect.arrayContaining(["created", "checklist_added"]));
  });

  it("otro workspace no ve la ficha ni puede asignarle su equipo", async () => {
    id = { orgId: orgB, role: "owner", userId: admin };
    expect((await call("GET", `/orders/${orderId}`)).status).toBe(404);
    expect((await call("GET", "/orders")).body).toEqual([]);
    expect((await call("POST", "/orders", { title: "x", assignedTeamId: teamId })).body["error"]).toBe("team_not_found");
  });

  it("el técnico del equipo la ve; el de fuera no", async () => {
    asTecA();
    const list = await call("GET", "/orders");
    expect(list.body.map((r: any) => r.id)).toContain(orderId);
    expect(list.body[0]["itemsTotal"]).toBe(4);
    const meta = await call("GET", "/meta");
    expect([meta.body["canManage"], meta.body["canExecute"]]).toEqual([false, true]);

    asTecB();
    expect((await call("GET", "/orders")).body).toEqual([]);
    expect((await call("GET", `/orders/${orderId}`)).status).toBe(404);
    expect((await call("PATCH", `/items/${itemIds[0]}`, { done: true })).status).toBe(404);
  });

  it("el técnico solo puede cambiar el estado operativo, no editar la ficha", async () => {
    asTecA();
    expect((await call("PATCH", `/orders/${orderId}`, { title: "hack" })).status).toBe(403);
    expect((await call("PATCH", `/orders/${orderId}`, { status: "cancelado" })).status).toBe(403);
    expect((await call("PATCH", `/orders/${orderId}`, { status: "en_curso" })).body["status"]).toBe("en_curso");
  });

  it("no se puede completar con tareas pendientes; marcando todo, sí", async () => {
    asTecA();
    const blocked = await call("PATCH", `/orders/${orderId}`, { status: "completado" });
    expect([blocked.status, blocked.body["error"], blocked.body["open"]]).toEqual([409, "checklist_incomplete", 4]);
    // Un técnico no puede forzar el cierre (solo gestores): 403.
    expect((await call("PATCH", `/orders/${orderId}`, { status: "completado", force: true })).status).toBe(403);

    for (const i of itemIds) expect((await call("PATCH", `/items/${i}`, { done: true })).body["done"]).toBe(true);
    const ok = await call("PATCH", `/orders/${orderId}`, { status: "completado" });
    expect(ok.status).toBe(200);
    expect(ok.body["completedAt"]).toBeTruthy();
  });

  it("adjuntos: enlace, archivo (subida y descarga) y borrado solo de lo propio", async () => {
    asTecA();
    expect((await call("POST", `/orders/${orderId}/attachments/link`, { url: "javascript:alert(1)" })).body["error"]).toBe("invalid_url");
    const link = await call("POST", `/orders/${orderId}/attachments/link`, { url: "https://planner.ikea.com", title: "PLANNER 3D IKEA" });
    expect(link.status).toBe(201);

    const fd = new FormData();
    fd.append("file", new Blob([Buffer.from("%PDF-1.4 test")], { type: "application/pdf" }), "medidas.pdf");
    fd.append("title", "VERIFICACIÓN MEDIDAS");
    const up = await fetch(`${base}/orders/${orderId}/attachments/file`, { method: "POST", body: fd });
    expect(up.status).toBe(201);
    const file = await up.json() as { id: number; sizeBytes: number };
    expect(file.sizeBytes).toBe(13);

    const bad = new FormData();
    bad.append("file", new Blob(["x"], { type: "application/x-msdownload" }), "virus.exe");
    const badRes = await fetch(`${base}/orders/${orderId}/attachments/file`, { method: "POST", body: bad });
    expect([badRes.status, (await badRes.json() as any).error]).toEqual([400, "invalid_file_type"]);

    const dl = await fetch(`${base}/attachments/${file.id}/file`);
    expect(dl.headers.get("content-type")).toBe("application/pdf");
    expect(await dl.text()).toBe("%PDF-1.4 test");

    const detail = await call("GET", `/orders/${orderId}`);
    expect(detail.body["attachments"]).toHaveLength(2);
    expect(detail.body["attachments"][0]).not.toHaveProperty("fileData");

    // Lo que sube el admin no lo puede borrar el técnico.
    asAdmin();
    const adminLink = await call("POST", `/orders/${orderId}/attachments/link`, { url: "https://example.com" });
    asTecA();
    expect((await call("DELETE", `/attachments/${adminLink.body["id"]}`)).status).toBe(403);
    expect((await call("DELETE", `/attachments/${link.body["id"]}`)).status).toBe(200);
  });

  it("comentarios y registro de actividad con autor", async () => {
    asTecA();
    expect((await call("POST", `/orders/${orderId}/comments`, { text: "Falta un tornillo" })).status).toBe(201);
    asAdmin();
    const d = await call("GET", `/orders/${orderId}`);
    const comment = d.body["activity"].find((a: any) => a.action === "comment");
    expect([comment.actorName, comment.payload.text]).toEqual(["Javy", "Falta un tornillo"]);
    const actions = d.body["activity"].map((a: any) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["status_changed", "item_checked", "attachment_added", "attachment_removed"]));
  });

  it("el admin puede reasignar y borrar; al quitar al técnico del equipo deja de verla", async () => {
    asAdmin();
    expect((await call("PATCH", `/teams/${teamId}`, { memberIds: [tecB] })).status).toBe(200);
    asTecA();
    expect((await call("GET", `/orders/${orderId}`)).status).toBe(404);
    asTecB();
    expect((await call("GET", `/orders/${orderId}`)).status).toBe(200);
    asAdmin();
    expect((await call("DELETE", `/orders/${orderId}`)).status).toBe(200);
    expect((await call("GET", `/orders/${orderId}`)).status).toBe(404);
  });
});
