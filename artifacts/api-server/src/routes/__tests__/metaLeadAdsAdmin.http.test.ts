// Endpoints privados de Meta Lead Ads (/api/meta-lead-ads): permisos,
// /status sin secretos y /stats aislado por workspace. Postgres real; se salta
// sin DATABASE_URL real.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const { db, orgIntegrationsTable, metaAdLeadsTable } = await import("@workspace/db");
const { metaLeadAdsRouter } = await import("../metaLeadAds");
const { encryptCredentials } = await import("../../utils/integrationCreds");
const { createTempOrgs, deleteTempOrgs } = await import("../../test-utils/tempOrgs");

const hasRealDb = !process.env.DATABASE_URL?.includes("placeholder");

describe.skipIf(!hasRealDb)("/api/meta-lead-ads (admin)", () => {
  let server: Server;
  let base = "";
  let orgA: number, orgB: number;
  let identity: { orgId?: number; role?: string } = {};

  beforeAll(async () => {
    [orgA, orgB] = await createTempOrgs(2, "metaleads-admin");
    await db.insert(orgIntegrationsTable).values({
      orgId: orgA, integrationSlug: "meta_lead_ads", status: "connected", externalId: "123456789",
      displayName: "Clínica Test", credentialsEnc: encryptCredentials({ pageAccessToken: "secreto-que-no-debe-salir" }),
      config: JSON.stringify({ consentFieldKey: "acepto_whatsapp" }),
    });
    const now = Date.now();
    await db.insert(metaAdLeadsTable).values([
      { orgId: orgA, leadgenId: `A1-${now}`, pageId: "123456789", status: "contacted", whatsappStatus: "sent",
        receivedAt: new Date(now - 60_000), firstContactAt: new Date(now - 30_000) },
      { orgId: orgA, leadgenId: `A2-${now}`, pageId: "123456789", status: "pending_contact", whatsappStatus: "no_consent" },
      { orgId: orgB, leadgenId: `B1-${now}`, pageId: "999999999", status: "contacted", whatsappStatus: "sent" },
    ]);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { orgId?: number }).orgId = identity.orgId;
      (req as unknown as { orgRole?: string }).orgRole = identity.role;
      next();
    });
    app.use("/api/meta-lead-ads", metaLeadAdsRouter);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/meta-lead-ads`;
  });
  afterAll(async () => {
    server?.close();
    await deleteTempOrgs([orgA, orgB]);
  });

  it("sin contexto de organización → 403", async () => {
    identity = {};
    expect((await fetch(`${base}/status`)).status).toBe(403);
  });

  it("/status devuelve la conexión sin exponer el token", async () => {
    identity = { orgId: orgA, role: "owner" };
    const res = await fetch(`${base}/status`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("secreto-que-no-debe-salir");
    const body = JSON.parse(text);
    expect(body).toMatchObject({ connected: true, pageId: "123456789", pageName: "Clínica Test", consentFieldKey: "acepto_whatsapp" });
  });

  it("/stats solo cuenta los leads del propio workspace", async () => {
    identity = { orgId: orgA, role: "owner" };
    const body = await (await fetch(`${base}/stats?days=7`)).json() as { avgFirstContactSeconds: number | null; recent: unknown[] };
    expect(body).toMatchObject({ total: 2, contacted: 1, contactedPct: 50, pendingContact: 1, responded: 0, withAppointment: 0 });
    expect(body.avgFirstContactSeconds).toBe(30);
    expect(body.recent).toHaveLength(2);
  });

  it("/connect valida la entrada antes de llamar a Meta", async () => {
    identity = { orgId: orgA, role: "owner" };
    const res = await fetch(`${base}/connect`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pageId: "abc", pageAccessToken: "x" }),
    });
    expect(res.status).toBe(400);
  });
});
