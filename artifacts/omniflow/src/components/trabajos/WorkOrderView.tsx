/**
 * Omni Trabajos — vista de una ficha de trabajo. Mobile-first: es la pantalla
 * que el técnico usa en obra (cabecera, checklists, adjuntos, actividad).
 */
import { useRef, useState } from "react";
import {
  X, MoreHorizontal, CheckSquare, Paperclip, Link2, FileText, ListChecks, MapPin, Clock,
  ChevronUp, ChevronDown, Plus, Camera, Trash2, Send, Phone, User, Pencil, Loader2, ExternalLink,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import {
  useWorkOrder, useTrabajosMeta, useUpdateItem, useAddItem, useDeleteItem, useAddChecklist, useDeleteChecklist,
  useAddLink, useUploadFile, useDeleteAttachment, useAddComment, useUpdateOrder, useDeleteOrder,
  openAttachmentFile, activityText, timeAgo, fmtSize, fmtWhen, fmtTime, mapsUrl,
  STATUS_LABEL, STATUS_STYLE, WORK_STATUSES, FIELD_STATUSES, TrabajosApiError,
  type WorkOrderDetail, type Checklist, type Attachment,
} from "@/lib/trabajos/trabajosApi";

const sectionCls = "bg-[#111318] border-b border-white/5";
const headCls = "flex items-center justify-between px-4 py-4 w-full text-left";

function useErr() {
  const { toast } = useToast();
  return (e: unknown) => toast({ title: (e as Error).message, variant: "destructive" });
}

function Section({ icon: Icon, title, open, onToggle, right, children }: {
  icon: React.ElementType; title: string; open: boolean; onToggle: () => void; right?: React.ReactNode; children: React.ReactNode;
}) {
  return (
    <section className={sectionCls}>
      <div className={headCls}>
        <button onClick={onToggle} className="flex items-center gap-3 flex-1 min-w-0" aria-expanded={open}>
          <Icon className="w-5 h-5 text-slate-400 shrink-0" />
          <span className="font-semibold text-slate-100 truncate">{title}</span>
        </button>
        <div className="flex items-center gap-2">
          {right}
          <button onClick={onToggle} aria-label={open ? "Plegar" : "Desplegar"} className="text-slate-400 p-1">
            {open ? <ChevronUp className="w-5 h-5" /> : <ChevronDown className="w-5 h-5" />}
          </button>
        </div>
      </div>
      {open && <div className="pb-3">{children}</div>}
    </section>
  );
}

// ── Checklist ────────────────────────────────────────────────────────────────

function ChecklistBlock({ cl, canExecute, canManage }: { cl: Checklist; canExecute: boolean; canManage: boolean }) {
  const onErr = useErr();
  const [open, setOpen] = useState(true);
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState("");
  const update = useUpdateItem();
  const add = useAddItem();
  const delItem = useDeleteItem();
  const delCl = useDeleteChecklist();
  const done = cl.items.filter((i) => i.done).length;
  const pct = cl.items.length ? Math.round((done / cl.items.length) * 100) : 0;

  const submit = async () => {
    if (!text.trim()) return;
    try { await add.mutateAsync({ checklistId: cl.id, text: text.trim() }); setText(""); }
    catch (e) { onErr(e); }
  };

  return (
    <div className="px-4">
      <div className="flex items-center justify-between py-2">
        <button onClick={() => setOpen(!open)} className="flex items-center gap-2 text-slate-200 font-semibold">
          {cl.title}
          <span className="text-xs font-normal text-slate-500">{done}/{cl.items.length}</span>
        </button>
        <div className="flex items-center gap-1">
          {canManage && (
            <button
              onClick={() => { if (confirm(`¿Eliminar «${cl.title}» y sus tareas?`)) delCl.mutateAsync(cl.id).catch(onErr); }}
              className="p-1.5 text-slate-500 hover:text-red-400" aria-label="Eliminar checklist"
            ><Trash2 className="w-4 h-4" /></button>
          )}
          <button onClick={() => setOpen(!open)} className="p-1 text-slate-400" aria-label={open ? "Plegar" : "Desplegar"}>
            {open ? <ChevronUp className="w-5 h-5" /> : <ChevronDown className="w-5 h-5" />}
          </button>
        </div>
      </div>
      <div className="h-1 rounded-full bg-white/10 mb-2 overflow-hidden">
        <div className={`h-full transition-all ${pct === 100 ? "bg-emerald-500" : "bg-blue-500"}`} style={{ width: `${pct}%` }} />
      </div>
      {open && (
        <ul className="space-y-1">
          {cl.items.map((it) => (
            <li key={it.id} className="flex items-start gap-3 py-2 group">
              <input
                type="checkbox"
                checked={it.done}
                disabled={!canExecute || update.isPending}
                onChange={(e) => update.mutateAsync({ id: it.id, done: e.target.checked }).catch(onErr)}
                className="mt-0.5 w-6 h-6 shrink-0 rounded border-2 border-blue-500 bg-transparent accent-blue-500 cursor-pointer"
                aria-label={it.text}
              />
              <span className={`flex-1 text-[17px] leading-snug ${it.done ? "line-through text-slate-500" : "text-slate-100"}`}>{it.text}</span>
              {canManage && (
                <button
                  onClick={() => delItem.mutateAsync(it.id).catch(onErr)}
                  className="opacity-60 md:opacity-0 group-hover:opacity-100 p-1 text-slate-500 hover:text-red-400" aria-label="Eliminar tarea"
                ><X className="w-4 h-4" /></button>
              )}
            </li>
          ))}
          {canExecute && (adding ? (
            <li className="flex gap-2 pt-1">
              <input
                autoFocus value={text} onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void submit(); if (e.key === "Escape") setAdding(false); }}
                placeholder="Nueva tarea…"
                className="flex-1 bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-slate-100 text-sm focus:outline-none focus:border-blue-500"
              />
              <button onClick={() => void submit()} disabled={add.isPending} className="px-3 rounded-lg bg-blue-600 text-white text-sm">Añadir</button>
            </li>
          ) : (
            <li>
              <button onClick={() => setAdding(true)} className="flex items-center gap-2 py-2 text-sm text-slate-400 hover:text-slate-200">
                <Plus className="w-4 h-4" /> Añadir tarea
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Adjuntos ─────────────────────────────────────────────────────────────────

function AttachmentRow({ a, canDelete }: { a: Attachment; canDelete: boolean }) {
  const onErr = useErr();
  const [menu, setMenu] = useState(false);
  const del = useDeleteAttachment();
  const open = () => {
    if (a.kind === "link" && a.url) window.open(a.url, "_blank", "noopener,noreferrer");
    else openAttachmentFile(a.id).catch(onErr);
  };
  const isImage = a.mime?.startsWith("image/");
  return (
    <div className="flex items-start gap-3 px-4 py-3 relative">
      {a.kind === "link" ? <Link2 className="w-5 h-5 text-slate-400 mt-0.5 shrink-0" /> : <Paperclip className="w-5 h-5 text-slate-400 mt-0.5 shrink-0" />}
      <button onClick={open} className="flex-1 min-w-0 text-left">
        <p className="font-semibold text-slate-100 break-words">{a.title}</p>
        <p className="text-sm text-slate-500 mt-0.5">
          {a.kind === "file" && <>{isImage ? "Foto" : a.mime === "application/pdf" ? "PDF" : "Archivo"} · {fmtSize(a.sizeBytes)} · </>}
          Hace {timeAgo(a.createdAt).replace(/^hace /, "")}
        </p>
      </button>
      <button onClick={() => setMenu(!menu)} className="p-1 text-slate-500" aria-label="Opciones del adjunto"><MoreHorizontal className="w-5 h-5" /></button>
      {menu && (
        <div className="absolute right-4 top-10 z-10 bg-slate-800 border border-white/10 rounded-lg shadow-xl py-1 min-w-[150px]">
          <button onClick={() => { setMenu(false); open(); }} className="w-full flex items-center gap-2 px-3 py-2 text-sm text-slate-200 hover:bg-white/5">
            <ExternalLink className="w-4 h-4" /> Abrir
          </button>
          {canDelete && (
            <button
              onClick={() => { setMenu(false); if (confirm(`¿Eliminar «${a.title}»?`)) del.mutateAsync(a.id).catch(onErr); }}
              className="w-full flex items-center gap-2 px-3 py-2 text-sm text-red-400 hover:bg-white/5"
            ><Trash2 className="w-4 h-4" /> Eliminar</button>
          )}
        </div>
      )}
    </div>
  );
}

function AddLinkForm({ orderId, onDone }: { orderId: number; onDone: () => void }) {
  const onErr = useErr();
  const add = useAddLink();
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const submit = async () => {
    try { await add.mutateAsync({ orderId, url: url.trim(), title: title.trim() || undefined }); onDone(); }
    catch (e) { onErr(e); }
  };
  return (
    <div className="px-4 py-2 space-y-2">
      <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" inputMode="url"
        className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-slate-100 text-sm focus:outline-none focus:border-blue-500" />
      <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Título (ej. PLANNER 3D IKEA)"
        className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-slate-100 text-sm focus:outline-none focus:border-blue-500" />
      <div className="flex gap-2 justify-end">
        <button onClick={onDone} className="px-3 py-1.5 text-sm text-slate-400">Cancelar</button>
        <button onClick={() => void submit()} disabled={!url.trim() || add.isPending} className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-sm disabled:opacity-40">Añadir enlace</button>
      </div>
    </div>
  );
}

// ── Vista principal ──────────────────────────────────────────────────────────

export function WorkOrderView({ id, onClose, onEdit }: { id: number; onClose: () => void; onEdit: (o: WorkOrderDetail) => void }) {
  const onErr = useErr();
  const { toast } = useToast();
  const { data: o, isLoading, error } = useWorkOrder(id);
  const { data: meta } = useTrabajosMeta();
  const canManage = !!meta?.canManage;
  const canExecute = !!meta?.canExecute;

  const [open, setOpen] = useState({ checklists: true, links: true, files: true, activity: true });
  const toggle = (k: keyof typeof open) => setOpen((s) => ({ ...s, [k]: !s[k] }));
  const [addingLink, setAddingLink] = useState(false);
  const [menu, setMenu] = useState(false);
  const [comment, setComment] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);

  const upload = useUploadFile();
  const addComment = useAddComment();
  const addChecklist = useAddChecklist();
  const updateOrder = useUpdateOrder();
  const deleteOrder = useDeleteOrder();

  const onFiles = async (files: FileList | null) => {
    if (!files?.length || !o) return;
    for (const file of Array.from(files)) {
      try { await upload.mutateAsync({ orderId: o.id, file }); }
      catch (e) { onErr(e); }
    }
    if (fileRef.current) fileRef.current.value = "";
    if (cameraRef.current) cameraRef.current.value = "";
  };

  const setStatus = async (status: string) => {
    if (!o) return;
    try { await updateOrder.mutateAsync({ id: o.id, patch: { status } }); }
    catch (e) {
      if (e instanceof TrabajosApiError && e.code === "checklist_incomplete") {
        const n = Number(e.body["open"] ?? 0);
        if (canManage && confirm(`Quedan ${n} tarea${n === 1 ? "" : "s"} sin marcar. ¿Completar la ficha igualmente?`)) {
          await updateOrder.mutateAsync({ id: o.id, patch: { status, force: true } }).catch(onErr);
        } else if (!canManage) {
          toast({ title: `Quedan ${n} tarea${n === 1 ? "" : "s"} sin marcar.`, variant: "destructive" });
        }
      } else onErr(e);
    }
  };

  const sendComment = async () => {
    if (!o || !comment.trim()) return;
    try { await addComment.mutateAsync({ orderId: o.id, text: comment.trim() }); setComment(""); }
    catch (e) { onErr(e); }
  };

  const statusOptions = canManage ? WORK_STATUSES : FIELD_STATUSES;
  const links = o?.attachments.filter((a) => a.kind === "link") ?? [];
  const files = o?.attachments.filter((a) => a.kind === "file") ?? [];
  const contactName = o?.client?.name ?? o?.guestName ?? null;
  const contactPhone = o?.client?.phone ?? o?.guestPhone ?? null;
  const allDone = !!o && o.checklists.length > 0 && o.checklists.every((c) => c.items.every((i) => i.done));

  return (
    <div className="fixed inset-0 z-50 bg-black/70 md:flex md:items-center md:justify-center md:p-6" role="dialog" aria-modal="true">
      <div className="h-dvh md:h-[90vh] w-full md:max-w-xl bg-[#0b0c10] md:rounded-2xl overflow-hidden flex flex-col md:border md:border-white/10">
        {/* Barra superior */}
        <div className="flex items-center justify-between px-3 py-3 border-b border-white/5 shrink-0">
          <button onClick={onClose} className="w-10 h-10 rounded-full bg-white/10 flex items-center justify-center text-slate-200" aria-label="Cerrar">
            <X className="w-5 h-5" />
          </button>
          <span className="flex-1 mx-3 truncate text-center font-semibold text-slate-100">{o?.title ?? ""}</span>
          <div className="relative">
            <button onClick={() => setMenu(!menu)} className="w-10 h-10 rounded-full bg-white/10 flex items-center justify-center text-slate-200" aria-label="Más opciones">
              <MoreHorizontal className="w-5 h-5" />
            </button>
            {menu && o && (
              <div className="absolute right-0 top-12 z-20 bg-slate-800 border border-white/10 rounded-lg shadow-xl py-1 min-w-[190px]">
                {canManage && (
                  <button onClick={() => { setMenu(false); onEdit(o); }} className="w-full flex items-center gap-2 px-3 py-2 text-sm text-slate-200 hover:bg-white/5">
                    <Pencil className="w-4 h-4" /> Editar ficha
                  </button>
                )}
                <button
                  onClick={() => { setMenu(false); void navigator.clipboard?.writeText(window.location.href).then(() => toast({ title: "Enlace copiado" })); }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-sm text-slate-200 hover:bg-white/5"
                ><Link2 className="w-4 h-4" /> Copiar enlace</button>
                {canManage && (
                  <button
                    onClick={async () => {
                      setMenu(false);
                      if (!confirm(`¿Eliminar la ficha «${o.title}»? No se puede deshacer.`)) return;
                      try { await deleteOrder.mutateAsync(o.id); onClose(); } catch (e) { onErr(e); }
                    }}
                    className="w-full flex items-center gap-2 px-3 py-2 text-sm text-red-400 hover:bg-white/5"
                  ><Trash2 className="w-4 h-4" /> Eliminar ficha</button>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto overscroll-contain">
          {isLoading && <div className="flex justify-center py-20"><Loader2 className="w-6 h-6 animate-spin text-slate-500" /></div>}
          {error && <p className="p-6 text-center text-red-400">{(error as Error).message}</p>}

          {o && (
            <>
              {/* Cabecera */}
              <header className="px-4 pt-4 pb-5 bg-[#111318] border-b border-white/5">
                <div className="flex items-start gap-2">
                  <span className={`mt-1 w-5 h-5 rounded shrink-0 flex items-center justify-center ${o.status === "completado" ? "bg-emerald-500" : "border-2 border-slate-500"}`}>
                    {o.status === "completado" && <CheckSquare className="w-4 h-4 text-white" />}
                  </span>
                  <h1 className="text-2xl font-bold text-white leading-tight break-words">{o.title}</h1>
                </div>

                {o.team && (
                  <p className="mt-3 text-xs font-bold tracking-wide uppercase flex items-center gap-2" style={{ color: o.team.color }}>
                    <span className="w-2.5 h-2.5 rounded-full" style={{ background: o.team.color }} /> {o.team.name}
                  </p>
                )}

                <div className="mt-2 space-y-1.5">
                  <p className="flex items-center gap-2 text-slate-300 text-sm">
                    <Clock className="w-4 h-4 text-slate-500 shrink-0" />
                    <span className="font-semibold">{fmtTime(o.scheduledAt)}</span>
                    <span className="text-slate-500">{o.scheduledAt ? fmtWhen(o.scheduledAt).split(",")[0] : "Sin programar"}</span>
                    {o.durationMin ? <span className="text-slate-500">· {o.durationMin} min</span> : null}
                  </p>
                  {o.address && (
                    <a href={mapsUrl(o.address)} target="_blank" rel="noopener noreferrer" className="flex items-start gap-2 text-sm text-blue-300 underline-offset-2 hover:underline">
                      <MapPin className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" /> {o.address}
                    </a>
                  )}
                  {contactName && (
                    <p className="flex items-center gap-2 text-sm text-slate-300">
                      <User className="w-4 h-4 text-slate-500 shrink-0" /> {contactName}
                      {!o.client && <span className="text-[10px] uppercase tracking-wide text-slate-500 border border-white/10 rounded px-1">invitado</span>}
                      {contactPhone && (
                        <a href={`tel:${contactPhone}`} className="ml-auto flex items-center gap-1 text-blue-300"><Phone className="w-4 h-4" /> Llamar</a>
                      )}
                    </p>
                  )}
                </div>

                {/* Estado */}
                <div className="mt-4 flex items-center gap-2 flex-wrap">
                  <span className={`text-xs px-2.5 py-1 rounded-full border font-medium ${STATUS_STYLE[o.status] ?? ""}`}>{STATUS_LABEL[o.status] ?? o.status}</span>
                  {canExecute && (
                    <select
                      value=""
                      onChange={(e) => { if (e.target.value) void setStatus(e.target.value); }}
                      className="bg-white/5 border border-white/10 rounded-lg px-2 py-1 text-xs text-slate-300 focus:outline-none"
                      aria-label="Cambiar estado"
                    >
                      <option value="">Cambiar estado…</option>
                      {statusOptions.filter((s) => s !== o.status).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
                    </select>
                  )}
                  {canExecute && allDone && o.status !== "completado" && (
                    <button onClick={() => void setStatus("completado")} className="text-xs px-3 py-1 rounded-full bg-emerald-600 text-white font-medium">
                      Marcar como completado
                    </button>
                  )}
                </div>

                {o.notes && <p className="mt-4 text-sm text-slate-300 whitespace-pre-wrap bg-white/5 rounded-lg p-3">{o.notes}</p>}
              </header>

              {/* Checklists */}
              <Section
                icon={CheckSquare} title="Checklists" open={open.checklists} onToggle={() => toggle("checklists")}
                right={canManage ? (
                  <button
                    onClick={() => { const t = prompt("Nombre del checklist", "Checklist"); if (t !== null) addChecklist.mutateAsync({ orderId: o.id, title: t || "Checklist" }).catch(onErr); }}
                    className="p-1 text-slate-400 hover:text-white" aria-label="Añadir checklist"
                  ><Plus className="w-5 h-5" /></button>
                ) : undefined}
              >
                {o.checklists.length === 0
                  ? <p className="px-4 text-sm text-slate-500">Sin checklist.</p>
                  : <div className="space-y-4">{o.checklists.map((c) => <ChecklistBlock key={c.id} cl={c} canExecute={canExecute} canManage={canManage} />)}</div>}
              </Section>

              {/* Adjuntos de enlace */}
              <Section
                icon={Link2} title="Adjuntos de enlace" open={open.links} onToggle={() => toggle("links")}
                right={canExecute ? <button onClick={() => setAddingLink(true)} className="p-1 text-slate-400 hover:text-white" aria-label="Añadir enlace"><Plus className="w-5 h-5" /></button> : undefined}
              >
                {addingLink && <AddLinkForm orderId={o.id} onDone={() => setAddingLink(false)} />}
                {links.length === 0 && !addingLink && <p className="px-4 text-sm text-slate-500">Sin enlaces.</p>}
                <div className="divide-y divide-white/5">
                  {links.map((a) => <AttachmentRow key={a.id} a={a} canDelete={canManage || a.uploadedBy === meta?.userId} />)}
                </div>
              </Section>

              {/* Adjuntos de archivo */}
              <Section
                icon={FileText} title="Adjuntos de archivo" open={open.files} onToggle={() => toggle("files")}
                right={canExecute ? (
                  <>
                    <button onClick={() => cameraRef.current?.click()} className="p-1 text-slate-400 hover:text-white" aria-label="Hacer foto"><Camera className="w-5 h-5" /></button>
                    <button onClick={() => fileRef.current?.click()} className="p-1 text-slate-400 hover:text-white" aria-label="Subir archivo"><Plus className="w-5 h-5" /></button>
                  </>
                ) : undefined}
              >
                <input ref={fileRef} type="file" accept="application/pdf,image/*" multiple className="hidden" onChange={(e) => void onFiles(e.target.files)} />
                <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => void onFiles(e.target.files)} />
                {upload.isPending && <p className="px-4 py-2 text-sm text-slate-400 flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Subiendo…</p>}
                {files.length === 0 && !upload.isPending && <p className="px-4 text-sm text-slate-500">Sin archivos. Sube fotos del trabajo o PDFs de medidas.</p>}
                <div className="divide-y divide-white/5">
                  {files.map((a) => <AttachmentRow key={a.id} a={a} canDelete={canManage || a.uploadedBy === meta?.userId} />)}
                </div>
              </Section>

              {/* Actividad */}
              <Section icon={ListChecks} title="Actividad" open={open.activity} onToggle={() => toggle("activity")}>
                {canExecute && (
                  <div className="px-4 pb-3 flex gap-2">
                    <input
                      value={comment} onChange={(e) => setComment(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") void sendComment(); }}
                      placeholder="Escribe un comentario…"
                      className="flex-1 bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-slate-100 text-sm focus:outline-none focus:border-blue-500"
                    />
                    <button onClick={() => void sendComment()} disabled={!comment.trim() || addComment.isPending} className="px-3 rounded-lg bg-blue-600 text-white disabled:opacity-40" aria-label="Enviar comentario">
                      <Send className="w-4 h-4" />
                    </button>
                  </div>
                )}
                <ul className="px-4 space-y-4">
                  {o.activity.map((a) => {
                    const who = a.actorName ?? a.actorEmail ?? "Sistema";
                    const isComment = a.action === "comment";
                    return (
                      <li key={a.id} className="flex gap-3">
                        <span className="w-5 shrink-0 pt-0.5 text-slate-500">
                          {isComment ? <User className="w-4 h-4" /> : a.action.startsWith("attachment") ? <Paperclip className="w-4 h-4" /> : <CheckSquare className="w-4 h-4" />}
                        </span>
                        <div className="min-w-0">
                          <p className="text-[15px] text-slate-200 leading-snug">
                            <span className="font-semibold">{who}</span> {activityText(a)}
                          </p>
                          {isComment && <p className="mt-1 text-sm text-slate-200 bg-white/5 rounded-lg px-3 py-2 whitespace-pre-wrap break-words">{String(a.payload["text"] ?? "")}</p>}
                          <p className="text-xs text-slate-500 mt-0.5">{timeAgo(a.createdAt)}</p>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </Section>
              <div className="h-10" />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
