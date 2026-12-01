"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import ProtectedRoute from "@/components/ProtectedRoute";
import { apiFetch } from "@/lib/apiFetch";
import { useOrgCurrency } from "@/components/OrgCurrencyContext";
import { formatCurrency } from "@/lib/currency";
import { parseCsv, rowsToMedicines, CSV_TEMPLATE } from "./csv";

interface CatalogMedicine {
  id: string;
  name: string;
  strength: string | null;
  form: string | null;
  category: string;
  genericName: string | null;
  manufacturer: string | null;
  description: string | null;
  numberOfTablets: string | null;
  price: number;
  requiresPrescription: boolean;
  status: "active" | "retired";
}

const EMPTY = {
  name: "", strength: "", form: "", category: "", genericName: "", manufacturer: "",
  description: "", numberOfTablets: "", price: "", requiresPrescription: false,
};

const inputCls = "w-full border border-slate-200 rounded-xl px-3 py-2.5 text-[13px] focus:outline-none focus:ring-2 focus:ring-blue-100";
const primaryBtn = "bg-gradient-to-b from-[#8AA0FF] to-[#5476FC] text-white text-[13px] font-semibold px-6 py-3 rounded-xl whitespace-nowrap shadow-[0_4px_10px_rgba(84,118,252,0.2)] disabled:opacity-60";

