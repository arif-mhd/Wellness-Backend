"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAccountRole } from "@/hooks/useAccountRole";
import { useCountryConfig } from "@/components/CountryConfigContext";
import { formatCurrency } from "@/lib/currency";
import { apiFetch } from "@/lib/apiFetch";
import { fileKind, readSpreadsheet, StockRow } from "@/lib/stockFile";

interface CatalogItem {
  id: string; name: string; strength: string | null; form: string | null; category: string;
  requiresPrescription: boolean; price: number; selected: boolean;
}
interface MedicineRequest {
  id: string; name: string; strength: string | null; status: "pending" | "approved" | "merged" | "rejected";
  adminNote: string | null; createdAt: string;
}
type Match = "exact" | "fuzzy";

const label = (r: { name: string; strength: string | null }) => `${r.name}${r.strength ? " " + r.strength : ""}`;
const btnPrimary = "px-5 py-2.5 bg-gradient-to-r from-[#8AA0FF] to-[#5476FC] text-white rounded-xl font-medium text-[13px] shadow-[0_4px_10px_rgba(84,118,252,0.25)] disabled:opacity-60";
const card = "bg-white rounded-xl p-6 border border-[#EBEEF5] shadow-sm";

const REQUEST_STYLE: Record<MedicineRequest["status"], string> = {
  pending: "bg-amber-50 text-amber-700 border-amber-100",
  approved: "bg-green-50 text-green-700 border-green-100",
  merged: "bg-blue-50 text-blue-700 border-blue-100",
  rejected: "bg-red-50 text-red-700 border-red-100",
};
const REQUEST_TEXT: Record<MedicineRequest["status"], string> = {
  pending: "Waiting for review", approved: "Added to catalogue", merged: "Matched to an existing medicine", rejected: "Rejected",
};

