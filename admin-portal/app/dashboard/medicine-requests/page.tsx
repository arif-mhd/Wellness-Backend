"use client";

import { useEffect, useState } from "react";
import ProtectedRoute from "@/components/ProtectedRoute";
import { apiFetch } from "@/lib/apiFetch";
import { useOrgCurrency } from "@/components/OrgCurrencyContext";

interface MedicineRequest {
  id: string;
  pharmacyId: string;
  pharmacyName: string | null;
  name: string;
  strength: string | null;
  form: string | null;
  category: string | null;
  requiresPrescription: boolean;
  note: string | null;
  /** The pharmacy's own price for it. Carried over when the request is approved or merged. */
  price: number | null;
  numberOfTablets?: string | null;
  status: "pending" | "approved" | "merged" | "rejected";
  resolvedCatalogId: string | null;
  adminNote: string | null;
  createdAt: string;
}

interface CatalogOption { id: string; name: string; strength: string | null }

type Tab = "pending" | "approved" | "merged" | "rejected";
type Action = { id: string; kind: "approve" | "merge" | "reject" } | null;

const inputCls = "w-full border border-slate-200 rounded-xl px-3 py-2.5 text-[13px] focus:outline-none focus:ring-2 focus:ring-blue-100";
const label = (r: { name: string; strength: string | null }) => `${r.name}${r.strength ? " " + r.strength : ""}`;

// Closest existing catalogue items to a request, to suggest a merge: shares the
// leading word of the name (a spelling variant or the same drug at another strength).
function suggestions(req: MedicineRequest, catalog: CatalogOption[]): CatalogOption[] {
  const first = req.name.trim().toLowerCase().split(/\s+/)[0];
  if (!first || first.length < 3) return [];
  return catalog.filter((c) => c.name.toLowerCase().includes(first)).slice(0, 8);
}

