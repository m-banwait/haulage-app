"use client";

import { SelectField, TextField } from "@/components/forms";

export interface CompanyValues {
  legal_name?: string | null;
  trade_name?: string | null;
  address_line1?: string | null;
  address_line2?: string | null;
  city?: string | null;
  postal_code?: string | null;
  phone?: string | null;
  email?: string | null;
  timezone?: string | null;
}

const TIMEZONE_OPTIONS = [
  { value: "America/Toronto", label: "Eastern time (Toronto)" },
  { value: "America/Winnipeg", label: "Central time (northwestern Ontario)" },
];

export function CompanyFields({ values = {} }: { values?: CompanyValues }) {
  return (
    <div className="form-grid">
      <TextField
        name="legal_name"
        label="Legal name"
        required
        defaultValue={values.legal_name}
        hint="As registered with the CRA."
      />
      <TextField
        name="trade_name"
        label="Operating name"
        defaultValue={values.trade_name}
        hint="Shown in the app if different."
      />
      <TextField
        name="address_line1"
        label="Street address"
        defaultValue={values.address_line1}
        autoComplete="address-line1"
      />
      <TextField
        name="address_line2"
        label="Unit or suite"
        defaultValue={values.address_line2}
        autoComplete="address-line2"
      />
      <TextField name="city" label="City" defaultValue={values.city} autoComplete="address-level2" />
      <TextField
        name="postal_code"
        label="Postal code"
        defaultValue={values.postal_code}
        autoComplete="postal-code"
      />
      <TextField name="phone" label="Phone" defaultValue={values.phone} autoComplete="tel" />
      <TextField
        name="email"
        label="Office email"
        type="email"
        defaultValue={values.email}
        autoComplete="email"
      />
      <SelectField
        name="timezone"
        label="Time zone"
        required
        allowEmpty={false}
        options={TIMEZONE_OPTIONS}
        defaultValue={values.timezone ?? "America/Toronto"}
        hint="Service dates and reports use this time zone. Province: Ontario. Currency: CAD."
      />
    </div>
  );
}
