/**
 * Omni Trabajos — fichas de trabajo para montajes e instalaciones.
 * Gestores: agenda + tablero por estado + equipos.
 * Técnicos: "Mis trabajos" (hoy y próximos días de sus equipos).
 * /trabajos/:id abre la ficha directamente (enlace compartible por WhatsApp).
 */
import { useMemo, useState } from "react";
import { useLocation, useRoute } from "wouter";
import { Plus, Search, MapPin, Paperclip, CheckSquare, Loader2, CalendarDays, LayoutGrid, Users, HardHat } from "lucide-react";
import {
  useTrabajosMeta, useWorkOrders, fmtTime,
  STATUS_LABEL, STATUS_STYLE, WORK_STATUSES, type WorkOrderRow, type WorkOrderDetail,
} from "@/lib/trabajos/trabajosApi";
import { WorkOrderView } from "@/components/trabajos/WorkOrderView";
import { OrderForm } from "@/components/trabajos/OrderForm";
import { TeamsPanel } from "@/components/trabajos/TeamsPanel";
import { EmptyState, inputCls, primaryBtn } from "@/components/fleet/fleetUi";

type Tab = "agenda" | "tablero" | "equipos";

function startOfToday(): Date { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }

function dayLabel(iso: string | null): string {
  if (!iso) return "Sin fecha";
  const d = new Date(iso); d.setHours(0, 0, 0, 0);
  const diff = Math.round((d.getTime() - startOfToday().getTime()) / 86_400_000);
  if (diff === 0) return "Hoy";
  if (diff === 1) return "Mañana";
  if (diff === -1) return "Ayer";
  return new Date(iso).toLocaleDateString("es-ES", { weekday: "long", day: "numeric", month: "long" });
}

function OrderCard({ o, onOpen }: { o: WorkOrderRow; onOpen: (id: number) => void }) {
  const pct = o.itemsTotal ? Math.round((o.itemsDone / o.itemsTotal) * 100) : 0;
  return (
    <button onClick={() => onOpen(o.id)} className="w-full text-left bg-slate-800/60 hover:bg-slate-800 border border-slate-700/50 rounded-xl p-3.5 transition-colors">
      <div className="flex items-start gap-3">
        <div className="text-center shrink-0 w-12">
          <p className="text-base font-bold text-white">{fmtTime(o.scheduledAt)}</p>
          {o.teamColor && <span className="mt-1 inline-block w-2 h-2 rounded-full" style={{ background: o.teamColor }} />}
        </div>
        <div className="flex-1 min-w-0">
          <p className="font-semibold text-slate-100 truncate">{o.title}</p>
          {o.teamName && <p className="text-[11px] font-bold uppercase tracking-wide mt-0.5" style={{ color: o.teamColor ?? undefined }}>{o.teamName}</p>}
          {o.address && <p className="text-xs text-slate-400 mt-1 flex items-center gap-1 truncate"><MapPin className="w-3 h-3 shrink-0" />{o.address}</p>}
          <div className="flex items-center gap-3 mt-2 text-xs text-slate-400">
            <span className={`px-2 py-0.5 rounded-full border ${STATUS_STYLE[o.status] ?? ""}`}>{STATUS_LABEL[o.status] ?? o.status}</span>
            {o.itemsTotal > 0 && (
              <span className={`flex items-center gap-1 ${pct === 100 ? "text-emerald-400" : ""}`}><CheckSquare className="w-3.5 h-3.5" />{o.itemsDone}/{o.itemsTotal}</span>
            )}
            {o.attachmentsCount > 0 && <span className="flex items-center gap-1"><Paperclip className="w-3.5 h-3.5" />{o.attachmentsCount}</span>}
          </div>
        </div>
      </div>
    </button>
  );
}

function Agenda({ rows, onOpen }: { rows: WorkOrderRow[]; onOpen: (id: number) => void }) {
  const groups = useMemo(() => {
    const m = new Map<string, WorkOrderRow[]>();
    for (const r of rows) {
      const k = dayLabel(r.scheduledAt);
      m.set(k, [...(m.get(k) ?? []), r]);
    }
    return [...m.entries()];
  }, [rows]);
  if (!rows.length) return <EmptyState text="No hay trabajos en este periodo." />;
  return (
    <div className="space-y-5">
      {groups.map(([day, list]) => (
        <div key={day}>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-400 mb-2 first-letter:uppercase">{day} <span className="text-slate-600">· {list.length}</span></h3>
          <div className="space-y-2">{list.map((o) => <OrderCard key={o.id} o={o} onOpen={onOpen} />)}</div>
        </div>
      ))}
    </div>
  );
}

function Board({ rows, onOpen }: { rows: WorkOrderRow[]; onOpen: (id: number) => void }) {
  return (
    <div className="flex gap-3 overflow-x-auto pb-4 -mx-4 px-4 snap-x">
      {WORK_STATUSES.map((s) => {
        const list = rows.filter((r) => r.status === s);
        return (
          <div key={s} className="w-72 shrink-0 snap-start bg-slate-900/50 border border-slate-800 rounded-xl p-2.5">
            <p className="text-sm font-semibold text-slate-300 px-1 pb-2 flex justify-between">{STATUS_LABEL[s]}<span className="text-slate-500">{list.length}</span></p>
            <div className="space-y-2">{list.map((o) => <OrderCard key={o.id} o={o} onOpen={onOpen} />)}</div>
          </div>
        );
      })}
    </div>
  );
}