export default function StockPage() {
  const router = useRouter();
  const { role } = useAccountRole();
  const { currency } = useCountryConfig();

  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saved, setSaved] = useState<Set<string>>(new Set());
  const [matchInfo, setMatchInfo] = useState<Map<string, Match>>(new Map());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [search, setSearch] = useState("");
  const [view, setView] = useState<"all" | "ticked" | "unticked" | "review">("all");

  const [uploading, setUploading] = useState(false);
  const [uploadMsg, setUploadMsg] = useState<{ type: "ok" | "error"; text: string } | null>(null);
  const [unmatched, setUnmatched] = useState<StockRow[]>([]);
  const [toRequest, setToRequest] = useState<Set<number>>(new Set());
  const [requesting, setRequesting] = useState(false);
  const [requests, setRequests] = useState<MedicineRequest[]>([]);

  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ type: "ok" | "error"; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => { if (role === "lab") router.replace("/dashboard/inventory"); }, [role, router]);

  const load = useCallback(async () => {
    setLoadError("");
    try {
      const [cRes, rRes] = await Promise.all([apiFetch("/api/pharmacy/inventory/catalogue"), apiFetch("/api/pharmacy/inventory/requests")]);
      if (!cRes.ok) throw new Error(`Couldn't load the medicine list (${cRes.status}).`);
      const items: CatalogItem[] = (await cRes.json()).medicines ?? [];
      setCatalog(items);
      const ticked = new Set(items.filter((m) => m.selected).map((m) => m.id));
      setSelected(ticked);
      setSaved(new Set(ticked));
      if (rRes.ok) setRequests((await rRes.json()).requests ?? []);
    } catch (e: any) {
      setLoadError(e.message ?? "Couldn't load.");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const dirty = useMemo(() => selected.size !== saved.size || [...selected].some((id) => !saved.has(id)), [selected, saved]);

  // Warn before leaving with ticks that aren't saved yet.
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog.filter((m) => {
      if (view === "ticked" && !selected.has(m.id)) return false;
      if (view === "unticked" && selected.has(m.id)) return false;
      if (view === "review" && matchInfo.get(m.id) !== "fuzzy") return false;
      return !q || `${m.name} ${m.strength ?? ""} ${m.category}`.toLowerCase().includes(q);
    });
  }, [catalog, search, view, selected, matchInfo]);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }
  function setShown(on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      shown.forEach((m) => (on ? next.add(m.id) : next.delete(m.id)));
      return next;
    });
  }

  async function onFile(file: File) {
    setUploadMsg(null);
    setSaveMsg(null);
    const kind = fileKind(file);
    if (kind === "unsupported") {
      setUploadMsg({ type: "error", text: "Upload an Excel (.xlsx), CSV, PDF or photo of your stock list. For an old .xls file, save it as .xlsx first." });
      return;
    }
    setUploading(true);
    try {
      let rows: StockRow[];
      if (kind === "spreadsheet") {
        rows = await readSpreadsheet(file);
      } else {
        const fd = new FormData();
        fd.append("file", file);
        const res = await apiFetch("/api/pharmacy/inventory/read-stock-file", { method: "POST", body: fd });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error ?? `Couldn't read that file (${res.status}).`);
        rows = data.rows;
      }
      if (!rows.length) throw new Error("No medicines found in that file.");
      if (rows.length > 5000) throw new Error("That file has more than 5000 medicines. Please split it.");

      const res = await apiFetch("/api/pharmacy/inventory/match", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rows }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `Couldn't match your medicines (${res.status}).`);

      const info = new Map<string, Match>(matchInfo);
      const add: string[] = [];
      for (const m of data.matched as { match: Match; catalogId: string }[]) {
        // An exact match elsewhere in the file outranks a fuzzy one.
        if (info.get(m.catalogId) !== "exact") info.set(m.catalogId, m.match);
        add.push(m.catalogId);
      }
      setMatchInfo(info);
      setSelected((prev) => new Set([...prev, ...add]));
      const missing = (data.unmatched ?? []) as StockRow[];
      setUnmatched(missing);
      setToRequest(new Set(missing.map((_, i) => i)));
      const fuzzy = (data.matched as { match: Match }[]).filter((m) => m.match === "fuzzy").length;
      setUploadMsg({
        type: "ok",
        text:
          `Read ${rows.length} medicines: ${data.matched.length} found in the catalogue and ticked` +
          (fuzzy ? ` (${fuzzy} to double-check)` : "") +
          `, ${missing.length} not in the catalogue. Review the list below, then save.`,
      });
      setView(fuzzy ? "review" : "all");
    } catch (e: any) {
      setUploadMsg({ type: "error", text: e.message ?? "Couldn't read that file." });
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function requestMissing() {
    const items = unmatched.filter((_, i) => toRequest.has(i));
    if (!items.length) return;
    setRequesting(true);
    try {
      const res = await apiFetch("/api/pharmacy/inventory/requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "Couldn't send the requests.");
      setUploadMsg({
        type: "ok",
        text: `Sent ${data.created} request${data.created === 1 ? "" : "s"} to the admin` +
          (data.alreadyRequested ? `, ${data.alreadyRequested} already requested` : "") + ".",
      });
      setUnmatched([]);
      setToRequest(new Set());
      await load2();
    } catch (e: any) {
      setUploadMsg({ type: "error", text: e.message });
    } finally {
      setRequesting(false);
    }
  }
  // Refresh just the requests list (leaves unsaved ticks alone).
  async function load2() {
    const rRes = await apiFetch("/api/pharmacy/inventory/requests");
    if (rRes.ok) setRequests((await rRes.json()).requests ?? []);
  }

  async function save() {
    setSaving(true);
    setSaveMsg(null);
    try {
      const res = await apiFetch("/api/pharmacy/inventory/selection", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ catalogIds: [...selected] }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "Couldn't save.");
      setSaved(new Set(selected));
      setMatchInfo(new Map());
      setSaveMsg({ type: "ok", text: `Saved. You stock ${selected.size} medicines (${data.added} added, ${data.removed} removed).` });
    } catch (e: any) {
      setSaveMsg({ type: "error", text: e.message });
    } finally {
      setSaving(false);
    }
  }

  const reviewCount = [...matchInfo.values()].filter((m) => m === "fuzzy").length;

  return (
    <div className="w-full pb-24">
      <div className="flex flex-col gap-1 mb-6 mt-2">
        <span className="text-[#707070] text-sm">{selected.size} of {catalog.length} catalogue medicines ticked</span>
        <h1 className="text-[#383F45] font-normal text-[32px] leading-none tracking-[-0.64px]">My Stock</h1>
        <p className="text-[13px] text-[#676E76] mt-2 max-w-2xl">
          Tick the medicines your pharmacy stocks. Prices are set centrally, so you only choose what you carry. Upload a
          stock list and we’ll tick the matching medicines for you.
        </p>
      </div>

      {loadError && <p className="text-[13px] text-red-500 mb-4">{loadError}</p>}

      {/* Upload */}
      <div className={`${card} mb-6`}>
        <h2 className="text-[16px] font-medium text-[#383F45]">Upload your stock list</h2>
        <p className="text-[12px] text-[#676E76] mt-1 mb-4">Excel (.xlsx), CSV, PDF or a photo. Include the medicine name, and strength if you have it.</p>
        <input ref={fileRef} type="file" accept=".xlsx,.csv,.pdf,image/png,image/jpeg,image/webp" className="hidden"
          onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />
        <button onClick={() => fileRef.current?.click()} disabled={uploading || loading} className={btnPrimary}>
          {uploading ? "Reading your file…" : "Choose file"}
        </button>
        {uploadMsg && (
          <p className={`text-[13px] mt-4 ${uploadMsg.type === "ok" ? "text-[#1FAF65]" : "text-red-500"}`}>{uploadMsg.text}</p>
        )}

        {unmatched.length > 0 && (
          <div className="mt-6 border-t border-[#EBEEF5] pt-5">
            <h3 className="text-[14px] font-medium text-[#383F45]">Not in our catalogue ({unmatched.length})</h3>
            <p className="text-[12px] text-[#676E76] mt-1 mb-3">
              Request these and the admin will review and add them with a price. Untick any that aren’t real medicines.
            </p>
            <div className="max-h-56 overflow-y-auto border border-[#EBEEF5] rounded-lg divide-y divide-[#F2F4F8]">
              {unmatched.map((r, i) => (
                <label key={i} className="flex items-center gap-3 px-4 py-2.5 text-[13px] text-[#383F45] cursor-pointer">
                  <input type="checkbox" checked={toRequest.has(i)}
                    onChange={() => setToRequest((p) => { const n = new Set(p); n.has(i) ? n.delete(i) : n.add(i); return n; })} />
                  {label({ name: r.name, strength: r.strength ?? null })}{r.form ? <span className="text-[#9AA3AE]"> · {r.form}</span> : null}
                </label>
              ))}
            </div>
            <button onClick={requestMissing} disabled={requesting || toRequest.size === 0} className={`${btnPrimary} mt-4`}>
              {requesting ? "Sending…" : `Request to add (${toRequest.size})`}
            </button>
          </div>
        )}
      </div>

      {/* Checklist */}
      <div className={card}>
        <div className="flex flex-wrap items-center gap-3 mb-4">
          <input type="text" placeholder="Search medicines…" value={search} onChange={(e) => setSearch(e.target.value)}
            className="flex-1 min-w-[220px] px-4 py-2.5 rounded-lg border border-[#EBEEF5] text-[13px] focus:outline-none focus:ring-2 focus:ring-blue-100" />
          <select value={view} onChange={(e) => setView(e.target.value as any)}
            className="px-3 py-2.5 rounded-lg border border-[#EBEEF5] text-[13px] bg-white">
            <option value="all">All medicines</option>
            <option value="ticked">Ticked</option>
            <option value="unticked">Not ticked</option>
            <option value="review">To double-check ({reviewCount})</option>
          </select>
          <button onClick={() => setShown(true)} className="text-[12px] text-[#5476FC] hover:underline">Tick all shown</button>
          <button onClick={() => setShown(false)} className="text-[12px] text-slate-500 hover:underline">Clear shown</button>
        </div>

        {loading ? (
          <div className="flex justify-center py-16"><div className="w-8 h-8 border-2 border-[#6A8BFF] border-t-transparent rounded-full animate-spin" /></div>
        ) : catalog.length === 0 ? (
          <p className="text-center text-[13px] text-slate-400 py-12">The medicine catalogue is empty. The admin needs to add medicines first.</p>
        ) : shown.length === 0 ? (
          <p className="text-center text-[13px] text-slate-400 py-12">No medicines match.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#EBEEF5] text-[12px] font-medium text-[#676E76]">
                  <th className="pb-3 w-10" />
                  <th className="pb-3">Medicine</th>
                  <th className="pb-3">Form</th>
                  <th className="pb-3">Prescription</th>
                  <th className="pb-3 text-right">Price</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((m) => {
                  const info = matchInfo.get(m.id);
                  return (
                    <tr key={m.id} onClick={() => toggle(m.id)}
                      className={`border-b border-[#F7F8FA] cursor-pointer hover:bg-[#FAFBFF] ${info === "fuzzy" ? "bg-amber-50/40" : ""}`}>
                      <td className="py-3"><input type="checkbox" checked={selected.has(m.id)} onChange={() => toggle(m.id)} onClick={(e) => e.stopPropagation()} /></td>
                      <td className="py-3 text-[13px] text-[#383F45] font-medium">
                        {label(m)}
                        {info === "exact" && <span className="ml-2 text-[10px] font-medium text-green-700 bg-green-50 border border-green-100 rounded-full px-2 py-0.5">Matched from your file</span>}
                        {info === "fuzzy" && <span className="ml-2 text-[10px] font-medium text-amber-700 bg-amber-50 border border-amber-100 rounded-full px-2 py-0.5">Check this</span>}
                      </td>
                      <td className="py-3 text-[12px] text-[#676E76]">{m.form ?? "—"}</td>
                      <td className="py-3 text-[12px] text-[#676E76]">{m.requiresPrescription ? "Required" : "—"}</td>
                      <td className="py-3 text-[12px] text-[#383F45] text-right">{formatCurrency(m.price, currency)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Requests */}
      {requests.length > 0 && (
        <div className={`${card} mt-6`}>
          <h2 className="text-[16px] font-medium text-[#383F45] mb-3">Your requests to the admin</h2>
          <div className="divide-y divide-[#F2F4F8]">
            {requests.map((r) => (
              <div key={r.id} className="py-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-[13px] text-[#383F45] font-medium">{label(r)}</p>
                  {r.status === "rejected" && r.adminNote && <p className="text-[12px] text-red-500">{r.adminNote}</p>}
                </div>
                <span className={`text-[11px] font-medium border rounded-full px-2.5 py-0.5 ${REQUEST_STYLE[r.status]}`}>{REQUEST_TEXT[r.status]}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Save bar */}
      <div className="fixed bottom-0 left-0 right-0 lg:left-[inherit] z-30 pointer-events-none">
        <div className="max-w-[1400px] mx-auto px-6 pb-5 flex justify-end">
          <div className="pointer-events-auto bg-white border border-[#EBEEF5] shadow-lg rounded-xl px-5 py-3 flex items-center gap-4">
            <span className={`text-[12px] ${saveMsg?.type === "error" ? "text-red-500" : dirty ? "text-amber-600" : "text-[#676E76]"}`}>
              {saveMsg ? saveMsg.text : dirty ? "You have unsaved changes" : "All changes saved"}
            </span>
            <button onClick={save} disabled={saving || !dirty} className={btnPrimary}>{saving ? "Saving…" : "Save stock"}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