export default function MedicineCatalogPage() {
  const { currencyForOrg } = useOrgCurrency();
  const currency = currencyForOrg();

  const [medicines, setMedicines] = useState<CatalogMedicine[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [rxFilter, setRxFilter] = useState<"all" | "rx" | "otc">("all");
  const [showRetired, setShowRetired] = useState(false);

  const [form, setForm] = useState({ ...EMPTY });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");

  const [importMsg, setImportMsg] = useState("");
  const [importing, setImporting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  async function load() {
    setLoading(true);
    setError("");
    try {
      const res = await apiFetch(`/api/admin/catalogue?includeRetired=${showRetired}`);
      if (!res.ok) throw new Error(`Couldn't load the catalogue (${res.status}).`);
      setMedicines((await res.json()).medicines ?? []);
    } catch (e: any) {
      setError(e.message ?? "Couldn't load the catalogue.");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [showRetired]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return medicines.filter((m) => {
      if (rxFilter === "rx" && !m.requiresPrescription) return false;
      if (rxFilter === "otc" && m.requiresPrescription) return false;
      return !q || `${m.name} ${m.strength ?? ""} ${m.category} ${m.genericName ?? ""}`.toLowerCase().includes(q);
    });
  }, [medicines, search, rxFilter]);

  function openNew() {
    setForm({ ...EMPTY });
    setEditingId(null);
    setFormError("");
    setShowForm(true);
  }

  function openEdit(m: CatalogMedicine) {
    setForm({
      name: m.name, strength: m.strength ?? "", form: m.form ?? "", category: m.category,
      genericName: m.genericName ?? "", manufacturer: m.manufacturer ?? "", description: m.description ?? "",
      numberOfTablets: m.numberOfTablets ?? "", price: String(m.price), requiresPrescription: m.requiresPrescription,
    });
    setEditingId(m.id);
    setFormError("");
    setShowForm(true);
  }

  async function save() {
    setFormError("");
    if (!form.name.trim()) { setFormError("Name is required."); return; }
    const price = Number(form.price);
    if (form.price === "" || !Number.isFinite(price) || price < 0) { setFormError("Enter a valid price."); return; }
    setSaving(true);
    try {
      const res = await apiFetch(editingId ? `/api/admin/catalogue/${editingId}` : "/api/admin/catalogue", {
        method: editingId ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...form, price }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setFormError(data.error ?? "Couldn't save."); return; }
      setShowForm(false);
      await load();
    } finally {
      setSaving(false);
    }
  }

  async function setStatus(m: CatalogMedicine, status: "active" | "retired") {
    if (status === "retired" && !window.confirm(`Retire ${m.name}? It will show as out of stock for every pharmacy.`)) return;
    const res = await apiFetch(`/api/admin/catalogue/${m.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
    if (!res.ok) { setError((await res.json().catch(() => ({}))).error ?? "Couldn't update."); return; }
    await load();
  }

  async function onFile(file: File) {
    setImportMsg("");
    setImporting(true);
    try {
      const { medicines: rows, problems } = rowsToMedicines(parseCsv(await file.text()));
      if (!rows.length) { setImportMsg(problems[0] ?? "No medicines found in that file."); return; }
      const res = await apiFetch("/api/admin/catalogue/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ medicines: rows }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setImportMsg(data.error ?? "Import failed."); return; }
      const bad = (data.invalid ?? []) as { row: number; error: string }[];
      setImportMsg(
        `Added ${data.created}, skipped ${data.skipped} already in the catalogue` +
          (bad.length ? `, ${bad.length} invalid (${bad.slice(0, 3).map((b) => `row ${b.row}: ${b.error}`).join("; ")}${bad.length > 3 ? "…" : ""})` : "") +
          (problems.length ? `. ${problems.length} row(s) in the file were unreadable.` : ".")
      );
      await load();
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  function downloadTemplate() {
    const url = URL.createObjectURL(new Blob([CSV_TEMPLATE], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "medicine-catalog-template.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <ProtectedRoute>
      <div className="w-full pb-12 font-sans flex flex-col gap-6">
        <div className="flex items-start sm:items-center justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-[28px] font-medium text-[#1e293b] tracking-tight">Medicine Catalog</h1>
            <p className="text-[13px] text-slate-500 mt-1 max-w-2xl">
              The central list of medicines. You set the price; pharmacies only tick which ones they stock, and
              patients are served by the nearest pharmacy that has the medicine.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <input
              ref={fileRef}
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])}
            />
            <button
              onClick={() => fileRef.current?.click()}
              disabled={importing}
              className="border border-slate-200 bg-white text-slate-700 text-[13px] font-semibold px-5 py-3 rounded-xl disabled:opacity-60"
            >
              {importing ? "Importing…" : "Import CSV"}
            </button>
            <button onClick={openNew} className={primaryBtn}>Add Medicine</button>
          </div>
        </div>

        {importMsg && (
          <div className="rounded-xl bg-blue-50 border border-blue-100 text-[12px] text-slate-700 px-4 py-3 flex justify-between gap-4">
            <span>{importMsg}</span>
            <button onClick={() => setImportMsg("")} className="text-slate-400 hover:text-slate-600">Dismiss</button>
          </div>
        )}
        <p className="text-[11px] text-slate-400 -mt-3">
          CSV columns: name, strength, form, category, price, requiresPrescription (yes/no).{" "}
          <button onClick={downloadTemplate} className="text-[#5476FC] hover:underline">Download template</button>. Excel
          files: save as CSV first.
        </p>

        <div className="flex items-center gap-3 flex-wrap">
          <input
            type="text"
            placeholder="Search medicines..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full max-w-sm pl-4 pr-4 py-2.5 rounded-full border border-slate-100 bg-white text-[13px] focus:outline-none focus:ring-2 focus:ring-blue-100 shadow-sm"
          />
          <select
            value={rxFilter}
            onChange={(e) => setRxFilter(e.target.value as any)}
            className="border border-slate-100 bg-white rounded-full px-4 py-2.5 text-[13px] shadow-sm"
          >
            <option value="all">All medicines</option>
            <option value="rx">Prescription only</option>
            <option value="otc">No prescription</option>
          </select>
          <label className="flex items-center gap-2 text-[12px] text-slate-500">
            <input type="checkbox" checked={showRetired} onChange={(e) => setShowRetired(e.target.checked)} />
            Show retired
          </label>
          <span className="text-[12px] text-slate-400 ml-auto">{filtered.length} of {medicines.length}</span>
        </div>

        {error && <p className="text-[13px] text-red-500">{error}</p>}

        <div className="bg-white rounded-[2rem] shadow-[0_2px_12px_rgba(0,0,0,0.03)] border border-slate-100 p-7">
          {loading ? (
            <div className="flex items-center justify-center py-16">
              <div className="w-8 h-8 border-2 border-[#6A8BFF] border-t-transparent rounded-full animate-spin" />
            </div>
          ) : filtered.length === 0 ? (
            <p className="text-center text-[13px] text-slate-400 py-12">
              {medicines.length ? "No medicines match." : "No medicines yet. Add one or import a CSV."}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-100 text-[12px] font-semibold text-slate-800">
                    <th className="pb-4 pl-2">Medicine</th>
                    <th className="pb-4 text-center">Form</th>
                    <th className="pb-4 text-center">Category</th>
                    <th className="pb-4 text-center">Prescription</th>
                    <th className="pb-4 text-center">Price</th>
                    <th className="pb-4 text-center">Status</th>
                    <th className="pb-4" />
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((m) => (
                    <tr key={m.id} className="border-b border-slate-50 last:border-0">
                      <td className="py-4 pl-2 text-[13px] font-semibold text-slate-800">
                        {m.name}{m.strength ? ` ${m.strength}` : ""}
                      </td>
                      <td className="py-4 text-[12px] text-slate-500 text-center">{m.form ?? "—"}</td>
                      <td className="py-4 text-[12px] text-slate-500 text-center">{m.category}</td>
                      <td className="py-4 text-[12px] text-center">{m.requiresPrescription ? "Required" : "No"}</td>
                      <td className="py-4 text-[12px] text-slate-800 text-center">{formatCurrency(m.price, currency)}</td>
                      <td className={`py-4 text-[12px] font-medium text-center ${m.status === "active" ? "text-[#1FAF65]" : "text-slate-400"}`}>
                        {m.status === "active" ? "Active" : "Retired"}
                      </td>
                      <td className="py-4 text-right whitespace-nowrap">
                        <button onClick={() => openEdit(m)} className="text-[12px] font-medium text-[#5476FC] hover:underline mr-4">Edit</button>
                        <button
                          onClick={() => setStatus(m, m.status === "active" ? "retired" : "active")}
                          className="text-[12px] font-medium text-slate-500 hover:underline"
                        >
                          {m.status === "active" ? "Retire" : "Reactivate"}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {showForm && (
          <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4" onClick={() => setShowForm(false)}>
            <div className="bg-white rounded-[2rem] w-full max-w-xl p-7 max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
              <h2 className="text-[18px] font-medium text-[#1e293b] mb-5">{editingId ? "Edit medicine" : "Add medicine"}</h2>
              <div className="grid grid-cols-2 gap-4">
                <label className="col-span-2 text-[12px] text-slate-600">Name *
                  <input className={inputCls} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
                </label>
                <label className="text-[12px] text-slate-600">Strength
                  <input className={inputCls} placeholder="500mg" value={form.strength} onChange={(e) => setForm({ ...form, strength: e.target.value })} />
                </label>
                <label className="text-[12px] text-slate-600">Form
                  <input className={inputCls} placeholder="Tablet" value={form.form} onChange={(e) => setForm({ ...form, form: e.target.value })} />
                </label>
                <label className="text-[12px] text-slate-600">Category
                  <input className={inputCls} placeholder="Prescription / Over the counter" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} />
                </label>
                <label className="text-[12px] text-slate-600">Price ({currency.code}) *
                  <input className={inputCls} type="number" min="0" step="0.01" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} />
                </label>
                <label className="text-[12px] text-slate-600">Generic name
                  <input className={inputCls} value={form.genericName} onChange={(e) => setForm({ ...form, genericName: e.target.value })} />
                </label>
                <label className="text-[12px] text-slate-600">Manufacturer
                  <input className={inputCls} value={form.manufacturer} onChange={(e) => setForm({ ...form, manufacturer: e.target.value })} />
                </label>
                <label className="text-[12px] text-slate-600">Pack size
                  <input className={inputCls} placeholder="15 Tablets" value={form.numberOfTablets} onChange={(e) => setForm({ ...form, numberOfTablets: e.target.value })} />
                </label>
                <label className="flex items-center gap-2 text-[13px] text-slate-700 self-end pb-2">
                  <input type="checkbox" checked={form.requiresPrescription} onChange={(e) => setForm({ ...form, requiresPrescription: e.target.checked })} />
                  Prescription required
                </label>
                <label className="col-span-2 text-[12px] text-slate-600">Description
                  <textarea className={inputCls} rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
                </label>
              </div>
              {editingId && (
                <p className="text-[11px] text-slate-400 mt-3">Saving updates the price and details at every pharmacy that stocks this medicine.</p>
              )}
              {formError && <p className="text-[13px] text-red-500 mt-3">{formError}</p>}
              <div className="flex justify-end gap-3 mt-6">
                <button onClick={() => setShowForm(false)} className="text-[13px] text-slate-500 px-4">Cancel</button>
                <button onClick={save} disabled={saving} className={primaryBtn}>{saving ? "Saving…" : "Save"}</button>
              </div>
            </div>
          </div>
        )}
      </div>
    </ProtectedRoute>
  );
}
