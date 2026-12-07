"use client";

import { useState, useEffect, useCallback, Suspense } from "react";
import Pagination from "@/components/Pagination";
import { useSearchParams } from "next/navigation";
import ProtectedRoute from "@/components/ProtectedRoute";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

function apiFetch(path: string, init?: RequestInit) {
  return fetch(`${API_URL}${path}`, {
    ...init,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
}

type Priority = "High" | "Medium" | "Low";
type Status = "Open" | "Closed";
type SubmitterRole = "all" | "patient" | "doctor" | "clinic";
// Tabs: the submitter roles plus two views by what the ticket is about.
type TabKey = SubmitterRole | "complaints" | "expired";

const COMPLAINT_CATEGORIES = ["doctor_complaint", "clinic_complaint"];

interface TicketComplaint {
  type: "doctor" | "clinic" | "expired_product";
  appointmentId?: string;
  doctorName?: string;
  clinicName?: string | null;
  scheduledAt?: string;
  orderId?: string;
  orderedAt?: string;
  items?: { medicineId: string; name: string; pharmacyName?: string | null }[];
}

interface TicketComment {
  id: string;
  authorRole: "admin" | "doctor" | "patient" | "clinic";
  message: string;
  createdAt: string;
}

interface TicketAttachment {
  id: string;
  fileName: string;
  url: string;
  contentType: string;
  size: number;
  uploadedAt: string;
}

function isImageAttachment(contentType: string) {
  return contentType.startsWith("image/");
}

const ROLE_LABEL: Record<string, string> = { doctor: "Doctor", clinic: "Clinic", patient: "Patient" };
const ROLE_BADGE_COLOR: Record<string, string> = {
  doctor: "bg-purple-50 text-purple-600",
  clinic: "bg-emerald-50 text-emerald-600",
  patient: "bg-blue-50 text-blue-600",
};
function roleLabel(role?: string) { return ROLE_LABEL[role ?? "patient"] ?? "Patient"; }
function roleBadgeColor(role?: string) { return ROLE_BADGE_COLOR[role ?? "patient"] ?? ROLE_BADGE_COLOR.patient; }

// Where a ticket came from: handed off from the assistant, and which brand.
// Renders nothing for an ordinary ticket raised before brands were recorded.
function TicketOriginTags({ ticket, orgNames }: { ticket: { source?: string; orgId?: string }; orgNames: Record<string, string> }) {
  const brand = ticket.orgId ? orgNames[ticket.orgId] : undefined;
  if (ticket.source !== "assistant" && !brand) return null;
  return (
    <span className="inline-flex flex-wrap gap-1.5 mt-1">
      {ticket.source === "assistant" && (
        <span className="inline-flex px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700">From assistant</span>
      )}
      {brand && <span className="inline-flex px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-600">{brand}</span>}
    </span>
  );
}

interface Ticket {
  id: string;
  patientId: string;
  patientName?: string;
  submitterName?: string;
  submitterRole?: string;
  subject: string;
  description: string;
  category: string;
  status: Status;
  adminReply?: string | null;
  comments?: TicketComment[];
  attachments?: TicketAttachment[];
  /** The patient's brand. Absent on tickets raised before brands were recorded. */
  orgId?: string;
  /** "assistant" when handed off from the chat assistant. */
  source?: string;
  /** The assistant conversation, if the patient chose to include it. */
  transcript?: string;
  /** What a doctor / clinic / expired-product complaint is about. */
  complaint?: TicketComplaint;
  createdAt: string;
  updatedAt: string;
}

function getPriority(category: string): Priority {
  if (category === "billing_inquiries" || category === "expired_product") return "High";
  if (category === "doctor_complaint" || category === "clinic_complaint") return "Medium";
  if (category === "technical_problems") return "Medium";
  return "Low";
}

const priorityColor: Record<Priority, string> = {
  High: "text-red-500",
  Medium: "text-orange-400",
  Low: "text-[#6A8BFF]",
};

const DoubleCaret = () => (
  <div className="flex flex-col items-center gap-[0.5px] opacity-70 ml-1 shrink-0">
    <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3.5} d="M5 15l7-7 7 7" /></svg>
    <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3.5} d="M19 9l-7 7-7-7" /></svg>
  </div>
);

