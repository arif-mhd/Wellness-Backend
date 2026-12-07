"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { useAccountRole } from "@/hooks/useAccountRole";
import { useCountryConfig } from "@/components/CountryConfigContext";
import { formatCurrency } from "@/lib/currency";
import { apiFetch } from "@/lib/apiFetch";

interface Product {
  id: string; name: string; description?: string; category: string;
  price: number; inStock: boolean; imageUrl?: string;
  status: "pending_approval" | "approved" | "rejected";
  createdAt: string; rejectedReason?: string;
  requiresPrescription?: boolean;
  batchNumber?: string;
  expiryDate?: string;
  manufacturer?: string;
  strength?: string;
  genericName?: string | null;
  flagged?: boolean;
  flagReason?: string | null;
}

/** The composition this product is — its generic name and strength, the way
 *  the catalogue identifies it — distinct from `category`, which is just a
 *  broad shelf bucket like "Vitamins and Minerals". */
function compositionLabel(p: { genericName?: string | null; strength?: string }): string | null {
  const parts = [p.genericName?.trim(), p.strength?.trim()].filter((v): v is string => !!v);
  return parts.length ? parts.join(" ") : null;
}

interface LabTest {
  id: string; name: string; description?: string; category: string;
  price: number; imageUrl?: string;
  status: "pending_approval" | "approved" | "rejected";
  createdAt: string; rejectedReason?: string;
  turnaround_hours?: number;
  requires_fasting?: boolean;
  requires_doctor_approval?: boolean;
  homeVisitAvailable?: boolean;
  flagged?: boolean;
  flagReason?: string | null;
}

const STATUS_CONFIG = {
  approved:         { label: "Approved",  bg: "bg-green-50",  text: "text-green-700",  border: "border-green-100", dot: "bg-green-500" },
  pending_approval: { label: "Pending",   bg: "bg-amber-50",  text: "text-amber-700",  border: "border-amber-100", dot: "bg-amber-400" },
  rejected:         { label: "Rejected",  bg: "bg-red-50",    text: "text-red-700",    border: "border-red-100",   dot: "bg-red-500" },
};

