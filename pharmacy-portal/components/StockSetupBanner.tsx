"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { apiFetch } from "@/lib/apiFetch";

// First-run prompt for a newly approved pharmacy: choose the medicines it
// stocks (upload a list) and set where it is. Disappears once both are done.
export default function StockSetupBanner({ hasLocation }: { hasLocation: boolean }) {
  const [needsStock, setNeedsStock] = useState(false);

  useEffect(() => {
    let cancelled = false;
    apiFetch("/api/pharmacy/inventory/catalogue")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d) return;
        const items: { selected: boolean }[] = d.medicines ?? [];
        setNeedsStock(items.length > 0 && !items.some((m) => m.selected));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  if (!needsStock && hasLocation) return null;

  return (
    <div className="mb-8 rounded-xl border border-amber-100 bg-amber-50 px-6 py-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
      <div>
        <p className="text-sm font-medium text-[#383F45]">Finish setting up your distributor profile</p>
        <ul className="text-[13px] text-[#676E76] mt-1 list-disc ml-5 font-outfit">
          {needsStock && <li>Upload your stock list so we can tick the medicines you carry.</li>}
          {!hasLocation && <li>Set your distributor’s location so nearby patients are matched to you.</li>}
        </ul>
      </div>
      <div className="flex gap-3 shrink-0">
        {needsStock && (
          <Link href="/dashboard/stock" className="px-5 py-2.5 bg-gradient-to-r from-[#8AA0FF] to-[#5476FC] text-white rounded-xl font-medium text-[13px] shadow-[0_4px_10px_rgba(84,118,252,0.25)] hover:shadow-[0_6px_14px_rgba(84,118,252,0.35)] transition-all">Set up stock</Link>
        )}
        {!hasLocation && (
          <Link href="/dashboard/settings" className="px-5 py-2.5 bg-white border border-slate-200 text-[#24292E] rounded-xl font-medium text-[13px] hover:bg-slate-50 transition-all">Set location</Link>
        )}
      </div>
    </div>
  );
}