export default function MedicineRequestsPage() {
  const { currencyForOrg } = useOrgCurrency();
  const currency = currencyForOrg();

  const [tab, setTab] = useState<Tab>("pending");
  const [requests, setRequests] = useState<MedicineRequest[]>([]);
  const [catalog, setCatalog] = useState<CatalogOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [action, setAction] = useState<Action>(null);
  const [composition, setComposition] = useState("");
  const [strength, setStrength] = useState("");
  const [form, setForm] = useState("");
  const [rx, setRx] = useState(false);
  const [mergeId, setMergeId] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");

  async function load() {
    setLoading(true);
    setError("");
    try {
      const [rRes, cRes] = await Promise.all([
        apiFetch(`/api/admin/catalogue/requests/list?status=${tab}`),
        apiFetch("/api/admin/catalogue"),
      ]);
      if (!rRes.ok) throw new Error(`Couldn't load requests (${rRes.status}).`);
      setRequests((await rRes.json()).requests ?? []);
      if (cRes.ok) setCatalog((await cRes.json()).medicines ?? []);
    } catch (e: any) {
      setError(e.message ?? "Couldn't load requests.");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [tab]);

  function open(req: MedicineRequest, kind: "approve" | "merge" | "reject") {
    setAction({ id: req.id, kind });
    // The request carries the name the pharmacy sells it as (usually a brand); the
    // admin enters the composition it stands for.
    setComposition("");
    setStrength(req.strength ?? "");
    setForm(req.form ?? "");
    setRx(req.requiresPrescription);
    setMergeId(suggestions(req, catalog)[0]?.id ?? "");
    setReason("");
    setActionError("");
  }

  async function submit(req: MedicineRequest) {
    if (!action) return;
    setActionError("");
    let body: any;
    if (action.kind === "approve") {
      if (!composition.trim()) { setActionError("Enter the composition (the generic name, not the brand)."); return; }
      body = { name: composition.trim(), strength: strength.trim() || null, form: form.trim() || null, requiresPrescription: rx };
    } else if (action.kind === "merge") {
      if (!mergeId) { setActionError("Pick the catalogue medicine this is the same as."); return; }
      body = { catalogId: mergeId };
    } else {
      if (!reason.trim()) { setActionError("Give the distributor a reason."); return; }
      body = { reason: reason.trim() };
    }
    setBusy(true);
    try {
      const res = await apiFetch(`/api/admin/catalogue/requests/${req.pharmacyId}/${req.id}/${action.kind}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setActionError(data.error ?? "That didn't work."); return; }
      setAction(null);
      await load();
    } finally {
      setBusy(false);
    }
  }

  const tabs: { key: Tab; text: string }[] = [
    { key: "pending", text: "Pending" },
    { key: "approved", text: "Added" },
    { key: "merged", text: "Merged" },
    { key: "rejected", text: "Rejected" },
  ];

  return (
    <ProtectedRoute>
      <div className="w-full pb-12 font-sans flex flex-col gap-6">
        <div>
          <h1 className="text-[28px] font-medium text-[#1e293b] tracking-tight">Medicine Requests</h1>
          <p className="text-[13px] text-slate-500 mt-1 max-w-2xl">
            Medicines a distributor stocks that are not in the central catalog. Add the composition it contains, merge it
            into a composition you already list (for example a brand of it), or reject it. The distributor keeps its own
            brand and price.
          </p>
        </div>

        <div className="flex gap-2">
          {tabs.map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={`px-5 py-2 rounded-full text-[13px] font-semibold ${tab === t.key ? "bg-[#6A8BFF] text-white" : "bg-white border border-slate-100 text-slate-500"}`}
            >
              {t.text}
            </button>
          ))}
        </div>

        {error && <p className="text-[13px] text-red-500">{error}</p>}

        {loading ? (
          <div className="flex items-center justify-center py-16">
            <div className="w-8 h-8 border-2 border-[#6A8BFF] border-t-transparent rounded-full animate-spin" />
          </div>
        ) : requests.length === 0 ? (
          <div className="bg-white rounded-[2rem] border border-slate-100 p-12 text-center text-[13px] text-slate-400">
            {tab === "pending" ? "No pending requests." : "Nothing here."}
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {requests.map((r) => {
              const active = action?.id === r.id ? action : null;
              const resolved = catalog.find((c) => c.id === r.resolvedCatalogId);
              return (
                <div key={r.id} className="bg-white rounded-[2rem] shadow-[0_2px_12px_rgba(0,0,0,0.03)] border border-slate-100 p-6">
                  <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
                    <div>
                      <p className="text-[15px] font-semibold text-slate-800">
                        {label(r)}
                        {r.requiresPrescription && <span className="ml-2 text-[11px] font-medium text-amber-600 bg-amber-50 rounded-full px-2 py-0.5">Prescription</span>}
                      </p>
                      <p className="text-[12px] text-slate-500 mt-1">
                        Requested by {r.pharmacyName ?? "a distributor"} · {new Date(r.createdAt).toLocaleDateString()}
                        {r.form ? ` · ${r.form}` : ""}{r.category ? ` · ${r.category}` : ""}
                      </p>
                      <p className="text-[12px] text-slate-500 mt-0.5">
                        Sold by the distributor as “{r.name}”{r.price !== null && r.price !== undefined ? ` at ${r.price} ${currency.code}` : " (no price given — ask them to resend)"}{r.numberOfTablets ? ` · pack of ${r.numberOfTablets}` : ""}
                      </p>
                      {r.note && <p className="text-[12px] text-slate-500 mt-1">“{r.note}”</p>}
                      {r.status === "approved" && <p className="text-[12px] text-[#1FAF65] mt-2">Added to the catalog{resolved ? ` as ${label(resolved)}` : ""}.</p>}
                      {r.status === "merged" && <p className="text-[12px] text-slate-600 mt-2">Merged into {resolved ? label(resolved) : "an existing medicine"}.</p>}
                      {r.status === "rejected" && <p className="text-[12px] text-red-500 mt-2">Rejected{r.adminNote ? `: ${r.adminNote}` : "."}</p>}
                    </div>
                    {r.status === "pending" && (
                      <div className="flex gap-2 shrink-0">
                        <button onClick={() => open(r, "approve")} className="px-4 py-2 rounded-xl text-[12px] font-semibold bg-[#6A8BFF] text-white">Add composition</button>
                        <button onClick={() => open(r, "merge")} className="px-4 py-2 rounded-xl text-[12px] font-semibold border border-slate-200 text-slate-700">Merge</button>
                        <button onClick={() => open(r, "reject")} className="px-4 py-2 rounded-xl text-[12px] font-semibold border border-red-100 text-red-500">Reject</button>
                      </div>
                    )}
                  </div>

                  {active && (
                    <div className="mt-5 border-t border-slate-100 pt-5 flex flex-col gap-3 max-w-xl">
                      {active.kind === "approve" && (
                        <>
                          <label className="text-[12px] text-slate-600">Composition (generic name) *
                            <input className={inputCls} placeholder={`What is in “${r.name}”? e.g. Paracetamol`} value={composition} onChange={(e) => setComposition(e.target.value)} />
                          </label>
                          <div className="grid grid-cols-2 gap-3">
                            <label className="text-[12px] text-slate-600">Strength
                              <input className={inputCls} value={strength} onChange={(e) => setStrength(e.target.value)} />
                            </label>
                            <label className="text-[12px] text-slate-600">Form
                              <input className={inputCls} value={form} onChange={(e) => setForm(e.target.value)} />
                            </label>
                          </div>
                          <label className="flex items-center gap-2 text-[13px] text-slate-700">
                            <input type="checkbox" checked={rx} onChange={(e) => setRx(e.target.checked)} />
                            Prescription required
                          </label>
                          <p className="text-[11px] text-slate-400">
                            The composition is added to the catalog and stocked for {r.pharmacyName ?? "the distributor"} straight away,
                            sold as “{r.name}”{r.price !== null && r.price !== undefined ? ` at ${r.price} ${currency.code}` : ""}.
                          </p>
                        </>
                      )}
                      {active.kind === "merge" && (
                        <label className="text-[12px] text-slate-600">Same composition as
                          <select className={inputCls} value={mergeId} onChange={(e) => setMergeId(e.target.value)}>
                            <option value="">Choose a catalog medicine…</option>
                            {suggestions(r, catalog).length > 0 && (
                              <optgroup label="Close matches">
                                {suggestions(r, catalog).map((c) => <option key={c.id} value={c.id}>{label(c)}</option>)}
                              </optgroup>
                            )}
                            <optgroup label="All medicines">
                              {catalog.map((c) => <option key={`all-${c.id}`} value={c.id}>{label(c)}</option>)}
                            </optgroup>
                          </select>
                        </label>
                      )}
                      {active.kind === "reject" && (
                        <label className="text-[12px] text-slate-600">Reason (shown to the distributor) *
                          <textarea className={inputCls} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
                        </label>
                      )}
                      {actionError && <p className="text-[13px] text-red-500">{actionError}</p>}
                      <div className="flex gap-3">
                        <button onClick={() => submit(r)} disabled={busy} className="px-5 py-2.5 rounded-xl text-[13px] font-semibold bg-[#6A8BFF] text-white disabled:opacity-60">
                          {busy ? "Saving…" : "Confirm"}
                        </button>
                        <button onClick={() => setAction(null)} className="text-[13px] text-slate-500">Cancel</button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </ProtectedRoute>
  );
}
