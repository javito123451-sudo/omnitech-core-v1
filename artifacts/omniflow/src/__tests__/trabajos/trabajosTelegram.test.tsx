// Omni Trabajos: vinculación de grupos de Telegram desde la pestaña Equipos.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("wouter", () => ({ Link: ({ href, children, ...p }: any) => <a href={href} {...p}>{children}</a> }));
vi.mock("@/lib/orgContext", () => ({ useOrg: () => ({ org: { id: 1, role: "admin" }, loading: false, hasPermission: () => true }) }));
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

const state = vi.hoisted(() => ({ botConfigured: true, botSource: "ava" as "ava" | "trabajos", teamLinked: false, calls: [] as string[], bodies: [] as unknown[], techs: [] as unknown[] }));

vi.mock("@/lib/authFetch", () => ({
  authFetch: async (url: string, init: RequestInit = {}) => {
    const path = url.replace(/^.*\/api\/trabajos/, "");
    const method = init.method ?? "GET";
    state.calls.push(`${method} ${path}`);
    if (typeof init.body === "string") state.bodies.push(JSON.parse(init.body));
    const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json" } });
    const none = { linked: false, chatTitle: null, linkedAt: null, pendingCode: null };
    if (path === "/telegram/status") return json({
      botConfigured: state.botConfigured, botSource: state.botConfigured ? state.botSource : null,
      botUsername: state.botSource === "trabajos" ? "AvisosMontajeBot" : "AvaMontajesBot", admin: none,
    });
    if (path === "/telegram/bot" && method === "PUT") { state.botSource = "trabajos"; return json({ ok: true, username: "AvisosMontajeBot", unlinkedChats: 0 }); }
    if (path === "/teams" && method === "GET") return json([{
      id: 3, name: "EQUIPO JAVY", color: "#10b981", members: [{ userId: 2, name: "Javy", email: "j@x.es" }],
      telegram: state.teamLinked ? { linked: true, chatTitle: "Montadores Javy", linkedAt: "2026-12-06T22:00:00Z", pendingCode: null } : none,
    }]);
    if (path === "/teams/3/telegram/link") return json({ code: "T-AB23CD", expiresAt: "2026-12-08T22:00:00Z", botUsername: "AvaMontajesBot", command: "/vincular T-AB23CD", url: "https://t.me/AvaMontajesBot?startgroup=T-AB23CD" });
    if (path === "/teams/3/telegram/test") return json({ ok: true });
    if (path === "/technicians" && method === "GET") return json(state.techs);
    if (path === "/technicians" && method === "POST") {
      state.techs.push({ id: 9, name: "Luis Pérez", phone: "612345678", active: true, createdAt: "2026-12-07T10:00:00Z",
        telegram: { linked: false, username: null, linkedAt: null, pendingCode: "W-QW12ER" }, teams: [] });
      return json({ id: 9, name: "Luis Pérez", phone: "612345678", link: {
        code: "W-QW12ER", expiresAt: "2026-12-14T10:00:00Z", botUsername: "AvisosMontajeBot",
        url: "https://t.me/AvisosMontajeBot?start=W-QW12ER",
        whatsappUrl: "https://wa.me/34612345678?text=hola", message: "Hola Luis, abre este enlace: https://t.me/AvisosMontajeBot?start=W-QW12ER" } }, 201);
    }
    if (path === "/meta") return json({ statuses: [], templates: [], teams: [{ id: 3, name: "EQUIPO JAVY", color: "#10b981" }], canManage: true, canExecute: true, userId: 1 });
    return json({ ok: true });
  },
}));

import { TeamsPanel } from "@/components/trabajos/TeamsPanel";

const wrap = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><TeamsPanel /></QueryClientProvider>);
beforeEach(() => { state.botConfigured = true; state.botSource = "ava"; state.teamLinked = false; state.calls = []; state.bodies = []; state.techs = []; toast.mockClear(); });

describe("Avisos por Telegram en Equipos", () => {
  it("sin bot conectado manda a Integraciones y no ofrece vincular", async () => {
    state.botConfigured = false;
    wrap();
    expect(await screen.findByText("Integraciones → Telegram")).toBeTruthy();
    await screen.findByText("EQUIPO JAVY");
    expect(screen.queryByText("Vincular grupo de Telegram")).toBeNull();
  });

  it("vincular un grupo abre el enlace startgroup, muestra el comando y detecta la vinculación", async () => {
    wrap();
    fireEvent.click(await screen.findByText("Vincular grupo de Telegram"));
    const btn = await screen.findByText("Abrir Telegram y elegir el grupo");
    expect(btn.closest("a")!.getAttribute("href")).toBe("https://t.me/AvaMontajesBot?startgroup=T-AB23CD");
    expect(screen.getByText("/vincular T-AB23CD")).toBeTruthy();

    state.teamLinked = true; // el bot recibe /start en el grupo
    expect(await screen.findByText("¡Vinculado!", {}, { timeout: 5000 })).toBeTruthy();
  });

  it("con grupo vinculado permite enviar una prueba", async () => {
    state.teamLinked = true;
    wrap();
    expect(await screen.findByText("Montadores Javy")).toBeTruthy();
    fireEvent.click(screen.getByText("Probar"));
    await waitFor(() => expect(state.calls).toContain("POST /teams/3/telegram/test"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ title: "Prueba enviada al grupo de EQUIPO JAVY" }));
  });

  it("con el bot de AVA avisa de la mezcla y permite poner un bot propio pegando su token", async () => {
    wrap();
    expect(await screen.findByText(/los avisos se mezclan con AVA/)).toBeTruthy();
    fireEvent.click(screen.getByText("Usar un bot propio"));
    const token = "123456789:" + "A".repeat(35);
    fireEvent.change(await screen.findByLabelText("Token del bot"), { target: { value: `  ${token} ` } });
    fireEvent.click(screen.getByText("Guardar bot"));
    await waitFor(() => expect(state.calls).toContain("PUT /telegram/bot"));
    expect(state.bodies).toContainEqual({ token });
    expect(await screen.findByText("Bot de avisos:")).toBeTruthy();
    expect(screen.getByText("@AvisosMontajeBot")).toBeTruthy();
  });

  it("da de alta un técnico sin cuenta y ofrece mandarle el enlace por WhatsApp", async () => {
    state.botSource = "trabajos";
    wrap();
    fireEvent.click(await screen.findByRole("button", { name: /Técnico$/ }));
    fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Luis Pérez" } });
    fireEvent.change(screen.getByLabelText(/Teléfono/), { target: { value: "612345678" } });
    fireEvent.click(await screen.findByLabelText(/EQUIPO JAVY/));
    fireEvent.click(screen.getByRole("button", { name: "Guardar y obtener enlace" }));
    const wa = await screen.findByRole("link", { name: /Enviar por WhatsApp/ });
    expect(wa.getAttribute("href")).toBe("https://wa.me/34612345678?text=hola");
    const body = state.bodies.find((b) => (b as { name?: string }).name === "Luis Pérez") as { phone: string; teamIds: number[] };
    expect(body).toMatchObject({ phone: "612345678", teamIds: [3] });
    expect(await screen.findByText(/Pendiente de abrir el enlace/)).toBeTruthy();
  });
});
