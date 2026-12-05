// Procesador de Meta Lead Ads contra Postgres real (se salta sin DATABASE_URL
// real). La Graph API y WhatsApp se simulan con un fetch falso: nunca sale
// nada a Meta.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { and, eq } from "drizzle-orm";

const { db, orgIntegrationsTable, metaAdLeadsTable, clientsTable } = await import("@workspace/db");
const { processLeadgenEvent, META_LEAD_ADS_SLUG } = await import("../processor");
const { encryptCredentials } = await import("../../utils/integrationCreds");
const { createTempOrgs, deleteTempOrgs } = await import("../../test-utils/tempOrgs");

const hasRealDb = !process.env.DATABASE_URL?.includes("placeholder");

describe.skipIf(!hasRealDb)("processLeadgenEvent", () => {
  let orgA: number;
  const PAGE = `9${Date.now()}`.slice(0, 15);
  const graphCalls: string[] = [];

  beforeAll(async () => {
    [orgA] = await createTempOrgs(1, "metaleads");
    await db.insert(orgIntegrationsTable).values({
      orgId: orgA,
      integrationSlug: META_LEAD_ADS_SLUG,
      status: "connected",
      externalId: PAGE,
      credentialsEnc: encryptCredentials({ pageAccessToken: "page-token-test" }),
      config: JSON.stringify({ consentFieldKey: null }),
    });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await deleteTempOrgs([orgA]);
  });

  beforeEach(() => {
    graphCalls.length = 0;
    delete process.env.WHATSAPP_TEMPLATE_AD_LEAD_WELCOME; // sin plantilla → no se envía nada
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      const u = String(url);
      graphCalls.push(u);
      const leadgenId = new URL(u).pathname.split("/").pop();
      return new Response(JSON.stringify({
        id: leadgenId,
        created_time: "2026-12-05T10:00:00+0000",
        campaign_name: "Implantes Madrid",
        field_data: [
          { name: "full_name", values: ["Ana Test"] },
          { name: "phone_number", values: ["+34600111222"] },
          { name: "acepto_whatsapp", values: ["Sí"] },
          { name: "tratamiento", values: ["Implantes"] },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
  });

  it("crea el lead y la ficha CRM, y es idempotente ante reenvíos de Meta", async () => {
    const event = { leadgenId: `LG-${Date.now()}-1`, pageId: PAGE };
    const first = await processLeadgenEvent(event);
    expect(first.outcome).toBe("processed");

    const second = await processLeadgenEvent(event);
    expect(second.outcome).toBe("duplicate");
    expect(graphCalls).toHaveLength(1); // el duplicado no vuelve a llamar a Meta

    const leads = await db.select().from(metaAdLeadsTable).where(eq(metaAdLeadsTable.leadgenId, event.leadgenId));
    expect(leads).toHaveLength(1);
    expect(leads[0].phone).toBe("+34600111222");
    expect(leads[0].whatsappConsent).toBe(true);
    expect(leads[0].whatsappStatus).toBe("not_sent"); // sin plantilla configurada
    expect(leads[0].status).toBe("pending_contact");

    const [client] = await db.select().from(clientsTable).where(eq(clientsTable.id, leads[0].clientId!));
    expect(client.orgId).toBe(orgA);
    expect(client.fuenteLead).toBe("meta_lead_ads");
    expect(client.observaciones).toContain("tratamiento: Implantes");
  });

  it("reutiliza la ficha existente del mismo teléfono (dedupe)", async () => {
    const r = await processLeadgenEvent({ leadgenId: `LG-${Date.now()}-2`, pageId: PAGE });
    expect(r.outcome).toBe("processed");
    const clients = await db.select().from(clientsTable)
      .where(and(eq(clientsTable.orgId, orgA), eq(clientsTable.fuenteLead, "meta_lead_ads")));
    expect(clients).toHaveLength(1);
  });

  it("descarta eventos de páginas no conectadas", async () => {
    const r = await processLeadgenEvent({ leadgenId: `LG-${Date.now()}-3`, pageId: "000000000" });
    expect(r.outcome).toBe("no_connection");
    expect(graphCalls).toHaveLength(0);
  });
});
