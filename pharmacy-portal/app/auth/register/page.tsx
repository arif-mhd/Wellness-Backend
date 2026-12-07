"use client";

import LocationPicker, { Coords } from "@/components/LocationPicker";
import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import logoImg from "@/assets/images/wellness_logo.png";
import pharmacyPortalImg from "@/assets/images/pharmacy_portal.png";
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

  // Same look as the login page: indigo-tinted background, the portal picture on the
  // left, a rounded white card on the right, Marcellus headings, blue brand buttons.
  const labelCls = "block text-xs font-outfit font-medium text-gray-500 mb-1.5";
  const inputCls = "w-full bg-[#f3f4fd] border-0 rounded-xl px-5 py-4 text-sm focus:outline-none focus:ring-2 focus:ring-[#5476FC] transition text-gray-800 placeholder-gray-400 font-outfit";
  const primaryBtn = "inline-flex items-center justify-center gap-3 bg-gradient-to-r from-[#8AA0FF] to-[#5476FC] text-white px-8 py-4 rounded-[0.8rem] font-medium font-outfit text-sm shadow-lg shadow-blue-500/10 transition-all duration-150 select-none cursor-pointer hover:opacity-95 disabled:opacity-60 disabled:cursor-not-allowed";
  const secondaryBtn = "bg-indigo-50 hover:bg-indigo-100 text-[#182A6F] px-8 py-3.5 rounded-[0.8rem] font-medium font-outfit text-sm flex items-center justify-center transition-all hover:translate-y-[-1px] active:translate-y-[0px] duration-150";
  const arrow = (
    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M14 5l7 7m0 0l-7 7m7-7H3" />
    </svg>
  );

  return (
    <div className="relative min-h-screen bg-gradient-to-tr from-slate-50 via-white to-indigo-50/30 flex flex-col justify-between py-12 px-4 md:px-8 overflow-hidden font-outfit">

      {/* Decorative Blurs */}
      <div className="absolute -bottom-24 -left-24 w-[400px] h-[400px] bg-purple-200/20 rounded-full blur-[120px] pointer-events-none select-none" />
      <div className="absolute -top-24 -right-24 w-[350px] h-[350px] bg-blue-200/20 rounded-full blur-[100px] pointer-events-none select-none" />

      <div className="relative z-10 w-full max-w-[1380px] mx-auto grid grid-cols-1 md:grid-cols-2 gap-6 md:gap-8 items-start flex-1 py-6">

        {/* Left Side: Portal Image (hidden on small screens so the form comes first) */}
        <div className="hidden md:flex w-full justify-center select-none md:sticky md:top-12">
          <div className="relative w-full max-h-[82vh] aspect-[4/5] md:aspect-[0.8] rounded-[2.5rem] overflow-hidden shadow-[0_20px_50px_rgba(0,0,0,0.06)] border-4 border-white/80 group">
            <div className="absolute inset-0 bg-indigo-900/5 group-hover:bg-indigo-900/0 transition-colors duration-500 z-10" />
            <Image
              src={pharmacyPortalImg}
              alt="Distributor Central"
              fill
              priority
              className="object-cover transform group-hover:scale-[1.02] transition-transform duration-[2000ms] ease-out"
            />
          </div>
        </div>

        {/* Right Side: Registration Card */}
        <div className="w-full flex justify-center">
          <div className="w-full max-w-[760px] bg-white rounded-[2.5rem] shadow-[0_20px_50px_rgba(79,70,229,0.06)] border border-indigo-50/50 p-10 md:p-12 backdrop-blur-sm relative overflow-hidden transition-all duration-300">

            {/* Logo */}
            <div className="mb-8 select-none">
              {branding.logoUrl ? (
                <img src={branding.logoUrl} alt={branding.name} className="h-[50px] object-contain hover:opacity-90 transition-opacity" />
              ) : (
                <Image src={logoImg} alt={branding.name} width={160} height={50} className="object-contain hover:opacity-90 transition-opacity" priority />
              )}
            </div>

            <h2 className="text-2xl md:text-[1.65rem] font-normal tracking-tight text-gray-800 font-marcellus mb-6">
              {step === 1 ? "Create your account" : step === 2 ? (accountType === "lab" ? "Lab details" : "Distributor details") : "Review & submit"}
            </h2>

            {/* Step tabs */}
            <div className="flex mb-8 bg-[#f3f4fd] rounded-xl p-1">
              {STEPS.map((label, i) => {
                const n = (i + 1) as Step;
                const active = step === n;
                const done   = step > n;
                return (
                  <div
                    key={n}
                    className={`flex-1 text-center py-2.5 rounded-[0.6rem] transition-all text-xs font-outfit font-medium select-none ${
                      active
                        ? "bg-gradient-to-r from-[#8AA0FF] to-[#5476FC] text-white shadow-md shadow-blue-500/10"
                        : done ? "text-[#5476FC]" : "text-gray-400"
                    }`}
                  >
                    {done ? "✓ " : `0${n} · `}{label}
                  </div>
                );
              })}
            </div>

            {error && (
              <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-3 mb-6 text-sm text-center font-outfit animate-fadeIn">{error}</div>
            )}

            {/* Step 1 */}
            {step === 1 && (
              <div className="space-y-4 animate-fade-in">
                {/* Account type picker */}
                <div>
                  <label className={labelCls}>I am registering as a</label>
                  <div className="grid grid-cols-2 gap-3">
                    {(["pharmacy", "lab"] as AccountType[]).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setAccountType(t)}
                        className={`py-3.5 rounded-xl text-sm font-outfit font-medium border transition ${
                          accountType === t
                            ? "bg-gradient-to-r from-[#8AA0FF] to-[#5476FC] text-white border-transparent shadow-lg shadow-blue-500/10"
                            : "bg-[#f3f4fd] text-gray-500 border-transparent hover:bg-indigo-50"
                        }`}
                      >
                        {t === "pharmacy" ? "Distributor" : "Lab"}
                      </button>
                    ))}
                  </div>
                </div>

                {[
                  { label: "Email address", value: email, set: setEmail, type: "email", ph: accountType === "lab" ? "lab@example.com" : "distributor@example.com" },
                  { label: "Password", value: password, set: setPassword, type: "password", ph: "Min. 8 characters" },
                  { label: "Confirm password", value: confirmPwd, set: setConfirmPwd, type: "password", ph: "Repeat password" },
                ].map(({ label, value, set, type, ph }) => (
                  <div key={label}>
                    <label className={labelCls}>{label}</label>
                    <input type={type} value={value} onChange={e => set(e.target.value)} placeholder={ph} className={inputCls} />
                  </div>
                ))}
              </div>
            )}

            {/* Step 2 — distributor */}
            {step === 2 && accountType === "pharmacy" && (
              <div className="space-y-4 animate-fade-in">
                {[
                  { label: "Owner full name *", value: ownerName, set: setOwnerName, ph: "e.g. Ahmed Al Mansouri" },
                  { label: "Distributor name *", value: pharmacyName, set: setPharmacyName, ph: "e.g. Al Shifa Distributors" },
                  { label: "License number *", value: licenseNumber, set: setLicenseNumber, ph: "e.g. DHA-2024-XXXXX" },
                  { label: "Phone number *", value: phone, set: setPhone, ph: `${countryConfig.phone.callingCode} 50 000 0000` },
                  { label: "Location / Address", value: location, set: setLocation, ph: "e.g. Dubai" },
                ].map(({ label, value, set, ph }) => (
                  <div key={label}>
                    <label className={labelCls}>{label}</label>
                    <input type="text" value={value} onChange={e => set(e.target.value)} placeholder={ph} className={inputCls} />
                  </div>
                ))}
                <div>
                  <label className={labelCls}>Map location *</label>
                  <LocationPicker value={coordinates} onChange={setCoordinates} inputClassName={inputCls} />
                </div>
                {pharmacyIdentityFields.map((field) => (
                  <div key={field.key}>
                    <label className={labelCls}>{field.label}{field.required ? " *" : ""}</label>
                    <input
                      type="text"
                      value={pharmacyIdentityValues[field.key] || ""}
                      onChange={(e) => setPharmacyIdentityValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                      className={inputCls}
                    />
                  </div>
                ))}
              </div>
            )}

            {/* Step 2 — lab */}
            {step === 2 && accountType === "lab" && (
              <div className="space-y-4 animate-fade-in">
                {[
                  { label: "Director full name *", value: director, set: setDirector, ph: "e.g. Dr. Sara Al Falasi" },
                  { label: "Lab name *", value: labName, set: setLabName, ph: "e.g. Al Shifa Diagnostics" },
                  { label: "License number *", value: labLicense, set: setLabLicense, ph: "e.g. DHA-LAB-2024-XXXXX" },
                  { label: "Phone number *", value: contactNumber, set: setContactNumber, ph: "+971 50 000 0000" },
                  { label: "Location / Address", value: labLocation, set: setLabLocation, ph: "Dubai, UAE" },
                ].map(({ label, value, set, ph }) => (
                  <div key={label}>
                    <label className={labelCls}>{label}</label>
                    <input type="text" value={value} onChange={e => set(e.target.value)} placeholder={ph} className={inputCls} />
                  </div>
                ))}
              </div>
            )}

            {/* Step 3 — Review */}
            {step === 3 && (
              <div className="animate-fade-in">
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
                    <div key={label} className="flex justify-between items-center py-3 border-b border-indigo-50">
                      <span className="text-xs font-outfit text-gray-400 font-medium">{label}</span>
                      <span className="text-sm font-outfit text-gray-800 font-medium text-right">{value}</span>
                    </div>
                  ))}
                </div>
                <div className="bg-indigo-50 border border-indigo-100 rounded-xl px-4 py-3 text-xs font-outfit text-[#182A6F]">
                  Your registration will be reviewed by the admin team. You'll be notified once approved.
                </div>
              </div>
            )}

            {/* Actions */}
            <div className="flex gap-4 pt-8 justify-start items-center">
              {step < 3 ? (
                <button type="button" onClick={handleNext} className={primaryBtn}>
                  <span>Continue</span>
                  {arrow}
                </button>
              ) : (
                <button type="button" onClick={handleSubmit} disabled={loading} className={primaryBtn}>
                  <span>{loading ? "Submitting…" : "Submit Registration"}</span>
                  {!loading && arrow}
                </button>
              )}
              {step > 1 && (
                <button type="button" onClick={() => { setError(""); setStep((step - 1) as Step); }} className={secondaryBtn}>
                  Back
                </button>
              )}
            </div>

            <p className="text-sm font-outfit text-gray-400 font-light mt-8 select-none">
              Already registered? <Link href="/auth/login" className="text-[#5476FC] font-normal hover:underline">Sign in</Link>
            </p>

          </div>
        </div>

      </div>

    </div>
  );
}
