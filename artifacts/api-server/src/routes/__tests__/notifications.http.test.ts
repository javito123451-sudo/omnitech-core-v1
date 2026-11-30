// /api/notifications — la campana del panel. Router real sobre Postgres real
// con identidad simulada: cada usuario solo ve y marca SUS notificaciones de
// SU workspace. Requiere DATABASE_URL real — se salta si no.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { sql } from "drizzle-orm";

const { db } = await import("@workspace/db");
const { notificationsRouter } = await import("../notifications");
const { createTempOrgs, deleteTempOrgs } = await import("../../test-utils/tempOrgs");

const hasRealDb = !process.env.DATABASE_URL?.includes("placeholder");

describe.skipIf(!hasRealDb)("GET/POST /api/notifications", () => {
  let server: Server;
  let base = "";
  let orgA: number, orgB: number;
  let identity: { orgId?: number; userId?: number } = {};
  const USER = 900001, OTHER = 900002;

  const insert = (orgId: number, userId: number, title: string, read = false) => db.execute(sql`
    INSERT INTO notifications (org_id, target_user_id, title, body, level, is_read)
    VALUES (${orgId}, ${userId}, ${title}, ${"cuerpo " + title}, 'info', ${read})`);

  beforeAll(async () => {
    await db.execute(sql`CREATE TABLE IF NOT EXISTS notifications (
      id SERIAL PRIMARY KEY, org_id INTEGER NOT NULL, target_user_id INTEGER NOT NULL,
      title TEXT NOT NULL, body TEXT NOT NULL, link TEXT, level TEXT NOT NULL DEFAULT 'info',
      is_read BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMP NOT NULL DEFAULT NOW())`);
    [orgA, orgB] = await createTempOrgs(2, "notif");
    await insert(orgA, USER, "Nuevo candidato 1");
    await insert(orgA, USER, "Nuevo candidato 2");
    await insert(orgA, USER, "Vieja", true);
    await insert(orgA, OTHER, "De otro usuario");
    await insert(orgB, USER, "De otro workspace");

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { Object.assign(req, identity); next(); });
    app.use("/api/notifications", notificationsRouter);
    await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/notifications`;
  });

  afterAll(async () => {
    await db.execute(sql`DELETE FROM notifications WHERE org_id IN (${orgA}, ${orgB})`);
    await deleteTempOrgs([orgA, orgB]);
    await new Promise((r) => server.close(r));
  });

  it("sin sesión → 401", async () => {
    identity = {};
    expect((await fetch(base)).status).toBe(401);
  });

  it("lista solo las del usuario en su workspace, con el contador de no leídas", async () => {
    identity = { orgId: orgA, userId: USER };
    const body = await (await fetch(base)).json() as { unread: number; items: Array<{ title: string; isRead: boolean }> };
    expect(body.unread).toBe(2);
    expect(body.items.map((i) => i.title).sort()).toEqual(["Nuevo candidato 1", "Nuevo candidato 2", "Vieja"]);
  });

  it("no deja marcar como leída una notificación ajena", async () => {
    identity = { orgId: orgA, userId: OTHER };
    const own = await (await fetch(base)).json() as { items: Array<{ id: number }> };
    identity = { orgId: orgA, userId: USER };
    const res = await fetch(`${base}/${own.items[0]!.id}/read`, { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("marca una y luego todas como leídas", async () => {
    identity = { orgId: orgA, userId: USER };
    const list = await (await fetch(base)).json() as { items: Array<{ id: number; isRead: boolean }> };
    const target = list.items.find((i) => !i.isRead)!;
    expect((await fetch(`${base}/${target.id}/read`, { method: "POST" })).status).toBe(200);
    expect(((await (await fetch(base)).json()) as { unread: number }).unread).toBe(1);
    expect((await fetch(`${base}/read-all`, { method: "POST" })).status).toBe(200);
    expect(((await (await fetch(base)).json()) as { unread: number }).unread).toBe(0);
    // La del otro usuario sigue sin leer.
    identity = { orgId: orgA, userId: OTHER };
    expect(((await (await fetch(base)).json()) as { unread: number }).unread).toBe(1);
  });
});
