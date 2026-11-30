// Campana de notificaciones del panel.
// Muestra los avisos de la tabla `notifications`: nuevos candidatos del modo
// reclutamiento, escalaciones a humano de AVA y notificaciones del Action
// Engine. Refresca cada minuto y al abrirla.
import { useCallback, useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Bell, CheckCheck } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { authFetch } from "@/lib/authFetch";
import { cn } from "@/lib/utils";

interface NotificationItem {
  id: number;
  title: string;
  body: string;
  link: string | null;
  level: string;
  isRead: boolean;
  createdAt: string;
}

const API = `${import.meta.env.BASE_URL}api/notifications`;
const POLL_MS = 60_000;

function timeAgo(iso: string): string {
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "ahora";
  if (min < 60) return `hace ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `hace ${h} h`;
  const d = Math.floor(h / 24);
  return d === 1 ? "ayer" : `hace ${d} días`;
}

export default function NotificationBell({ className, align = "start" }: { className?: string; align?: "start" | "end" }) {
  const [, navigate] = useLocation();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await authFetch(API);
      if (!res.ok) return;
      const data = await res.json() as { unread: number; items: NotificationItem[] };
      setItems(data.items);
      setUnread(data.unread);
    } catch {
      // Sin red o backend dormido: se reintenta en el siguiente ciclo.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => { void load(); }, POLL_MS);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    if (open) { setLoading(items.length === 0); void load(); }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const markRead = async (n: NotificationItem) => {
    if (!n.isRead) {
      setItems((prev) => prev.map((x) => (x.id === n.id ? { ...x, isRead: true } : x)));
      setUnread((u) => Math.max(0, u - 1));
      void authFetch(`${API}/${n.id}/read`, { method: "POST" });
    }
    if (n.link) { setOpen(false); navigate(n.link); }
  };

  const markAll = async () => {
    setItems((prev) => prev.map((x) => ({ ...x, isRead: true })));
    setUnread(0);
    await authFetch(`${API}/read-all`, { method: "POST" });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={unread > 0 ? `Notificaciones (${unread} sin leer)` : "Notificaciones"}
          className={cn(
            "relative flex items-center justify-center w-9 h-9 rounded-lg text-muted-foreground hover:text-foreground hover:bg-white/5 transition-colors touch-manipulation",
            className,
          )}
        >
          <Bell className="w-4 h-4" />
          {unread > 0 && (
            <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-red-500 text-white text-[10px] font-bold leading-[18px] text-center">
              {unread > 99 ? "99+" : unread}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align={align} sideOffset={8} className="w-[min(92vw,380px)] p-0">
        <div className="flex items-center justify-between px-4 py-3 border-b border-border">
          <span className="text-sm font-semibold">Notificaciones</span>
          {unread > 0 && (
            <button type="button" onClick={markAll} className="flex items-center gap-1 text-xs text-primary hover:underline">
              <CheckCheck className="w-3.5 h-3.5" /> Marcar todo como leído
            </button>
          )}
        </div>
        <div className="max-h-[60vh] overflow-y-auto scrollbar-thin">
          {loading && items.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-muted-foreground">Cargando…</p>
          ) : items.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-muted-foreground">No tienes notificaciones.</p>
          ) : (
            items.map((n) => (
              <button
                key={n.id}
                type="button"
                onClick={() => void markRead(n)}
                className={cn(
                  "w-full text-left px-4 py-3 border-b border-border/60 last:border-0 hover:bg-white/5 transition-colors",
                  !n.isRead && "bg-primary/5",
                )}
              >
                <div className="flex items-start gap-2">
                  <span className={cn("mt-1.5 w-2 h-2 rounded-full shrink-0", n.isRead ? "bg-transparent" : n.level === "warning" || n.level === "error" ? "bg-amber-400" : "bg-primary")} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <p className={cn("text-sm truncate", !n.isRead && "font-semibold")}>{n.title}</p>
                      <span className="text-[10px] text-muted-foreground shrink-0">{timeAgo(n.createdAt)}</span>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground whitespace-pre-line line-clamp-6">{n.body}</p>
                  </div>
                </div>
              </button>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
