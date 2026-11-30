"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import { signIn } from "supertokens-web-js/recipe/emailpassword";
import { signOut } from "supertokens-web-js/recipe/session";
import STGeneralError from "supertokens-web-js/utils/error";
import logoImg from "@/assets/images/wellness_logo.png";
import { useBranding } from "@/components/BrandingContext";
import { apiFetch } from "@/lib/apiFetch";
import { ExtractedLicense, daysUntilDate, licenseDetailsForSave } from "@/lib/clinicLicense";

// Import modular step components
import StepLicense from "@/components/auth/StepLicense";
import Step2OTPVerify from "@/components/auth/Step2OTPVerify";
import Step3BasicDetails from "@/components/auth/Step3BasicDetails";
import Step4CreatePassword from "@/components/auth/Step4CreatePassword";
import Step5Success from "@/components/auth/Step5Success";

// The licence comes first: it is read and its details prefill the clinic name
// on the next step. The email is collected with the basic details, a password
// is chosen, and the email OTP is the LAST step — the account is only created
// once the code is verified.
const STEP_LICENSE = 1;
const STEP_DETAILS = 2;
const STEP_PASSWORD = 3;
const STEP_OTP = 4;
const STEP_DONE = 5;

const TABS = [
  { n: STEP_LICENSE, label: "Upload Licence" },
  { n: STEP_DETAILS, label: "Basic Details" },
  { n: STEP_PASSWORD, label: "Create Password" },
  { n: STEP_OTP, label: "OTP Verification" },
];

