"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { signOut } from "supertokens-web-js/recipe/session";
import { apiFetch } from "@/lib/apiFetch";

export default function PendingPage() {
  const router = useRouter();
  const [isLab, setIsLab] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const res = await apiFetch("/auth/me");
        if (!res.ok) return;
        const data = await res.json();
        const roles: string[] = data.roles ?? [];
        if (roles.includes("pharmacy") || roles.includes("lab")) {
          router.replace("/dashboard");
          return;
        }
        setIsLab(roles.includes("lab_pending"));
      } catch { /* keep pharmacy copy as the default */ }
    })();
  }, [router]);

  const businessLabel = isLab ? "lab" : "distributor";

  async function handleSignOut() {
    try { await signOut(); } catch { /* expired */ }
    router.replace("/auth/login");
  }

  return (
    <div className="relative min-h-screen bg-gradient-to-tr from-slate-50 via-white to-indigo-50/30 flex items-center justify-center py-12 px-4 overflow-hidden font-outfit">
      <div className="absolute -bottom-24 -left-24 w-[400px] h-[400px] bg-purple-200/20 rounded-full blur-[120px] pointer-events-none select-none" />
      <div className="absolute -top-24 -right-24 w-[350px] h-[350px] bg-blue-200/20 rounded-full blur-[100px] pointer-events-none select-none" />

      <div className="relative z-10 w-full max-w-[520px] animate-slide-up">
        <div className="bg-white rounded-[2.5rem] shadow-[0_20px_50px_rgba(79,70,229,0.06)] border border-indigo-50/50 p-10 md:p-12 flex flex-col items-center text-center">
          {/* Icon */}
          <div className="w-20 h-20 rounded-full bg-amber-50 border-2 border-amber-100 flex items-center justify-center mb-6">
            <svg className="w-10 h-10 text-amber-500" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6l4 2m6-2a10 10 0 1 1-20 0 10 10 0 0 1 20 0z" />
            </svg>
          </div>

          <h2 className="text-2xl md:text-[1.65rem] font-normal tracking-tight text-gray-800 font-marcellus mb-3">Application Under Review</h2>
          <p className="text-sm font-outfit text-gray-500 leading-relaxed mb-4">
            Your {businessLabel} registration has been submitted successfully. Our admin team is reviewing your details and license information.
          </p>
          <p className="text-sm font-outfit text-gray-500 leading-relaxed mb-8">
            You'll receive an update once your account is approved. This usually takes <span className="font-medium text-[#5476FC]">1–2 business days</span>.
          </p>

          <div className="w-full bg-indigo-50 border border-indigo-100 rounded-xl px-5 py-4 mb-8 text-left">
            <p className="text-xs font-outfit font-medium text-[#182A6F] uppercase tracking-wide mb-2">What happens next?</p>
            {[`Admin verifies your ${businessLabel} license`, "Account is approved and activated", isLab ? "You can start adding lab tests" : "You can start adding products"].map((s, i) => (
              <div key={i} className="flex items-start gap-2 mt-2">
                <div className="w-5 h-5 rounded-full bg-white border border-indigo-100 flex items-center justify-center shrink-0 mt-0.5">
                  <span className="text-[10px] font-medium text-[#5476FC]">{i + 1}</span>
                </div>
                <p className="text-xs font-outfit text-gray-600">{s}</p>
              </div>
            ))}
          </div>

          <button onClick={handleSignOut}
            className="w-full bg-indigo-50 hover:bg-indigo-100 text-[#182A6F] py-3.5 rounded-[0.8rem] font-medium font-outfit text-sm transition-all">
            Sign Out
          </button>
        </div>
      </div>
    </div>
  );
}
