"use client";

import { AlertTriangle, Handshake, User } from "lucide-react";
import { useEffect, useId, useState } from "react";
import type { FormAction } from "@/server/action";
import {
  ActionForm,
  CheckboxField,
  FileField,
  SelectField,
  SubmitButton,
  TextAreaField,
  TextField,
  useFormState,
  type Option,
} from "./forms";

export interface WorkslipFormValues {
  source?: string | null;
  ticket_issuer?: string | null;
  ticket_number?: string | null;
  internal_reference?: boolean;
  internal_reference_reason?: string | null;
  service_date?: string | null;
  start_time?: string | null;
  end_date?: string | null;
  end_time?: string | null;
  break_minutes?: number | null;
  customer_id?: string | null;
  job_id?: string | null;
  pickup_site_id?: string | null;
  pickup_location?: string | null;
  dropoff_site_id?: string | null;
  dropoff_location?: string | null;
  material_id?: string | null;
  truck_id?: string | null;
  assignment_id?: string | null;
  driver_id?: string | null;
  driver_source?: string | null;
  paper_driver_name?: string | null;
  billing_basis?: string | null;
  quantity?: string | null;
  unit_id?: string | null;
  notes?: string | null;
}

export interface TruckOption {
  truck_id: string;
  ownership: "own" | "brokered";
  broker_name: string | null;
  unit_number: string;
  status: "active" | "archived";
}

interface Lists {
  customers: Array<{ id: string; name: string }>;
  jobs: Array<{
    id: string;
    name: string;
    code: string | null;
    customer_id: string;
    pickup_site_id: string | null;
    dropoff_site_id: string | null;
  }>;
  sites: Array<{ id: string; name: string }>;
  materials: Array<{ id: string; name: string }>;
  units: Array<{ id: string; code: string; label: string; kind: "time" | "weight" | "count" }>;
  issuers: string[];
  drivers: Array<{ id: string; name: string; active: boolean }>;
}

type Resolution =
  | { status: "loading" }
  | { status: "idle" }
  | {
      status: "resolved";
      type: "drivered" | "brokered";
      payee: string;
      label: string;
      via: string;
      assignmentId: string;
    }
  | { status: "ambiguous"; message: string; options: Array<{ id: string; label: string; type: string }> }
  | { status: "none"; message: string }
  | {
      /** A company truck: the suggested driver for the day (day driver, then default), if any. */
      status: "drivered";
      suggested: { driverId: string; name: string; source: "day" | "default"; label: string } | null;
      defaultName: string | null;
      message: string | null;
    };

const BASIS_KIND: Record<string, "time" | "weight" | "count"> = {
  hour: "time",
  weight: "weight",
  load: "count",
};

function truckOptions(trucks: TruckOption[]): Option[] {
  return trucks.map((t) => ({
    value: t.truck_id,
    label: `${t.unit_number}${t.status === "archived" ? " · archived" : ""}`,
    group: t.ownership === "own" ? "Own fleet" : `Broker: ${t.broker_name ?? "—"}`,
  }));
}

