"use client";

import { useState } from "react";
import { useBranding } from "@/components/BrandingContext";

interface Step3BasicDetailsProps {
  clinicName: string;
  setClinicName: (value: string) => void;
  email: string;
  setEmail: (value: string) => void;
  phone: string;
  setPhone: (value: string) => void;
  agreed: boolean;
  setAgreed: (value: boolean) => void;
  onSubmit: (e: React.FormEvent) => void;
  onGoBack: () => void;
}

export default function Step3BasicDetails({
  clinicName,
  setClinicName,
  email,
  setEmail,
  phone,
  setPhone,
  agreed,
  setAgreed,
  onSubmit,
  onGoBack,
}: Step3BasicDetailsProps) {
  const { phone: phoneConfig } = useBranding();
  const [phoneError, setPhoneError] = useState("");

  const handlePhoneChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    if (/[a-zA-Z]/.test(raw)) return; // block alphabets completely
    setPhone(raw);
    const digits = raw.replace(/\D/g, "");
    if (!raw.trim()) setPhoneError("Phone number is required.");
    else if (digits.length < 7 || digits.length > 15) setPhoneError("Phone number must have 7–15 digits.");
    else setPhoneError("");
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const digits = phone.replace(/\D/g, "");
    if (!phone.trim()) { setPhoneError("Phone number is required."); return; }
    if (/[a-zA-Z]/.test(phone)) { setPhoneError("Phone number must not contain letters."); return; }
    if (digits.length < 7 || digits.length > 15) { setPhoneError("Phone number must have 7–15 digits."); return; }
    setPhoneError("");
    onSubmit(e);
  };

  return (
    <form onSubmit={handleSubmit} className="flex flex-col">
      <h2 className="text-2xl md:text-[1.65rem] font-normal tracking-tight text-gray-800 font-marcellus mb-2 text-center">
        Fill in Your Clinic&apos;s Basic Details
      </h2>
      <p className="text-gray-500 text-[0.8rem] md:text-[0.85rem] leading-relaxed mb-8 font-outfit font-light text-center">
        Check the details we filled in from your licence and add your contact details.
      </p>

      <div className="w-full space-y-4 mb-6">
        {/* Clinic Name */}
        <div>
          <input
            type="text"
            required
            placeholder="Clinic Name*"
            value={clinicName}
            onChange={(e) => setClinicName(e.target.value)}
            className="w-full bg-[#f3f4fd] border-0 rounded-xl px-5 py-4 text-sm focus:outline-none focus:ring-2 focus:ring-[#5476FC] transition text-gray-800 placeholder-gray-400 font-outfit"
          />
        </div>

        {/* Email — the address the verification code is sent to at the end */}
        <div>
          <input
            type="email"
            required
            placeholder="Email*"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full bg-[#f3f4fd] border-0 rounded-xl px-5 py-4 text-sm focus:outline-none focus:ring-2 focus:ring-[#5476FC] transition text-gray-800 placeholder-gray-400 font-outfit"
          />
          <p className="text-[11px] text-gray-400 font-light mt-1 pl-1">
            This is your login email. We&apos;ll send a verification code to it as the last step.
          </p>
        </div>

        {/* Phone Number */}
        <div>
          <input
            type="tel"
            required
            placeholder={`Clinic Phone Number* (e.g. ${phoneConfig.callingCode}501234567)`}
            value={phone}
            onChange={handlePhoneChange}
            className={`w-full bg-[#f3f4fd] border rounded-xl px-5 py-4 text-sm focus:outline-none focus:ring-2 focus:ring-[#5476FC] transition text-gray-800 placeholder-gray-400 font-outfit ${
              phoneError ? "border-red-300 bg-red-50" : "border-transparent"
            }`}
          />
          {phoneError && (
            <p className="text-[11px] text-red-500 font-medium mt-1 pl-1">{phoneError}</p>
          )}
        </div>
      </div>

      {/* Checkbox agreement */}
      <div className="flex items-start gap-3 mb-6 px-1">
        <input
          id="agreed-checkbox"
          type="checkbox"
          required
          checked={agreed}
          onChange={(e) => setAgreed(e.target.checked)}
          className="mt-1 w-4 h-4 text-[#5476FC] bg-white border-2 border-indigo-200 rounded focus:ring-[#5476FC] transition duration-150 cursor-pointer"
        />
        <label htmlFor="agreed-checkbox" className="text-xs text-gray-500 leading-normal font-light font-outfit select-none cursor-pointer">
          I agree to the{" "}
          <a href="#" className="text-[#5476FC] hover:underline">Terms and Conditions</a>{" "}
          and{" "}
          <a href="#" className="text-[#5476FC] hover:underline">Privacy Policy</a>.
        </label>
      </div>

      {/* Main Submit Action */}
      <button
        type="submit"
        className="w-full flex items-center justify-center gap-2 bg-gradient-to-r from-[#8AA0FF] to-[#5476FC] text-white py-4 rounded-[0.8rem] font-medium font-outfit text-sm shadow-lg shadow-blue-500/10 transition-all duration-150 select-none cursor-pointer"
      >
        Continue
      </button>

      {/* Centered Go Back Button */}
      <button
        type="button"
        onClick={onGoBack}
        className="mt-6 text-gray-700 font-semibold font-outfit text-sm hover:underline focus:outline-none text-center"
      >
        Go Back
      </button>
    </form>
  );
}
