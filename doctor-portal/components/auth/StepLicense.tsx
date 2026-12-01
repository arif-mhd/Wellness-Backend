"use client";

import { useRef, useState } from "react";
import { useIdentityFields } from "@/components/BrandingContext";
import {
  ExtractedLicense, EXPIRY_WARNING_DAYS, daysUntilDate, readLicensePublic,
} from "@/lib/clinicLicense";

interface StepLicenseProps {
  licenseFile: File | null;
  details: ExtractedLicense | null;
  licenseNumber: string;
  setLicenseNumber: (v: string) => void;
  dohLicense: string;
  setDohLicense: (v: string) => void;
  /** Called with the file and what was read from it once reading succeeds. */
  onRead: (file: File, details: ExtractedLicense) => void;
  onSubmit: (e: React.FormEvent) => void;
}

const inputCls =
  "w-full bg-[#f3f4fd] border-0 rounded-xl px-5 py-4 text-sm focus:outline-none focus:ring-2 focus:ring-[#5476FC] transition text-gray-800 placeholder-gray-400 font-outfit";

/** First step of clinic sign-up: upload the clinic's licence, read it, and
 *  show what was found. The details prefill later steps (clinic name, licence
 *  numbers); the document itself is attached to the clinic once the account
 *  exists, and an admin verifies it before the clinic goes live. */
export default function StepLicense({
  licenseFile, details, licenseNumber, setLicenseNumber, dohLicense, setDohLicense, onRead, onSubmit,
}: StepLicenseProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState("");

  // "DOH License" is a UAE regulator; India's equivalent is the Clinical
  // Establishment License — the label comes from the country's identity fields.
  const identityFields = useIdentityFields("clinic");
  const secondaryLabel = identityFields.find((f) => /licen[cs]e/i.test(f.key))?.label ?? "DOH License";

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-selecting the same file after an error
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { setReadError("Licence file must be under 10 MB."); return; }

    setReadError("");
    setReading(true);
    try {
      const extracted = await readLicensePublic(file, secondaryLabel);
      if (!extracted.isLicenseDocument) {
        setReadError("This doesn't look like a clinic licence. Please check the file and try again.");
        return;
      }
      onRead(file, extracted);
    } catch (err: any) {
      setReadError(err?.message || "Couldn't read the licence. Please try again.");
    } finally {
      setReading(false);
    }
  };

  const daysLeft = details ? (details.daysUntilExpiry ?? daysUntilDate(details.expiryDate)) : null;
  const expired = daysLeft !== null && daysLeft < 0;
  const expiringSoon = daysLeft !== null && daysLeft >= 0 && daysLeft <= EXPIRY_WARNING_DAYS;

  return (
    <form onSubmit={onSubmit} className="flex flex-col">
      <h2 className="text-2xl md:text-[1.65rem] font-normal tracking-tight text-gray-800 font-marcellus mb-2 text-center">
        Upload Your Clinic Licence
      </h2>
      <p className="text-gray-500 text-[0.8rem] md:text-[0.85rem] leading-relaxed mb-8 font-outfit font-light text-center">
        We&apos;ll read your licence and fill in your clinic&apos;s details for you. Our team verifies it with the issuing authority before your clinic goes live.
      </p>

      <div className="w-full space-y-4 mb-6">
        <div
          onClick={() => !reading && fileRef.current?.click()}
          className={`border-2 border-dashed border-[#C5D3FF] bg-[#F4F7FF]/50 rounded-2xl px-5 py-5 flex items-center gap-3 transition-colors ${reading ? "cursor-wait opacity-80" : "cursor-pointer hover:bg-[#EBEEFF]"}`}
        >
          <input
            type="file"
            ref={fileRef}
            onChange={handleFile}
            accept=".pdf, image/jpeg, image/png, image/jpg, image/webp"
            className="hidden"
          />
          {reading ? (
            <div className="w-5 h-5 border-2 border-indigo-200 border-t-[#5476FC] rounded-full animate-spin shrink-0" />
          ) : (
            <svg className="w-5 h-5 text-[#5476FC] shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
            </svg>
          )}
          <div className="flex flex-col min-w-0 text-left">
            <span className="text-sm font-semibold text-[#5476FC] truncate">
              {reading ? "Reading licence…" : licenseFile ? licenseFile.name : "Upload clinic licence*"}
            </span>
            <span className="text-[0.68rem] text-gray-400 font-light">
              {licenseFile && !reading ? "Click to upload a different file." : "PDF, JPG or PNG, up to 10 MB."}
            </span>
          </div>
        </div>

        {readError && <p className="text-xs text-red-600 text-center">{readError}</p>}

        {details && (
          <>
            <div className="rounded-2xl bg-[#F4F7FF]/60 border border-indigo-50 px-5 py-4 text-[0.78rem] text-gray-500 space-y-1">
              <p className="text-emerald-600 font-semibold text-xs mb-1">We read these details from your licence</p>
              {details.clinicName && <div>Facility: <span className="text-gray-700">{details.clinicName}</span></div>}
              {details.ownerNames.length > 0 && (
                <div>Owner{details.ownerNames.length > 1 ? "s" : ""}: <span className="text-gray-700">{details.ownerNames.join(", ")}</span></div>
              )}
              {details.issuingAuthority && <div>Issued by: <span className="text-gray-700">{details.issuingAuthority}</span></div>}
              {details.region && <div>Region: <span className="text-gray-700">{details.region}</span></div>}
              {details.expiryDate && (
                <div>
                  Valid until:{" "}
                  <span className={expired ? "text-red-600 font-semibold" : expiringSoon ? "text-amber-600 font-semibold" : "text-gray-700"}>
                    {details.expiryDate}
                  </span>
                  {expired && <span className="text-red-600"> — this licence has expired. Please upload a current one.</span>}
                  {expiringSoon && <span className="text-amber-600"> — expires in {daysLeft} day{daysLeft === 1 ? "" : "s"}. Please renew it soon.</span>}
                </div>
              )}
            </div>

            <div>
              <div className="text-[0.68rem] text-gray-400 font-light mb-1 ml-1">Licence Number*</div>
              <input
                type="text"
                placeholder="Licence Number"
                value={licenseNumber}
                onChange={(e) => setLicenseNumber(e.target.value)}
                className={inputCls}
              />
            </div>
            <div>
              <div className="text-[0.68rem] text-gray-400 font-light mb-1 ml-1">{secondaryLabel}</div>
              <input
                type="text"
                placeholder={secondaryLabel}
                value={dohLicense}
                onChange={(e) => setDohLicense(e.target.value)}
                className={inputCls}
              />
            </div>
            <p className="text-[0.68rem] text-gray-400 font-light text-center">
              Please check these match your licence — you can correct them here.
            </p>
          </>
        )}
      </div>

      <button
        type="submit"
        disabled={reading}
        className="w-full flex items-center justify-center gap-2 bg-gradient-to-r from-[#8AA0FF] to-[#5476FC] text-white py-4 rounded-[0.8rem] font-medium font-outfit text-sm shadow-lg shadow-blue-500/10 transition-all duration-150 select-none cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
      >
        Continue
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M14 5l7 7m0 0l-7 7m7-7H3" />
        </svg>
      </button>
    </form>
  );
}
