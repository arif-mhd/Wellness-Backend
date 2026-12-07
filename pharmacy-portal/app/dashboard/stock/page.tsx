"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useAccountRole } from "@/hooks/useAccountRole";
import { useCountryConfig } from "@/components/CountryConfigContext";
import { apiFetch } from "@/lib/apiFetch";
import { fileKind, readSpreadsheet, StockRow, brandFromRowName } from "@/lib/stockFile";

// The catalogue lists COMPOSITIONS (no brands). For each one the pharmacy
// ticks, it says which brand(s) it sells and at what price(s) — more than one
// brand of the same composition is fine, each is its own listing.
interface CatalogListing { listingId: string | null; brandName: string | null; manufacturer: string | null; price: number | null; numberOfTablets: string | null; inStock: boolean }
interface CatalogItem {
  id: string; name: string; strength: string | null; form: string | null; category: string;
  requiresPrescription: boolean; selected: boolean; listings: CatalogListing[];
}
// What the pharmacy enters per listing: its brand, its price, and the units in
// one pack. `listingId` is set once it's been saved; `clientKey` is a stable
// local id for React/row-editing purposes and is never sent to the server.
interface Entry { clientKey: string; listingId?: string; brandName: string; price: string; packSize: string }
let clientKeySeq = 0;
const newClientKey = () => `new-${++clientKeySeq}`;
const blankEntry = (): Entry => ({ clientKey: newClientKey(), brandName: "", price: "", packSize: "" });
interface MedicineRequest {
  id: string; name: string; strength: string | null; price: number | null; numberOfTablets?: string | null;
  status: "pending" | "approved" | "merged" | "rejected"; adminNote: string | null; createdAt: string;
}
interface Unmatched extends StockRow { priceText: string }
type Match = "exact" | "fuzzy";

const label = (r: { name: string; strength: string | null }) => `${r.name}${r.strength ? " " + r.strength : ""}`;
// Styles below are copied from the rest of the portal (inventory, orders) so this page looks the same.
const btnPrimary = "px-5 py-2.5 bg-gradient-to-r from-[#8AA0FF] to-[#5476FC] text-white rounded-xl font-medium text-[13px] shadow-[0_4px_10px_rgba(84,118,252,0.25)] hover:shadow-[0_6px_14px_rgba(84,118,252,0.35)] transition-all disabled:opacity-60 disabled:cursor-not-allowed disabled:hover:shadow-[0_4px_10px_rgba(84,118,252,0.25)]";
const btnGhost = "text-[12px] font-medium text-[#5476FC] hover:text-[#3F5FD6] transition-colors";
const card = "bg-white rounded-xl p-6 border border-[#EBEEF5] shadow-sm";
const tableCard = "bg-white rounded-xl border border-[#EBEEF5] shadow-sm overflow-hidden";
const fieldInput = "w-full bg-[#F5F7FB] text-[#24292E] placeholder-[#9EA5AD] text-sm rounded-lg px-3 py-2.5 outline-none border border-transparent focus:border-[#5476FC]/50 focus:bg-white transition-all";
const cellInput = "w-full bg-[#F5F7FB] text-[#24292E] placeholder-[#9EA5AD] text-[13px] rounded-lg px-3 py-2 outline-none border border-transparent focus:border-[#5476FC]/50 focus:bg-white transition-all";
const invalidInput = "!border-[#FCA5A5] !bg-[#FEF2F2]";
const selectCls = "bg-[#F5F7FB] text-[#3D4B5A] text-xs font-medium rounded-lg px-3 py-2.5 outline-none border border-transparent focus:border-[#5476FC]/50 hover:bg-[#EBEEF5] transition-colors cursor-pointer";
const th = "px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider";
const pill = "inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium border tracking-wide";
const checkbox = "w-4 h-4 accent-[#5476FC] cursor-pointer";

const REQUEST_STYLE: Record<MedicineRequest["status"], string> = {
  pending: "bg-amber-50 text-amber-700 border-amber-100",
  approved: "bg-green-50 text-green-700 border-green-100",
  merged: "bg-blue-50 text-blue-700 border-blue-100",
  rejected: "bg-red-50 text-red-700 border-red-100",
};
const REQUEST_TEXT: Record<MedicineRequest["status"], string> = {
  pending: "Waiting for review", approved: "Added to catalogue", merged: "Matched to an existing composition", rejected: "Rejected",
};

