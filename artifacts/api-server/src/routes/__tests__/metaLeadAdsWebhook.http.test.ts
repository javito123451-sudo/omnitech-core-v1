// Webhook público de Meta Lead Ads: verificación GET y validación de firma en
// POST. No necesita base de datos: los payloads de estos tests no contienen
// eventos leadgen procesables, así que nunca se llega al procesador.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const { metaLeadAdsWebhookRouter } = await import("../metaLeadAds");

describe("Meta Lead Ads webhook (/api/meta-leads/webhook)", () => {
  let server: Server;
  let base = "";

  beforeAll(async () => {
    const app = express();
    // Igual que app.ts: se guarda el cuerpo crudo para validar la firma HMAC.
    app.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = buf; } }));
    app.use("/api/meta-leads", metaLeadAdsWebhookRouter);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/meta-leads/webhook`;
  });
  afterAll(() => server?.close());

  beforeEach(() => {
    process.env.META_LEADS_VERIFY_TOKEN = "verify-test";
    process.env.META_APP_SECRET = "secret-test";
  });

  it("GET responde el challenge con el token correcto", async () => {
    const res = await fetch(`${base}?hub.mode=subscribe&hub.verify_token=verify-test&hub.challenge=12345`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("12345");
  });

  it("GET rechaza token incorrecto o sin configurar", async () => {
    expect((await fetch(`${base}?hub.mode=subscribe&hub.verify_token=malo&hub.challenge=1`)).status).toBe(403);
    delete process.env.META_LEADS_VERIFY_TOKEN;
    expect((await fetch(`${base}?hub.mode=subscribe&hub.verify_token=&hub.challenge=1`)).status).toBe(403);
  });

  const post = (body: string, signature?: string) => fetch(base, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(signature ? { "X-Hub-Signature-256": signature } : {}) },
    body,
  });
  const sign = (body: string, secret = "secret-test") => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

  it("POST sin firma o con firma inválida → 401", async () => {
    const body = JSON.stringify({ object: "page", entry: [] });
    expect((await post(body)).status).toBe(401);
    expect((await post(body, sign(body, "otro"))).status).toBe(401);
  });

  it("POST sin META_APP_SECRET configurado → 403 (nunca procesa sin firma)", async () => {
    delete process.env.META_APP_SECRET;
    const body = JSON.stringify({ object: "page", entry: [] });
    expect((await post(body, sign(body))).status).toBe(403);
  });

  it("POST con firma válida → 200 inmediato", async () => {
    const body = JSON.stringify({ object: "page", entry: [] });
    expect((await post(body, sign(body))).status).toBe(200);
  });
});