export default function TrabajosPage() {
  const [, navigate] = useLocation();
  const [, params] = useRoute("/trabajos/:id");
  const openId = params?.id ? Number(params.id) || null : null;

  const { data: meta, isLoading: metaLoading } = useTrabajosMeta();
  const canManage = !!meta?.canManage;

  const [tab, setTab] = useState<Tab>("agenda");
  const [q, setQ] = useState("");
  const [teamId, setTeamId] = useState("");
  const [range, setRange] = useState<"hoy" | "semana" | "todo">("semana");
  const [form, setForm] = useState<{ initial: WorkOrderDetail | null } | null>(null);

  const from = range === "todo" ? undefined : startOfToday().toISOString();
  const to = range === "hoy"
    ? new Date(startOfToday().getTime() + 86_400_000).toISOString()
    : range === "semana" ? new Date(startOfToday().getTime() + 7 * 86_400_000).toISOString() : undefined;

  const agendaQ = useWorkOrders({ q, teamId: teamId ? Number(teamId) : undefined, from: tab === "agenda" ? from : undefined, to: tab === "agenda" ? to : undefined });
  const rows = (agendaQ.data ?? []).filter((r) => tab !== "agenda" || range === "todo" || (r.status !== "cancelado"));

  const open = (id: number) => navigate(`/trabajos/${id}`);
  const close = () => navigate("/trabajos");

  if (metaLoading) return <div className="flex justify-center py-20"><Loader2 className="w-6 h-6 animate-spin text-slate-500" /></div>;

  return (
    <div className="p-4 md:p-6 max-w-6xl mx-auto space-y-5">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-xl md:text-2xl font-bold text-white flex items-center gap-2">
            <HardHat className="w-6 h-6 text-amber-400" /> {canManage ? "Omni Trabajos" : "Mis trabajos"}
          </h1>
          <p className="text-sm text-slate-400">{canManage ? "Fichas de montaje e instalación de tus equipos" : "Trabajos asignados a tu equipo"}</p>
        </div>
        {canManage && (
          <button onClick={() => setForm({ initial: null })} className={`${primaryBtn} flex items-center gap-1.5 shrink-0`}>
            <Plus className="w-4 h-4" /> Nueva ficha
          </button>
        )}
      </div>

      {canManage && (
        <div className="flex gap-1 bg-slate-800/60 p-1 rounded-xl w-fit">
          {([["agenda", "Agenda", CalendarDays], ["tablero", "Tablero", LayoutGrid], ["equipos", "Equipos", Users]] as const).map(([k, label, Icon]) => (
            <button key={k} onClick={() => setTab(k)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium ${tab === k ? "bg-slate-700 text-white" : "text-slate-400 hover:text-slate-200"}`}>
              <Icon className="w-4 h-4" /> {label}
            </button>
          ))}
        </div>
      )}

      {tab !== "equipos" && (
        <div className="flex flex-wrap gap-2">
          <div className="relative flex-1 min-w-[180px]">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar por título, dirección o cliente…" className={`${inputCls} pl-9`} aria-label="Buscar" />
          </div>
          {tab === "agenda" && (
            <select value={range} onChange={(e) => setRange(e.target.value as typeof range)} className={`${inputCls} w-auto`} aria-label="Periodo">
              <option value="hoy">Hoy</option>
              <option value="semana">Próximos 7 días</option>
              <option value="todo">Todas</option>
            </select>
          )}
          {(meta?.teams.length ?? 0) > 1 && (
            <select value={teamId} onChange={(e) => setTeamId(e.target.value)} className={`${inputCls} w-auto`} aria-label="Equipo">
              <option value="">Todos los equipos</option>
              {meta?.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          )}
        </div>
      )}

      {tab === "equipos" && canManage ? <TeamsPanel /> : agendaQ.isLoading ? (
        <div className="flex justify-center py-16"><Loader2 className="w-6 h-6 animate-spin text-slate-500" /></div>
      ) : agendaQ.error ? (
        <p className="text-sm text-red-400">{(agendaQ.error as Error).message}</p>
      ) : !canManage && (meta?.teams.length ?? 0) === 0 ? (
        <EmptyState text="Aún no perteneces a ningún equipo. Pide a tu responsable que te añada." />
      ) : tab === "tablero" ? (
        <Board rows={rows} onOpen={open} />
      ) : (
        <Agenda rows={rows} onOpen={open} />
      )}

      {openId && <WorkOrderView id={openId} onClose={close} onEdit={(o) => setForm({ initial: o })} />}
      {form && (
        <OrderForm
          initial={form.initial}
          onClose={() => setForm(null)}
          onCreated={(id) => open(id)}
        />
      )}
    </div>
  );
}
