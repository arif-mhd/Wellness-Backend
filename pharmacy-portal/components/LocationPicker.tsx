"use client";

import { useEffect, useRef, useState } from "react";
import { API_URL } from "@/lib/apiFetch";

export interface Coords { lat: number; lng: number }

interface Props {
  value: Coords | null;
  onChange: (v: Coords | null) => void;
  disabled?: boolean;
  inputClassName?: string;
}

// Where the pharmacy is, so patients are matched to their nearest pharmacy.
// A dropdown of preset areas (the same ones the patient app's demo location
// picker uses) plus manual latitude/longitude for a precise spot.
export default function LocationPicker({ value, onChange, disabled, inputClassName = "" }: Props) {
  const [presets, setPresets] = useState<{ id: string; label: string; lat: number; lng: number }[]>([]);
  const [lat, setLat] = useState(value ? String(value.lat) : "");
  const [lng, setLng] = useState(value ? String(value.lng) : "");

  useEffect(() => {
    fetch(`${API_URL}/api/pharmacy/demo-locations`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setPresets(d.locations ?? []))
      .catch(() => {});
  }, []);

  // What this component last told the parent. When the parent hands the same value
  // back we leave the text boxes alone: rewriting them from the number would turn
  // "25." into "25" while the user is still typing a decimal.
  const emitted = useRef<Coords | null | undefined>(undefined);
  const same = (a: Coords | null | undefined, b: Coords | null | undefined) =>
    (a == null && b == null) || (!!a && !!b && a.lat === b.lat && a.lng === b.lng);

  // Keep the text boxes in step when the parent loads or resets the value from outside.
  useEffect(() => {
    if (emitted.current !== undefined && same(emitted.current, value)) return;
    emitted.current = undefined;
    setLat(value ? String(value.lat) : "");
    setLng(value ? String(value.lng) : "");
  }, [value?.lat, value?.lng]); // eslint-disable-line react-hooks/exhaustive-deps

  function commit(latText: string, lngText: string) {
    setLat(latText);
    setLng(lngText);
    const la = Number(latText);
    const ln = Number(lngText);
    const valid =
      latText.trim() !== "" && lngText.trim() !== "" && Number.isFinite(la) && Number.isFinite(ln) && Math.abs(la) <= 90 && Math.abs(ln) <= 180;
    // Anything that isn't a complete, valid pair means "no location": the parent must not
    // keep (and save) an earlier coordinate while the boxes show something else.
    const next = valid ? { lat: la, lng: ln } : null;
    emitted.current = next;
    onChange(next);
  }

  const matched = presets.find((p) => value && Math.abs(p.lat - value.lat) < 1e-6 && Math.abs(p.lng - value.lng) < 1e-6);
  const invalid =
    (lat.trim() !== "" || lng.trim() !== "") &&
    !(Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && lat.trim() !== "" && lng.trim() !== "" && Math.abs(Number(lat)) <= 90 && Math.abs(Number(lng)) <= 180);

  return (
    <div className="space-y-3">
      <select
        disabled={disabled}
        value={matched?.id ?? ""}
        onChange={(e) => {
          const p = presets.find((x) => x.id === e.target.value);
          if (p) commit(String(p.lat), String(p.lng));
        }}
        className={inputClassName}
      >
        <option value="">{value && !matched ? "Custom coordinates" : "Choose an area…"}</option>
        {presets.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
      </select>
      <div className="grid grid-cols-2 gap-3">
        <input type="text" inputMode="decimal" placeholder="Latitude" disabled={disabled} value={lat} onChange={(e) => commit(e.target.value, lng)} className={inputClassName} />
        <input type="text" inputMode="decimal" placeholder="Longitude" disabled={disabled} value={lng} onChange={(e) => commit(lat, e.target.value)} className={inputClassName} />
      </div>
      {invalid && <p className="text-[12px] text-[#F25252]">Enter a latitude between -90 and 90 and a longitude between -180 and 180.</p>}
      {!value && !invalid && <p className="text-[12px] text-[#9EA5AD]">Patients can only be matched to your distributor once its location is set.</p>}
    </div>
  );
}
