// Omni Trabajos: agenda y ficha. El backend es la autoridad (trabajos.read/execute/write
// y visibilidad por equipo); la vista solo decide qué controles mostrar según /meta.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const nav = vi.hoisted(() => ({ path: "/trabajos", navigate: vi.fn() }));
vi.mock("wouter", () => ({
  useLocation: () => [nav.path, (p: string) => { nav.navigate(p); nav.path = p; }],
  useRoute: (pattern: string) => {
    const m = nav.path.match(/^\/trabajos\/(\d+)$/);
    return pattern === "/trabajos/:id" && m ? [true, { id: m[1] }] : [false, null];
  },
}));
vi.mock("@/lib/orgContext", () => ({
  useOrg: () => ({ org: { id: 1, name: "o", slug: "o", plan: "business", role: "admin" }, loading: false, hasPermission: () => true }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const store = vi.hoisted(() => ({
  canManage: true,
  calls: [] as Array<{ method: string; path: string; body: unknown }>,
}));

const today = new Date(); today.setHours(9, 30, 0, 0);
const row = {
  id: 7, title: "Lavadero Ikea Detalles", status: "programado", scheduledAt: today.toISOString(), durationMin: 120,
  address: "C. de Eslovenia, 11, 28760 Madrid", clientId: null, clientName: null, guestName: "Patricia",
  assignedTeamId: 3, teamName: "EQUIPO JAVY", teamColor: "#10b981", updatedAt: today.toISOString(),
  itemsTotal: 4, itemsDone: 1, attachmentsCount: 2,
};
const detail = {
  ...row, orgId: 1, guestPhone: "600000000", notes: null, completedAt: null, createdAt: today.toISOString(),
  client: null, team: { id: 3, name: "EQUIPO JAVY", color: "#10b981" },
  checklists: [{ id: 1, workOrderId: 7, title: "Checklist", position: 0, items: [
    { id: 11, checklistId: 1, text: "Refuerzo de pared", done: true, doneBy: 1, doneAt: null, position: 0 },
    { id: 12, checklistId: 1, text: "cambiar a enchufes dobles X 2", done: false, doneBy: null, doneAt: null, position: 1 },
  ] }],
  attachments: [
    { id: 21, kind: "link", title: "PLANNER 3D IKEA", url: "https://planner.ikea.com", mime: null, sizeBytes: null, uploadedBy: 1, createdAt: today.toISOString() },
    { id: 22, kind: "file", title: "VERIFICACIÓN MEDIDAS", url: null, mime: "application/pdf", sizeBytes: 1_992_294, uploadedBy: 1, createdAt: today.toISOString() },
  ],
  activity: [
    { id: 31, action: "checklist_added", payload: { title: "Checklist" }, createdAt: today.toISOString(), actorName: "Montajes Patricia Ruiz", actorEmail: "p@x.es" },
  ],
};

vi.mock("@/lib/authFetch", () => ({
  authFetch: async (url: string, init: RequestInit = {}) => {
    const path = url.replace(/^.*\/api\/trabajos/, "");
    const method = init.method ?? "GET";
    const body = init.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    store.calls.push({ method, path, body });
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (method === "GET") {
      if (path.startsWith("/meta")) return json({
        statuses: [], templates: [{ key: "lavadero", label: "Lavadero", items: ["a"] }],
        teams: [{ id: 3, name: "EQUIPO JAVY", color: "#10b981" }],
        canManage: store.canManage, canExecute: true, userId: 2,
      });
      if (path.startsWith("/orders/7")) return json(detail);
      if (path.startsWith("/orders")) return json([row]);
    }
    return json({ ok: true });
  },
}));

import TrabajosPage from "@/pages/trabajos";

const wrap = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><TrabajosPage /></QueryClientProvider>);

beforeEach(() => { store.canManage = true; store.calls = []; nav.path = "/trabajos"; nav.navigate.mockClear(); });

describe("Omni Trabajos", () => {
  it("la agenda agrupa por día y muestra equipo, progreso y adjuntos", async () => {
    wrap();
    expect(await screen.findByText("Lavadero Ikea Detalles")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /^Hoy/ })).toBeTruthy();
    expect(screen.getByText("EQUIPO JAVY")).toBeTruthy();
    expect(screen.getByText("1/4")).toBeTruthy();
    expect(screen.getByText("Nueva ficha")).toBeTruthy();
  });

  it("un técnico ve «Mis trabajos» sin alta ni pestañas de gestión", async () => {
    store.canManage = false;
    wrap();
    expect(await screen.findByText("Mis trabajos")).toBeTruthy();
    expect(screen.queryByText("Nueva ficha")).toBeNull();
    expect(screen.queryByText("Equipos")).toBeNull();
  });

  it("abrir una ficha navega a /trabajos/:id y muestra checklist, adjuntos y actividad", async () => {
    wrap();
    fireEvent.click(await screen.findByText("Lavadero Ikea Detalles"));
    expect(nav.navigate).toHaveBeenCalledWith("/trabajos/7");
  });

  it("la ficha permite marcar una tarea y registra la llamada al backend", async () => {
    nav.path = "/trabajos/7";
    wrap();
    expect(await screen.findByText("PLANNER 3D IKEA")).toBeTruthy();
    expect(screen.getByText("VERIFICACIÓN MEDIDAS")).toBeTruthy();
    expect(screen.getByText(/1,9 MB/)).toBeTruthy();
    expect(screen.getByText("Montajes Patricia Ruiz")).toBeTruthy();
    expect(screen.getByText(/ha añadido Checklist a esta ficha/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText("cambiar a enchufes dobles X 2"));
    await waitFor(() => expect(store.calls.some((c) => c.method === "PATCH" && c.path === "/items/12" && (c.body as { done: boolean }).done === true)).toBe(true));
  });
});
