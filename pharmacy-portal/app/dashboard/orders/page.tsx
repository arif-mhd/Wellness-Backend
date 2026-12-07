"use client";

import { useCallback, useEffect, useState } from "react";
import { useAccountRole } from "@/hooks/useAccountRole";
import { useCountryConfig } from "@/components/CountryConfigContext";
import { formatCurrency } from "@/lib/currency";
import { apiFetch } from "@/lib/apiFetch";

interface OrderItem {
  medicine_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  pharmacyId: string;
  requires_prescription?: boolean;
  status?: string;
  cancelReason?: string | null;
  failReason?: string | null;
}

interface PrescriptionReview {
  status: "pending" | "approved" | "rejected" | "cancelled";
  reason: string | null;
  reviewedAt: string | null;
}

interface Order {
  id: string;
  patientId: string;
  items: OrderItem[];
  delivery_address: string;
  status: string;
  createdAt: string;
  total_amount: number;
  myPrescriptionReview?: PrescriptionReview | null;
  prescription?: { id: string; image_url: string | null; pdf_url: string | null; uploadedAt: string | null } | null;
}

const ORDER_STATUS_STYLE: Record<string, string> = {
  prescription_review: "bg-amber-50 text-amber-700 border-amber-100",
  confirmed:        "bg-blue-50 text-blue-700 border-blue-100",
  accepted:         "bg-cyan-50 text-cyan-700 border-cyan-100",
  packed:           "bg-indigo-50 text-indigo-700 border-indigo-100",
  out_for_delivery: "bg-indigo-50 text-indigo-700 border-indigo-100",
  shipped:          "bg-indigo-50 text-indigo-700 border-indigo-100",
  delivered:        "bg-green-50 text-green-700 border-green-100",
  failed:           "bg-red-50 text-red-600 border-red-100",
  cancelled:        "bg-gray-100 text-gray-500 border-gray-200",
  partial:          "bg-purple-50 text-purple-700 border-purple-100",
};

// Forward-only, mirrors the backend's own NEXT_STATUS map. "shipped" (a
// pre-existing order already at that status) still has a way forward to
// "delivered"; nothing new can ever be set to "shipped" again.
const NEXT_ORDER_STATUS: Record<string, { next: string; label: string } | undefined> = {
  confirmed:        { next: "accepted",         label: "Accept Order" },
  accepted:         { next: "packed",           label: "Mark Packed" },
  packed:           { next: "out_for_delivery", label: "Mark Out for Delivery" },
  out_for_delivery: { next: "delivered",        label: "Mark Delivered" },
  shipped:          { next: "delivered",        label: "Mark Delivered" },
};

