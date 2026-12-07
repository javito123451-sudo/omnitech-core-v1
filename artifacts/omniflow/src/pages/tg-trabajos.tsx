/**
 * Omni Trabajos — Mini App de Telegram para técnicos SIN cuenta de OmniTech.
 *
 * Telegram abre /tg/trabajos?org=<id> (o /tg/trabajos/<ficha>?org=<id>) desde el
 * botón «Mis trabajos» del bot. Esta página:
 *   1. Carga telegram-web-app.js y lee initData (firmado por Telegram).
 *   2. Lo cambia por una sesión del técnico en /api/trabajos-tg/session.
 *   3. Monta la MISMA pantalla de Trabajos apuntando a /api/trabajos-tg, así que
 *      el técnico ve y hace lo mismo que el rol "tecnico" con cuenta.
 * No usa Clerk ni la sesión de OmniTech.
 */
import { useEffect, useMemo, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Loader2, Send } from "lucide-react";
import TrabajosPage from "@/pages/trabajos";
import { configureTrabajosTransport } from "@/lib/trabajos/trabajosApi";

interface TgWebApp {
  initData: string;
  ready(): void;
  expand(): void;
  openLink(url: string): void;
  setHeaderColor?(c: string): void;
  setBackgroundColor?(c: string): void;
}
declare global { interface Window { Telegram?: { WebApp?: TgWebApp } } }

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const SDK_URL = "https://telegram.org/js/telegram-web-app.js";

function loadTelegramSdk(): Promise<TgWebApp | null> {
  if (window.Telegram?.WebApp) return Promise.resolve(window.Telegram.WebApp);
  return new Promise((resolve) => {
    const s = document.createElement("script");
    s.src = SDK_URL;
    s.async = true;
    s.onload = () => resolve(window.Telegram?.WebApp ?? null);
    s.onerror = () => resolve(null);
    document.head.appendChild(s);
    setTimeout(() => resolve(window.Telegram?.WebApp ?? null), 6000);
  });
}

/** El workspace viene en ?org= solo en la primera carga: se guarda para las navegaciones internas. */
function readOrgId(): number | null {
  const fromUrl = Number(new URLSearchParams(window.location.search).get("org"));
  if (Number.isInteger(fromUrl) && fromUrl > 0) {
    try { sessionStorage.setItem("tg-trabajos-org", String(fromUrl)); } catch { /* sin storage */ }
    return fromUrl;
  }
  try { const v = Number(sessionStorage.getItem("tg-trabajos-org")); return Number.isInteger(v) && v > 0 ? v : null; } catch { return null; }
}

const MESSAGES: Record<string, string> = {
  not_a_technician: "Tu Telegram no está dado de alta como técnico. Pide a tu responsable el enlace de alta y ábrelo.",
  invalid_telegram_data: "No se ha podido comprobar tu Telegram. Cierra y vuelve a abrir «Mis trabajos» desde el bot.",
  invalid_org: "Enlace incompleto. Abre «Mis trabajos» desde el bot.",
  no_telegram: "Esta pantalla se abre desde Telegram, con el botón «Mis trabajos» del bot.",
};

type State = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; name: string };

export default function TgTrabajosApp() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const queryClient = useMemo(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }), []);

  useEffect(() => {
    document.documentElement.classList.add("dark");
    let cancelled = false;
    (async () => {
      const wa = await loadTelegramSdk();
      if (cancelled) return;
      if (!wa?.initData) { setState({ kind: "error", message: MESSAGES["no_telegram"]! }); return; }
      wa.ready();
      wa.expand();
      wa.setHeaderColor?.("#0b0c10");
      wa.setBackgroundColor?.("#0b0c10");

      const org = readOrgId();
      if (!org) { setState({ kind: "error", message: MESSAGES["invalid_org"]! }); return; }
      const res = await fetch(`${BASE}/api/trabajos-tg/session`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ org, initData: wa.initData }),
      }).catch(() => null);
      const body = res ? await res.json().catch(() => ({})) as { token?: string; technician?: { name: string }; error?: string } : {};
      if (cancelled) return;
      if (!res?.ok || !body.token) {
        setState({ kind: "error", message: MESSAGES[body.error ?? ""] ?? "No se ha podido abrir tus trabajos. Inténtalo de nuevo." });
        return;
      }
      const token = body.token;
      const fetcher = (url: string, init: RequestInit = {}) =>
        fetch(url, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` } });
      configureTrabajosTransport({
        apiPath: "/api/trabajos-tg",
        fetcher,
        scope: org,
        // Telegram no abre un PDF con cabecera de sesión: se pide un enlace firmado de 5 min.
        openAttachment: async (id) => {
          const r = await fetcher(`${BASE}/api/trabajos-tg/download-link/${id}`, { method: "POST" });
          const d = await r.json().catch(() => ({})) as { url?: string };
          if (!r.ok || !d.url) throw new Error("No se ha podido abrir el archivo.");
          wa.openLink(d.url);
        },
      });
      setState({ kind: "ready", name: body.technician?.name ?? "" });
    })();
    return () => { cancelled = true; };
  }, []);

  if (state.kind === "loading") {
    return <div className="min-h-dvh bg-[#0b0c10] flex items-center justify-center"><Loader2 className="w-7 h-7 animate-spin text-slate-500" /></div>;
  }
  if (state.kind === "error") {
    return (
      <div className="min-h-dvh bg-[#0b0c10] flex flex-col items-center justify-center gap-4 px-8 text-center">
        <div className="w-14 h-14 rounded-full bg-[#229ED9]/15 text-[#5fc2f0] flex items-center justify-center"><Send className="w-6 h-6" /></div>
        <p className="text-slate-200 text-base leading-relaxed">{state.message}</p>
      </div>
    );
  }
  return (
    <QueryClientProvider client={queryClient}>
      <div className="min-h-dvh bg-[#0b0c10] text-slate-100">
        <TrabajosPage />
      </div>
    </QueryClientProvider>
  );
}