function StatusBadge({ status }: { status: keyof typeof STATUS_CONFIG }) {
  const c = STATUS_CONFIG[status];
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-medium border tracking-wide ${c.bg} ${c.text} ${c.border}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${c.dot}`} />{c.label}
    </span>
  );
}

function InventoryContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { role } = useAccountRole();
  const { currency } = useCountryConfig();
  const isLab = role === "lab";

  const [products, setProducts]     = useState<Product[]>([]);
  const [tests, setTests]           = useState<LabTest[]>([]);
  const [loading, setLoading]       = useState(true);
  const [loadError, setLoadError]   = useState("");
  const [filter, setFilter]         = useState<"all" | "flagged" | Product["status"]>("all");
  const urlSearch = searchParams.get("search") ?? "";
  // Seeded from ?search= so the header search bar can deep-link here, and kept in sync on navigation.
  const [search, setSearch]         = useState(urlSearch);

  useEffect(() => {
    setSearch(urlSearch);
  }, [urlSearch]);

  const [togglingId, setTogglingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError("");
    try {
      if (isLab) {
        const res = await apiFetch("/api/lab/my-tests");
        if (!res.ok) throw new Error();
        const d = await res.json();
        setTests(d.tests ?? []);
      } else {
        const res = await apiFetch("/api/pharmacy/products");
        if (!res.ok) throw new Error();
        const d = await res.json();
        setProducts(d.products ?? []);
      }
    } catch {
      setLoadError(isLab ? "Failed to load tests. Please try again." : "Failed to load products. Please try again.");
    } finally { setLoading(false); }
  }, [isLab]);

  useEffect(() => { load(); }, [load]);

  async function handleToggleStock(product: Product) {
    setTogglingId(product.id);
    const nextInStock = !product.inStock;
    setProducts(prev => prev.map(p => p.id === product.id ? { ...p, inStock: nextInStock } : p));
    try {
      const form = new FormData();
      form.append("inStock", String(nextInStock));
      const res = await apiFetch(`/api/pharmacy/products/${product.id}`, { method: "PUT", body: form });
      if (!res.ok) throw new Error();
    } catch {
      // Revert on failure
      setProducts(prev => prev.map(p => p.id === product.id ? { ...p, inStock: product.inStock } : p));
    } finally {
      setTogglingId(null);
    }
  }

  async function handleToggleHomeVisit(test: LabTest) {
    setTogglingId(test.id);
    const next = !test.homeVisitAvailable;
    setTests(prev => prev.map(t => t.id === test.id ? { ...t, homeVisitAvailable: next } : t));
    try {
      const form = new FormData();
      form.append("homeVisitAvailable", String(next));
      const res = await apiFetch(`/api/lab/my-tests/${test.id}`, { method: "PUT", body: form });
      if (!res.ok) throw new Error();
    } catch {
      setTests(prev => prev.map(t => t.id === test.id ? { ...t, homeVisitAvailable: test.homeVisitAvailable } : t));
    } finally {
      setTogglingId(null);
    }
  }

  const items = isLab ? tests : products;

  const matchesFilter = (item: { status: Product["status"]; flagged?: boolean }) =>
    filter === "all" || (filter === "flagged" ? !!item.flagged : item.status === filter);

  const filteredProducts = products.filter(p => {
    const q = search.toLowerCase();
    const matchSearch = !search || p.name.toLowerCase().includes(q) || p.category.toLowerCase().includes(q) || (compositionLabel(p) ?? "").toLowerCase().includes(q);
    return matchesFilter(p) && matchSearch;
  });

  const filteredTests = tests.filter(t => {
    const matchSearch = !search || t.name.toLowerCase().includes(search.toLowerCase()) || t.category.toLowerCase().includes(search.toLowerCase());
    return matchesFilter(t) && matchSearch;
  });

  const counts = {
    all:     items.length,
    flagged: items.filter(i => i.flagged).length,
    approved: items.filter(i => i.status === "approved").length,
    pending: items.filter(i => i.status === "pending_approval").length,
    rejected: items.filter(i => i.status === "rejected").length,
  };

  if (loading) return (
    <div className="flex-1 flex items-center justify-center min-h-[60vh]">
      <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-[#5476FC]" />
    </div>
  );

  return (
    <div className="px-8 pb-12 font-outfit select-none animate-fade-in">
      {/* Header */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-6 mb-8 mt-2">
        <div className="flex flex-col gap-1">
          <span className="text-[#707070] font-normal text-sm tracking-[-0.28px]">
            {items.length} {isLab ? "test" : "product"}{items.length !== 1 ? "s" : ""} total
          </span>
          <h1 className="text-[#383F45] font-normal text-[32px] leading-none tracking-[-0.64px]">
            Inventory
          </h1>
        </div>
        <Link href={isLab ? "/dashboard/add-product" : "/dashboard/stock"}
          className="px-5 py-2.5 bg-gradient-to-r from-[#8AA0FF] to-[#5476FC] text-white rounded-xl font-medium text-[13px] shadow-[0_4px_10px_rgba(84,118,252,0.25)] hover:shadow-[0_6px_14px_rgba(84,118,252,0.35)] transition-all flex items-center gap-2">
          {isLab ? "Add Lab Test" : "Manage Stock"}
        </Link>
      </div>

      {/* Filter and Search Action Row */}
      <div className="bg-white rounded-xl p-4 border border-[#EBEEF5] shadow-sm mb-6 flex flex-wrap items-center justify-between gap-4">
        {/* Left Side: Search */}
        <div className="relative flex-1 min-w-[280px]">
          <span className="absolute inset-y-0 left-4 flex items-center pointer-events-none">
            <svg width="15" height="15" viewBox="0 0 14 14" fill="none">
              <path d="M6.41667 11.0833C8.994 11.0833 11.0833 8.994 11.0833 6.41667C11.0833 3.83934 8.994 1.75 6.41667 1.75C3.83934 1.75 1.75 3.83934 1.75 6.41667C1.75 8.994 3.83934 11.0833 6.41667 11.0833Z" stroke="#3D4B5A" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M12.2504 12.2504L9.71289 9.71289" stroke="#3D4B5A" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={isLab ? "Search tests by name or category..." : "Search products by name or category..."}
            className="w-full bg-[#F5F7FB] text-[#24292E] placeholder-[#9EA5AD] text-sm rounded-lg pl-11 pr-4 py-2.5 outline-none border border-transparent focus:border-[#5476FC]/50 focus:bg-white transition-all"
          />
        </div>

        {/* Right Side: Filters */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex flex-col gap-1">
            <select
              value={filter}
              onChange={(e) => setFilter(e.target.value as any)}
              className="bg-[#F5F7FB] text-[#3D4B5A] text-xs font-medium rounded-lg px-3 py-2.5 outline-none border border-transparent focus:border-[#5476FC]/50 hover:bg-[#EBEEF5] transition-colors cursor-pointer"
            >
              <option value="all">{isLab ? `All Tests (${counts.all})` : `All Products (${counts.all})`}</option>
              <option value="approved">Approved ({counts.approved})</option>
              <option value="pending_approval">Pending ({counts.pending})</option>
              <option value="rejected">Rejected ({counts.rejected})</option>
              <option value="flagged">Flagged ({counts.flagged})</option>
            </select>
          </div>
        </div>
      </div>

      {loadError && (
        <div className="mb-6 px-4 py-3 bg-[#FEE2E2] border border-[#FCA5A5] rounded-xl text-sm text-[#F25252] flex items-center justify-between">
          <span>{loadError}</span>
          <button onClick={() => { setLoading(true); load(); }} className="text-xs font-semibold underline">Retry</button>
        </div>
      )}

      {/* Items grid */}
      {(isLab ? filteredTests.length === 0 : filteredProducts.length === 0) ? (
        <div className="bg-white rounded-xl border border-[#EBEEF5] py-20 flex flex-col items-center text-center shadow-sm">
          <div className="w-12 h-12 rounded-xl bg-[#F8FAFC] flex items-center justify-center mb-4">
            <svg className="w-6 h-6 text-[#C0C8D0]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="m21 21-4.35-4.35" /></svg>
          </div>
          <p className="font-semibold text-[#24292E] mb-1 text-base">{isLab ? "No tests found" : "No products found"}</p>
          <p className="text-sm text-[#676E76]">Try adjusting your search or filter</p>
        </div>
      ) : isLab ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-5">
          {filteredTests.map(test => (
            <div key={test.id} className="bg-white rounded-xl border border-[#EBEEF5] shadow-sm overflow-hidden hover:border-gray-300 hover:shadow-md transition-all group flex flex-col">
              {/* Image */}
              <div className="h-40 bg-[#F8FAFC] flex items-center justify-center relative border-b border-[#EBEEF5]">
                {test.imageUrl ? (
                  <img src={test.imageUrl} alt={test.name} className="h-full w-full object-contain p-4 group-hover:scale-105 transition-transform duration-300" />
                ) : (
                  <svg className="w-12 h-12 text-[#C0C8D0]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1} d="M9 3h6M10 3v6.5L4.5 19a1 1 0 0 0 .9 1.5h13.2a1 1 0 0 0 .9-1.5L14 9.5V3" />
                  </svg>
                )}
                {test.flagged && (
                  <div className="absolute top-2 left-2 bg-[#F25252] text-white px-2 py-1 rounded-md text-[10px] font-bold shadow-sm">
                    Flagged
                  </div>
                )}
                <div className="absolute top-2 right-2">
                  <StatusBadge status={test.status} />
                </div>
              </div>

              <div className="p-5 flex flex-col flex-1">
                <p className="font-medium text-[#24292E] truncate text-sm" title={test.name}>{test.name}</p>
                <p className="text-[11px] text-[#676E76] mt-0.5 uppercase tracking-wider">{test.category}</p>

                <div className="mt-3 mb-1">
                  <span className="text-lg font-semibold text-[#5476FC]">{formatCurrency(Number(test.price ?? 0).toFixed(2), currency)}</span>
                </div>

                <button
                  onClick={() => handleToggleHomeVisit(test)}
                  disabled={togglingId === test.id}
                  className="flex items-center justify-between gap-2 py-1.5 disabled:opacity-60"
                >
                  <span className={`text-xs font-medium ${test.homeVisitAvailable ? "text-green-700" : "text-gray-500"}`}>
                    {test.homeVisitAvailable ? "Home Visit Available" : "Home Visit Unavailable"}
                  </span>
                  <span className={`relative w-9 h-5 rounded-full shrink-0 transition-colors ${test.homeVisitAvailable ? "bg-[#5476FC]" : "bg-[#D1D5DB]"}`}>
                    <span className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ${test.homeVisitAvailable ? "translate-x-4" : ""}`} />
                  </span>
                </button>

                {test.status === "rejected" && test.rejectedReason && (
                  <div className="mt-2 bg-red-50 border border-red-100 rounded-lg px-2.5 py-1.5 text-[11px] text-red-600 line-clamp-2">
                    {test.rejectedReason}
                  </div>
                )}

                <div className="mt-auto pt-4 flex gap-2">
                  <button
                    onClick={() => router.push(`/dashboard/inventory/${test.id}`)}
                    className="w-full py-2 rounded-lg bg-[#F5F7FB] text-[#3D4B5A] text-xs font-medium hover:bg-[#EBEEF5] transition-colors border border-transparent"
                  >
                    View Details
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-5">
          {filteredProducts.map(product => (
            <div key={product.id} className="bg-white rounded-xl border border-[#EBEEF5] shadow-sm overflow-hidden hover:border-gray-300 hover:shadow-md transition-all group flex flex-col">
              {/* Image */}
              <div className="h-40 bg-[#F8FAFC] flex items-center justify-center relative border-b border-[#EBEEF5]">
                {product.imageUrl ? (
                  <img src={product.imageUrl} alt={product.name} className="h-full w-full object-contain p-4 group-hover:scale-105 transition-transform duration-300" />
                ) : (
                  <svg className="w-12 h-12 text-[#C0C8D0]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                  </svg>
                )}
                {product.flagged && (
                  <div className="absolute top-2 left-2 bg-[#F25252] text-white px-2 py-1 rounded-md text-[10px] font-bold shadow-sm">
                    Flagged
                  </div>
                )}
                <div className="absolute top-2 right-2">
                  <StatusBadge status={product.status} />
                </div>
              </div>

              <div className="p-5 flex flex-col flex-1">
                <p className="font-medium text-[#24292E] truncate text-sm" title={product.name}>{product.name}</p>
                <p className="text-[11px] text-[#676E76] mt-0.5 uppercase tracking-wider">{compositionLabel(product) ?? product.category}</p>

                <div className="mt-3 mb-1">
                  <span className="text-lg font-semibold text-[#5476FC]">{formatCurrency(Number(product.price ?? 0).toFixed(2), currency)}</span>
                </div>

                <button
                  onClick={() => handleToggleStock(product)}
                  disabled={togglingId === product.id}
                  className="flex items-center justify-between gap-2 py-1.5 disabled:opacity-60"
                >
                  <span className={`text-xs font-medium ${product.inStock ? "text-green-700" : "text-gray-500"}`}>
                    {product.inStock ? "In Stock" : "Out of Stock"}
                  </span>
                  <span className={`relative w-9 h-5 rounded-full shrink-0 transition-colors ${product.inStock ? "bg-[#5476FC]" : "bg-[#D1D5DB]"}`}>
                    <span className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ${product.inStock ? "translate-x-4" : ""}`} />
                  </span>
                </button>

                {product.status === "rejected" && product.rejectedReason && (
                  <div className="mt-2 bg-red-50 border border-red-100 rounded-lg px-2.5 py-1.5 text-[11px] text-red-600 line-clamp-2">
                    {product.rejectedReason}
                  </div>
                )}

                <div className="mt-auto pt-4 flex gap-2">
                  <button
                    onClick={() => router.push(`/dashboard/inventory/${product.id}`)}
                    className="w-full py-2 rounded-lg bg-[#F5F7FB] text-[#3D4B5A] text-xs font-medium hover:bg-[#EBEEF5] transition-colors border border-transparent"
                  >
                    View Details
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

    </div>
  );
}

export default function InventoryPage() {
  return (
    <Suspense fallback={
      <div className="flex-1 flex items-center justify-center min-h-[60vh]">
        <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-[#5476FC]" />
      </div>
    }>
      <InventoryContent />
    </Suspense>
  );
}