function PayeePanel({
  resolution,
  chosen,
  onChoose,
}: {
  resolution: Resolution;
  chosen: string;
  onChoose: (id: string) => void;
}) {
  const { fieldErrors } = useFormState();
  const name = useId();
  const err = fieldErrors.assignment_id ?? fieldErrors.truck_id;
  if (resolution.status === "idle") {
    return <p className="meta">Choose the truck and service date to see who is paid for this work.</p>;
  }
  if (resolution.status === "loading") return <p className="meta">Checking the truck&apos;s assignment…</p>;
  if (resolution.status === "drivered") return null;
  if (resolution.status === "none") {
    return (
      <div className="notice warn" role="status">
        <AlertTriangle size={18} aria-hidden />
        <div>
          {resolution.message} You can still save a draft.
          {err ? <div className="error">{err}</div> : null}
        </div>
      </div>
    );
  }
  if (resolution.status === "ambiguous") {
    return (
      <fieldset className="notice warn" aria-describedby={`${name}-msg`}>
        <AlertTriangle size={18} aria-hidden />
        <div className="stack" style={{ gap: 6 }}>
          <legend style={{ fontSize: 14, marginBottom: 0 }}>Choose the shift</legend>
          <span id={`${name}-msg`}>{resolution.message}</span>
          {resolution.options.map((o) => (
            <label key={o.id} className="check">
              <input
                type="radio"
                name="assignment_id"
                value={o.id}
                checked={chosen === o.id}
                onChange={() => onChoose(o.id)}
              />
              <span>
                {o.label} · {o.type === "brokered" ? "Broker" : "Driver"}
              </span>
            </label>
          ))}
          {err ? <span className="error">{err}</span> : null}
        </div>
      </fieldset>
    );
  }
  const Icon = resolution.type === "brokered" ? Handshake : User;
  return (
    <div className="notice ok" role="status">
      <Icon size={18} aria-hidden />
      <div>
        <strong>
          {resolution.type === "brokered" ? "Broker" : "Driver"}: {resolution.payee}
        </strong>
        <div className="small">
          {resolution.via === "time"
            ? "Matched by start time · "
            : resolution.via === "chosen"
              ? "Shift chosen · "
              : ""}
          {resolution.label}. Exactly one payee:{" "}
          {resolution.type === "brokered" ? "no company driver is recorded." : "no broker is recorded."}
        </div>
        {resolution.via === "chosen" ? (
          <input type="hidden" name="assignment_id" value={resolution.assignmentId} />
        ) : null}
      </div>
    </div>
  );
}

/**
 * A company truck's ticket names one company driver. It starts on the driver set for that day or
 * the truck's default, and the office can choose anyone else.
 */
function DriverPicker({
  drivers,
  value,
  manual,
  resolution,
  onPick,
  onReset,
}: {
  drivers: Lists["drivers"];
  value: string;
  manual: boolean;
  resolution: Resolution;
  onPick: (id: string) => void;
  onReset: () => void;
}) {
  const r = resolution.status === "drivered" ? resolution : null;
  const s = r?.suggested ?? null;
  const name = (id: string) => drivers.find((d) => d.id === id)?.name ?? "the saved driver";
  const options = drivers
    .filter((d) => d.active || d.id === value)
    .map((d) => ({
      value: d.id,
      label: d.name,
      group: d.active ? "Drivers" : "No longer active",
    }));
  const sourceText = s?.source === "day" ? "Driver set for this day" : "Truck's default driver";
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="form-grid">
        <SelectField
          name="driver_id"
          label="Driver"
          options={options}
          value={value}
          onChange={onPick}
          placeholder="Choose who drove"
          hint="Any company driver. Needed before approval."
        />
      </div>
      <div className="notice ok" role="status">
        <User size={18} aria-hidden />
        <div className="small">
          {resolution.status === "loading" || resolution.status === "idle" ? (
            "Checking the truck's driver for that day…"
          ) : s && manual && value && value !== s.driverId ? (
            <>
              Chosen for this ticket. {sourceText}: {s.name}.{" "}
              <button type="button" className="btn btn-ghost btn-sm" onClick={onReset}>
                Use {s.name}
              </button>
            </>
          ) : s ? (
            <>
              {sourceText}: <strong>{s.name}</strong>
              {s.label ? ` · ${s.label}` : ""}. Choose someone else if another driver did this work.
            </>
          ) : r?.message ? (
            `${r.message} choose who drove.`
          ) : (
            "This truck has no default driver that day. Choose who drove."
          )}
          <div className="meta">
            Exactly one payee: {value ? name(value) : "the driver you choose"} is paid for this ticket; no
            broker is recorded.
          </div>
        </div>
      </div>
    </div>
  );
}

