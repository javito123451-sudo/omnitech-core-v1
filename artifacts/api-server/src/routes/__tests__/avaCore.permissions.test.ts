// AVA Core (/api/ava-core): el contexto CRM exige ai.write, igual que /api/chat.
// Antes cualquier miembro del workspace (técnico, solo lectura, cliente…) podía
// leer clientes, pipeline, presupuestos y conversaciones a través de AVA.
// Sin base de datos: la comprobación ocurre antes de resolver contexto o llamar a la IA.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { avaCoreRouter } from "../ava-core";

let role = "owner";
let superAdmin = false;
let server: Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { orgId: 1, userId: 1, clerkUserId: "clerk_1", orgRole: role, effectiveRole: role, isSuperAdmin: superAdmin });
    next();
  });
  app.use("/api/ava-core", avaCoreRouter);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ava-core`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });

const post = async (path: string, body: unknown) => {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};

describe("AVA Core — permisos del contexto CRM", () => {
  for (const r of ["tecnico", "read_only", "cliente", "vendedor", "guest"]) {
    it(`${r}: no puede preguntar a AVA por el CRM ni confirmar acciones`, async () => {
      role = r; superAdmin = false;
      expect(await post("/ask", { message: "lista mis clientes", context: "crm" })).toMatchObject({ status: 403, body: { error: "permission_denied" } });
      expect((await post("/ask", { message: "lista mis clientes" })).status).toBe(403);
      expect((await post("/confirm", { confirmToken: "x", confirm: true })).status).toBe(403);
    });
  }

  it("owner pasa el control de permisos (llega a la validación siguiente)", async () => {
    role = "owner"; superAdmin = false;
    expect((await post("/ask", { message: "" })).status).toBe(400);
    expect((await post("/confirm", {})).status).toBe(400);
  });

  it("superadmin pasa el control de permisos", async () => {
    role = "tecnico"; superAdmin = true;
    expect((await post("/confirm", {})).status).toBe(400);
  });
});