const validPrice = (t: string) => t.trim() !== "" && Number.isFinite(Number(t)) && Number(t) >= 0;

export default function StockPage() {
  const router = useRouter();
  const { role } = useAccountRole();
  const { currency } = useCountryConfig();

  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  // Brand + price listings the pharmacy has entered, per ticked composition —
  // more than one listing per composition is normal now.
  const [entries, setEntries] = useState<Map<string, Entry[]>>(new Map());
  const [savedSnapshot, setSavedSnapshot] = useState("[]");
  const [matchInfo, setMatchInfo] = useState<Map<string, Match>>(new Map());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [search, setSearch] = useState("");
  const [view, setView] = useState<"all" | "ticked" | "unticked" | "review" | "noprice">("all");
  const [categoryFilter, setCategoryFilter] = useState("all");

  const [uploading, setUploading] = useState(false);
  const [uploadMsg, setUploadMsg] = useState<{ type: "ok" | "error"; text: string } | null>(null);
  const [unmatched, setUnmatched] = useState<Unmatched[]>([]);
  const [toRequest, setToRequest] = useState<Set<number>>(new Set());
  const [requesting, setRequesting] = useState(false);
  const [requests, setRequests] = useState<MedicineRequest[]>([]);

  // Request one medicine by hand (the upload only covers what is in a file).
  const blankRequest = { name: "", strength: "", form: "", price: "", packSize: "", rx: false, note: "" };
  const [reqForm, setReqForm] = useState(blankRequest);
  const [reqSending, setReqSending] = useState(false);
  const [reqMsg, setReqMsg] = useState<{ type: "ok" | "error"; text: string } | null>(null);

  // Patients are matched to the nearest pharmacy, so a pharmacy with no map
  // location is never offered to anyone. Warn clearly rather than fail silently.
  const [hasLocation, setHasLocation] = useState<boolean | null>(null);
  useEffect(() => {
    apiFetch("/api/pharmacy/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d?.pharmacy) setHasLocation(typeof d.pharmacy.coordinates?.lat === "number"); })
      .catch(() => {});
  }, []);

  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ type: "ok" | "error"; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => { if (role === "lab") router.replace("/dashboard/inventory"); }, [role, router]);

  const snapshotOf = (map: Map<string, Entry[]>) =>
    JSON.stringify(
      [...map.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, rows]) => [id, rows.map((e) => [e.listingId ?? "", e.brandName.trim(), e.price.trim(), e.packSize.trim()])])
    );

  const load = useCallback(async () => {
    setLoadError("");
    try {
      const [cRes, rRes] = await Promise.all([apiFetch("/api/pharmacy/inventory/catalogue"), apiFetch("/api/pharmacy/inventory/requests")]);
      if (!cRes.ok) throw new Error(`Couldn't load the medicine list (${cRes.status}).`);
      const items: CatalogItem[] = (await cRes.json()).medicines ?? [];
      setCatalog(items);
      const map = new Map<string, Entry[]>();
      items.filter((m) => m.selected).forEach((m) => map.set(
        m.id,
        m.listings.map((l) => ({
          clientKey: newClientKey(),
          listingId: l.listingId ?? undefined,
          brandName: l.brandName ?? "",
          price: l.price !== null ? String(l.price) : "",
          packSize: l.numberOfTablets ?? "",
        }))
      ));
      setEntries(map);
      setSavedSnapshot(snapshotOf(map));
      if (rRes.ok) setRequests((await rRes.json()).requests ?? []);
    } catch (e: any) {
      setLoadError(e.message ?? "Couldn't load.");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const dirty = useMemo(() => snapshotOf(entries) !== savedSnapshot, [entries, savedSnapshot]);
  // A "ref" for an invalid row: its listingId if saved, else its catalogId (a
  // new, unsaved listing has no listingId yet to tell it apart from a sibling).
  const missingPrice = useMemo(
    () => [...entries.entries()].flatMap(([id, rows]) => rows.filter((e) => !validPrice(e.price)).map((e) => e.listingId ?? id)),
    [entries]
  );

  // Warn before leaving with changes that aren't saved yet.
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);

  const categories = useMemo(
    () => [...new Set(catalog.map((m) => m.category).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    [catalog]
  );

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog.filter((m) => {
      if (categoryFilter !== "all" && m.category !== categoryFilter) return false;
      const rows = entries.get(m.id);
      const ticked = !!rows?.length;
      if (view === "ticked" && !ticked) return false;
      if (view === "unticked" && ticked) return false;
      if (view === "review" && matchInfo.get(m.id) !== "fuzzy") return false;
      if (view === "noprice" && !(ticked && rows!.some((e) => missingPrice.includes(e.listingId ?? m.id)))) return false;
      const brands = rows?.map((e) => e.brandName).join(" ") ?? "";
      return !q || `${m.name} ${m.strength ?? ""} ${m.form ?? ""} ${m.category} ${brands}`.toLowerCase().includes(q);
    });
  }, [catalog, search, view, categoryFilter, entries, matchInfo, missingPrice]);

  // Tick a never-ticked composition (one blank listing) / untick one entirely
  // (removes every listing it has).
  function toggle(id: string) {
    setEntries((prev) => {
      const next = new Map(prev);
      if (next.has(id)) next.delete(id); else next.set(id, [blankEntry()]);
      return next;
    });
  }
  function addListing(id: string) {
    setEntries((prev) => {
      const next = new Map(prev);
      next.set(id, [...(prev.get(id) ?? []), blankEntry()]);
      return next;
    });
  }
  // Removing the last listing of a composition unticks it, same as the checkbox.
  function removeListing(id: string, clientKey: string) {
    setEntries((prev) => {
      const next = new Map(prev);
      const rows = (prev.get(id) ?? []).filter((e) => e.clientKey !== clientKey);
      if (rows.length) next.set(id, rows); else next.delete(id);
      return next;
    });
  }
  function setEntry(id: string, clientKey: string, patch: Partial<Entry>) {
    setEntries((prev) => {
      const next = new Map(prev);
      next.set(id, (prev.get(id) ?? []).map((e) => (e.clientKey === clientKey ? { ...e, ...patch } : e)));
      return next;
    });
  }
  function setShown(on: boolean) {
    setEntries((prev) => {
      const next = new Map(prev);
      shown.forEach((m) => { if (on) { if (!next.has(m.id)) next.set(m.id, [blankEntry()]); } else next.delete(m.id); });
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
      const nextEntries = new Map(entries);
      const byId = new Map(catalog.map((c) => [c.id, c]));
      for (const m of data.matched as { match: Match; catalogId: string; row: StockRow }[]) {
        // An exact match elsewhere in the file outranks a fuzzy one.
        if (info.get(m.catalogId) !== "exact") info.set(m.catalogId, m.match);
        const comp = byId.get(m.catalogId);
        // What the file calls it is this pharmacy's brand (unless it is just the composition name).
        const brand = comp ? brandFromRowName(m.row.name, comp.name) : "";
        const price = typeof m.row.price === "number" ? String(m.row.price) : "";
        const packSize = m.row.packSize ?? "";
        const rows = [...(nextEntries.get(m.catalogId) ?? [])];
        // The same brand matched again (e.g. the file lists it twice, or a
        // re-upload) updates that listing; a different brand is a new one.
        const idx = rows.findIndex((e) => e.brandName.trim().toLowerCase() === brand.trim().toLowerCase());
        if (idx >= 0) rows[idx] = { ...rows[idx], price: rows[idx].price || price, packSize: rows[idx].packSize || packSize };
        else rows.push({ ...blankEntry(), brandName: brand, price, packSize });
        nextEntries.set(m.catalogId, rows);
      }
      setMatchInfo(info);
      setEntries(nextEntries);
      const missing = ((data.unmatched ?? []) as StockRow[]).map((r) => ({ ...r, priceText: typeof r.price === "number" ? String(r.price) : "" }));
      setUnmatched(missing);
      setToRequest(new Set(missing.map((_, i) => i)));
      const fuzzy = (data.matched as { match: Match }[]).filter((m) => m.match === "fuzzy").length;
      const noPrice = [...nextEntries.values()].flat().filter((e) => !validPrice(e.price)).length;
      setUploadMsg({
        type: "ok",
        text:
          `Read ${rows.length} medicines: ${data.matched.length} found in the catalogue and ticked` +
          (fuzzy ? ` (${fuzzy} to double-check)` : "") +
          `, ${missing.length} not in the catalogue.` +
          (noPrice ? ` Enter your price for the ${noPrice} ticked medicine${noPrice === 1 ? "" : "s"} that ${noPrice === 1 ? "has" : "have"} none, then save.` : " Review the list below, then save."),
      });
      setView(noPrice ? "noprice" : fuzzy ? "review" : "all");
    } catch (e: any) {
      setUploadMsg({ type: "error", text: e.message ?? "Couldn't read that file." });
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  const requestable = unmatched.filter((_, i) => toRequest.has(i));
  const requestMissingPrice = requestable.filter((r) => !validPrice(r.priceText)).length;

  async function requestMissing() {
    if (!requestable.length) return;
    if (requestMissingPrice) {
      setUploadMsg({ type: "error", text: "Enter your price for each medicine you want to request." });
      return;
    }
    setRequesting(true);
    try {
      const res = await apiFetch("/api/pharmacy/inventory/requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: requestable.map((r) => ({ name: r.name, strength: r.strength, form: r.form, price: Number(r.priceText), numberOfTablets: r.packSize || null })) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "Couldn't send the requests.");
      setUploadMsg({
        type: "ok",
        text: `Sent ${data.created} request${data.created === 1 ? "" : "s"} to the admin` +
          (data.alreadyRequested ? `, ${data.alreadyRequested} already requested` : "") +
          (data.alreadyInCatalogue?.length ? `, ${data.alreadyInCatalogue.length} already in the catalogue (tick them in the list)` : "") + ".",
      });
      setUnmatched([]);
      setToRequest(new Set());
      const rRes = await apiFetch("/api/pharmacy/inventory/requests");
      if (rRes.ok) setRequests((await rRes.json()).requests ?? []);
    } catch (e: any) {
      setUploadMsg({ type: "error", text: e.message });
    } finally {
      setRequesting(false);
    }
  }

  async function sendRequest() {
    setReqMsg(null);
    if (!reqForm.name.trim()) { setReqMsg({ type: "error", text: "Enter the medicine name." }); return; }
    if (!validPrice(reqForm.price)) { setReqMsg({ type: "error", text: "Enter your price for this medicine." }); return; }
    setReqSending(true);
    try {
      const res = await apiFetch("/api/pharmacy/inventory/requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: [{
            name: reqForm.name.trim(), strength: reqForm.strength.trim() || null, form: reqForm.form.trim() || null,
            price: Number(reqForm.price), numberOfTablets: reqForm.packSize.trim() || null,
            requiresPrescription: reqForm.rx, note: reqForm.note.trim() || null,
          }],
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "Couldn't send the request.");
      if (data.alreadyInCatalogue?.length) {
        setReqMsg({ type: "ok", text: "That medicine is already in the catalogue — tick it in the list below and enter your brand and price." });
      } else if (data.alreadyRequested) {
        setReqMsg({ type: "ok", text: "You've already requested this one. It is waiting for the admin." });
      } else if (data.invalid) {
        setReqMsg({ type: "error", text: "Check the price and pack size (it needs a number, e.g. 10 or \"10 Tablets\")." });
        return;
      } else {
        setReqMsg({ type: "ok", text: "Sent to the admin. Once it is added you'll find it in your list, already ticked." });
        setReqForm(blankRequest);
      }
      const rRes = await apiFetch("/api/pharmacy/inventory/requests");
      if (rRes.ok) setRequests((await rRes.json()).requests ?? []);
    } catch (e: any) {
      setReqMsg({ type: "error", text: e.message });
    } finally {
      setReqSending(false);
    }
  }

  async function save() {
    if (missingPrice.length) {
      setSaveMsg({ type: "error", text: `Enter your price for ${missingPrice.length} ticked medicine${missingPrice.length === 1 ? "" : "s"} before saving.` });
      setView("noprice");
      return;
    }
    setSaving(true);
    setSaveMsg(null);
    try {
      const res = await apiFetch("/api/pharmacy/inventory/selection", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: [...entries.entries()].flatMap(([catalogId, rows]) => rows.map((e) => ({
            catalogId, listingId: e.listingId, brandName: e.brandName.trim() || null, price: Number(e.price), numberOfTablets: e.packSize.trim() || null,
          }))),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "Couldn't save.");
      setMatchInfo(new Map());
      setSaveMsg({ type: "ok", text: `Saved. You stock ${entries.size} medicines (${data.added} added, ${data.removed} removed).` });
      await load();
    } catch (e: any) {
      setSaveMsg({ type: "error", text: e.message });
    } finally {
      setSaving(false);
    }
  }

  const reviewCount = [...matchInfo.values()].filter((m) => m === "fuzzy").length;

  return (
    <div className="px-8 pb-12 font-outfit animate-fade-in">
      {/* Header */}
      <div className="flex flex-col gap-1 mb-8 mt-2">
        <span className="text-[#707070] font-normal text-sm tracking-[-0.28px]">
          {entries.size} of {catalog.length} compositions ticked
        </span>
        <h1 className="text-[#383F45] font-normal text-[32px] leading-none tracking-[-0.64px]">My Stock</h1>
        <p className="text-sm text-[#676E76] mt-3 max-w-2xl">
          The list is by composition (what is in the medicine). Tick the ones you stock, then enter the brand you
          sell it under, the units in one pack (so prescriptions are converted into the right number of packs) and
          your own price. Upload a stock list and we’ll tick the matching medicines and fill in
          brands and prices from your file.
        </p>
      </div>

      {loadError && (
        <div className="mb-6 px-4 py-3 bg-[#FEE2E2] border border-[#FCA5A5] rounded-xl text-sm text-[#F25252]">{loadError}</div>
      )}

      {hasLocation === false && (
        <div className="mb-6 px-4 py-3 bg-[#FEE2E2] border border-[#FCA5A5] rounded-xl text-sm text-[#F25252] flex flex-col md:flex-row md:items-center justify-between gap-3">
          <p>
            <span className="font-medium">Patients can't find your distributor yet.</span> Orders go to the nearest distributor, and yours has no
            map location, so none of your medicines will be offered until you set one.
          </p>
          <Link href="/dashboard/settings" className="shrink-0 px-4 py-2 bg-white border border-[#FCA5A5] text-[#F25252] rounded-lg text-[13px] font-medium hover:bg-[#FEF2F2] transition-all">
            Set location
          </Link>
        </div>
      )}

      {/* Upload */}
      <div className={`${card} mb-6`}>
        <h2 className="text-base font-medium text-[#383F45]">Upload your stock list</h2>
        <p className="text-xs text-[#676E76] mt-1 mb-4">
          Excel (.xlsx), CSV, PDF or a photo. Include the medicine name (brand is fine), strength and your price if you have them.
        </p>
        <input ref={fileRef} type="file" accept=".xlsx,.csv,.pdf,image/png,image/jpeg,image/webp" className="hidden"
          onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />
        <button onClick={() => fileRef.current?.click()} disabled={uploading || loading} className={btnPrimary}>
          {uploading ? "Reading your file…" : "Choose file"}
        </button>
        {uploadMsg && (
          <p className={`text-[13px] mt-4 ${uploadMsg.type === "ok" ? "text-[#1FAF65]" : "text-[#F25252]"}`}>{uploadMsg.text}</p>
        )}

        {unmatched.length > 0 && (
          <div className="mt-6 border-t border-[#EBEEF5] pt-5">
            <h3 className="text-sm font-medium text-[#383F45]">Not in our catalogue ({unmatched.length})</h3>
            <p className="text-xs text-[#676E76] mt-1 mb-3">
              Request these and the admin will review and add the composition. Your brand and price carry over. Untick any that aren’t real medicines.
            </p>
            <div className="max-h-64 overflow-y-auto border border-[#EBEEF5] rounded-xl divide-y divide-[#EBEEF5]">
              {unmatched.map((r, i) => (
                <div key={i} className="flex items-center gap-3 px-4 py-2.5 text-[13px] text-[#383F45] hover:bg-[#F8FAFC] transition-colors">
                  <input type="checkbox" className={checkbox} checked={toRequest.has(i)}
                    onChange={() => setToRequest((p) => { const n = new Set(p); n.has(i) ? n.delete(i) : n.add(i); return n; })} />
                  <span className="flex-1">
                    {label({ name: r.name, strength: r.strength ?? null })}{r.form ? <span className="text-[#9EA5AD]"> · {r.form}</span> : null}
                  </span>
                  <label className="flex items-center gap-1.5 text-xs text-[#676E76]">
                    {currency.symbol}
                    <input type="text" inputMode="decimal" placeholder="Price" value={r.priceText}
                      onChange={(e) => setUnmatched((prev) => prev.map((x, j) => (j === i ? { ...x, priceText: e.target.value } : x)))}
                      className={`${cellInput} w-24 ${toRequest.has(i) && !validPrice(r.priceText) ? invalidInput : ""}`} />
                  </label>
                </div>
              ))}
            </div>
            <button onClick={requestMissing} disabled={requesting || toRequest.size === 0} className={`${btnPrimary} mt-4`}>
              {requesting ? "Sending…" : `Request to add (${toRequest.size})`}
            </button>
          </div>
        )}
      </div>

      {/* Request a medicine that isn't in the catalogue */}
      <div className={`${card} mb-6`}>
        <h2 className="text-base font-medium text-[#383F45]">Can't find a medicine? Request it</h2>
        <p className="text-xs text-[#676E76] mt-1 mb-4">
          Enter it as you sell it (brand is fine) with your price. The admin will add the composition it contains, and it then shows up
          in your list, already ticked.
        </p>
        <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
          <input className={`${fieldInput} col-span-2`} placeholder="Medicine name *" value={reqForm.name} onChange={(e) => setReqForm({ ...reqForm, name: e.target.value })} />
          <input className={fieldInput} placeholder="Strength e.g. 500mg" value={reqForm.strength} onChange={(e) => setReqForm({ ...reqForm, strength: e.target.value })} />
          <input className={fieldInput} placeholder="Form e.g. Tablet" value={reqForm.form} onChange={(e) => setReqForm({ ...reqForm, form: e.target.value })} />
          <input className={fieldInput} placeholder="Pack size e.g. 10" value={reqForm.packSize} onChange={(e) => setReqForm({ ...reqForm, packSize: e.target.value })} />
          <input className={`${fieldInput} ${reqForm.price && !validPrice(reqForm.price) ? invalidInput : ""}`} inputMode="decimal" placeholder={`Your price (${currency.symbol}) *`} value={reqForm.price} onChange={(e) => setReqForm({ ...reqForm, price: e.target.value })} />
        </div>
        <div className="flex flex-wrap items-center gap-4 mt-3">
          <label className="flex items-center gap-2 text-[13px] text-[#383F45] cursor-pointer">
            <input type="checkbox" className={checkbox} checked={reqForm.rx} onChange={(e) => setReqForm({ ...reqForm, rx: e.target.checked })} />
            Needs a prescription
          </label>
          <input className={`${fieldInput} flex-1 min-w-[200px]`} placeholder="Note for the admin (optional)" value={reqForm.note} onChange={(e) => setReqForm({ ...reqForm, note: e.target.value })} />
          <button onClick={sendRequest} disabled={reqSending} className={btnPrimary}>{reqSending ? "Sending…" : "Send request"}</button>
        </div>
        {reqMsg && <p className={`text-[13px] mt-3 ${reqMsg.type === "ok" ? "text-[#1FAF65]" : "text-[#F25252]"}`}>{reqMsg.text}</p>}
      </div>

      {/* Filter and Search Action Row (same toolbar as Inventory) */}
      <div className="bg-white rounded-xl p-4 border border-[#EBEEF5] shadow-sm mb-6 flex flex-wrap items-center justify-between gap-4">
        <div className="relative flex-1 min-w-[280px]">
          <span className="absolute inset-y-0 left-4 flex items-center pointer-events-none">
            <svg width="15" height="15" viewBox="0 0 14 14" fill="none">
              <path d="M6.41667 11.0833C8.994 11.0833 11.0833 8.994 11.0833 6.41667C11.0833 3.83934 8.994 1.75 6.41667 1.75C3.83934 1.75 1.75 3.83934 1.75 6.41667C1.75 8.994 3.83934 11.0833 6.41667 11.0833Z" stroke="#3D4B5A" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M12.2504 12.2504L9.71289 9.71289" stroke="#3D4B5A" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <input type="text" placeholder="Search compositions, brands or categories..." value={search} onChange={(e) => setSearch(e.target.value)}
            className="w-full bg-[#F5F7FB] text-[#24292E] placeholder-[#9EA5AD] text-sm rounded-lg pl-11 pr-4 py-2.5 outline-none border border-transparent focus:border-[#5476FC]/50 focus:bg-white transition-all" />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} className={selectCls}>
            <option value="all">All categories</option>
            {categories.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <select value={view} onChange={(e) => setView(e.target.value as any)} className={selectCls}>
            <option value="all">All compositions</option>
            <option value="ticked">Ticked</option>
            <option value="unticked">Not ticked</option>
            <option value="noprice">Missing a price ({missingPrice.length})</option>
            <option value="review">To double-check ({reviewCount})</option>
          </select>
          <button onClick={() => setShown(true)} className={btnGhost}>Tick all shown</button>
          <button onClick={() => setShown(false)} className="text-[12px] font-medium text-[#676E76] hover:text-[#24292E] transition-colors">Clear shown</button>
        </div>
      </div>

      {/* Checklist */}
      {loading ? (
        <div className="flex-1 flex items-center justify-center min-h-[30vh]">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-[#5476FC]" />
        </div>
      ) : catalog.length === 0 ? (
        <div className="bg-white rounded-xl border border-[#EBEEF5] py-16 text-center text-sm text-[#676E76] shadow-sm">
          The medicine catalogue is empty. The admin needs to add compositions first.
        </div>
      ) : shown.length === 0 ? (
        <div className="bg-white rounded-xl border border-[#EBEEF5] py-16 text-center text-sm text-[#676E76] shadow-sm">No medicines match.</div>
      ) : (
        <div className={tableCard}>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#F8FAFC] border-b border-[#EBEEF5]">
                  <th className="pl-6 pr-2 py-4 w-12" />
                  <th className={th}>Composition</th>
                  <th className={th}>Form</th>
                  <th className={`${th} w-56`}>Brand</th>
                  <th className={`${th} w-40`}>Pack size</th>
                  <th className={`${th} w-36 text-right`}>Price ({currency.symbol})</th>
                  <th className="w-12" />
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EBEEF5]">
                {shown.map((m) => {
                  const rows = entries.get(m.id) ?? [];
                  const info = matchInfo.get(m.id);
                  const rowClass = `transition-colors hover:bg-[#F8FAFC] ${info === "fuzzy" ? "bg-amber-50/40" : ""}`;
                  const nameCell = (rowSpan: number) => (
                    <td className="px-6 py-3 text-sm text-[#383F45] font-medium cursor-pointer align-top" rowSpan={rowSpan} onClick={() => toggle(m.id)}>
                      {label(m)}
                      {m.requiresPrescription && <span className={`${pill} ml-2 text-amber-700 bg-amber-50 border-amber-100`}>Rx</span>}
                      {info === "exact" && <span className={`${pill} ml-2 text-green-700 bg-green-50 border-green-100`}>Matched from your file</span>}
                      {info === "fuzzy" && <span className={`${pill} ml-2 text-amber-700 bg-amber-50 border-amber-100`}>Check this</span>}
                    </td>
                  );
                  const formCell = (rowSpan: number) => <td className="px-6 py-3 text-xs text-[#676E76] align-top" rowSpan={rowSpan}>{m.form ?? "—"}</td>;
                  if (!rows.length) {
                    return (
                      <tr key={m.id} className={rowClass}>
                        <td className="pl-6 pr-2 py-3"><input type="checkbox" className={checkbox} checked={false} onChange={() => toggle(m.id)} /></td>
                        {nameCell(1)}
                        {formCell(1)}
                        <td className="px-6 py-3" colSpan={4}><span className="text-xs text-[#C0C6CF]">—</span></td>
                      </tr>
                    );
                  }
                  return (
                    <Fragment key={m.id}>
                      {rows.map((entry, i) => {
                        const priceBad = !validPrice(entry.price);
                        return (
                          <tr key={entry.clientKey} className={rowClass}>
                            {i === 0 && <td className="pl-6 pr-2 py-3 align-top" rowSpan={rows.length + 1}><input type="checkbox" className={checkbox} checked onChange={() => toggle(m.id)} /></td>}
                            {i === 0 && nameCell(rows.length + 1)}
                            {i === 0 && formCell(rows.length + 1)}
                            <td className="px-6 py-2.5">
                              <input type="text" placeholder="e.g. Panadol (optional)" value={entry.brandName}
                                onChange={(e) => setEntry(m.id, entry.clientKey, { brandName: e.target.value })} className={cellInput} />
                            </td>
                            <td className="px-6 py-2.5">
                              <input type="text" placeholder="e.g. 10 Tablets" value={entry.packSize}
                                onChange={(e) => setEntry(m.id, entry.clientKey, { packSize: e.target.value })} className={cellInput} />
                            </td>
                            <td className="px-6 py-2.5">
                              <input type="text" inputMode="decimal" placeholder="Price" value={entry.price}
                                onChange={(e) => setEntry(m.id, entry.clientKey, { price: e.target.value })}
                                className={`${cellInput} text-right ${priceBad ? invalidInput : ""}`} />
                            </td>
                            <td className="pr-4 py-2.5 text-center">
                              <button type="button" onClick={() => removeListing(m.id, entry.clientKey)} title="Remove this brand"
                                className="w-7 h-7 rounded-full text-[#9EA5AD] hover:text-[#F25252] hover:bg-[#FEE2E2] text-lg leading-none transition-colors">×</button>
                            </td>
                          </tr>
                        );
                      })}
                      <tr className={rowClass}>
                        <td colSpan={4} className="px-6 py-2">
                          <button type="button" onClick={() => addListing(m.id)} className={btnGhost}>+ Add another brand</button>
                        </td>
                      </tr>
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Requests */}
      {requests.length > 0 && (
        <div className={`${card} mt-6`}>
          <h2 className="text-base font-medium text-[#383F45] mb-3">Your requests to the admin</h2>
          <div className="divide-y divide-[#EBEEF5]">
            {requests.map((r) => (
              <div key={r.id} className="py-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-sm text-[#383F45] font-medium">
                    {label(r)}{typeof r.price === "number" ? <span className="text-[#9EA5AD] font-normal"> · {currency.symbol} {r.price}</span> : null}{r.numberOfTablets ? <span className="text-[#9EA5AD] font-normal"> · pack {r.numberOfTablets}</span> : null}
                  </p>
                  {r.status === "rejected" && r.adminNote && <p className="text-xs text-[#F25252] mt-0.5">{r.adminNote}</p>}
                </div>
                <span className={`${pill} ${REQUEST_STYLE[r.status]}`}>{REQUEST_TEXT[r.status]}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Save bar: stays at the bottom of the page area (inside the layout, never over the sidebar) */}
      <div className="sticky bottom-4 z-30 mt-6 flex justify-end pointer-events-none">
        <div className="pointer-events-auto bg-white border border-[#EBEEF5] shadow-[0_8px_24px_rgba(36,41,46,0.12)] rounded-xl px-5 py-3 flex items-center gap-4">
          <span className={`text-xs ${saveMsg?.type === "error" ? "text-[#F25252]" : dirty ? "text-amber-600" : "text-[#676E76]"}`}>
            {saveMsg ? saveMsg.text : dirty ? "You have unsaved changes" : "All changes saved"}
          </span>
          <button onClick={save} disabled={saving || !dirty} className={btnPrimary}>{saving ? "Saving…" : "Save stock"}</button>
        </div>
      </div>
    </div>
  );
}
