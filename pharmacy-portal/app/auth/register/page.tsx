"use client";

import LocationPicker, { Coords } from "@/components/LocationPicker";
import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import logoImg from "@/assets/images/wellness_logo.png";
import { useBranding } from "@/components/BrandingContext";
import { useCountryConfig } from "@/components/CountryConfigContext";

type Step = 1 | 2 | 3;
type AccountType = "pharmacy" | "lab";

export default function RegisterPage() {
  const router = useRouter();
  const branding = useBranding();
  const { countryConfig } = useCountryConfig();
  // Every identityFields entry scoped to "pharmacy" for the current org's
  // country — AE has one (Emirates ID), IN has one (Drug License Number).
  // Rendered generically so a third country's pharmacy identity requirement
  // needs only a new registry entry, never a new field on this page.
  const pharmacyIdentityFields = countryConfig.identityFields.filter((f) => f.appliesTo === "pharmacy");
  const [pharmacyIdentityValues, setPharmacyIdentityValues] = useState<Record<string, string>>({});
  const [step, setStep]             = useState<Step>(1);
  const [loading, setLoading]       = useState(false);
  const [error, setError]           = useState("");

  // Account type — chosen at the top of Step 1, drives every step after it.
  const [accountType, setAccountType] = useState<AccountType>("pharmacy");
  const STEPS = ["Account", accountType === "lab" ? "Lab" : "Distributor", "Review"];

  // Step 1 — account credentials
  const [email, setEmail]           = useState("");
  const [password, setPassword]     = useState("");
  const [confirmPwd, setConfirmPwd] = useState("");

  // Step 2 — pharmacy details
  const [ownerName, setOwnerName]         = useState("");
  const [pharmacyName, setPharmacyName]   = useState("");
  const [licenseNumber, setLicenseNumber] = useState("");
  const [phone, setPhone]                 = useState("");
  const [location, setLocation]           = useState("");
  const [coordinates, setCoordinates]     = useState<Coords | null>(null);

  // Step 2 — lab details
  const [director, setDirector]           = useState("");
  const [labName, setLabName]             = useState("");
  const [labLicense, setLabLicense]       = useState("");
  const [contactNumber, setContactNumber] = useState("");
  const [labLocation, setLabLocation]     = useState("");

  function validateStep1() {
    if (!email || !password || !confirmPwd) return "All fields are required.";
    if (!/\S+@\S+\.\S+/.test(email)) return "Enter a valid email.";
    if (password.length < 8) return "Password must be at least 8 characters.";
    if (password !== confirmPwd) return "Passwords do not match.";
    return null;
  }

  function validateStep2() {
    if (accountType === "lab") {
      if (!director || !labName || !labLicense || !contactNumber) return "Director name, lab name, license number and phone are required.";
      return null;
    }
    if (!ownerName || !pharmacyName || !licenseNumber || !phone) return "Owner name, distributor name, license number and phone are required.";
    // Orders go to the nearest pharmacy, so without a map location nobody is ever routed here.
    if (!coordinates) return "Choose your distributor's map location so nearby patients can find you.";
    const missingIdentityField = pharmacyIdentityFields.find((f) => f.required && !pharmacyIdentityValues[f.key]);
    if (missingIdentityField) return `${missingIdentityField.label} is required.`;
    return null;
  }

  function handleNext() {
    setError("");
    if (step === 1) {
      const err = validateStep1(); if (err) { setError(err); return; }
      setStep(2);
    } else if (step === 2) {
      const err = validateStep2(); if (err) { setError(err); return; }
      setStep(3);
    }
  }

  async function handleSubmit() {
    setLoading(true); setError("");
    try {
      const apiUrl = process.env.NEXT_PUBLIC_API_URL || "http://localhost:3001";
      const isLab = accountType === "lab";
      const res = await fetch(`${apiUrl}/api/${isLab ? "lab" : "pharmacy"}/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(process.env.NEXT_PUBLIC_ORG_SLUG ? { "X-Org-Slug": process.env.NEXT_PUBLIC_ORG_SLUG } : {}),
        },
        body: JSON.stringify(
          isLab
            ? { email, password, director, name: labName, labLicense, location: labLocation, contactNumber }
            : {
                email, password, ownerName, pharmacyName, licenseNumber, phone, location, coordinates,
                // Legacy-storage fields (e.g. AE's emiratesId) go top-level under
                // their own key; generic-storage fields (e.g. IN's
                // drugLicenseNumber) go into identityDocuments. See
                // CountryConfigContext's IdentityFieldDef.storage.
                ...Object.fromEntries(
                  pharmacyIdentityFields.filter((f) => f.storage === "legacy").map((f) => [f.key, pharmacyIdentityValues[f.key] || undefined])
                ),
                identityDocuments: Object.fromEntries(
                  pharmacyIdentityFields.filter((f) => f.storage === "generic" && pharmacyIdentityValues[f.key]).map((f) => [f.key, pharmacyIdentityValues[f.key]])
                ),
              }
        ),
      });
      const data = await res.json();
      if (!res.ok) { setError(data.error || "Registration failed."); return; }
      router.replace("/auth/pending");
    } catch { setError("Network error. Please try again."); }
    finally { setLoading(false); }
  }

  // Laid out like the clinic registration in the doctor portal: centred logo, an underlined
  // step bar, a narrow rounded card with a centred Marcellus title, placeholder-style fields,
  // a full-width blue button and a centred "Go Back" link.
  const inputCls = "w-full bg-[#f3f4fd] border-0 rounded-xl px-5 py-4 text-sm focus:outline-none focus:ring-2 focus:ring-[#5476FC] transition text-gray-800 placeholder-gray-400 font-outfit";
  const captionCls = "text-[11px] text-gray-400 font-light mt-1 pl-1";
  const primaryBtn = "w-full flex items-center justify-center gap-2 bg-gradient-to-r from-[#8AA0FF] to-[#5476FC] text-white py-4 rounded-[0.8rem] font-medium font-outfit text-sm shadow-lg shadow-blue-500/10 transition-all duration-150 select-none cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed";
  const typeLabel = accountType === "lab" ? "Lab" : "Distributor";

  const title = step === 1
    ? "Create Your Account"
    : step === 2
      ? (accountType === "lab" ? "Fill in Your Lab's Details" : "Fill in Your Distributor's Details")
      : "Review & Submit";
  const description = step === 1
    ? "Choose what you are registering as and set up your sign-in details."
    : step === 2
      ? "Tell us about your business so our team can review and approve your account."
      : "Check everything below before you submit. Our admin team will review your registration.";

  function onFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (step < 3) handleNext(); else handleSubmit();
  }

  return (
    <div className="relative min-h-screen bg-gradient-to-tr from-slate-50 via-white to-indigo-50/30 flex flex-col justify-between py-12 px-4 md:px-8 overflow-hidden font-outfit">

      {/* Decorative Blurs */}
      <div className="absolute -bottom-24 -left-24 w-[400px] h-[400px] bg-purple-200/20 rounded-full blur-[120px] pointer-events-none select-none" />
      <div className="absolute -top-24 -right-24 w-[350px] h-[350px] bg-blue-200/20 rounded-full blur-[100px] pointer-events-none select-none" />

      <div className="w-full max-w-[1000px] mx-auto flex flex-col items-center flex-1 justify-start pt-8 md:pt-16 z-10">

        {/* Logo at Top */}
        <div className="mb-12 flex items-center gap-3 select-none">
          {branding.logoUrl ? (
            <img src={branding.logoUrl} alt={branding.name} className="h-[50px] object-contain hover:opacity-90 transition-opacity" />
          ) : (
            <Image src={logoImg} alt={branding.name} width={160} height={50} className="object-contain hover:opacity-90 transition-opacity" priority />
          )}
          <span className="text-[0.7rem] font-semibold tracking-[0.15em] text-[#5476FC] uppercase pl-3 border-l border-indigo-100">
            {typeLabel}
          </span>
        </div>

        {/* Step Progress Indicators */}
        <div className="w-full max-w-[900px] border-b border-indigo-100/50 relative flex justify-between items-stretch mb-16 select-none animate-fadeIn">
          {STEPS.map((label, i) => {
            const n = (i + 1) as Step;
            const active = step === n;
            // Earlier steps can be revisited; nothing can be skipped forward.
            const clickable = n < step;
            return (
              <button
                key={n}
                type="button"
                disabled={!clickable}
                onClick={() => { if (clickable) { setError(""); setStep(n); } }}
                className={`flex-1 pb-4 flex flex-col items-center gap-1 group relative outline-none transition ${clickable ? "" : "cursor-default"}`}
              >
                <div className="flex items-center gap-2">
                  <span className={`text-base font-outfit transition-colors duration-250 ${
                    active
                      ? "bg-gradient-to-r from-[#8AA0FF] to-[#5476FC] bg-clip-text text-transparent font-bold"
                      : "text-gray-400 font-normal"
                  }`}>
                    {String(n).padStart(2, "0")}
                  </span>
                  <span className={`text-[0.68rem] tracking-wide transition-colors duration-250 font-outfit ${
                    active ? "text-gray-700 font-semibold" : "text-gray-400 font-normal"
                  }`}>
                    {label}
                  </span>
                </div>
                {active && (
                  <div className="absolute bottom-[-1px] left-0 right-0 h-[2px] bg-gradient-to-r from-[#8AA0FF] to-[#5476FC]" />
                )}
              </button>
            );
          })}
        </div>

        {/* Dynamic Multi-Step Form Card */}
        <div className="bg-white rounded-[2.5rem] shadow-[0_20px_50px_rgba(79,70,229,0.06)] border border-indigo-50/50 p-10 md:p-12 w-full max-w-[500px] backdrop-blur-sm relative overflow-hidden transition-all duration-300">

          {/* Error Banner */}
          {error && (
            <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-3 mb-6 text-sm text-center font-outfit">
              {error}
            </div>
          )}

          <form onSubmit={onFormSubmit} className="flex flex-col">
            <h2 className="text-2xl md:text-[1.65rem] font-normal tracking-tight text-gray-800 font-marcellus mb-2 text-center">
              {title}
            </h2>
            <p className="text-gray-500 text-[0.8rem] md:text-[0.85rem] leading-relaxed mb-8 font-outfit font-light text-center">
              {description}
            </p>

            {/* Step 1 — account */}
            {step === 1 && (
              <div className="w-full space-y-4 mb-6 animate-fade-in">
                <div>
                  <p className="text-[0.8rem] text-gray-500 font-light mb-2 pl-1">I am registering as a</p>
                  <div className="grid grid-cols-2 gap-3">
                    {(["pharmacy", "lab"] as AccountType[]).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setAccountType(t)}
                        className={`py-4 rounded-xl text-sm font-outfit font-medium transition ${
                          accountType === t
                            ? "bg-gradient-to-r from-[#8AA0FF] to-[#5476FC] text-white shadow-lg shadow-blue-500/10"
                            : "bg-[#f3f4fd] text-gray-500 hover:bg-indigo-50"
                        }`}
                      >
                        {t === "pharmacy" ? "Distributor" : "Lab"}
                      </button>
                    ))}
                  </div>
                </div>

                <input type="email" required placeholder="Email*" value={email} onChange={(e) => setEmail(e.target.value)} className={inputCls} />
                <div>
                  <input type="password" required placeholder="Password*" value={password} onChange={(e) => setPassword(e.target.value)} className={inputCls} />
                  <p className={captionCls}>At least 8 characters.</p>
                </div>
                <input type="password" required placeholder="Confirm Password*" value={confirmPwd} onChange={(e) => setConfirmPwd(e.target.value)} className={inputCls} />
              </div>
            )}

            {/* Step 2 — distributor */}
            {step === 2 && accountType === "pharmacy" && (
              <div className="w-full space-y-4 mb-6 animate-fade-in">
                <input type="text" placeholder="Owner Full Name*" value={ownerName} onChange={(e) => setOwnerName(e.target.value)} className={inputCls} />
                <input type="text" placeholder="Distributor Name*" value={pharmacyName} onChange={(e) => setPharmacyName(e.target.value)} className={inputCls} />
                <input type="text" placeholder="License Number*" value={licenseNumber} onChange={(e) => setLicenseNumber(e.target.value)} className={inputCls} />
                <input type="tel" placeholder={`Phone Number* (e.g. ${countryConfig.phone.callingCode}501234567)`} value={phone} onChange={(e) => setPhone(e.target.value)} className={inputCls} />
                <input type="text" placeholder="Location / Address (e.g. Dubai)" value={location} onChange={(e) => setLocation(e.target.value)} className={inputCls} />
                <div>
                  <p className="text-[0.8rem] text-gray-500 font-light mb-2 pl-1">Map location* — so nearby patients can find you</p>
                  <LocationPicker value={coordinates} onChange={setCoordinates} inputClassName={inputCls} />
                </div>
                {pharmacyIdentityFields.map((field) => (
                  <input
                    key={field.key}
                    type="text"
                    placeholder={`${field.label}${field.required ? "*" : ""}`}
                    value={pharmacyIdentityValues[field.key] || ""}
                    onChange={(e) => setPharmacyIdentityValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                    className={inputCls}
                  />
                ))}
              </div>
            )}

            {/* Step 2 — lab */}
            {step === 2 && accountType === "lab" && (
              <div className="w-full space-y-4 mb-6 animate-fade-in">
                <input type="text" placeholder="Director Full Name*" value={director} onChange={(e) => setDirector(e.target.value)} className={inputCls} />
                <input type="text" placeholder="Lab Name*" value={labName} onChange={(e) => setLabName(e.target.value)} className={inputCls} />
                <input type="text" placeholder="License Number*" value={labLicense} onChange={(e) => setLabLicense(e.target.value)} className={inputCls} />
                <input type="tel" placeholder="Phone Number* (e.g. +971501234567)" value={contactNumber} onChange={(e) => setContactNumber(e.target.value)} className={inputCls} />
                <input type="text" placeholder="Location / Address (e.g. Dubai, UAE)" value={labLocation} onChange={(e) => setLabLocation(e.target.value)} className={inputCls} />
              </div>
            )}

            {/* Step 3 — Review */}
            {step === 3 && (
              <div className="w-full mb-6 animate-fade-in">
                <div className="space-y-1 mb-6">
                  {(accountType === "lab"
                    ? [
                        ["Email",     email],
                        ["Director",  director],
                        ["Lab name",  labName],
                        ["License",   labLicense],
                        ["Phone",     contactNumber],
                        ["Location",  labLocation || "—"],
                      ]
                    : [
                        ["Email",          email],
                        ["Owner",          ownerName],
                        ["Distributor name",  pharmacyName],
                        ["License",        licenseNumber],
                        ["Phone",          phone],
                        ["Location",       location || "—"],
                        ["Map location",   coordinates ? `${coordinates.lat.toFixed(4)}, ${coordinates.lng.toFixed(4)}` : "—"],
                        ...pharmacyIdentityFields.map((f) => [f.label, pharmacyIdentityValues[f.key] || "—"]),
                      ]
                  ).map(([label, value]) => (
                    <div key={label} className="flex justify-between items-center py-3 border-b border-indigo-50 gap-4">
                      <span className="text-xs font-outfit text-gray-400 font-light">{label}</span>
                      <span className="text-sm font-outfit text-gray-800 font-medium text-right break-all">{value}</span>
                    </div>
                  ))}
                </div>
                <div className="bg-indigo-50 border border-indigo-100 rounded-xl px-4 py-3 text-xs font-outfit text-[#182A6F] font-light">
                  Your registration will be reviewed by the admin team. You'll be notified once approved.
                </div>
              </div>
            )}

            {/* Main Submit Action */}
            <button type="submit" disabled={loading} className={primaryBtn}>
              {step < 3 ? "Continue" : loading ? "Submitting…" : "Submit Registration"}
            </button>

            {/* Centered Go Back Button */}
            {step > 1 && (
              <button
                type="button"
                onClick={() => { setError(""); setStep((step - 1) as Step); }}
                className="mt-6 text-gray-700 font-semibold font-outfit text-sm hover:underline focus:outline-none text-center"
              >
                Go Back
              </button>
            )}
          </form>

          <p className="text-center text-sm font-outfit text-gray-400 font-light mt-8 select-none">
            Already registered? <Link href="/auth/login" className="text-[#5476FC] font-normal hover:underline">Sign in</Link>
          </p>

        </div>

      </div>

      {/* Footer links */}
      <div className="w-full max-w-[1000px] mx-auto flex justify-center gap-3 text-[0.75rem] text-gray-400 font-light pt-8 select-none z-10">
        <a href="#" className="hover:text-indigo-600 transition-colors">Privacy Policy</a>
        <span>|</span>
        <a href="#" className="hover:text-indigo-600 transition-colors">Terms of Use</a>
      </div>

    </div>
  );
}
