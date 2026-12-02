// Copia diaria vía snapshot de Neon: decisión pura + llamadas a la API simuladas.
import { describe, it, expect, vi, afterEach } from "vitest";
import { planDailySnapshot, runDailyNeonSnapshot, isManaged } from "../neonSnapshots";

const now = new Date("2026-11-30T19:00:00Z"); // 20:00 Madrid

describe("planDailySnapshot", () => {
  it("si ya existe el de hoy, no hace nada", () => {
    const p = planDailySnapshot([{ id: "a", name: "auto-2026-11-30", created_at: "" }], now);
    expect(p.createName).toBeNull();
    expect(p.toDelete).toEqual([]);
  });
  it("sustituye los gestionados (auto-/manual-) y nunca toca otros", () => {
    const p = planDailySnapshot([
      { id: "a", name: "auto-2026-11-29", created_at: "" },
      { id: "m", name: "manual-2026-11-30", created_at: "" },
      { id: "x", name: "antes-de-migrar", created_at: "" },
    ], now);
    expect(p.createName).toBe("auto-2026-11-30");
    expect(p.toDelete.map((s) => s.id)).toEqual(["a", "m"]);
  });
  it("isManaged", () => {
    expect(isManaged("auto-2026-01-01")).toBe(true);
    expect(isManaged("mi-copia")).toBe(false);
  });
});

describe("runDailyNeonSnapshot", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env["NEON_API_KEY"];
    delete process.env["NEON_PROJECT_ID"];
    delete process.env["NEON_BRANCH_ID"];
  });

  it("sin configuración se omite sin error", async () => {
    expect((await runDailyNeonSnapshot(now)).status).toBe("skipped");
  });

  it("borra el anterior y crea el de hoy, con el nombre en la query", async () => {
    process.env["NEON_API_KEY"] = "k"; process.env["NEON_PROJECT_ID"] = "proj"; process.env["NEON_BRANCH_ID"] = "br";
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: { method: string; headers: Record<string, string> }) => {
      calls.push(`${init.method} ${url.replace("https://console.neon.tech/api/v2", "")}`);
      expect(init.headers["Authorization"]).toBe("Bearer k");
      const body = init.method === "GET"
        ? { snapshots: [{ id: "old", name: "manual-2026-11-30", created_at: "" }] }
        : init.method === "POST" ? { snapshot: { id: "new", name: "auto-2026-11-30", created_at: "" } } : {};
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    }));
    const r = await runDailyNeonSnapshot(now);
    expect(r).toMatchObject({ status: "created", replaced: ["manual-2026-11-30"] });
    expect(calls).toEqual([
      "GET /projects/proj/snapshots",
      "DELETE /projects/proj/snapshots/old",
      "POST /projects/proj/branches/br/snapshot?name=auto-2026-11-30",
    ]);
  });

  it("si Neon falla, lanza con el detalle (el job lo registra como failed)", async () => {
    process.env["NEON_API_KEY"] = "k"; process.env["NEON_PROJECT_ID"] = "proj"; process.env["NEON_BRANCH_ID"] = "br";
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401, text: async () => "unauthorized" })));
    await expect(runDailyNeonSnapshot(now)).rejects.toThrow(/HTTP 401/);
  });
});
