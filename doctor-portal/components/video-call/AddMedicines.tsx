"use client";

import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import Image from "next/image";
import medicineIcon from "@/assets/images/medicine_icon_png.png";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

export interface Medicine {
  id: string;
  name: string;
  dosage: string;
  timing: string;
  frequency: string;
  instructions: string;
  /** The catalogue composition the doctor picked ("Paracetamol 500mg"). */
  catalogId?: string;
  /** The specific distributor listing (brand + price) the doctor picked for this composition,
   *  when more than one exists — the order goes straight to whoever listed it. Left unset when
   *  the composition has no listings yet, or the doctor didn't pick one; the patient's order then
   *  falls back to whichever nearby pharmacy stocks it, same as before. */
  listingId?: string;
  /** Older prescriptions only: a specific pharmacy product. New prescriptions use catalogId. */
  productId?: string;
  manufacturer?: string;
  /** How many days the patient should take this — drives the auto-computed quantity below */
  durationDays?: number;
  /** Total units (tablets/doses) to order — auto-computed from frequency x durationDays,
   *  but editable, since dosage-per-dose ("2 tablets") isn't reliably parseable from free text.
   *  Only meaningful for catalogue-linked (catalogId-bearing) entries — this is what actually
   *  gets ordered from the pharmacy, converted into pack quantities server-side. */
  quantity?: number;
  /** Set by the backend when the EMR is saved/loaded — used to track per-doctor contributions */
  contributorDoctorId?: string;
  contributorName?: string;
}

// "As needed" has no fixed daily count, so it's deliberately excluded — the
// doctor sets quantity manually for that case instead of getting a
// nonsensical auto-computed value.
const TIMES_PER_DAY: Record<string, number> = {
  "Once Daily": 1,
  "Twice Daily": 2,
  "Three times Daily": 3,
  "Four times Daily": 4,
};

// A medicine by composition (active ingredient + strength + form), from the central catalogue.
interface CatalogueProduct {
  id: string;
  name: string;
  strength?: string | null;
  form?: string | null;
  manufacturer?: string | null;
  category?: string;
  /** "catalogue" = orderable composition; "external" = RxNorm reference match, not orderable */
  source?: "catalogue" | "external";
}

interface CatalogueListing {
  listingId: string;
  brandName: string | null;
  price: number | null;
  packSize: string | null;
}

interface AddMedicinesProps {
  medicines: Medicine[];
  onChange: (medicines: Medicine[]) => void;
  /** The identity of the currently authenticated doctor — used to restrict delete to own entries */
  currentDoctorId?: string;
  /** The doctor's own clinicId — scopes the catalogue search to that clinic's affiliated pharmacy, if any */
  clinicId?: string;
  /** "compact" = in-call EMR panel look (small section header, compact cards) */
  variant?: "default" | "compact";
}

