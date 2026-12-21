"use client";

import { SelectField, TextAreaField, TextField } from "./forms";

export interface JobValues {
  customer_id?: string | null;
  code?: string | null;
  name?: string | null;
  description?: string | null;
  pickup_site_id?: string | null;
  dropoff_site_id?: string | null;
  start_date?: string | null;
  end_date?: string | null;
}

export function JobFields({
  values = {},
  customers,
  sites,
}: {
  values?: JobValues;
  customers: Array<{ id: string; name: string; archived?: boolean }>;
  sites: Array<{ id: string; name: string }>;
}) {
  const siteOptions = sites.map((s) => ({ value: s.id, label: s.name }));
  return (
    <div className="form-grid">
      <SelectField
        name="customer_id"
        label="Customer"
        required
        defaultValue={values.customer_id}
        options={customers.map((c) => ({ value: c.id, label: c.archived ? `${c.name} (archived)` : c.name }))}
      />
      <TextField name="name" label="Job or project name" required defaultValue={values.name} />
      <TextField
        name="code"
        label="Job code"
        defaultValue={values.code}
        hint="The customer's PO or project number, if any."
      />
      <SelectField
        name="pickup_site_id"
        label="Usual pickup site"
        options={siteOptions}
        defaultValue={values.pickup_site_id}
        placeholder="None"
      />
      <SelectField
        name="dropoff_site_id"
        label="Usual drop-off site"
        options={siteOptions}
        defaultValue={values.dropoff_site_id}
        placeholder="None"
      />
      <div className="form-grid" style={{ gap: 12 }}>
        <TextField name="start_date" label="Starts" type="date" defaultValue={values.start_date} />
        <TextField name="end_date" label="Ends" type="date" defaultValue={values.end_date} />
      </div>
      <TextAreaField
        name="description"
        label="Description"
        defaultValue={values.description}
        className="span-all"
        rows={2}
      />
    </div>
  );
}