function SupportPageInner() {
  const searchParams = useSearchParams();
  const targetId = searchParams.get("id");
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 7;
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState("");
  const [savingReply, setSavingReply] = useState(false);
  const [savingStatus, setSavingStatus] = useState(false);
  const [statusFilter, setStatusFilter] = useState<"all" | Status>("all");
  const [tab, setTab] = useState<TabKey>("all");
  // Only real submitter roles are sent to the server; the complaint tabs filter by category here.
  const roleFilter: SubmitterRole = tab === "complaints" || tab === "expired" ? "patient" : tab;
  const [newComment, setNewComment] = useState("");
  const [postingComment, setPostingComment] = useState(false);
  const [orgNames, setOrgNames] = useState<Record<string, string>>({});
  const [brandFilter, setBrandFilter] = useState<string>("all");
  const [assistantOnly, setAssistantOnly] = useState(false);

  // Brand names for the labels and the brand filter.
  useEffect(() => {
    apiFetch("/api/admin/organizations")
      .then((r) => (r.ok ? r.json() : { organizations: [] }))
      .then((d) => setOrgNames(Object.fromEntries((d.organizations ?? []).map((o: { id: string; name: string }) => [o.id, o.name]))))
      .catch(() => { /* labels just won't show a brand name */ });
  }, []);

  const fetchTickets = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (roleFilter !== "all") params.set("submitterRole", roleFilter);
      if (brandFilter !== "all") params.set("orgId", brandFilter);
      if (assistantOnly) params.set("source", "assistant");
      const res = await apiFetch(`/api/support/admin/all?${params.toString()}`);
      if (res.ok) {
        const data = await res.json();
        setTickets(data);
        if (targetId && data.some((t: Ticket) => t.id === targetId)) {
          setSelectedId(targetId);
        }
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, [roleFilter, brandFilter, assistantOnly, targetId]);

  useEffect(() => {
    setLoading(true);
    if (!targetId) setSelectedId(null);
    fetchTickets();
  }, [fetchTickets]);

  const selected = tickets.find((t) => t.id === selectedId);

  useEffect(() => {
    if (selected) setReplyText(selected.adminReply || "");
    setNewComment("");
  }, [selectedId]);

  const handleSendReply = async () => {
    if (!selected || !replyText.trim()) return;
    setSavingReply(true);
    try {
      const res = await apiFetch(`/api/support/admin/${selected.id}/reply`, {
        method: "PATCH",
        body: JSON.stringify({ reply: replyText.trim() }),
      });
      if (res.ok) {
        const updated = await res.json();
        setTickets(prev => prev.map(t => t.id === updated.id ? { ...t, ...updated } : t));
      }
    } finally {
      setSavingReply(false);
    }
  };

  const handleAddComment = async () => {
    if (!selected || !newComment.trim()) return;
    setPostingComment(true);
    try {
      const res = await apiFetch(`/api/support/admin/${selected.id}/comments`, {
        method: "POST",
        body: JSON.stringify({ message: newComment.trim() }),
      });
      if (res.ok) {
        const updated = await res.json();
        setTickets(prev => prev.map(t => t.id === updated.id ? { ...t, ...updated } : t));
        setNewComment("");
      }
    } finally {
      setPostingComment(false);
    }
  };

  const handleStatusChange = async (status: Status) => {
    if (!selected) return;
    setSavingStatus(true);
    try {
      const res = await apiFetch(`/api/support/admin/${selected.id}/status`, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      });
      if (res.ok) {
        const updated = await res.json();
        setTickets(prev => prev.map(t => t.id === updated.id ? { ...t, ...updated } : t));
      }
    } finally {
      setSavingStatus(false);
    }
  };

  const byTab = tab === "complaints"
    ? tickets.filter(t => COMPLAINT_CATEGORIES.includes(t.category))
    : tab === "expired"
    ? tickets.filter(t => t.category === "expired_product")
    : tickets;
  const filtered = statusFilter === "all" ? byTab : byTab.filter(t => t.status === statusFilter);

  // Compute open counts per role (from all currently loaded tickets regardless of status filter)
  const patientOpenCount = tickets.filter(t => (t.submitterRole === "patient" || !t.submitterRole) && t.status === "Open").length;
  const doctorOpenCount = tickets.filter(t => t.submitterRole === "doctor" && t.status === "Open").length;
  const clinicOpenCount = tickets.filter(t => t.submitterRole === "clinic" && t.status === "Open").length;
  const complaintOpenCount = tickets.filter(t => COMPLAINT_CATEGORIES.includes(t.category) && t.status === "Open").length;
  const expiredOpenCount = tickets.filter(t => t.category === "expired_product" && t.status === "Open").length;

  function formatDate(iso: string) {
    try {
      return new Date(iso).toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
    } catch { return iso; }
  }

  const statusColors: Record<Status, string> = {
    "Open": "bg-[#EB5757] text-white",
    "Closed": "bg-[#1DA877] text-white",
  };

  const displayName = (t: Ticket) => t.submitterName || t.patientName || `Unknown ${roleLabel(t.submitterRole)}`;

  return (
    <ProtectedRoute>
      <div className="w-full pb-12 font-sans animate-in fade-in duration-300">
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-7 items-start">

          {/* LEFT COLUMN */}
          <div className={`${selected ? "xl:col-span-8" : "xl:col-span-12"} flex flex-col gap-5`}>

            <h1 className="text-[28px] font-medium text-[#1e293b] tracking-tight">Support and Tickets</h1>

            {/* Role tabs */}
            <div className="flex flex-wrap items-center gap-2">
              {([
                { key: "all", label: "All Requests" },
                { key: "patient", label: "Patient Requests", count: patientOpenCount },
                { key: "doctor", label: "Doctor Requests", count: doctorOpenCount },
                { key: "clinic", label: "Clinic Requests", count: clinicOpenCount },
                { key: "complaints", label: "Doctor & Clinic Complaints", count: complaintOpenCount },
                { key: "expired", label: "Expired Products", count: expiredOpenCount },
              ] as { key: TabKey; label: string; count?: number }[]).map(({ key, label, count }) => (
                <button
                  key={key}
                  onClick={() => setTab(key)}
                  className={`px-5 py-2 rounded-full text-[13px] font-semibold transition-all flex items-center gap-2 ${
                    tab === key ? "bg-[#1E293B] text-white shadow-md" : "bg-white text-slate-500 hover:text-slate-800 border border-slate-100"
                  }`}
                >
                  {label}
                  {count !== undefined && count > 0 && (
                    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${tab === key ? "bg-white/20 text-white" : "bg-rose-50 text-rose-500"}`}>
                      {count} open
                    </span>
                  )}
                </button>
              ))}
            </div>

            {/* Status filters */}
            <div className="flex items-center justify-between flex-wrap gap-4">
              <div className="flex flex-wrap items-center gap-2">
                {(["all", "Open", "Closed"] as const).map((s) => (
                  <button
                    key={s}
                    onClick={() => setStatusFilter(s)}
                    className={`px-5 py-2 rounded-full text-[13px] font-semibold transition-all ${
                      statusFilter === s ? "bg-[#1E293B] text-white shadow-md" : "bg-white text-slate-500 hover:text-slate-800 border border-slate-100"
                    }`}
                  >
                    {s === "all" ? "All" : s}
                  </button>
                ))}
                <select
                  id="support-brand-filter"
                  value={brandFilter}
                  onChange={(e) => setBrandFilter(e.target.value)}
                  className="px-4 py-2 rounded-full text-[13px] font-semibold bg-white text-slate-600 border border-slate-100"
                  aria-label="Filter by brand"
                >
                  <option value="all">All brands</option>
                  {Object.entries(orgNames).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                </select>
                <button
                  onClick={() => setAssistantOnly((v) => !v)}
                  className={`px-5 py-2 rounded-full text-[13px] font-semibold transition-all ${
                    assistantOnly ? "bg-[#1E293B] text-white shadow-md" : "bg-white text-slate-500 hover:text-slate-800 border border-slate-100"
                  }`}
                >
                  From assistant
                </button>
              </div>
              <button onClick={fetchTickets} className="w-9 h-9 bg-white rounded-full flex items-center justify-center text-slate-500 hover:text-slate-800 shadow-sm border border-slate-100 transition-all hover:bg-slate-50" title="Refresh">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
              </button>
            </div>

            <div className="hidden xl:flex items-center justify-between text-[13px] font-semibold text-[#64748B] select-none mt-1">
              <div className="flex items-center gap-6 flex-1">
                {["Date", "Priority", "Status"].map((filter) => (
                  <span key={filter} className="flex items-center gap-1.5">
                    {filter} <DoubleCaret />
                  </span>
                ))}
              </div>
            </div>

            <div className="bg-white rounded-[2rem] shadow-[0_2px_12px_rgba(0,0,0,0.03)] border border-slate-100 p-7 flex flex-col justify-between min-h-[650px]">
              {loading ? (
                <div className="flex-1 flex items-center justify-center">
                  <div className="text-slate-400 text-sm font-medium">Loading tickets...</div>
                </div>
              ) : (
                <>
                <div className="hidden xl:block overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-100 text-[12px] font-semibold text-slate-700">
                        <th className="pb-4 pt-1 font-semibold pl-2 w-[24%]">
                          <div className="flex items-center gap-2">Subject <DoubleCaret /></div>
                        </th>
                        <th className="pb-4 pt-1 font-semibold w-[10%]">
                          <div className="flex items-center gap-2">Priority <DoubleCaret /></div>
                        </th>
                        <th className="pb-4 pt-1 font-semibold w-[14%]">Category</th>
                        <th className="pb-4 pt-1 font-semibold w-[8%]">Type</th>
                        <th className="pb-4 pt-1 font-semibold w-[18%]">Submitter</th>
                        <th className="pb-4 pt-1 font-semibold w-[14%]">Date</th>
                        <th className="pb-4 pt-1 font-semibold w-[12%] text-center">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="py-16 text-center text-slate-400 text-sm">No tickets found</td>
                        </tr>
                      ) : (
                        filtered.map((t) => {
                          const isSelected = selectedId === t.id;
                          const priority = getPriority(t.category);
                          return (
                            <tr
                              key={t.id}
                              onClick={() => setSelectedId(t.id)}
                              className={`cursor-pointer border-b border-slate-50 last:border-0 transition-colors hover:bg-slate-50/50`}
                            >
                              <td className="py-4 pl-2">
                                <p className="text-[13px] font-semibold text-slate-800 leading-tight">{t.subject}</p>
                                <p className="text-[11px] text-slate-400 font-medium">ID: {t.id.slice(0, 8).toUpperCase()}</p>
                                <TicketOriginTags ticket={t} orgNames={orgNames} />
                              </td>
                              <td className={`py-4 text-[12px] font-semibold ${priorityColor[priority]}`}>{priority}</td>
                              <td className="py-4 text-[12px] text-slate-500 font-medium capitalize">{(t.category || "").replace(/_/g, " ")}</td>
                              <td className="py-4">
                                <span className={`inline-flex px-2 py-1 rounded-full text-[10px] font-semibold ${roleBadgeColor(t.submitterRole)}`}>
                                  {roleLabel(t.submitterRole)}
                                </span>
                              </td>
                              <td className="py-4 pr-4">
                                <div className="flex items-center gap-3">
                                  <div className="w-8 h-8 rounded-full bg-slate-100 flex items-center justify-center text-slate-600 font-semibold text-[12px] flex-shrink-0">
                                    {displayName(t).slice(0, 1).toUpperCase()}
                                  </div>
                                  <div>
                                    <p className="text-[12px] font-semibold text-slate-800 leading-tight">{displayName(t)}</p>
                                  </div>
                                </div>
                              </td>
                              <td className="py-4 text-[12px] text-slate-500 font-medium">{formatDate(t.createdAt)}</td>
                              <td className="py-4 text-center">
                                <span className={`inline-flex items-center justify-center px-3 py-1.5 rounded-full text-[11px] font-semibold ${statusColors[t.status] || "bg-slate-100 text-slate-600"}`}>
                                  {t.status}
                                </span>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
                {filtered.length > 0 && !loading && (
                  <div className="xl:hidden flex flex-col gap-4">
                    {filtered.map((t) => {
                      const isSelected = selectedId === t.id;
                      const priority = getPriority(t.category);
                      return (
                        <div
                          key={t.id}
                          onClick={() => setSelectedId(isSelected ? null : t.id)}
                          className={`p-5 flex flex-col gap-3 cursor-pointer transition-colors duration-200 bg-white rounded-2xl shadow-sm border ${isSelected ? 'border-[#6A8BFF]/40 bg-[#f8faff]' : 'border-slate-100 hover:bg-slate-50/50'}`}
                        >
                          <div className="flex items-center justify-between">
                            <div className="min-w-0 flex-1 pr-2">
                              <p className="text-[14px] font-semibold text-slate-800 truncate mb-0.5">{t.subject}</p>
                              <p className="text-[12px] text-slate-400 font-medium">ID: {t.id.slice(0, 8).toUpperCase()}</p>
                              <TicketOriginTags ticket={t} orgNames={orgNames} />
                            </div>
                            <span className={`inline-flex items-center justify-center px-3 py-1.5 rounded-full text-[10px] font-semibold ${statusColors[t.status] || "bg-slate-100 text-slate-600"}`}>
                              {t.status}
                            </span>
                          </div>
                          <div className="flex items-center gap-3 mt-1">
                            <div className="w-8 h-8 rounded-full bg-slate-100 flex items-center justify-center text-slate-600 font-semibold text-[12px] flex-shrink-0">
                              {displayName(t).slice(0, 1).toUpperCase()}
                            </div>
                            <div className="flex flex-col">
                              <p className="text-[12px] font-semibold text-slate-800 leading-tight">{displayName(t)}</p>
                              <span className={`inline-flex px-2 py-0.5 mt-0.5 w-fit rounded-full text-[9px] font-semibold ${roleBadgeColor(t.submitterRole)}`}>
                                {roleLabel(t.submitterRole)}
                              </span>
                            </div>
                          </div>
                          <div className="flex flex-col gap-3 mt-2 pt-3 border-t border-slate-50">
                            <div className="flex items-center justify-between">
                              <div className="flex flex-col">
                                <span className="text-[10px] text-slate-400 uppercase tracking-wider">Priority</span>
                                <span className={`text-[12px] font-semibold ${priorityColor[priority]}`}>{priority}</span>
                              </div>
                              <div className="flex flex-col items-end">
                                <span className="text-[10px] text-slate-400 uppercase tracking-wider">Category</span>
                                <span className="text-[12px] text-slate-500 font-medium capitalize">{(t.category || "").replace(/_/g, " ")}</span>
                              </div>
                            </div>
                            <div className="flex items-center justify-between">
                              <span className="text-[10px] text-slate-400 uppercase tracking-wider">Date</span>
                              <span className="text-[12px] text-slate-500 font-medium">{formatDate(t.createdAt)}</span>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                </>
              )}

              <div className="mt-6 border-t border-slate-50 pt-5">
                {(
                  <Pagination 
                    currentPage={currentPage} 
                    totalPages={Math.ceil(1 / itemsPerPage)} 
                    onPageChange={setCurrentPage} 
                  />
                )}
              </div>
            </div>
          </div>

          {/* RIGHT: Ticket Details Panel */}
          {selected && (
            <>
            <div className="xl:hidden fixed inset-0 bg-slate-900/40 z-[100] animate-in fade-in" onClick={() => setSelectedId(null)} />
            <div className="fixed inset-x-0 bottom-0 z-[101] max-h-[85vh] overflow-y-auto xl:static xl:z-auto xl:max-h-none xl:col-span-4 bg-white rounded-t-[2rem] xl:rounded-[2rem] shadow-[0_-8px_30px_rgba(0,0,0,0.12)] xl:shadow-[0_2px_12px_rgba(0,0,0,0.03)] border-t xl:border border-slate-100 p-7 animate-in slide-in-from-bottom-5 xl:slide-in-from-right-3 duration-300 flex flex-col gap-5">

              <div className="flex items-center justify-between">
                <h2 className="text-[17px] font-medium text-slate-800 tracking-tight">{selected.subject}</h2>
                <button onClick={() => setSelectedId(null)} className="w-7 h-7 rounded-full hover:bg-slate-50 flex items-center justify-center text-slate-400 hover:text-slate-600 transition shadow-sm border border-slate-100">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>

              {/* Type badge */}
              <div className="flex items-center gap-2">
                <span className={`inline-flex px-3 py-1 rounded-full text-[11px] font-semibold ${roleBadgeColor(selected.submitterRole)}`}>
                  {roleLabel(selected.submitterRole)} Request
                </span>
                <TicketOriginTags ticket={selected} orgNames={orgNames} />
              </div>

              {/* Status toggle */}
              <div className="flex items-center gap-2 flex-wrap">
                {(["Open", "Closed"] as Status[]).map((s) => (
                  <button
                    key={s}
                    disabled={savingStatus}
                    onClick={() => handleStatusChange(s)}
                    className={`px-3 py-1.5 rounded-full text-[11px] font-semibold border transition ${
                      selected.status === s
                        ? s === "Open" ? "bg-[#EB5757] text-white border-[#EB5757]" : "bg-[#1DA877] text-white border-[#1DA877]"
                        : "bg-white text-slate-400 border-slate-100 hover:border-slate-300"
                    }`}
                  >
                    {s}
                  </button>
                ))}
              </div>

              {/* Created by */}
              <div>
                <p className="text-[12.5px] font-semibold text-slate-800 mb-2">
                  {roleLabel(selected.submitterRole)}
                </p>
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-full bg-slate-100 flex items-center justify-center text-slate-600 font-semibold text-[13px] flex-shrink-0">
                    {displayName(selected).slice(0, 1).toUpperCase()}
                  </div>
                  <div>
                    <p className="text-[13px] font-medium text-slate-800">{displayName(selected)}</p>
                    <p className="text-[11px] text-slate-400 font-medium">ID: {selected.id.slice(0, 8).toUpperCase()}</p>
                  </div>
                </div>
              </div>

              {/* Properties */}
              <div className="bg-[#f8fafd] rounded-[1.25rem] p-5 space-y-3 border border-slate-50">
                <div className="flex items-start justify-between gap-4">
                  <span className="text-[11px] text-slate-400 font-semibold shrink-0">Category</span>
                  <span className="text-[11px] text-slate-800 font-semibold capitalize">{(selected.category || "").replace(/_/g, " ")}</span>
                </div>
                <div className="flex items-start justify-between gap-4">
                  <span className="text-[11px] text-slate-400 font-semibold shrink-0">Date Created</span>
                  <span className="text-[11px] text-slate-800 font-semibold text-right">{formatDate(selected.createdAt)}</span>
                </div>
                <div className="flex items-start justify-between gap-4">
                  <span className="text-[11px] text-slate-400 font-semibold shrink-0">Last Updated</span>
                  <span className="text-[11px] text-slate-800 font-semibold text-right">{formatDate(selected.updatedAt)}</span>
                </div>
              </div>

              {/* What the complaint is about */}
              {selected.complaint && (
                <div className="bg-amber-50/60 rounded-[1.25rem] p-5 space-y-3 border border-amber-100">
                  <p className="text-[12.5px] font-semibold text-slate-800">
                    {selected.complaint.type === "expired_product" ? "Expired product" : selected.complaint.type === "doctor" ? "Complaint about doctor" : "Complaint about clinic"}
                  </p>
                  {selected.complaint.type === "expired_product" ? (
                    <>
                      <div className="flex items-start justify-between gap-4">
                        <span className="text-[11px] text-slate-400 font-semibold shrink-0">Order</span>
                        <span className="text-[11px] text-slate-800 font-semibold text-right">#{(selected.complaint.orderId ?? "").slice(0, 8).toUpperCase()}</span>
                      </div>
                      {(selected.complaint.items ?? []).map((i) => (
                        <div key={i.medicineId} className="flex items-start justify-between gap-4">
                          <span className="text-[11px] text-slate-800 font-semibold">{i.name}</span>
                          <span className="text-[11px] text-slate-500 font-medium text-right">{i.pharmacyName ?? "Unknown distributor"}</span>
                        </div>
                      ))}
                    </>
                  ) : (
                    <>
                      <div className="flex items-start justify-between gap-4">
                        <span className="text-[11px] text-slate-400 font-semibold shrink-0">Doctor</span>
                        <span className="text-[11px] text-slate-800 font-semibold text-right">{selected.complaint.doctorName}</span>
                      </div>
                      <div className="flex items-start justify-between gap-4">
                        <span className="text-[11px] text-slate-400 font-semibold shrink-0">Clinic</span>
                        <span className="text-[11px] text-slate-800 font-semibold text-right">{selected.complaint.clinicName ?? "—"}</span>
                      </div>
                      {selected.complaint.scheduledAt && (
                        <div className="flex items-start justify-between gap-4">
                          <span className="text-[11px] text-slate-400 font-semibold shrink-0">Appointment</span>
                          <span className="text-[11px] text-slate-800 font-semibold text-right">{formatDate(selected.complaint.scheduledAt)}</span>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* Description */}
              <div>
                <p className="text-[12.5px] font-semibold text-slate-800 mb-2">Message</p>
                <p className="text-[12px] text-slate-500 font-medium leading-relaxed bg-slate-50 rounded-xl p-4">
                  {selected.description}
                </p>
                {selected.transcript && (
                  <div className="mt-3">
                    <p className="text-[12.5px] font-semibold text-slate-800 mb-2">Conversation with the assistant</p>
                    <p className="text-[12px] text-slate-500 font-medium leading-relaxed bg-slate-50 rounded-xl p-4 whitespace-pre-wrap max-h-72 overflow-y-auto">
                      {selected.transcript}
                    </p>
                  </div>
                )}
                {selected.attachments && selected.attachments.length > 0 && (
                  <div className="flex flex-wrap gap-2 mt-2">
                    {selected.attachments.map((att) => (
                      <a
                        key={att.id}
                        href={att.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-center gap-2 bg-slate-50 border border-slate-100 rounded-lg px-3 py-2 hover:border-[#6A8BFF] transition-colors"
                      >
                        {isImageAttachment(att.contentType) ? (
                          <img src={att.url} alt={att.fileName} className="w-8 h-8 rounded object-cover shrink-0" />
                        ) : (
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#6A8BFF" strokeWidth={2} className="shrink-0">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
                            <path strokeLinecap="round" strokeLinejoin="round" d="M14 2v6h6" />
                          </svg>
                        )}
                        <span className="text-[11px] text-[#4468E0] font-semibold truncate max-w-[140px]">{att.fileName}</span>
                      </a>
                    ))}
                  </div>
                )}
              </div>

              {/* Comment Thread */}
              <div>
                <p className="text-[12.5px] font-bold text-slate-800 mb-2">Conversation</p>
                <div className="flex flex-col gap-3 max-h-[260px] overflow-y-auto mb-3">
                  {(selected.comments ?? []).length === 0 ? (
                    <p className="text-[11px] text-slate-400 font-medium text-center py-2">No comments yet.</p>
                  ) : (
                    selected.comments!.map((c) => {
                      const isAdmin = c.authorRole === "admin";
                      return (
                        <div key={c.id} className={`flex flex-col gap-0.5 ${isAdmin ? "items-end" : "items-start"}`}>
                          <div className={`max-w-[85%] rounded-xl p-3 ${isAdmin ? "bg-[#6A8BFF] text-white" : "bg-slate-50 text-slate-700"}`}>
                            <p className={`text-[10px] font-bold mb-0.5 ${isAdmin ? "text-white/80" : "text-slate-400"}`}>
                              {isAdmin ? "You (Admin)" : roleLabel(selected.submitterRole)}
                            </p>
                            <p className="text-[12px] leading-relaxed">{c.message}</p>
                          </div>
                          <span className="text-[10px] text-slate-400 px-1">{formatDate(c.createdAt)}</span>
                        </div>
                      );
                    })
                  )}
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={newComment}
                    onChange={(e) => setNewComment(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") handleAddComment(); }}
                    placeholder={selected.status === "Closed" ? "This ticket is closed" : "Add a comment..."}
                    disabled={postingComment || selected.status === "Closed"}
                    className="flex-1 border border-slate-100 rounded-xl px-3 py-2.5 text-[12px] font-medium text-slate-700 placeholder:text-slate-300 focus:outline-none focus:border-[#6A8BFF] bg-[#f8fafd] transition disabled:opacity-60"
                  />
                  <button
                    onClick={handleAddComment}
                    disabled={!newComment.trim() || postingComment || selected.status === "Closed"}
                    className="px-4 py-2.5 bg-[#6A8BFF] hover:bg-[#5a7ae6] disabled:opacity-50 text-white rounded-xl text-[12px] font-bold transition"
                  >
                    {postingComment ? "..." : "Send"}
                  </button>
                </div>
              </div>

              {/* Admin Reply */}
              <div>
                <p className="text-[12.5px] font-semibold text-slate-800 mb-2">Admin Reply</p>
                {selected.adminReply && (
                  <div className="bg-blue-50 border-l-4 border-[#6A8BFF] rounded-xl p-3 mb-3">
                    <p className="text-[11px] font-semibold text-[#6A8BFF] mb-1">Sent reply</p>
                    <p className="text-[12px] text-slate-600 leading-relaxed">{selected.adminReply}</p>
                  </div>
                )}
                <textarea
                  className="w-full border border-slate-100 rounded-xl p-4 text-[12px] font-medium text-slate-700 placeholder:text-slate-300 resize-none focus:outline-none focus:border-[#6A8BFF] bg-[#f8fafd] transition min-h-[100px]"
                  placeholder={`Type your reply to the ${roleLabel(selected.submitterRole).toLowerCase()}...`}
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                />
                <button
                  onClick={handleSendReply}
                  disabled={savingReply || !replyText.trim()}
                  className="w-full py-3 mt-2 bg-gradient-to-b from-[#8AA0FF] to-[#5476FC] hover:from-[#7A90FF] hover:to-[#4466FC] disabled:opacity-50 text-white rounded-[1rem] text-[13px] font-semibold transition duration-200"
                >
                  {savingReply ? "Sending..." : "Send Reply"}
                </button>
              </div>
            </div>
            </>
          )}
        </div>
      </div>
    </ProtectedRoute>
  );
}

export default function SupportPage() {
  return (
    <Suspense fallback={null}>
      <SupportPageInner />
    </Suspense>
  );
}