export default function AddMedicines({ medicines, onChange, currentDoctorId, clinicId, variant = "default" }: AddMedicinesProps) {
  const compact = variant === "compact";
  const [showAddForm, setShowAddForm] = useState(false);
  const [medName, setMedName] = useState("");
  const [selectedProduct, setSelectedProduct] = useState<CatalogueProduct | null>(null);
  const [customMode, setCustomMode] = useState(false);
  const [dosage, setDosage] = useState("");
  const [timing, setTiming] = useState("Before food");
  const [frequency, setFrequency] = useState("Twice Daily");
  const [instructions, setInstructions] = useState("");
  const [durationDays, setDurationDays] = useState("");
  const [quantity, setQuantity] = useState("");
  const [quantityTouched, setQuantityTouched] = useState(false);

  const [searchResults, setSearchResults] = useState<CatalogueProduct[]>([]);
  const [searching, setSearching] = useState(false);
  const [showResults, setShowResults] = useState(false);
  const searchDebounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  // A composition can have more than one distributor's brand/price listing —
  // fetched once the doctor picks the composition, so they can choose exactly
  // which one the order should go to instead of leaving it to auto-routing.
  const [listings, setListings] = useState<CatalogueListing[]>([]);
  const [selectedListingId, setSelectedListingId] = useState<string | undefined>(undefined);

  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
    return () => setMounted(false);
  }, []);

  useEffect(() => {
    if (customMode || selectedProduct) { setSearchResults([]); return; }
    if (!medName.trim()) { setSearchResults([]); return; }
    if (searchDebounce.current) clearTimeout(searchDebounce.current);
    searchDebounce.current = setTimeout(async () => {
      setSearching(true);
      try {
        // Prescribing is by composition, not by a pharmacy's brand, so it isn't tied to
        // the clinic's own pharmacy: whichever pharmacy near the patient stocks it supplies it.
        const res = await fetch(
          `${API_URL}/api/pharmacy/compositions?search=${encodeURIComponent(medName.trim())}&limit=8&external=true`,
          process.env.NEXT_PUBLIC_ORG_SLUG
            ? { headers: { "X-Org-Slug": process.env.NEXT_PUBLIC_ORG_SLUG } }
            : undefined
        );
        if (res.ok) {
          const data = await res.json();
          setSearchResults(
            data.map((p: any) => ({
              id: p.id,
              name: p.name,
              strength: p.strength,
              form: p.form,
              category: p.category,
              source: p.source,
            }))
          );
        }
      } catch {
        // ignore
      } finally {
        setSearching(false);
      }
    }, 300);
  }, [medName, customMode, selectedProduct]);

  // Auto-suggests total quantity (frequency x days) whenever either input
  // changes — assumes 1 unit per dose, matching the common case ("a tablet
  // twice a day"). Stops overwriting once the doctor has directly edited the
  // quantity field themselves, e.g. to account for a "2 tablets per dose"
  // regimen that free-text dosage can't be reliably parsed for.
  useEffect(() => {
    if (quantityTouched) return;
    const perDay = TIMES_PER_DAY[frequency];
    const days = parseInt(durationDays, 10);
    if (perDay && days > 0) {
      setQuantity(String(perDay * days));
    }
  }, [frequency, durationDays, quantityTouched]);

  const resetForm = () => {
    setMedName("");
    setSelectedProduct(null);
    setCustomMode(false);
    setDosage("");
    setTiming("Before food");
    setFrequency("Twice Daily");
    setInstructions("");
    setDurationDays("");
    setQuantity("");
    setQuantityTouched(false);
    setSearchResults([]);
    setShowResults(false);
    setListings([]);
    setSelectedListingId(undefined);
  };

  const handleDelete = (id: string) => {
    onChange(medicines.filter((med) => med.id !== id));
  };

  const handlePickProduct = async (p: CatalogueProduct) => {
    setSelectedProduct(p);
    // The prescription reads e.g. "Paracetamol 500mg" — the strength is part of what is prescribed.
    setMedName(`${p.name}${p.strength ? ` ${p.strength}` : ""}`.trim());
    setShowResults(false);
    setListings([]);
    setSelectedListingId(undefined);
    if (p.source !== "catalogue") return;
    try {
      const res = await fetch(
        `${API_URL}/api/pharmacy/central-catalogue/${p.id}`,
        process.env.NEXT_PUBLIC_ORG_SLUG ? { headers: { "X-Org-Slug": process.env.NEXT_PUBLIC_ORG_SLUG } } : undefined
      );
      if (res.ok) {
        const data = await res.json();
        const ls: CatalogueListing[] = data.listings ?? [];
        setListings(ls);
        // Default to the cheapest (the list is already sorted that way) —
        // the doctor can still pick a different one below.
        setSelectedListingId(ls[0]?.listingId);
      }
    } catch {
      // ignore — prescribing still works by composition alone
    }
  };

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    if (!medName.trim()) return;

    const isCatalogue = selectedProduct?.source === "catalogue";
    const newMed: Medicine = {
      id: `${Date.now()}`,
      name: medName.trim(),
      dosage: dosage.trim() || "As advised",
      timing,
      frequency,
      instructions: instructions.trim() || "Take as directed",
      catalogId: isCatalogue ? selectedProduct!.id : undefined,
      listingId: isCatalogue ? selectedListingId : undefined,
      durationDays: durationDays.trim() ? parseInt(durationDays, 10) : undefined,
      quantity: quantity.trim() ? parseInt(quantity, 10) : undefined,
    };

    onChange([...medicines, newMed]);
    resetForm();
    setShowAddForm(false);
  };

  return (
    <div className={`flex flex-col w-full ${compact ? "gap-2" : "gap-4"}`}>
      <div className="flex items-center justify-between">
        <span className={compact ? "text-[#24292E] text-[11px] font-semibold" : "text-[#24292E] text-sm font-bold tracking-tight"}>Add Medicines</span>
        <button
          onClick={() => setShowAddForm(true)}
          title="Add prescription"
          className={compact
            ? "w-8 h-6 rounded-full bg-[#E3E9FF] text-[#3D5AFE] flex items-center justify-center hover:bg-[#5476FC] hover:text-white transition-all duration-200"
            : "w-8 h-8 rounded-full bg-[#E8F1FF] text-[#5476FC] flex items-center justify-center hover:bg-[#5476FC] hover:text-white transition-all duration-200"}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        </button>
      </div>

      {showAddForm && mounted && createPortal(
        <div className="fixed inset-0 w-screen h-screen z-[999999] flex justify-end items-start p-6 pointer-events-none font-outfit">
          <div
            className="fixed inset-0 w-screen h-screen bg-slate-900/40 backdrop-blur-xs pointer-events-auto transition-opacity duration-300"
            onClick={() => { setShowAddForm(false); resetForm(); }}
          />

          <div className="bg-white w-full max-w-[400px] rounded-3xl p-7 shadow-2xl relative border border-slate-100 flex flex-col gap-5 pointer-events-auto transition-all duration-300 max-h-[85vh] overflow-y-auto mt-16 md:mt-20 animate-[slideIn_0.3s_ease-out]">
            <style dangerouslySetInnerHTML={{ __html: `@keyframes slideIn{from{transform:translateX(30px);opacity:0}to{transform:translateX(0);opacity:1}}` }} />

            <button
              onClick={() => { setShowAddForm(false); resetForm(); }}
              className="absolute top-5 right-5 text-slate-400 hover:text-slate-600 hover:bg-slate-50 p-1.5 rounded-full transition-colors"
              title="Close popup"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>

            <h3 className="text-[#24292E] text-center font-marcellus font-medium text-[20px] select-none tracking-tight pt-1">
              Add Medicines
            </h3>

            <form onSubmit={handleAdd} className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5 relative">
                <div className="flex items-center justify-between">
                  <label className="text-[12px] font-semibold text-[#676E76]">Medicine</label>
                  <button
                    type="button"
                    onClick={() => { setCustomMode((v) => !v); setSelectedProduct(null); setMedName(""); }}
                    className="text-[10px] font-bold text-[#5476FC] hover:underline"
                  >
                    {customMode ? "Search catalogue instead" : "Can't find it? Add custom"}
                  </button>
                </div>
                <input
                  type="text"
                  value={medName}
                  onChange={(e) => { setMedName(e.target.value); setSelectedProduct(null); setShowResults(true); }}
                  onFocus={() => setShowResults(true)}
                  placeholder={customMode ? "Custom medicine name" : "Search by composition or brand…"}
                  required
                  className="w-full h-11 px-4 rounded-xl bg-[#F5F6FA] border border-[#EBEEF5] text-xs font-semibold text-[#383F45] placeholder-[#838B95] outline-none focus:ring-1 focus:ring-[#5476FC] focus:bg-white transition-all"
                />
                {selectedProduct && (
                  <p className="text-[10px] text-[#5476FC] font-semibold">
                    {[selectedProduct.strength, selectedProduct.form].filter(Boolean).join(" · ")}
                  </p>
                )}
                {!customMode && !selectedProduct && (
                  <p className="text-[10px] text-[#838B95] font-medium italic">
                    Prescribe by composition — pick a brand once it's selected, or leave it to the nearest distributor
                  </p>
                )}

                {selectedProduct && listings.length > 0 && (
                  <div className="flex flex-col gap-1 mt-1">
                    <label className="text-[10px] font-semibold text-[#676E76]">Brand (optional)</label>
                    {listings.map((l) => (
                      <button
                        key={l.listingId}
                        type="button"
                        onClick={() => setSelectedListingId(l.listingId)}
                        className={`w-full flex items-center justify-between px-3 py-2 rounded-lg border text-left transition-colors ${
                          selectedListingId === l.listingId ? "border-[#5476FC] bg-[#F5F7FF]" : "border-[#EBEEF5] hover:bg-[#F5F6FA]"
                        }`}
                      >
                        <span className="text-[11px] font-semibold text-[#383F45]">{l.brandName || selectedProduct.name}</span>
                        {l.price != null && <span className="text-[10px] text-[#676E76]">AED {l.price}</span>}
                      </button>
                    ))}
                  </div>
                )}

                {!customMode && showResults && medName.trim() && (
                  <div className="absolute top-full left-0 right-0 mt-1 bg-white border border-[#EBEEF5] rounded-xl shadow-lg z-10 max-h-[220px] overflow-y-auto">
                    {searching ? (
                      <div className="px-4 py-3 text-[11px] text-slate-400">Searching…</div>
                    ) : searchResults.length === 0 ? (
                      <div className="px-4 py-3 text-[11px] text-slate-400">
                        No matches.{" "}
                        <button type="button" onClick={() => setCustomMode(true)} className="text-[#5476FC] font-semibold hover:underline">
                          Add as custom medicine
                        </button>
                      </div>
                    ) : (
                      searchResults.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => handlePickProduct(p)}
                          className="w-full text-left px-4 py-2.5 hover:bg-[#F5F6FA] transition-colors border-b border-[#F5F6FA] last:border-0"
                        >
                          <p className="text-[12px] font-bold text-[#383F45]">
                            {p.name} {p.strength ?? ""}
                            {p.source === "external" && (
                              <span className="text-[9px] font-semibold text-slate-400 italic ml-1">(reference — can't be ordered through the app)</span>
                            )}
                          </p>
                          <p className="text-[10px] text-slate-400">{[p.form, p.category].filter(Boolean).join(" · ")}</p>
                        </button>
                      ))
                    )}
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-[12px] font-semibold text-[#676E76]">Timing</label>
                <div className="relative">
                  <select
                    value={timing}
                    onChange={(e) => setTiming(e.target.value)}
                    className="w-full h-11 px-4 pr-10 rounded-xl bg-[#F5F6FA] border border-[#EBEEF5] text-xs font-semibold text-[#383F45] outline-none appearance-none cursor-pointer focus:ring-1 focus:ring-[#5476FC] focus:bg-white transition-all"
                  >
                    <option value="Before food">Before food</option>
                    <option value="After food">After food</option>
                    <option value="With food">With food</option>
                    <option value="Empty stomach">Empty stomach</option>
                  </select>
                  <div className="pointer-events-none absolute inset-y-0 right-4 flex items-center text-[#676E76]">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="6 9 12 15 18 9" />
                    </svg>
                  </div>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-[12px] font-semibold text-[#676E76]">Frequency</label>
                <div className="relative">
                  <select
                    value={frequency}
                    onChange={(e) => setFrequency(e.target.value)}
                    className="w-full h-11 px-4 pr-10 rounded-xl bg-[#F5F6FA] border border-[#EBEEF5] text-xs font-semibold text-[#383F45] outline-none appearance-none cursor-pointer focus:ring-1 focus:ring-[#5476FC] focus:bg-white transition-all"
                  >
                    <option value="Once Daily">Once Daily</option>
                    <option value="Twice Daily">Twice Daily</option>
                    <option value="Three times Daily">Three times Daily</option>
                    <option value="Four times Daily">Four times Daily</option>
                    <option value="As needed">As needed</option>
                  </select>
                  <div className="pointer-events-none absolute inset-y-0 right-4 flex items-center text-[#676E76]">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="6 9 12 15 18 9" />
                    </svg>
                  </div>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-[12px] font-semibold text-[#676E76]">Dosage</label>
                <input
                  type="text"
                  value={dosage}
                  onChange={(e) => setDosage(e.target.value)}
                  placeholder="e.g. 500mg, 2 tablets"
                  className="w-full h-11 px-4 rounded-xl bg-[#F5F6FA] border border-[#EBEEF5] text-xs font-semibold text-[#383F45] outline-none focus:ring-1 focus:ring-[#5476FC] focus:bg-white transition-all"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="flex flex-col gap-1.5">
                  <label className="text-[12px] font-semibold text-[#676E76]">Duration (days)</label>
                  <input
                    type="number"
                    min={1}
                    value={durationDays}
                    onChange={(e) => setDurationDays(e.target.value)}
                    placeholder="e.g. 5"
                    className="w-full h-11 px-4 rounded-xl bg-[#F5F6FA] border border-[#EBEEF5] text-xs font-semibold text-[#383F45] outline-none focus:ring-1 focus:ring-[#5476FC] focus:bg-white transition-all"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label className="text-[12px] font-semibold text-[#676E76]">Quantity to Order</label>
                  <input
                    type="number"
                    min={1}
                    value={quantity}
                    onChange={(e) => { setQuantity(e.target.value); setQuantityTouched(true); }}
                    placeholder="Auto"
                    className="w-full h-11 px-4 rounded-xl bg-[#F5F6FA] border border-[#EBEEF5] text-xs font-semibold text-[#383F45] outline-none focus:ring-1 focus:ring-[#5476FC] focus:bg-white transition-all"
                  />
                </div>
              </div>
              {selectedProduct && TIMES_PER_DAY[frequency] && durationDays && (
                <p className="text-[10px] text-[#838B95] -mt-2">
                  Auto-calculated from {frequency.toLowerCase()} × {durationDays} days — this is what gets ordered from the distributor. Adjust if a dose is more than 1 unit.
                </p>
              )}

              <div className="flex flex-col gap-1.5">
                <label className="text-[12px] font-semibold text-[#676E76]">Instructions</label>
                <textarea
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                  placeholder="Add Instructions.."
                  rows={3}
                  className="w-full p-4 rounded-xl bg-[#F5F6FA] border border-[#EBEEF5] text-xs font-semibold text-[#383F45] placeholder-[#838B95] outline-none resize-none focus:ring-1 focus:ring-[#5476FC] focus:bg-white transition-all"
                />
              </div>

              <button
                type="submit"
                className="w-full md:w-auto mx-auto mt-2 h-11 px-8 rounded-xl bg-[#5476FC] text-white text-xs font-bold shadow-[0_2.5px_8px_rgba(84,118,252,0.25)] hover:bg-[#3B5BFC] hover:shadow-[0_4px_12px_rgba(84,118,252,0.35)] active:scale-95 transition-all text-center"
              >
                Add Medicine
              </button>
            </form>
          </div>
        </div>,
        document.body
      )}

      <div className={`flex flex-col w-full ${compact ? "gap-2" : "gap-3"}`}>
        {medicines.length === 0 ? (
          <div className={compact
            ? "text-center text-[11px] text-slate-400 py-5 rounded-xl bg-white w-full"
            : "text-center text-xs font-medium text-slate-400 py-8 border border-dashed border-[#EBEEF5] rounded-xl bg-white w-full"}>
            No medicines added yet.
          </div>
        ) : (
          medicines.map((med) => {
            // A medicine is "owned" by this doctor if contributorDoctorId matches,
            // or if it has no contributor tag (legacy / pre-merge data).
            const isOwn =
              !currentDoctorId ||
              !med.contributorDoctorId ||
              med.contributorDoctorId === currentDoctorId;

            if (compact) {
              return (
                <div key={med.id} className={`flex items-start gap-3 px-4 py-3 rounded-xl w-full min-w-0 ${isOwn ? "bg-white" : "bg-blue-50/60 ring-1 ring-[#E8F1FF]"}`}>
                  <div className="flex-1 flex flex-col gap-1 min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-[18px] h-[18px] rounded-full bg-[#7B93FD] flex items-center justify-center shrink-0">
                        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10.5 20.5 3.5 13.5a4.95 4.95 0 1 1 7-7l7 7a4.95 4.95 0 1 1-7 7Z" /><path d="m8.5 8.5 7 7" /></svg>
                      </span>
                      <span className="text-[#24292E] text-[12px] font-medium truncate">{med.name} {med.dosage}</span>
                    </div>
                    <span className="text-[#5476FC] text-[11px]">
                      {med.frequency} · {med.timing}
                      {med.durationDays ? ` (${med.durationDays} day${med.durationDays === 1 ? "" : "s"})` : ""}
                      {med.quantity ? <span className="text-[#179353]"> · Order qty: {med.quantity}</span> : null}
                    </span>
                    <p className="text-[#676E76] text-[11px] leading-relaxed">Notes: {med.instructions}</p>
                    {med.contributorName && !isOwn && (
                      <span className="text-[10px] text-[#5476FC] font-semibold italic">Added by Dr. {med.contributorName}</span>
                    )}
                  </div>
                  {isOwn && (
                    <button onClick={() => handleDelete(med.id)} title="Remove prescription"
                      className="p-1 rounded-md text-[#E84949] opacity-80 hover:opacity-100 hover:bg-red-50 transition-all shrink-0">
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2M10 11v6M14 11v6" /></svg>
                    </button>
                  )}
                </div>
              );
            }

            return (
              <div
                key={med.id}
                className={`flex items-start justify-between px-4 py-3.5 rounded-2xl bg-white shadow-[0_2px_8px_rgba(0,0,0,0.03)] border transition-all duration-300 gap-3 w-full min-w-0 ${
                  isOwn
                    ? "border-[#EBEEF5] hover:border-[#8AA0FF]/40"
                    : "border-[#E8F1FF] bg-blue-50/30"
                }`}
              >
                <Image src={medicineIcon} alt="Medicine Icon" className="w-8 h-8 object-contain shrink-0" />
                <div className="flex-1 flex flex-col gap-1.5 min-w-0">
                  <span className="text-[#383F45] text-[13px] font-bold truncate">
                    {med.name} {med.dosage}
                  </span>
                  <span className="text-[#5476FC] text-[11px] font-bold">
                    {med.timing} <span className="text-[#5476FC] font-medium ml-0.5">({med.frequency})</span>
                  </span>
                  {(med.durationDays || med.quantity) && (
                    <span className="text-[#179353] text-[10px] font-bold">
                      {med.durationDays ? `${med.durationDays} day${med.durationDays === 1 ? "" : "s"}` : ""}
                      {med.durationDays && med.quantity ? " · " : ""}
                      {med.quantity ? `Order qty: ${med.quantity}` : ""}
                    </span>
                  )}
                  <p className="text-[#838B95] text-[11px] leading-relaxed font-semibold">Notes: {med.instructions}</p>
                  {/* Show contributor label for medicines added by another doctor */}
                  {med.contributorName && !isOwn && (
                    <span className="text-[10px] text-[#5476FC] font-semibold italic">
                      Added by Dr. {med.contributorName}
                    </span>
                  )}
                </div>
                {/* Only allow the owning doctor to delete their own medicines */}
                {isOwn && (
                  <button
                    onClick={() => handleDelete(med.id)}
                    title="Remove prescription"
                    className="p-1 rounded-lg text-[#E84949] opacity-80 hover:opacity-100 hover:bg-red-50 transition-all shrink-0"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2M10 11v6M14 11v6" />
                    </svg>
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
