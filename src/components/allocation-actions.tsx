"use client";

import { useId, useState } from "react";
import { moveAllocationAction, reverseAllocationAction } from "@/app/actions/receipts";
import { ActionForm, SubmitButton, useFormState } from "@/components/forms";
import { formatDate } from "@/lib/dates";
import { centsToInput, formatCents, parseMoneyInput } from "@/lib/money";

export interface AllocationForActions {
  id: string;
  workslip_number: string;
  invoice_number: string;
  active: number;
  line_open: number;
  applied_on: string;
}

export interface MoveTarget {
  line_id: string;
  label: string;
  open: number;
}

/**
 * R03: reverse part or all of one allocation, or move it to another ticket. Each form shows
 * what will change before anything is saved.
 */
export function AllocationActions({
  allocation: a,
  receiptNumber,
  receiptUnapplied,
  today,
  targets,
  canMove,
}: {
  allocation: AllocationForActions;
  receiptNumber: string;
  receiptUnapplied: number;
  today: string;
  targets: MoveTarget[];
  canMove: boolean;
}) {
  const [reverseAmount, setReverseAmount] = useState(centsToInput(a.active));
  const [moveAmount, setMoveAmount] = useState(centsToInput(a.active));
  const [target, setTarget] = useState("");
  const rev = parseMoneyInput(reverseAmount);
  const mov = parseMoneyInput(moveAmount);
  const to = targets.find((t) => t.line_id === target);

  return (
    <div className="allocation-actions">
      <ActionForm
        action={reverseAllocationAction}
        className="stack-form"
        confirm={`Reverse money applied to ${a.workslip_number}? The amount goes back to ${receiptNumber}'s unapplied money.`}
        aria-label={`Reverse money applied to ${a.workslip_number}`}
      >
        <h4>Reverse</h4>
        <input type="hidden" name="allocation_id" value={a.id} />
        <div className="form-grid">
          <MoneyInput
            name="amount"
            label="Amount to reverse"
            value={reverseAmount}
            onChange={setReverseAmount}
          />
          <DateInput
            name="reversed_on"
            label="Effective date"
            min={a.applied_on}
            max={today}
            defaultValue={today}
          />
        </div>
        <ReasonInput name="reason" label="Reason (kept with the history)" />
        <p className="small preview-line" aria-live="polite">
          {typeof rev === "number" && rev > 0 && rev <= a.active ? (
            <>
              After this: {a.workslip_number} on {a.invoice_number} has{" "}
              <strong>{formatCents(a.line_open + rev)}</strong> open; {receiptNumber} has{" "}
              <strong>{formatCents(receiptUnapplied + rev)}</strong> unapplied.
            </>
          ) : (
            <>Enter up to {formatCents(a.active)}.</>
          )}
        </p>
        <div>
          <SubmitButton variant="danger" pendingLabel="Reversing…">
            Reverse
          </SubmitButton>
        </div>
      </ActionForm>

      {canMove ? (
        <ActionForm
          action={moveAllocationAction}
          className="stack-form"
          confirm={`Move money from ${a.workslip_number} to another ticket? Both changes are saved together.`}
          aria-label={`Move money applied to ${a.workslip_number}`}
        >
          <h4>Move to another ticket</h4>
          <input type="hidden" name="allocation_id" value={a.id} />
          <div className="form-grid">
            <MoneyInput name="amount" label="Amount to move" value={moveAmount} onChange={setMoveAmount} />
            <TargetSelect targets={targets} value={target} onChange={setTarget} />
          </div>
          <ReasonInput name="reason" label="Reason (kept with the history)" />
          <p className="small preview-line" aria-live="polite">
            {typeof mov === "number" && mov > 0 && mov <= a.active && to ? (
              mov > to.open ? (
                <span className="err-text">Only {formatCents(to.open)} is open on that ticket.</span>
              ) : (
                <>
                  After this: {a.workslip_number} has <strong>{formatCents(a.line_open + mov)}</strong> open;{" "}
                  {to.label.split(" · ")[0]} has <strong>{formatCents(to.open - mov)}</strong> open. Dated{" "}
                  {formatDate(today)}.
                </>
              )
            ) : (
              <>Choose the ticket and enter up to {formatCents(a.active)}.</>
            )}
          </p>
          <div>
            <SubmitButton pendingLabel="Moving…">Move money</SubmitButton>
          </div>
        </ActionForm>
      ) : null}
    </div>
  );
}

function useErr(name: string) {
  return useFormState().fieldErrors[name];
}

function MoneyInput({
  name,
  label,
  value,
  onChange,
}: {
  name: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const err = useErr(name);
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        name={name}
        type="text"
        inputMode="decimal"
        className="money-input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={err ? true : undefined}
        aria-describedby={err ? `${id}-err` : undefined}
      />
      {err ? (
        <span className="error" id={`${id}-err`}>
          {err}
        </span>
      ) : null}
    </div>
  );
}

function DateInput({
  name,
  label,
  min,
  max,
  defaultValue,
}: {
  name: string;
  label: string;
  min: string;
  max: string;
  defaultValue: string;
}) {
  const err = useErr(name);
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        name={name}
        type="date"
        min={min}
        max={max}
        defaultValue={defaultValue}
        aria-invalid={err ? true : undefined}
        aria-describedby={err ? `${id}-err` : undefined}
      />
      {err ? (
        <span className="error" id={`${id}-err`}>
          {err}
        </span>
      ) : null}
    </div>
  );
}

function ReasonInput({ name, label }: { name: string; label: string }) {
  const err = useErr(name);
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>
        {label}
        <span className="req" aria-hidden>
          *
        </span>
      </label>
      <input
        id={id}
        name={name}
        type="text"
        required
        aria-invalid={err ? true : undefined}
        aria-describedby={err ? `${id}-err` : undefined}
      />
      {err ? (
        <span className="error" id={`${id}-err`}>
          {err}
        </span>
      ) : null}
    </div>
  );
}

function TargetSelect({
  targets,
  value,
  onChange,
}: {
  targets: MoveTarget[];
  value: string;
  onChange: (v: string) => void;
}) {
  const err = useErr("to_line_id");
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>Move to</label>
      <select
        id={id}
        name="to_line_id"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={err ? true : undefined}
        aria-describedby={err ? `${id}-err` : undefined}
      >
        <option value="">Choose a ticket with money open…</option>
        {targets.map((t) => (
          <option key={t.line_id} value={t.line_id}>
            {t.label} — {formatCents(t.open)} open
          </option>
        ))}
      </select>
      {err ? (
        <span className="error" id={`${id}-err`}>
          {err}
        </span>
      ) : null}
    </div>
  );
}