function orderStatusLabel(s: string) {
  if (s === "prescription_review") return "Prescription Review";
  if (s === "out_for_delivery") return "Out for Delivery";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function isPdfUrl(url: string) {
  return /\.pdf(\?|$)/i.test(url);
}

interface BookingItem {
  testId: string;
  testName: string;
  category: string;
  labId: string;
  labName: string;
  price: number;
  forPatientId?: string;
  visitMode: "Laboratory" | "Home";
  scheduledAt?: string;
  requires_doctor_approval?: boolean;
}

interface Booking {
  id: string;
  patientId: string;
  items: BookingItem[];
  consultationDate?: string;
  consultationSlot?: string;
  notes?: string;
  status: string;
  results?: { id: string; fileName: string; uploadedAt: string; url: string }[];
  payment_status?: string;
  payment_amount?: number;
  createdAt: string;
  updatedAt?: string;
}

const NEXT_BOOKING_STATUS: Record<string, { next: string; label: string } | undefined> = {
  awaiting:  { next: "confirmed", label: "Confirm Booking" },
  confirmed: { next: "analyzing", label: "Start Analyzing" },
  analyzing: { next: "results",   label: "Mark Results Ready" },
};

interface VaccinationBookingItem {
  vaccineId: string;
  vaccineName: string;
  manufacturer?: string | null;
  labId?: string | null;
  price: number;
  forPatientId?: string;
  visitMode: "Laboratory" | "Home";
  scheduledAt?: string | null;
}

interface VaccinationBooking {
  id: string;
  patientId: string;
  patientName?: string;
  items: VaccinationBookingItem[];
  status: string;
  payment_amount?: number;
  createdAt: string;
  rejectedReason?: string | null;
}

// The provider picks up where doctor approval leaves off, at "confirmed".
const NEXT_VACCINATION_STATUS: Record<string, { next: string; label: string } | undefined> = {
  confirmed:    { next: "scheduled",    label: "Mark Scheduled" },
  scheduled:    { next: "administered", label: "Mark Administered" },
  administered: { next: "completed",    label: "Mark Completed" },
};

const VACCINATION_STATUS_STYLE: Record<string, string> = {
  pending_doctor_approval: "bg-amber-50 text-amber-700 border-amber-100",
  confirmed:    "bg-blue-50 text-blue-700 border-blue-100",
  scheduled:    "bg-indigo-50 text-indigo-700 border-indigo-100",
  administered: "bg-purple-50 text-purple-700 border-purple-100",
  completed:    "bg-green-50 text-green-700 border-green-100",
  rejected:     "bg-red-50 text-red-600 border-red-100",
  cancelled:    "bg-gray-100 text-gray-500 border-gray-200",
};

function vaccinationStatusLabel(s: string) {
  if (s === "pending_doctor_approval") return "Awaiting Doctor";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export default function OrdersPage() {
  const { role } = useAccountRole();
  const { currency } = useCountryConfig();
  const isLab = role === "lab";

  const [orders, setOrders] = useState<Order[]>([]);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [vaccinationBookings, setVaccinationBookings] = useState<VaccinationBooking[]>([]);
  const [labTab, setLabTab] = useState<"tests" | "vaccinations">("tests");
  const [loading, setLoading] = useState(true);
  const [updating, setUpdating] = useState<string | null>(null);
  const [orderError, setOrderError] = useState("");
  const [bookingError, setBookingError] = useState("");

  // Prescription review modal
  const [reviewOrder, setReviewOrder] = useState<Order | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [reviewError, setReviewError] = useState("");
  const [reviewSubmitting, setReviewSubmitting] = useState(false);

  // "Mark delivery failed" modal
  const [failingOrder, setFailingOrder] = useState<Order | null>(null);
  const [failReason, setFailReason] = useState("");
  const [failError, setFailError] = useState("");
  const [failSubmitting, setFailSubmitting] = useState(false);

  const load = useCallback(async () => {
    try {
      if (isLab) {
        const [res, vRes] = await Promise.all([
          apiFetch("/api/lab/my-bookings"),
          apiFetch("/api/vaccines/my-bookings"),
        ]);
        if (res.ok) { const d = await res.json(); setBookings(d.bookings ?? []); }
        if (vRes.ok) { const d = await vRes.json(); setVaccinationBookings(d.bookings ?? []); }
      } else {
        const res = await apiFetch("/api/pharmacy/orders");
        if (res.ok) { const d = await res.json(); setOrders(d.orders ?? []); setOrderError(""); }
        else setOrderError("Couldn't load your orders. Please refresh the page.");
      }
    } catch {
      if (!isLab) setOrderError("Couldn't reach the server to load your orders.");
    } finally {
      setLoading(false);
    }
  }, [isLab]);

  useEffect(() => {
    load();
  }, [load]);

  const updateStatus = async (orderId: string, newStatus: string, reason?: string) => {
    setUpdating(orderId);
    setOrderError("");
    try {
      const res = await apiFetch(`/api/pharmacy/orders/${orderId}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: newStatus, ...(reason ? { reason } : {}) }),
      });
      if (res.ok) {
        await load();
        return true;
      }
      const err = await res.json().catch(() => ({}));
      setOrderError(err.error ?? "Couldn't update order status.");
      return false;
    } catch {
      setOrderError("Couldn't reach the server.");
      return false;
    } finally {
      setUpdating(null);
    }
  };

  const openFail = (order: Order) => {
    setFailingOrder(order);
    setFailReason("");
    setFailError("");
  };

  const submitFail = async () => {
    if (!failingOrder) return;
    if (!failReason.trim()) {
      setFailError("Tell the patient why the delivery failed.");
      return;
    }
    setFailSubmitting(true);
    setFailError("");
    try {
      const res = await apiFetch(`/api/pharmacy/orders/${failingOrder.id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "failed", reason: failReason.trim() }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setFailError(err.error ?? "Couldn't save this.");
        return;
      }
      setFailingOrder(null);
      await load();
    } catch {
      setFailError("Couldn't reach the server.");
    } finally {
      setFailSubmitting(false);
    }
  };

  const openReview = (order: Order) => {
    setReviewOrder(order);
    setRejecting(false);
    setRejectReason("");
    setReviewError("");
  };

  const submitReview = async (decision: "approve" | "reject") => {
    if (!reviewOrder) return;
    if (decision === "reject" && !rejectReason.trim()) {
      setReviewError("Tell the patient why the prescription can't be accepted.");
      return;
    }
    setReviewSubmitting(true);
    setReviewError("");
    try {
      const res = await apiFetch(`/api/pharmacy/orders/${reviewOrder.id}/prescription-review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision, reason: decision === "reject" ? rejectReason.trim() : undefined }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setReviewError(err.error ?? "Couldn't save the review.");
        return;
      }
      setReviewOrder(null);
      await load();
    } catch {
      setReviewError("Couldn't reach the server.");
    } finally {
      setReviewSubmitting(false);
    }
  };

  const updateVaccinationStatus = async (bookingId: string, newStatus: string) => {
    setUpdating(bookingId);
    setBookingError("");
    try {
      const res = await apiFetch(`/api/vaccines/bookings/${bookingId}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: newStatus }),
      });
      if (res.ok) {
        await load();
      } else {
        const err = await res.json().catch(() => ({}));
        setBookingError(err.error ?? "Couldn't update this vaccination booking.");
      }
    } catch {
      setBookingError("Couldn't reach the server.");
    } finally {
      setUpdating(null);
    }
  };

  const updateBookingStatus = async (bookingId: string, newStatus: string) => {
    setUpdating(bookingId);
    setBookingError("");
    try {
      const res = await apiFetch(`/api/lab/bookings/${bookingId}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: newStatus }),
      });
      if (res.ok) {
        await load();
      } else {
        const err = await res.json().catch(() => ({}));
        setBookingError(err.error ?? "Couldn't update this booking.");
      }
    } catch {
      setBookingError("Couldn't reach the server.");
    } finally {
      setUpdating(null);
    }
  };

  // The lab's own signed report for a booking (PDF). Mark Results Ready stays
  // disabled until at least one is uploaded.
  const uploadResult = async (bookingId: string, file: File) => {
    setUpdating(bookingId);
    setBookingError("");
    try {
      const form = new FormData();
      form.append("result", file);
      const res = await apiFetch(`/api/lab/bookings/${bookingId}/results`, { method: "POST", body: form });
      if (res.ok) {
        await load();
      } else {
        const err = await res.json().catch(() => ({}));
        setBookingError(err.error ?? "Upload failed.");
      }
    } catch {
      setBookingError("Couldn't reach the server.");
    } finally {
      setUpdating(null);
    }
  };

  const removeResult = async (bookingId: string, resultId: string) => {
    setUpdating(bookingId);
    setBookingError("");
    try {
      const res = await apiFetch(`/api/lab/bookings/${bookingId}/results/${resultId}`, { method: "DELETE" });
      if (res.ok) {
        await load();
      } else {
        const err = await res.json().catch(() => ({}));
        setBookingError(err.error ?? "Couldn't remove the file.");
      }
    } catch {
      setBookingError("Couldn't reach the server.");
    } finally {
      setUpdating(null);
    }
  };

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center min-h-[60vh]">
        <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-[#5476FC]" />
      </div>
    );
  }

  if (isLab) {
    return (
      <div className="px-8 pb-12 font-outfit select-none animate-fade-in">
        {/* Header */}
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-6 mb-8 mt-2">
          <div className="flex flex-col gap-1">
            <span className="text-[#707070] font-normal text-sm tracking-[-0.28px]">
              {labTab === "tests"
                ? `${bookings.length} booking${bookings.length !== 1 ? "s" : ""} found`
                : `${vaccinationBookings.length} vaccination${vaccinationBookings.length !== 1 ? "s" : ""} found`}
            </span>
            <h1 className="text-[#383F45] font-normal text-[32px] leading-none tracking-[-0.64px]">
              Bookings
            </h1>
          </div>

          <div className="flex items-center gap-1 bg-[#F8FAFC] border border-[#EBEEF5] rounded-xl p-1 self-start">
            <button
              onClick={() => setLabTab("tests")}
              className={`px-4 py-2 text-xs font-medium rounded-lg transition-colors ${
                labTab === "tests" ? "bg-white text-[#24292E] shadow-sm" : "text-[#676E76] hover:text-[#24292E]"
              }`}
            >
              Lab Tests ({bookings.length})
            </button>
            <button
              onClick={() => setLabTab("vaccinations")}
              className={`px-4 py-2 text-xs font-medium rounded-lg transition-colors ${
                labTab === "vaccinations" ? "bg-white text-[#24292E] shadow-sm" : "text-[#676E76] hover:text-[#24292E]"
              }`}
            >
              Vaccinations ({vaccinationBookings.length})
            </button>
          </div>
        </div>

        {labTab === "vaccinations" ? (
          <div className="bg-white rounded-xl border border-[#EBEEF5] shadow-sm overflow-hidden">
            {bookingError && (
              <div className="m-4 px-4 py-3 bg-[#FEE2E2] border border-[#FCA5A5] rounded-xl text-sm text-[#F25252] font-medium">{bookingError}</div>
            )}
            {vaccinationBookings.length === 0 ? (
              <div className="py-20 flex flex-col items-center text-center">
                <p className="font-semibold text-[#24292E] mb-1 text-base">No vaccination bookings yet</p>
                <p className="text-sm text-[#676E76]">Approved vaccination bookings for your vaccines appear here</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-[#F8FAFC] border-b border-[#EBEEF5]">
                      <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider">Booking</th>
                      <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider">Vaccine(s)</th>
                      <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider">Visit Mode / Scheduled</th>
                      <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider text-right">Total</th>
                      <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EBEEF5]">
                    {vaccinationBookings.map((b) => {
                      const action = NEXT_VACCINATION_STATUS[b.status];
                      return (
                        <tr key={b.id} className="group hover:bg-[#F8FAFC] transition-colors duration-200">
                          <td className="px-6 py-4">
                            <div className="flex flex-col gap-1">
                              <div className="flex items-center gap-2">
                                <span className="font-medium text-sm text-[#24292E]">{b.patientName ?? "Patient"}</span>
                                <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border ${VACCINATION_STATUS_STYLE[b.status] ?? "bg-blue-50 text-blue-700 border-blue-100"}`}>
                                  {vaccinationStatusLabel(b.status)}
                                </span>
                              </div>
                              <span className="text-[11px] text-[#676E76]">#{b.id.slice(0, 8)} · Booked {new Date(b.createdAt).toLocaleDateString()}</span>
                              {b.status === "rejected" && b.rejectedReason && (
                                <span className="text-[10px] text-red-500">Declined: {b.rejectedReason}</span>
                              )}
                            </div>
                          </td>
                          <td className="px-6 py-4 text-sm text-[#383F45]">
                            <ul className="flex flex-col gap-1">
                              {b.items.map((item, idx) => (
                                <li key={idx} className="flex items-center justify-between gap-4">
                                  <span className="text-xs">{item.vaccineName}</span>
                                  <span className="text-[11px] text-[#676E76]">{formatCurrency(item.price.toFixed(2), currency)}</span>
                                </li>
                              ))}
                            </ul>
                          </td>
                          <td className="px-6 py-4 text-sm text-[#383F45] max-w-[220px]">
                            <ul className="flex flex-col gap-1">
                              {b.items.map((item, idx) => (
                                <li key={idx} className="flex flex-col">
                                  <span className="text-xs font-medium">{item.visitMode}</span>
                                  {item.scheduledAt && (
                                    <span className="text-[11px] text-[#676E76]">
                                      {new Date(item.scheduledAt).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}
                                    </span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium text-[#5476FC]">
                            {formatCurrency((b.payment_amount ?? 0).toFixed(2), currency)}
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap text-right">
                            {action ? (
                              <button
                                onClick={() => updateVaccinationStatus(b.id, action.next)}
                                disabled={updating === b.id}
                                className="px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
                              >
                                {updating === b.id ? "Updating..." : action.label}
                              </button>
                            ) : (
                              <span className="text-[11px] text-[#A0A8B0]">
                                {b.status === "pending_doctor_approval" ? "Awaiting doctor" : "No action needed"}
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ) : (
        <div className="bg-white rounded-xl border border-[#EBEEF5] shadow-sm overflow-hidden">
          {bookingError && (
            <div className="m-4 px-4 py-3 bg-[#FEE2E2] border border-[#FCA5A5] rounded-xl text-sm text-[#F25252] font-medium">{bookingError}</div>
          )}
          {bookings.length === 0 ? (
            <div className="py-20 flex flex-col items-center text-center">
              <div className="w-12 h-12 rounded-xl bg-[#F8FAFC] flex items-center justify-center mb-4">
                <svg className="w-6 h-6 text-[#C0C8D0]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
                </svg>
              </div>
              <p className="font-semibold text-[#24292E] mb-1 text-base">No bookings yet</p>
              <p className="text-sm text-[#676E76]">Incoming patient bookings will appear here</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-[#F8FAFC] border-b border-[#EBEEF5]">
                    <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider">Booking Details</th>
                    <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider">Test(s)</th>
                    <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider">Visit Mode / Scheduled</th>
                    <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider text-right">Total</th>
                    <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EBEEF5]">
                  {bookings.map((booking) => {
                    const action = NEXT_BOOKING_STATUS[booking.status];
                    return (
                      <tr key={booking.id} className="group hover:bg-[#F8FAFC] transition-colors duration-200">
                        <td className="px-6 py-4">
                          <div className="flex flex-col gap-1">
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-sm text-[#24292E]">Booking #{booking.id.slice(0, 8)}</span>
                              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border bg-blue-50 text-blue-700 border-blue-100">
                                {booking.status.charAt(0).toUpperCase() + booking.status.slice(1)}
                              </span>
                            </div>
                            <span className="text-[11px] text-[#676E76]">Placed on {new Date(booking.createdAt).toLocaleDateString()}</span>
                          </div>
                        </td>
                        <td className="px-6 py-4 text-sm text-[#383F45]">
                          <ul className="flex flex-col gap-1">
                            {booking.items.map((item, idx) => (
                              <li key={idx} className="flex flex-col gap-0.5">
                                <div className="flex items-center justify-between gap-4">
                                  <span className="text-xs">{item.testName}</span>
                                  <span className="text-[11px] text-[#676E76]">{formatCurrency(item.price.toFixed(2), currency)}</span>
                                </div>
                                {item.forPatientId && (
                                  <span className="text-[10px] text-[#A0A8B0]">For patient: {item.forPatientId.slice(0, 8)}</span>
                                )}
                              </li>
                            ))}
                          </ul>
                        </td>
                        <td className="px-6 py-4 text-sm text-[#383F45] max-w-[220px]">
                          <ul className="flex flex-col gap-1">
                            {booking.items.map((item, idx) => (
                              <li key={idx} className="flex flex-col">
                                <span className="text-xs font-medium">{item.visitMode}</span>
                                {item.scheduledAt && (
                                  <span className="text-[11px] text-[#676E76]">
                                    {new Date(item.scheduledAt).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}
                                  </span>
                                )}
                              </li>
                            ))}
                          </ul>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium text-[#5476FC]">
                          {formatCurrency((booking.payment_amount ?? 0).toFixed(2), currency)}
                        </td>
                        <td className="px-6 py-4 text-right">
                          <div className="flex flex-col items-end gap-2">
                            {(booking.status === "analyzing" || booking.status === "results") && (booking.results?.length ?? 0) > 0 && (
                              <ul className="flex flex-col gap-1 items-end">
                                {booking.results!.map((r) => (
                                  <li key={r.id} className="flex items-center gap-2 text-[11px] text-[#383F45]">
                                    <a href={r.url} target="_blank" rel="noreferrer" className="text-[#5476FC] hover:underline max-w-[160px] truncate">{r.fileName}</a>
                                    {booking.status === "analyzing" && (
                                      <button onClick={() => removeResult(booking.id, r.id)} disabled={updating === booking.id} className="text-[#F25252] hover:underline disabled:opacity-50">Remove</button>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            )}
                            {booking.status === "analyzing" && (
                              <label className="px-3 py-1.5 text-xs font-medium text-[#5476FC] border border-[#C7D2FE] rounded-lg hover:bg-[#EEF2FF] cursor-pointer transition-colors">
                                {updating === booking.id ? "Working..." : "Upload result PDF"}
                                <input
                                  type="file"
                                  accept="application/pdf"
                                  className="hidden"
                                  disabled={updating === booking.id}
                                  onChange={(e) => {
                                    const f = e.target.files?.[0];
                                    e.target.value = "";
                                    if (f) uploadResult(booking.id, f);
                                  }}
                                />
                              </label>
                            )}
                            {action && (
                              <button
                                onClick={() => updateBookingStatus(booking.id, action.next)}
                                disabled={updating === booking.id || (booking.status === "analyzing" && (booking.results?.length ?? 0) === 0)}
                                title={booking.status === "analyzing" && (booking.results?.length ?? 0) === 0 ? "Upload the result PDF first" : undefined}
                                className="px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
                              >
                                {updating === booking.id ? "Updating..." : action.label}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
        )}
      </div>
    );
  }

  return (
    <div className="px-8 pb-12 font-outfit select-none animate-fade-in">
      {/* Header */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-6 mb-8 mt-2">
        <div className="flex flex-col gap-1">
          <span className="text-[#707070] font-normal text-sm tracking-[-0.28px]">
            {orders.length} order{orders.length !== 1 ? "s" : ""} found
          </span>
          <h1 className="text-[#383F45] font-normal text-[32px] leading-none tracking-[-0.64px]">
            Incoming Orders
          </h1>
        </div>
      </div>

      <div className="bg-white rounded-xl border border-[#EBEEF5] shadow-sm overflow-hidden">
        {orderError && (
          <div className="m-4 px-4 py-3 bg-[#FEE2E2] border border-[#FCA5A5] rounded-xl text-sm text-[#F25252] font-medium">{orderError}</div>
        )}
        {orders.length === 0 ? (
          <div className="py-20 flex flex-col items-center text-center">
            <div className="w-12 h-12 rounded-xl bg-[#F8FAFC] flex items-center justify-center mb-4">
              <svg className="w-6 h-6 text-[#C0C8D0]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
              </svg>
            </div>
            <p className="font-semibold text-[#24292E] mb-1 text-base">No orders yet</p>
            <p className="text-sm text-[#676E76]">Incoming patient orders will appear here</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#F8FAFC] border-b border-[#EBEEF5]">
                  <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider">Order Details</th>
                  <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider">Items</th>
                  <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider">Delivery Address</th>
                  <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider text-right">Total</th>
                  <th className="px-6 py-4 text-xs font-medium text-[#676E76] uppercase tracking-wider text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EBEEF5]">
                {orders.map((order) => (
                  <tr key={order.id} className="group hover:bg-[#F8FAFC] transition-colors duration-200">
                    <td className="px-6 py-4">
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-sm text-[#24292E]">Order #{order.id.slice(0, 8)}</span>
                          <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border ${ORDER_STATUS_STYLE[order.status] ?? "bg-blue-50 text-blue-700 border-blue-100"}`}>
                            {orderStatusLabel(order.status)}
                          </span>
                        </div>
                        <span className="text-[11px] text-[#676E76]">Placed on {new Date(order.createdAt).toLocaleDateString()}</span>
                        {order.myPrescriptionReview?.status === "approved" && (
                          <span className="text-[10px] text-green-600">Prescription approved</span>
                        )}
                        {order.myPrescriptionReview?.status === "rejected" && (
                          <span className="text-[10px] text-red-500">Prescription rejected: {order.myPrescriptionReview.reason}</span>
                        )}
                        {order.status === "failed" && order.items.find((i) => i.failReason) && (
                          <span className="text-[10px] text-red-500">Delivery failed: {order.items.find((i) => i.failReason)?.failReason}</span>
                        )}
                      </div>
                    </td>
                    <td className="px-6 py-4 text-sm text-[#383F45]">
                      <ul className="flex flex-col gap-1">
                        {order.items.map((item, idx) => (
                          <li key={idx} className="flex items-center justify-between gap-4">
                            <span className={`text-xs ${item.status === "cancelled" ? "line-through text-[#A0A8B0]" : ""}`}>
                              {item.quantity}x {item.name}
                              {item.requires_prescription && (
                                <span className="ml-1.5 inline-flex px-1.5 py-px rounded text-[9px] font-semibold bg-amber-50 text-amber-700 border border-amber-100">Rx</span>
                              )}
                            </span>
                            <span className="text-[11px] text-[#676E76]">{formatCurrency(Number((item.quantity ?? 0) * (item.unit_price ?? 0)).toFixed(2), currency)}</span>
                          </li>
                        ))}
                      </ul>
                    </td>
                    <td className="px-6 py-4 text-sm text-[#383F45] max-w-[250px]">
                      {order.delivery_address}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium text-[#5476FC]">
                      {formatCurrency(Number(order.total_amount ?? 0).toFixed(2), currency)}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-right">
                      {order.myPrescriptionReview?.status === "pending" && (
                        <button
                          onClick={() => openReview(order)}
                          className="px-3 py-1.5 text-xs font-medium text-white bg-amber-500 rounded-lg hover:bg-amber-600 transition-colors"
                        >
                          Review Prescription
                        </button>
                      )}
                      {order.myPrescriptionReview && order.myPrescriptionReview.status !== "pending" && order.prescription && (
                        <button
                          onClick={() => openReview(order)}
                          className="block ml-auto mb-1.5 text-[11px] text-[#5476FC] hover:underline"
                        >
                          View prescription
                        </button>
                      )}
                      {(() => {
                        const action = NEXT_ORDER_STATUS[order.status];
                        if (!action) return null;
                        return (
                          <div className="flex flex-col items-end gap-1.5">
                            <button
                              onClick={() => updateStatus(order.id, action.next)}
                              disabled={updating === order.id}
                              className={`px-3 py-1.5 text-xs font-medium text-white rounded-lg disabled:opacity-50 transition-colors ${action.next === "delivered" ? "bg-green-600 hover:bg-green-700" : "bg-blue-600 hover:bg-blue-700"}`}
                            >
                              {updating === order.id ? "Updating..." : action.label}
                            </button>
                            {/* The backend only lets an order fail once it has been accepted and until it is
                                delivered (accepted -> packed -> out for delivery), not on a brand-new one. */}
                            {["accepted", "packed", "out_for_delivery"].includes(order.status) && (
                              <button
                                onClick={() => openFail(order)}
                                disabled={updating === order.id}
                                className="text-[11px] text-[#F25252] hover:underline disabled:opacity-50"
                              >
                                Mark delivery failed
                              </button>
                            )}
                          </div>
                        );
                      })()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {reviewOrder && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => !reviewSubmitting && setReviewOrder(null)}>
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-3xl max-h-[90vh] overflow-hidden flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="px-6 py-4 border-b border-[#EBEEF5] flex items-center justify-between">
              <div>
                <h2 className="text-lg text-[#24292E] font-medium">Prescription — Order #{reviewOrder.id.slice(0, 8)}</h2>
                <p className="text-xs text-[#676E76]">
                  Check the prescription covers the Rx items below, is legible, signed and in date.
                </p>
              </div>
              <button onClick={() => setReviewOrder(null)} disabled={reviewSubmitting} className="w-8 h-8 rounded-full hover:bg-[#F8FAFC] text-[#A0A8B0] hover:text-[#24292E]">✕</button>
            </div>

            <div className="flex-1 overflow-y-auto grid grid-cols-1 md:grid-cols-5 gap-6 p-6">
              <div className="md:col-span-3 bg-[#F8FAFC] rounded-xl border border-[#EBEEF5] min-h-[320px] flex items-center justify-center overflow-hidden">
                {(() => {
                  const url = reviewOrder.prescription?.pdf_url || reviewOrder.prescription?.image_url;
                  if (!url) return <p className="text-sm text-[#A0A8B0]">The prescription file couldn&apos;t be loaded.</p>;
                  if (isPdfUrl(url)) return <iframe src={url} title="Prescription" className="w-full h-[60vh]" />;
                  return (
                    <a href={url} target="_blank" rel="noreferrer" title="Open full size">
                      <img src={url} alt="Uploaded prescription" className="max-h-[60vh] w-auto object-contain" />
                    </a>
                  );
                })()}
              </div>

              <div className="md:col-span-2 flex flex-col gap-4">
                <div>
                  <p className="text-xs font-semibold text-[#676E76] uppercase tracking-wider mb-2">Items in this order</p>
                  <ul className="flex flex-col gap-1.5">
                    {reviewOrder.items.map((item, idx) => (
                      <li key={idx} className="text-sm text-[#383F45] flex items-center gap-2">
                        <span>{item.quantity}x {item.name}</span>
                        {item.requires_prescription && (
                          <span className="inline-flex px-1.5 py-px rounded text-[9px] font-semibold bg-amber-50 text-amber-700 border border-amber-100">Rx</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>

                {reviewOrder.prescription?.uploadedAt && (
                  <p className="text-[11px] text-[#A0A8B0]">Uploaded {new Date(reviewOrder.prescription.uploadedAt).toLocaleString()}</p>
                )}

                {reviewOrder.myPrescriptionReview?.status === "pending" ? (
                  <>
                    {rejecting && (
                      <div>
                        <label className="block text-xs font-semibold text-[#676E76] uppercase tracking-wider mb-1.5">Reason for the patient *</label>
                        <textarea
                          value={rejectReason}
                          onChange={(e) => setRejectReason(e.target.value)}
                          rows={3}
                          placeholder="e.g. Prescription has expired / medicine not listed / image unreadable"
                          className="w-full px-3 py-2 bg-[#F5F7FB] rounded-xl text-sm text-[#24292E] border border-transparent focus:outline-none focus:border-[#5476FC]/50 focus:bg-white resize-none"
                        />
                        <p className="text-[11px] text-[#A0A8B0] mt-1">The Rx items are removed from the order; anything else in it still goes out.</p>
                      </div>
                    )}
                    {reviewError && (
                      <div className="px-3 py-2 bg-[#FEE2E2] border border-[#FCA5A5] rounded-xl text-xs text-[#F25252]">{reviewError}</div>
                    )}
                    <div className="mt-auto flex flex-col gap-2">
                      {!rejecting ? (
                        <>
                          <button
                            onClick={() => submitReview("approve")}
                            disabled={reviewSubmitting}
                            className="w-full py-2.5 text-sm font-medium text-white bg-green-600 rounded-xl hover:bg-green-700 disabled:opacity-50"
                          >
                            {reviewSubmitting ? "Saving..." : "Approve prescription"}
                          </button>
                          <button
                            onClick={() => setRejecting(true)}
                            disabled={reviewSubmitting}
                            className="w-full py-2.5 text-sm font-medium text-[#F25252] border border-[#FCA5A5] rounded-xl hover:bg-[#FEF2F2] disabled:opacity-50"
                          >
                            Reject
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            onClick={() => submitReview("reject")}
                            disabled={reviewSubmitting}
                            className="w-full py-2.5 text-sm font-medium text-white bg-[#F25252] rounded-xl hover:bg-red-600 disabled:opacity-50"
                          >
                            {reviewSubmitting ? "Saving..." : "Confirm rejection"}
                          </button>
                          <button
                            onClick={() => { setRejecting(false); setReviewError(""); }}
                            disabled={reviewSubmitting}
                            className="w-full py-2.5 text-sm font-medium text-[#676E76] rounded-xl hover:bg-[#F8FAFC]"
                          >
                            Back
                          </button>
                        </>
                      )}
                    </div>
                  </>
                ) : (
                  <p className={`text-sm ${reviewOrder.myPrescriptionReview?.status === "approved" ? "text-green-600" : "text-red-500"}`}>
                    {reviewOrder.myPrescriptionReview?.status === "approved"
                      ? "You approved this prescription."
                      : `You rejected this prescription${reviewOrder.myPrescriptionReview?.reason ? `: ${reviewOrder.myPrescriptionReview.reason}` : "."}`}
                  </p>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {failingOrder && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => !failSubmitting && setFailingOrder(null)}>
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md" onClick={(e) => e.stopPropagation()}>
            <div className="px-6 py-4 border-b border-[#EBEEF5]">
              <h2 className="text-lg text-[#24292E] font-medium">Mark delivery failed — Order #{failingOrder.id.slice(0, 8)}</h2>
            </div>
            <div className="p-6 flex flex-col gap-3">
              <label className="block text-xs font-semibold text-[#676E76] uppercase tracking-wider">Reason for the patient *</label>
              <textarea
                value={failReason}
                onChange={(e) => setFailReason(e.target.value)}
                rows={3}
                placeholder="e.g. Patient unreachable / incorrect address / item damaged in transit"
                className="w-full px-3 py-2 bg-[#F5F7FB] rounded-xl text-sm text-[#24292E] border border-transparent focus:outline-none focus:border-[#5476FC]/50 focus:bg-white resize-none"
              />
              {failError && (
                <div className="px-3 py-2 bg-[#FEE2E2] border border-[#FCA5A5] rounded-xl text-xs text-[#F25252]">{failError}</div>
              )}
              <div className="flex flex-col gap-2 mt-2">
                <button
                  onClick={submitFail}
                  disabled={failSubmitting}
                  className="w-full py-2.5 text-sm font-medium text-white bg-[#F25252] rounded-xl hover:bg-red-600 disabled:opacity-50"
                >
                  {failSubmitting ? "Saving..." : "Confirm delivery failed"}
                </button>
                <button
                  onClick={() => setFailingOrder(null)}
                  disabled={failSubmitting}
                  className="w-full py-2.5 text-sm font-medium text-[#676E76] rounded-xl hover:bg-[#F8FAFC]"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
