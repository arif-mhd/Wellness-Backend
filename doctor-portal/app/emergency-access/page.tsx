"use client";

import React, { useRef, useState } from "react";
import { API_URL } from "@/lib/apiFetch";
import EhrPanel from "@/components/video-call/EhrPanel";

type Step = "upload" | "confirmPhone" | "otp" | "sosCode" | "records";

export default function EmergencyAccessPage() {
  const [step, setStep] = useState<Step>("upload");
  const [ehrData, setEhrData] = useState<any | null>(null);

  // Upload step
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [organization, setOrganization] = useState("");
  const [licenseFile, setLicenseFile] = useState<File | null>(null);
  const [uploadError, setUploadError] = useState("");
  const [submittingUpload, setSubmittingUpload] = useState(false);

  // Result of the (mock) upload — carried through the rest of the flow
  const [accessId, setAccessId] = useState("");
  const [maskedPhone, setMaskedPhone] = useState("");
  const [devOtpCode, setDevOtpCode] = useState("");

  // OTP step
  const [otp, setOtp] = useState<string[]>(Array(6).fill(""));
  const [otpError, setOtpError] = useState("");
  const [verifyingOtp, setVerifyingOtp] = useState(false);
  const otpInputsRef = useRef<(HTMLInputElement | null)[]>([]);

  // SOS code step
  const [sosCode, setSosCode] = useState<string[]>(Array(6).fill(""));
  const [sosCodeError, setSosCodeError] = useState("");
  const [verifyingSos, setVerifyingSos] = useState(false);
  const sosInputsRef = useRef<(HTMLInputElement | null)[]>([]);

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fullName.trim()) { setUploadError("Please enter your full name."); return; }
    if (!phone.trim()) { setUploadError("Please enter a phone number."); return; }
    if (!organization.trim()) { setUploadError("Please enter your hospital or organization."); return; }
    if (!licenseFile) { setUploadError("Please upload a photo or PDF of your medical license."); return; }

    setUploadError("");
    setSubmittingUpload(true);
    try {
      const formData = new FormData();
      formData.append("fullName", fullName.trim());
      formData.append("phone", phone.trim());
      formData.append("organization", organization.trim());
      formData.append("license", licenseFile);

      const res = await fetch(`${API_URL}/api/emergency-access`, { method: "POST", body: formData });
      const data = await res.json();
      if (!res.ok) {
        setUploadError(data.error ?? "Could not verify your details. Please try again.");
        return;
      }
      setAccessId(data.accessId);
      setMaskedPhone(data.maskedPhone);
      setDevOtpCode(data.devOtpCode ?? "");
      setStep("confirmPhone");
    } catch {
      setUploadError("Network error. Please check your connection.");
    } finally {
      setSubmittingUpload(false);
    }
  };

  const handleOtpChange = (index: number, value: string) => {
    if (/[^0-9]/.test(value)) return;
    const next = [...otp];
    next[index] = value;
    setOtp(next);
    if (value && index < 5) otpInputsRef.current[index + 1]?.focus();
  };

  const handleOtpKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace" && !otp[index] && index > 0) otpInputsRef.current[index - 1]?.focus();
  };

  const handleOtpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const fullOtp = otp.join("");
    if (fullOtp.length < 6) { setOtpError("Please enter all 6 digits of the code."); return; }

    setVerifyingOtp(true);
    setOtpError("");
    try {
      const res = await fetch(`${API_URL}/api/emergency-access/${accessId}/verify-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: fullOtp }),
      });
      const data = await res.json();
      if (data.verified) { setStep("sosCode"); return; }
      switch (data.reason) {
        case "INVALID_CODE":
          setOtpError(data.attemptsLeft > 0 ? `Incorrect code. ${data.attemptsLeft} attempt(s) remaining.` : "Incorrect code.");
          break;
        case "EXPIRED":
          setOtpError("This code has expired. Please start again.");
          break;
        case "TOO_MANY_ATTEMPTS":
          setOtpError("Too many incorrect attempts. Please start again.");
          break;
        default:
          setOtpError("Verification failed. Please try again.");
      }
    } catch {
      setOtpError("Network error. Please check your connection.");
    } finally {
      setVerifyingOtp(false);
    }
  };

  const handleSosCodeChange = (index: number, value: string) => {
    if (/[^0-9]/.test(value)) return;
    const next = [...sosCode];
    next[index] = value;
    setSosCode(next);
    if (value && index < 5) sosInputsRef.current[index + 1]?.focus();
  };

  const handleSosCodeKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace" && !sosCode[index] && index > 0) sosInputsRef.current[index - 1]?.focus();
  };

  const handleSosCodeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const fullCode = sosCode.join("");
    if (fullCode.length < 6) { setSosCodeError("Please enter all 6 digits of the SOS code."); return; }

    setVerifyingSos(true);
    setSosCodeError("");
    try {
      const res = await fetch(`${API_URL}/api/emergency-access/${accessId}/verify-sos-code`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: fullCode }),
      });
      if (res.ok) {
        const data = await res.json();
        setEhrData(data);
        setStep("records");
      } else {
        const err = await res.json().catch(() => ({}));
        setSosCodeError(err.error ?? "Wrong code. Please try again.");
        setSosCode(Array(6).fill(""));
        sosInputsRef.current[0]?.focus();
      }
    } catch {
      setSosCodeError("Could not verify the code. Please try again.");
    } finally {
      setVerifyingSos(false);
    }
  };

  const handleReset = () => {
    setFullName(""); setPhone(""); setOrganization(""); setLicenseFile(null); setUploadError("");
    setAccessId(""); setMaskedPhone(""); setDevOtpCode("");
    setOtp(Array(6).fill("")); setOtpError("");
    setSosCode(Array(6).fill("")); setSosCodeError("");
    setEhrData(null);
    setStep("upload");
  };

  return (
    <div className="min-h-screen flex flex-col justify-center items-center px-4 py-8 select-none font-outfit bg-[#F9FAFC]">
      {step === "upload" && (
        <div className="w-full max-w-[624px] bg-white rounded-2xl border border-[#EBEEF5] shadow-[0_8px_30px_rgb(0,0,0,0.04)] p-8">
          <h2 className="text-[#24292E] text-[22px] font-normal leading-[1.3] tracking-[-0.66px] mb-3 font-marcellus">
            Emergency Records Access
          </h2>
          <p className="text-[#24292E] text-xs font-normal leading-5 tracking-[-0.24px] mb-6">
            For doctors without a Wellness account responding to an emergency. Enter your details and upload a photo or PDF of your medical license to continue.
          </p>

          <form onSubmit={handleUploadSubmit} className="flex flex-col gap-5">
            <div className="flex flex-col gap-2">
              <label className="text-[#24292E] text-xs font-normal tracking-[-0.24px] px-1">Full Name</label>
              <input
                type="text"
                value={fullName}
                onChange={(e) => { setFullName(e.target.value); if (e.target.value) setUploadError(""); }}
                placeholder="Your full name"
                className="w-full h-14 px-5 rounded-xl bg-[#F5F6FA] border border-transparent text-[#24292E] placeholder-[#9EA5AD] text-base font-medium focus:bg-white focus:border-[#5476FC]/30 outline-none transition-all"
              />
            </div>

            <div className="flex flex-col gap-2">
              <label className="text-[#24292E] text-xs font-normal tracking-[-0.24px] px-1">Phone Number</label>
              <input
                type="tel"
                value={phone}
                onChange={(e) => { setPhone(e.target.value); if (e.target.value) setUploadError(""); }}
                placeholder="e.g. +971 50 123 4567"
                className="w-full h-14 px-5 rounded-xl bg-[#F5F6FA] border border-transparent text-[#24292E] placeholder-[#9EA5AD] text-base font-medium focus:bg-white focus:border-[#5476FC]/30 outline-none transition-all"
              />
            </div>

            <div className="flex flex-col gap-2">
              <label className="text-[#24292E] text-xs font-normal tracking-[-0.24px] px-1">Hospital / Organization</label>
              <input
                type="text"
                value={organization}
                onChange={(e) => { setOrganization(e.target.value); if (e.target.value) setUploadError(""); }}
                placeholder="e.g. City General Hospital"
                className="w-full h-14 px-5 rounded-xl bg-[#F5F6FA] border border-transparent text-[#24292E] placeholder-[#9EA5AD] text-base font-medium focus:bg-white focus:border-[#5476FC]/30 outline-none transition-all"
              />
            </div>

            <div className="flex flex-col gap-2">
              <label className="text-[#24292E] text-xs font-normal tracking-[-0.24px] px-1">Medical License (photo or PDF)</label>
              <input
                type="file"
                accept="image/*,.pdf"
                onChange={(e) => { setLicenseFile(e.target.files?.[0] ?? null); if (e.target.files?.[0]) setUploadError(""); }}
                className="w-full text-sm text-[#24292E] file:mr-4 file:py-3 file:px-5 file:rounded-xl file:border-0 file:bg-[#EEF2FF] file:text-[#5476FC] file:font-medium"
              />
            </div>

            {uploadError && <p className="text-red-500 text-xs px-1 font-medium">{uploadError}</p>}

            <div className="flex gap-3 bg-[#EEF2FF] p-4 rounded-xl border border-[#E0E7FF]">
              <p className="text-[#24292E] text-xs font-normal leading-[18px] tracking-[-0.24px]">
                Access attempts are fully logged and audited. A verification code will be sent to the phone number associated with your license.
              </p>
            </div>

            <button
              type="submit"
              disabled={submittingUpload}
              className="w-full h-14 bg-gradient-to-b from-[#8AA0FF] to-[#5476FC] text-white font-medium text-base rounded-xl flex items-center justify-center shadow-[0_6px_20px_rgba(84,118,252,0.25)] hover:shadow-[0_8px_24px_rgba(84,118,252,0.35)] active:scale-[0.99] transition-all disabled:opacity-60"
            >
              {submittingUpload ? "Verifying license..." : "Continue"}
            </button>
          </form>
        </div>
      )}

      {step === "confirmPhone" && (
        <div className="w-full max-w-[624px] bg-white rounded-2xl border border-[#EBEEF5] shadow-[0_8px_30px_rgb(0,0,0,0.04)] p-8">
          <h2 className="text-[#24292E] text-[22px] font-normal leading-[1.3] tracking-[-0.66px] mb-3 font-marcellus">
            Confirm Your Phone Number
          </h2>
          <p className="text-[#24292E] text-xs font-normal leading-5 tracking-[-0.24px] mb-6">
            We found <span className="text-[#5476FC] font-medium">{maskedPhone}</span> on your license. We&apos;ll send a verification code there.
          </p>

          {devOtpCode && (
            <div className="flex gap-3 bg-[#FFFBEB] p-4 rounded-xl border border-[#FDE68A] mb-6">
              <p className="text-[#92400E] text-xs font-medium leading-[18px]">
                Mock mode — no SMS provider is connected yet, so the code is shown here instead of being texted: <span className="font-bold">{devOtpCode}</span>
              </p>
            </div>
          )}

          <button
            type="button"
            onClick={() => { setStep("otp"); setTimeout(() => otpInputsRef.current[0]?.focus(), 100); }}
            className="w-full h-14 bg-gradient-to-b from-[#8AA0FF] to-[#5476FC] text-white font-medium text-base rounded-xl flex items-center justify-center shadow-[0_6px_20px_rgba(84,118,252,0.25)] hover:shadow-[0_8px_24px_rgba(84,118,252,0.35)] active:scale-[0.99] transition-all"
          >
            Send Code
          </button>
        </div>
      )}

      {step === "otp" && (
        <div className="w-full max-w-[624px] bg-white rounded-2xl border border-[#EBEEF5] shadow-[0_8px_30px_rgb(0,0,0,0.04)] p-8">
          <h2 className="text-[#24292E] text-[22px] font-normal leading-[1.3] tracking-[-0.66px] mb-3 font-marcellus">
            Enter Verification Code
          </h2>
          <p className="text-[#24292E] text-xs font-normal leading-5 tracking-[-0.24px] mb-6">
            Enter the 6-digit code sent to <span className="text-[#5476FC] font-medium">{maskedPhone}</span>.
          </p>

          <form onSubmit={handleOtpSubmit} className="flex flex-col gap-6">
            <div className="grid grid-cols-6 gap-2.5">
              {otp.map((digit, i) => (
                <input
                  key={i}
                  ref={(el) => { otpInputsRef.current[i] = el; }}
                  type="text"
                  inputMode="numeric"
                  maxLength={1}
                  value={digit}
                  onChange={(e) => handleOtpChange(i, e.target.value)}
                  onKeyDown={(e) => handleOtpKeyDown(i, e)}
                  className="w-full h-16 text-center bg-[#F5F6FA] text-[#24292E] text-xl font-bold rounded-xl border border-transparent focus:bg-white focus:border-[#5476FC]/40 outline-none transition-all"
                />
              ))}
            </div>
            {otpError && <p className="text-red-500 text-xs px-1 font-medium">{otpError}</p>}

            <button
              type="submit"
              disabled={verifyingOtp}
              className="w-full h-14 bg-gradient-to-b from-[#8AA0FF] to-[#5476FC] text-white font-medium text-base rounded-xl flex items-center justify-center shadow-[0_6px_20px_rgba(84,118,252,0.25)] hover:shadow-[0_8px_24px_rgba(84,118,252,0.35)] active:scale-[0.99] transition-all disabled:opacity-60"
            >
              {verifyingOtp ? "Verifying..." : "Verify Code"}
            </button>
          </form>
        </div>
      )}

      {step === "sosCode" && (
        <div className="w-full max-w-[624px] bg-white rounded-2xl border border-[#EBEEF5] shadow-[0_8px_30px_rgb(0,0,0,0.04)] p-8">
          <h2 className="text-[#24292E] text-[22px] font-normal leading-[1.3] tracking-[-0.66px] mb-3 font-marcellus">
            Enter SOS Code
          </h2>
          <p className="text-[#24292E] text-xs font-normal leading-5 tracking-[-0.24px] mb-6">
            Enter the unique SOS code provided by the patient or their emergency contact.
          </p>

          <form onSubmit={handleSosCodeSubmit} className="flex flex-col gap-6">
            <div className="grid grid-cols-6 gap-2.5">
              {sosCode.map((digit, i) => (
                <input
                  key={i}
                  ref={(el) => { sosInputsRef.current[i] = el; }}
                  type="text"
                  inputMode="numeric"
                  maxLength={1}
                  value={digit}
                  onChange={(e) => handleSosCodeChange(i, e.target.value)}
                  onKeyDown={(e) => handleSosCodeKeyDown(i, e)}
                  className="w-full h-16 text-center bg-[#E84949]/10 text-[#24292E] text-xl font-bold rounded-xl border border-transparent focus:bg-white focus:border-[#E84949]/40 outline-none transition-all"
                />
              ))}
            </div>
            {sosCodeError && <p className="text-red-500 text-xs px-1 font-medium">{sosCodeError}</p>}

            <div className="flex gap-3 bg-[#FFF5F5] p-4 rounded-xl border border-[#FFE3E3]">
              <p className="text-[#24292E] text-xs font-normal leading-[18px] tracking-[-0.24px]">
                This code is valid for <span className="text-[#E84949] font-semibold">only 15 minutes</span> and can only be used once.
              </p>
            </div>

            <button
              type="submit"
              disabled={verifyingSos}
              className="w-full h-14 bg-gradient-to-b from-[#8AA0FF] to-[#5476FC] text-white font-medium text-base rounded-xl flex items-center justify-center shadow-[0_6px_20px_rgba(84,118,252,0.25)] hover:shadow-[0_8px_24px_rgba(84,118,252,0.35)] active:scale-[0.99] transition-all disabled:opacity-60"
            >
              {verifyingSos ? "Verifying..." : "Access SOS Records"}
            </button>
          </form>
        </div>
      )}

      {step === "records" && ehrData && (
        <EhrPanel open={true} onClose={handleReset} loading={false} data={{ ...ehrData, preVisitData: null }} />
      )}
    </div>
  );
}