export default function SignupPage() {
  const branding = useBranding();
  const [step, setStep] = useState(STEP_LICENSE);
  // True once the code for the current email has been verified. If account
  // creation then fails (network, etc.), Verify OTP just retries creation
  // instead of asking for a new code.
  const [otpVerified, setOtpVerified] = useState(false);
  const [otp1, setOtp1] = useState("");
  const [otp2, setOtp2] = useState("");
  const [otp3, setOtp3] = useState("");
  const [otp4, setOtp4] = useState("");
  const [otp5, setOtp5] = useState("");
  const [otp6, setOtp6] = useState("");
  const [resending, setResending] = useState(false);

  // Licence step: the uploaded document, what was read from it, and the
  // (editable) licence numbers that go on to the registration.
  const [licenseFile, setLicenseFile] = useState<File | null>(null);
  const [licenseDetails, setLicenseDetails] = useState<ExtractedLicense | null>(null);
  const [licenseNumber, setLicenseNumber] = useState("");
  const [dohLicense, setDohLicense] = useState("");

  // Basic Details Form States
  const [clinicName, setClinicName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [agreed, setAgreed] = useState(false);

  // Password States
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [timeLeft, setTimeLeft] = useState(600); // 10 minutes

  const router = useRouter();

  // The address the code is sent to and the account is created with.
  const verifyEmail = email.trim().toLowerCase();

  // Changing the email invalidates any code already verified for the old one.
  const handleEmailChange = (value: string) => {
    setEmail(value);
    setOtpVerified(false);
  };

  // Countdown timer for OTP
  useEffect(() => {
    if (step !== STEP_OTP || timeLeft <= 0) return;
    const interval = setInterval(() => {
      setTimeLeft((prev) => prev - 1);
    }, 1000);
    return () => clearInterval(interval);
  }, [step, timeLeft]);

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const otpSetters = [setOtp1, setOtp2, setOtp3, setOtp4, setOtp5, setOtp6];

  const handleOtpChange = (value: string, index: number) => {
    if (value && isNaN(Number(value))) return;
    otpSetters[index - 1](value);
    if (value && index < 6) document.getElementById(`otp-${index + 1}`)?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>, index: number) => {
    if (e.key === "Backspace" && index > 1) {
      const current = [otp1, otp2, otp3, otp4, otp5, otp6][index - 1];
      if (!current) {
        otpSetters[index - 2]("");
        document.getElementById(`otp-${index - 1}`)?.focus();
      }
    }
  };

  const handleResend = async () => {
    setResending(true);
    setError("");
    try {
      const res = await fetch(`${API_URL}/api/otp/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: verifyEmail }),
      });
      const data = await res.json();
      if (res.ok) {
        setTimeLeft(600);
        setOtpVerified(false);
        setOtp1(""); setOtp2(""); setOtp3(""); setOtp4(""); setOtp5(""); setOtp6("");
        document.getElementById("otp-1")?.focus();
      } else if (res.status === 429) {
        setError(`Please wait ${data.retryAfter ?? 60}s before requesting a new code.`);
      } else {
        setError("Failed to resend code. Please try again.");
      }
    } catch {
      setError("Cannot reach the server.");
    } finally {
      setResending(false);
    }
  };

  const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:3001";

  // Licence step: a licence was read — keep it and prefill what it tells us.
  const handleLicenseRead = (file: File, details: ExtractedLicense) => {
    setError("");
    setLicenseFile(file);
    setLicenseDetails(details);
    setLicenseNumber(details.licenseNumber ?? "");
    setDohLicense(details.secondaryLicense ?? "");
    // The facility name on the licence is what the admin will compare the
    // registered clinic name against; the clinic can still edit it on the
    // Basic Details step.
    if (details.clinicName) setClinicName(details.clinicName);
  };

  // Licence step: continue only with a readable, in-date licence.
  const handleLicenseSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!licenseFile || !licenseDetails) {
      setError("Please upload your clinic's licence to continue.");
      return;
    }
    const days = licenseDetails.daysUntilExpiry ?? daysUntilDate(licenseDetails.expiryDate);
    if (days !== null && days < 0) {
      setError(`This licence expired on ${licenseDetails.expiryDate}. Please upload a current licence.`);
      return;
    }
    if (!licenseNumber.trim()) {
      setError("Enter the licence number — we couldn't read one from your document.");
      return;
    }
    setError("");
    setStep(STEP_DETAILS);
  };

  // Basic Details submission. The email collected here is the one the OTP is
  // sent to and the account is created with.
  const handleDetailsSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!clinicName.trim() || !email.trim() || !phone.trim() || !agreed) {
      setError("Please complete all required fields and agree to the terms.");
      return;
    }
    if (!email.includes("@")) {
      setError("Please enter a valid email address.");
      return;
    }
    setError("");
    setStep(STEP_PASSWORD);
  };

  // Password step → OTP step: send the code to the email from Basic Details.
  // Done here (not earlier) so the code only goes out once the clinic has
  // filled in everything else. This is also where an "account already exists"
  // answer comes back, while the clinic is still able to go back and change
  // the email.
  const sendOtpAndContinue = async () => {
    setLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/otp/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: verifyEmail }),
      });
      const data = await res.json();
      if (res.ok) {
        setOtpVerified(false);
        setTimeLeft(600);
        setOtp1(""); setOtp2(""); setOtp3(""); setOtp4(""); setOtp5(""); setOtp6("");
        setStep(STEP_OTP);
      } else if (res.status === 409) {
        setError("An account with this email already exists. Please log in, or go back and use a different email.");
      } else if (res.status === 429) {
        setError(`Please wait ${data.retryAfter ?? 60}s before requesting a new code.`);
      } else {
        setError("Failed to send verification code. Please try again.");
      }
    } catch {
      setError("Cannot reach the server. Please check your connection.");
    } finally {
      setLoading(false);
    }
  };

  // Password step submission: validate, then send the verification code.
  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");

    if (password !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }
    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    await sendOtpAndContinue();
  };

  // OTP step (the last one): verify the code, then create the account. If the
  // code is already verified (account creation failed last time), this just
  // retries the creation.
  const handleOtpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      if (!otpVerified) {
        const completeOtp = otp1 + otp2 + otp3 + otp4 + otp5 + otp6;
        if (completeOtp.length < 6) {
          setError("Please enter the 6-digit verification code.");
          return;
        }
        const res = await fetch(`${API_URL}/api/otp/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: verifyEmail, code: completeOtp }),
        });
        const data = await res.json();
        if (!data.verified) {
          switch (data.reason) {
            case "INVALID_CODE":
              setError(data.attemptsLeft > 0 ? `Incorrect code. ${data.attemptsLeft} attempt${data.attemptsLeft === 1 ? "" : "s"} remaining.` : "Incorrect code.");
              break;
            case "EXPIRED":
              setError("Code has expired. Click Resend OTP to get a new one.");
              break;
            case "TOO_MANY_ATTEMPTS":
              setError("Too many incorrect attempts. Please request a new code.");
              break;
            default:
              setError("Verification failed. Please try again.");
          }
          return;
        }
        setOtpVerified(true);
      }
      await registerAccount();
    } catch {
      setError("Cannot reach the server. Please check your connection.");
    } finally {
      setLoading(false);
    }
  };

  // Create the account (needs the email OTP verified above), sign in, and
  // attach the licence document.
  const registerAccount = async () => {
    const registrationEmail = verifyEmail;
    try {
      const res = await fetch(`${API_URL}/api/clinics/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(process.env.NEXT_PUBLIC_ORG_SLUG ? { "X-Org-Slug": process.env.NEXT_PUBLIC_ORG_SLUG } : {}),
        },
        body: JSON.stringify({
          email:       registrationEmail,
          password,
          clinicName,
          phone,
          // From the licence step — the document itself is attached below,
          // once there is a session to upload it under.
          licenseNumber: licenseNumber.trim() || null,
          dohLicense:    dohLicense.trim() || null,
          licenseDetails: licenseDetailsForSave(licenseDetails),
        }),
      });

      const data = await res.json();

      if (res.ok) {
        // A stale session from a PREVIOUS account in this same browser
        // (e.g. still logged in as another clinic from earlier testing)
        // must never be left active while we sign in as the brand-new
        // account below — otherwise a still-valid old session could end up
        // being what the rest of the app reads, showing that old account's
        // data instead of the one just registered. Best-effort: if there's
        // no active session this simply no-ops.
        try { await signOut(); } catch { /* no active session to clear */ }

        // Registration only creates the account — it doesn't log the user
        // in. Without this, the session is missing for the entire
        // complete-profile wizard that follows, and only surfaces as an
        // error once that wizard makes its first backend call.
        const signInResult = await signIn({
          formFields: [
            { id: "email", value: registrationEmail },
            { id: "password", value: password },
          ],
        });
        if (signInResult.status !== "OK") {
          setError("Account created, but automatic sign-in failed. Please log in manually.");
          return;
        }

        // Attach the licence document now that there is a session. Not fatal
        // if it fails: the clinic has no file on record then, so the Company
        // Info step asks for the licence again.
        if (licenseFile) {
          try {
            const form = new FormData();
            form.append("license", licenseFile);
            const up = await apiFetch("/api/clinics/license-file", { method: "POST", body: form });
            if (!up.ok) console.warn("Licence file upload failed:", up.status);
          } catch (uploadErr) {
            console.warn("Licence file upload failed:", uploadErr);
          }
        }
        setStep(STEP_DONE);
      } else if (res.status === 403 && data.error === "OTP_NOT_VERIFIED") {
        // The verified code lapsed (they sat on the OTP step too long) —
        // they need a fresh one before the account can be created.
        setOtpVerified(false);
        setError("Your verification expired. Please request a new code and verify again.");
      } else if (res.status === 409) {
        setError("An account with this email already exists.");
      } else {
        setError(data.error || "Registration failed. Please try again.");
      }
    } catch (err) {
      // The account was just created, but the automatic sign-in right after
      // can itself be rejected by the backend with a GENERAL_ERROR (e.g. a
      // cross-organization login block) — that arrives here as a thrown
      // STGeneralError carrying the real message, and must not be papered
      // over with the network-failure text.
      if (STGeneralError.isThisError(err)) {
        setError(err.message);
      } else {
        setError("Cannot reach the server. Make sure the backend is running.");
      }
    }
  };

  const handleFinalComplete = () => {
    // Send the clinic owner to complete their own personal profile next —
    // clinicName was already saved at registration, so it isn't (and
    // shouldn't be) prefilled here as if it were the owner's own name.
    router.push(`/auth/complete-profile?email=${encodeURIComponent(email)}`);
  };

  return (
    <div className="relative min-h-screen bg-gradient-to-tr from-slate-50 via-white to-indigo-50/30 flex flex-col justify-between py-12 px-4 md:px-8 overflow-hidden font-outfit">

      {/* Decorative Blurs */}
      <div className="absolute -bottom-24 -left-24 w-[400px] h-[400px] bg-purple-200/20 rounded-full blur-[120px] pointer-events-none select-none" />
      <div className="absolute -top-24 -right-24 w-[350px] h-[350px] bg-blue-200/20 rounded-full blur-[100px] pointer-events-none select-none" />

      <div className="w-full max-w-[1000px] mx-auto flex flex-col items-center flex-1 justify-start pt-8 md:pt-16 z-10">

        {/* Wellness Logo at Top */}
        <div className="mb-12 flex items-center gap-3 select-none">
          {branding.logoUrl ? (
            <img
              src={branding.logoUrl}
              alt={branding.name}
              className="h-[50px] object-contain hover:opacity-90 transition-opacity"
            />
          ) : (
            <Image
              src={logoImg}
              alt={branding.name}
              width={160}
              height={50}
              className="object-contain hover:opacity-90 transition-opacity"
              priority
            />
          )}
          <span className="text-[0.7rem] font-semibold tracking-[0.15em] text-[#5476FC] uppercase pl-3 border-l border-indigo-100">
            Clinic
          </span>
        </div>

        {/* Step Progress Indicators (Hidden on the Success screen) */}
        {step < STEP_DONE && (
          <div className="w-full max-w-[900px] border-b border-indigo-100/50 relative flex justify-between items-stretch mb-16 select-none animate-fadeIn">
            {TABS.map((tab) => {
              const active = step === tab.n;
              // Earlier steps can be revisited; nothing can be skipped forward.
              const clickable = tab.n < step;
              return (
                <button
                  key={tab.n}
                  type="button"
                  disabled={!clickable}
                  onClick={() => { if (clickable) { setError(""); setOtpVerified(false); setStep(tab.n); } }}
                  className={`flex-1 pb-4 flex flex-col items-center gap-1 group relative outline-none transition ${clickable ? "" : "cursor-default"}`}
                >
                  <div className="flex items-center gap-2">
                    <span className={`text-base font-outfit transition-colors duration-250 ${
                      active
                        ? "bg-gradient-to-r from-[#8AA0FF] to-[#5476FC] bg-clip-text text-transparent font-bold"
                        : "text-gray-400 font-normal"
                    }`}>
                      {String(tab.n).padStart(2, "0")}
                    </span>
                    <span className={`text-[0.68rem] tracking-wide transition-colors duration-250 font-outfit ${
                      active ? "text-gray-700 font-semibold" : "text-gray-400 font-normal"
                    }`}>
                      {tab.label}
                    </span>
                  </div>
                  {active && (
                    <div className="absolute bottom-[-1px] left-0 right-0 h-[2px] bg-gradient-to-r from-[#8AA0FF] to-[#5476FC]" />
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Dynamic Multi-Step Form Card */}
        <div className="bg-white rounded-[2.5rem] shadow-[0_20px_50px_rgba(79,70,229,0.06)] border border-indigo-50/50 p-10 md:p-12 w-full max-w-[500px] backdrop-blur-sm relative overflow-hidden transition-all duration-300">

          {/* Error Banner */}
          {error && (
            <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-3 mb-6 text-sm text-center font-outfit">
              {error}
            </div>
          )}

          {/* Render Step Component dynamically */}
          {step === STEP_LICENSE && (
            <StepLicense
              licenseFile={licenseFile}
              details={licenseDetails}
              licenseNumber={licenseNumber}
              setLicenseNumber={setLicenseNumber}
              dohLicense={dohLicense}
              setDohLicense={setDohLicense}
              onRead={handleLicenseRead}
              onSubmit={handleLicenseSubmit}
            />
          )}

          {step === STEP_DETAILS && (
            <Step3BasicDetails
              clinicName={clinicName}
              setClinicName={setClinicName}
              email={email}
              setEmail={handleEmailChange}
              phone={phone}
              setPhone={setPhone}
              agreed={agreed}
              setAgreed={setAgreed}
              onSubmit={handleDetailsSubmit}
              onGoBack={() => { setError(""); setStep(STEP_LICENSE); }}
            />
          )}

          {step === STEP_PASSWORD && (
            <Step4CreatePassword
              password={password}
              setPassword={setPassword}
              confirmPassword={confirmPassword}
              setConfirmPassword={setConfirmPassword}
              loading={loading}
              onSubmit={handlePasswordSubmit}
              onGoBack={() => { setError(""); setStep(STEP_DETAILS); }}
              usernameValue={email}
              submitLabel="Continue"
              loadingLabel="Sending code..."
            />
          )}

          {step === STEP_OTP && (
            <Step2OTPVerify
              emailOrPhone={verifyEmail}
              otp1={otp1}
              otp2={otp2}
              otp3={otp3}
              otp4={otp4}
              otp5={otp5}
              otp6={otp6}
              handleOtpChange={handleOtpChange}
              handleKeyDown={handleKeyDown}
              timeLeft={timeLeft}
              formatTime={formatTime}
              setTimeLeft={setTimeLeft}
              setOtp1={setOtp1}
              setOtp2={setOtp2}
              setOtp3={setOtp3}
              setOtp4={setOtp4}
              setOtp5={setOtp5}
              setOtp6={setOtp6}
              onSubmit={handleOtpSubmit}
              onGoBack={() => { setError(""); setOtpVerified(false); setStep(STEP_PASSWORD); }}
              loading={loading}
              onResend={handleResend}
              resending={resending}
            />
          )}

          {step === STEP_DONE && (
            <Step5Success
              onComplete={handleFinalComplete}
            />
          )}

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