export function WorkslipForm({
  action,
  mode,
  values,
  lists,
  initialTrucks,
  workslipId,
  revision,
  today,
  afterSave,
}: {
  action: FormAction;
  mode: "create" | "edit";
  values: WorkslipFormValues;
  lists: Lists;
  initialTrucks: TruckOption[];
  workslipId?: string;
  revision?: number;
  today: string;
  /** v1.1: where to go after saving (the next scanned ticket), instead of the workslip page. */
  afterSave?: { href: string; label: string };
}) {
  const [serviceDate, setServiceDate] = useState(values.service_date ?? today);
  const [truckId, setTruckId] = useState(values.truck_id ?? "");
  const [startTime, setStartTime] = useState(values.start_time ?? "");
  const [chosen, setChosen] = useState(values.assignment_id ?? "");
  // Company trucks: a driver chosen on the ticket stays; otherwise the day's suggestion is used.
  const [manualDriver, setManualDriver] = useState(values.driver_source === "ticket");
  const [pickedDriver, setPickedDriver] = useState(values.driver_id ?? "");
  const [customerId, setCustomerId] = useState(values.customer_id ?? "");
  const [jobId, setJobId] = useState(values.job_id ?? "");
  const [basis, setBasis] = useState(values.billing_basis ?? "");
  const [unitId, setUnitId] = useState(values.unit_id ?? "");
  const [internalRef, setInternalRef] = useState(values.internal_reference ?? false);
  const [trucks, setTrucks] = useState<TruckOption[]>(initialTrucks);
  const [trucksDate, setTrucksDate] = useState(values.service_date ?? today);
  const [resolved, setResolved] = useState<{ query: string; result: Resolution } | null>(null);
  const issuerList = useId();

  // Truck list for the service date: unit numbers are dated, so the list follows the date.
  useEffect(() => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(serviceDate) || serviceDate === trucksDate) return;
    const ctrl = new AbortController();
    fetch(`/api/trucks/options?date=${serviceDate}`, { signal: ctrl.signal })
      .then((r) => r.json())
      .then((d: { options: TruckOption[] }) => {
        setTrucks(d.options);
        setTrucksDate(serviceDate);
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [serviceDate, trucksDate]);

  // Who is paid: resolved from the truck's dated assignment on the server.
  let resolveQuery: string | null = null;
  if (truckId && /^\d{4}-\d{2}-\d{2}$/.test(serviceDate)) {
    const q = new URLSearchParams({ truckId, date: serviceDate });
    if (/^\d{2}:\d{2}$/.test(startTime)) q.set("time", startTime);
    else if (chosen) q.set("assignmentId", chosen);
    resolveQuery = q.toString();
  }
  const resolution: Resolution = !resolveQuery
    ? { status: "idle" }
    : resolved?.query === resolveQuery
      ? resolved.result
      : { status: "loading" };
  useEffect(() => {
    if (!resolveQuery) return;
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      fetch(`/api/trucks/resolve?${resolveQuery}`, { signal: ctrl.signal })
        .then((r) => r.json())
        .then((d: Resolution) => setResolved({ query: resolveQuery, result: d }))
        .catch((e) => {
          if ((e as Error).name !== "AbortError")
            setResolved({
              query: resolveQuery,
              result: { status: "none", message: "Could not check the assignment." },
            });
        });
    }, 200);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [resolveQuery]);

  const truckOpts = truckOptions(trucks);
  const selectedMissing = truckId && !trucks.some((t) => t.truck_id === truckId);
  const jobs = lists.jobs.filter((j) => !customerId || j.customer_id === customerId);
  const units = lists.units.filter((u) => !basis || u.kind === BASIS_KIND[basis]);
  const brokered = resolution.status === "resolved" && resolution.type === "brokered";
  const ownTruck =
    resolution.status === "drivered" || trucks.find((t) => t.truck_id === truckId)?.ownership === "own";
  const suggestedDriver = resolution.status === "drivered" ? (resolution.suggested?.driverId ?? "") : null;
  const driverValue = manualDriver || suggestedDriver === null ? pickedDriver : suggestedDriver;

  return (
    <ActionForm
      action={action}
      className="stack-form sections-form"
      aria-label={mode === "create" ? "New workslip" : "Edit workslip"}
    >
      {workslipId ? <input type="hidden" name="id" value={workslipId} /> : null}
      {revision !== undefined ? <input type="hidden" name="revision" value={revision} /> : null}
      {afterSave ? <input type="hidden" name="after_save" value={afterSave.href} /> : null}

      <fieldset className="form-section">
        <legend>Ticket</legend>
        <div className="form-grid form-grid-4">
          <SelectField
            name="source"
            label="Source"
            required
            allowEmpty={false}
            defaultValue={values.source ?? "paper_ticket"}
            options={[
              { value: "paper_ticket", label: "Paper ticket" },
              { value: "timesheet", label: "Timesheet" },
              { value: "phone_or_email", label: "Phone or email" },
              { value: "other", label: "Other" },
            ]}
          />
          <TextField
            name="ticket_issuer"
            label="Ticket issuer"
            defaultValue={values.ticket_issuer}
            list={issuerList}
            hint="Who printed the ticket (scale house, pit, customer)."
          />
          <datalist id={issuerList}>
            {lists.issuers.map((i) => (
              <option key={i} value={i} />
            ))}
          </datalist>
          <TextField
            name="ticket_number"
            label="Ticket number"
            defaultValue={values.ticket_number}
            hint="Required before approval."
          />
          <TextField
            name="service_date"
            label="Service date"
            type="date"
            required
            defaultValue={serviceDate}
            hint="The day the work was done."
            onChange={setServiceDate}
          />
        </div>
        <CheckboxField
          name="internal_reference"
          label="This paper has no ticket number — use an internal reference"
          hint="The reason is kept in the history."
          defaultChecked={internalRef}
          onChange={setInternalRef}
        />
        {internalRef ? (
          <TextField
            name="internal_reference_reason"
            label="Why there is no ticket number"
            required
            defaultValue={values.internal_reference_reason}
            className="span-all"
          />
        ) : null}
      </fieldset>

      <fieldset className="form-section">
        <legend>Job</legend>
        <div className="form-grid">
          <SelectField
            name="customer_id"
            label="Customer"
            required
            options={lists.customers.map((c) => ({ value: c.id, label: c.name }))}
            value={customerId}
            onChange={(v) => {
              setCustomerId(v);
              if (jobId && !lists.jobs.some((j) => j.id === jobId && j.customer_id === v)) setJobId("");
            }}
          />
          <SelectField
            name="job_id"
            label="Project or job"
            options={jobs.map((j) => ({ value: j.id, label: j.code ? `${j.code} · ${j.name}` : j.name }))}
            value={jobId}
            onChange={setJobId}
            placeholder={customerId ? "No job reference" : "Choose the customer first (or any job)"}
          />
          <SelectField
            name="pickup_site_id"
            label="Pickup site"
            options={lists.sites.map((s) => ({ value: s.id, label: s.name }))}
            defaultValue={values.pickup_site_id}
            placeholder="Not a saved site"
          />
          <TextField
            name="pickup_location"
            label="Pickup (if not a saved site)"
            defaultValue={values.pickup_location}
          />
          <SelectField
            name="dropoff_site_id"
            label="Drop-off site"
            options={lists.sites.map((s) => ({ value: s.id, label: s.name }))}
            defaultValue={values.dropoff_site_id}
            placeholder="Not a saved site"
          />
          <TextField
            name="dropoff_location"
            label="Drop-off (if not a saved site)"
            defaultValue={values.dropoff_location}
          />
          <SelectField
            name="material_id"
            label="Material"
            options={lists.materials.map((m) => ({ value: m.id, label: m.name }))}
            defaultValue={values.material_id}
            placeholder="None"
          />
        </div>
      </fieldset>

      <fieldset className="form-section">
        <legend>Truck and payee</legend>
        <div className="form-grid">
          <SelectField
            name="truck_id"
            label="Truck"
            required
            options={
              selectedMissing
                ? [
                    {
                      value: truckId,
                      label: "Selected truck (no unit number on this date)",
                      group: "Check the date",
                    },
                    ...truckOpts,
                  ]
                : truckOpts
            }
            value={truckId}
            onChange={(v) => {
              setTruckId(v);
              setChosen("");
            }}
            hint="Own trucks and each broker's trucks are listed separately — two brokers can both have a unit 07."
          />
          <TextField
            name="start_time"
            label="Start time"
            type="time"
            defaultValue={startTime}
            hint="Picks the right default driver or broker shift when the truck changed hands that day."
            onChange={setStartTime}
          />
        </div>
        {truckId && ownTruck ? (
          <DriverPicker
            drivers={lists.drivers}
            value={driverValue}
            manual={manualDriver}
            resolution={resolution}
            onPick={(id) => {
              setPickedDriver(id);
              setManualDriver(true);
            }}
            onReset={() => {
              setManualDriver(false);
              setPickedDriver("");
            }}
          />
        ) : (
          <PayeePanel resolution={resolution} chosen={chosen} onChoose={setChosen} />
        )}
        {brokered || values.paper_driver_name ? (
          <TextField
            name="paper_driver_name"
            label="Driver name written on the ticket (optional)"
            defaultValue={values.paper_driver_name}
            hint="For reference only. The broker is paid; no driver account is created."
          />
        ) : null}
      </fieldset>

      <fieldset className="form-section">
        <legend>Measurements</legend>
        <div className="form-grid form-grid-3">
          <SelectField
            name="billing_basis"
            label="Billing basis"
            required
            options={[
              { value: "hour", label: "Hours" },
              { value: "weight", label: "Weight" },
              { value: "load", label: "Loads" },
            ]}
            value={basis}
            onChange={(v) => {
              setBasis(v);
              const u = lists.units.find((x) => x.id === unitId);
              if (u && v && u.kind !== BASIS_KIND[v]) setUnitId("");
            }}
          />
          <TextField
            name="quantity"
            label="Quantity"
            inputMode="decimal"
            defaultValue={values.quantity}
            required
            hint="As written on the ticket."
          />
          <SelectField
            name="unit_id"
            label="Unit"
            required
            options={units.map((u) => ({ value: u.id, label: `${u.label} (${u.code})` }))}
            value={unitId}
            onChange={setUnitId}
            hint={
              basis === "weight"
                ? "Pick the unit on the ticket — tonnes and short tons are never guessed."
                : undefined
            }
          />
        </div>
        <div className="form-grid form-grid-3">
          <TextField
            name="end_date"
            label="End date (if after midnight)"
            type="date"
            defaultValue={values.end_date}
          />
          <TextField name="end_time" label="End time" type="time" defaultValue={values.end_time} />
          <TextField
            name="break_minutes"
            label="Breaks (minutes)"
            inputMode="numeric"
            defaultValue={values.break_minutes}
          />
        </div>
        <p className="meta">
          For hourly work the app compares the hours written with start, end and breaks, and flags a
          difference for the reviewer.
        </p>
      </fieldset>

      <fieldset className="form-section">
        <legend>Notes and evidence</legend>
        <TextAreaField name="notes" label="Notes" defaultValue={values.notes} />
        {mode === "create" ? (
          <FileField
            label="Photo or PDF of the ticket (optional)"
            hint="PDF, JPEG, PNG, WebP or HEIC, up to 15 MB. No text recognition runs."
          />
        ) : (
          <TextField
            name="change_note"
            label="What changed and why (optional)"
            hint="Shown to the reviewer in the change list."
          />
        )}
      </fieldset>

      <div className="form-actions">
        <SubmitButton name="intent" value="submit">
          Submit for review
        </SubmitButton>
        <SubmitButton name="intent" value="draft" variant="secondary">
          Save draft
        </SubmitButton>
        <span className="meta">
          {afterSave ? `Either button then opens ${afterSave.label}. ` : ""}A draft can be incomplete.
          Approval needs every required field.
        </span>
      </div>
    </ActionForm>
  );
}
