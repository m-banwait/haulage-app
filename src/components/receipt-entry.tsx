"use client";

import { AlertCircle, ArrowLeft, Search } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import {
  applyReceiptAction,
  loadOpenTicketsAction,
  postReceiptAction,
  previewReceiptAction,
} from "@/app/actions/receipts";
import type { OpenTicket, ReceiptPreview } from "@/domain/receipts";
import { formatDate } from "@/lib/dates";
import { centsToInput, formatCents, parseMoneyInput } from "@/lib/money";

/**
 * UI03 Record receipt. Header facts above a grid grouped by invoice; one amount per ticket.
 * Nothing is spread across tickets automatically: staff type amounts or fill the rows they
 * tick. Every typed value lives in this component's state, so a theme switch, a search or a
 * failed save never loses or moves money. Review (checked by the server) comes before Post.
 */

export interface Choice {
  id: string;
  name: string;
}

type Mode =
  | { kind: "post"; customers: Choice[]; methods: Choice[]; today: string }
  | {
      kind: "apply";
      receipt: { id: string; number: string; customerName: string; receivedOn: string; unapplied: number };
    };

interface Props {
  mode: Mode;
  initialCustomerId: string | null;
  initialTickets: OpenTicket[];
  initialSearch?: string;
}

function newKey() {
  return crypto.randomUUID();
}

type Status = "paid" | "partly_paid" | "unpaid";

interface LocalTicket extends OpenTicket {
  apply: number | null | "invalid";
  after: number;
}

export function ReceiptEntry({ mode, initialCustomerId, initialTickets, initialSearch = "" }: Props) {
  const router = useRouter();
  const [customerId, setCustomerId] = useState(initialCustomerId ?? "");
  const [receivedOn, setReceivedOn] = useState(mode.kind === "post" ? mode.today : "");
  const [methodId, setMethodId] = useState(mode.kind === "post" ? (mode.methods[0]?.id ?? "") : "");
  const [reference, setReference] = useState("");
  const [amount, setAmount] = useState(mode.kind === "apply" ? centsToInput(mode.receipt.unapplied) : "");
  const [note, setNote] = useState("");
  const [duplicateReason, setDuplicateReason] = useState("");
  const [tickets, setTickets] = useState<OpenTicket[]>(initialTickets);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState(initialSearch);
  const [step, setStep] = useState<"edit" | "review">("edit");
  const [preview, setPreview] = useState<ReceiptPreview | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [pending, startTransition] = useTransition();
  const fileRef = useRef<HTMLInputElement>(null);
  const messageRef = useRef<HTMLDivElement>(null);
  const reviewRef = useRef<HTMLHeadingElement>(null);
  const requestKey = useRef<string | null>(null);

  const received = mode.kind === "apply" ? mode.receipt.unapplied : parseMoneyInput(amount);
  const rows: LocalTicket[] = useMemo(
    () =>
      tickets.map((t) => {
        const apply = parseMoneyInput(amounts[t.line_id] ?? "");
        return { ...t, apply, after: t.open - (typeof apply === "number" ? apply : 0) };
      }),
    [tickets, amounts],
  );
  const applied = rows.reduce((s, r) => s + (typeof r.apply === "number" ? r.apply : 0), 0);
  const receivedCents = typeof received === "number" ? received : 0;
  const unapplied = receivedCents - applied;
  const counts = { paid: 0, partly: 0, unpaid: 0 };
  for (const r of rows) {
    const a = typeof r.apply === "number" ? r.apply : 0;
    if (a > 0 && r.after === 0) counts.paid++;
    else if (r.after > 0 && r.after < r.gross) counts.partly++;
    else if (r.after === r.gross) counts.unpaid++;
  }
  const partNotes = rows
    .filter((r) => typeof r.apply === "number" && r.apply > 0 && r.after > 0)
    .map(
      (r) =>
        `${r.assignment_type === "brokered" ? "The brokered ticket" : "Ticket"} ${r.workslip_number} still has ${formatCents(r.after)} outstanding.`,
    );
  const rowProblems = rows.filter(
    (r) => r.apply === "invalid" || (typeof r.apply === "number" && r.apply > r.open),
  ).length;

  const q = search.trim().toLowerCase();
  const visible = q
    ? rows.filter((r) =>
        [
          r.invoice_number,
          r.workslip_number,
          r.ticket_reference,
          r.unit_number,
          r.customer_reference ?? "",
        ].some((v) => v.toLowerCase().includes(q)),
      )
    : rows;
  const hiddenWithAmounts = rows.filter(
    (r) => typeof r.apply === "number" && r.apply > 0 && !visible.includes(r),
  ).length;
  const groups = useMemo(() => {
    const out: Array<{
      id: string;
      number: string;
      date: string;
      due: string;
      ref: string | null;
      rows: LocalTicket[];
    }> = [];
    for (const r of visible) {
      let g = out.find((x) => x.id === r.invoice_id);
      if (!g) {
        g = {
          id: r.invoice_id,
          number: r.invoice_number,
          date: r.invoice_date,
          due: r.due_date,
          ref: r.customer_reference,
          rows: [],
        };
        out.push(g);
      }
      g.rows.push(r);
    }
    return out;
  }, [visible]);

  useEffect(() => {
    if (message || Object.keys(errors).length) {
      const invalid = document.querySelector<HTMLElement>('.receipt-entry [aria-invalid="true"]');
      (invalid ?? messageRef.current)?.focus();
    }
  }, [message, errors]);

  useEffect(() => {
    if (step === "review") reviewRef.current?.focus();
  }, [step]);

  async function chooseCustomer(id: string) {
    setCustomerId(id);
    setAmounts({});
    setSelected(new Set());
    setErrors({});
    setMessage(null);
    if (!id) {
      setTickets([]);
      return;
    }
    setLoading(true);
    const r = await loadOpenTicketsAction(id);
    setLoading(false);
    if (r.ok) setTickets(r.tickets);
    else setMessage(r.message);
    const url = new URL(window.location.href);
    url.searchParams.set("customer", id);
    window.history.replaceState(null, "", url);
  }

  function setAmount1(lineId: string, value: string) {
    setAmounts((prev) => ({ ...prev, [lineId]: value }));
    if (errors[`line:${lineId}`]) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next[`line:${lineId}`];
        return next;
      });
    }
  }

  function fillSelected() {
    // Fill the ticked rows with their open balance, in the order shown, without going past the
    // money received (when an amount has been entered).
    let left = typeof received === "number" && received > 0 ? received - appliedOutside(selected) : Infinity;
    const next = { ...amounts };
    for (const r of rows) {
      if (!selected.has(r.line_id)) continue;
      const take = Math.max(0, Math.min(r.open, left));
      next[r.line_id] = take > 0 ? centsToInput(take) : "";
      left -= take;
    }
    setAmounts(next);
  }

  function appliedOutside(set: Set<string>) {
    return rows
      .filter((r) => !set.has(r.line_id))
      .reduce((s, r) => s + (typeof r.apply === "number" ? r.apply : 0), 0);
  }

  function clearAmounts() {
    setAmounts({});
    setErrors({});
  }

  function allocationsJson() {
    return JSON.stringify(
      rows
        .filter((r) => (amounts[r.line_id] ?? "").trim() !== "")
        .map((r) => ({ line_id: r.line_id, amount: amounts[r.line_id] })),
    );
  }

  function formData(): FormData {
    const fd = new FormData();
    if (mode.kind === "post") {
      fd.set("customer_id", customerId);
      fd.set("received_on", receivedOn);
      fd.set("payment_method_id", methodId);
      fd.set("reference", reference);
      fd.set("amount", amount);
      fd.set("note", note);
      fd.set("duplicate_reason", duplicateReason);
      const file = fileRef.current?.files?.[0];
      if (file) fd.set("remittance", file);
    } else {
      fd.set("id", mode.receipt.id);
    }
    fd.set("allocations", allocationsJson());
    return fd;
  }

  function failed(r: { message: string; fieldErrors?: Record<string, string> }) {
    setErrors(r.fieldErrors ?? {});
    setMessage(r.message);
    const lineErrors = Object.keys(r.fieldErrors ?? {}).some((k) => k.startsWith("line:"));
    if (lineErrors || step === "review") setStep("edit");
    // Fresh balances for the marked tickets; typed amounts stay as they are.
    if (lineErrors && customerId) {
      void loadOpenTicketsAction(customerId).then((t) => {
        if (t.ok) setTickets((prev) => mergeTickets(prev, t.tickets));
      });
    }
  }

  function review() {
    setMessage(null);
    setErrors({});
    if (mode.kind === "apply") {
      if (applied === 0) {
        setMessage("Enter an amount for at least one ticket.");
        return;
      }
      if (applied > mode.receipt.unapplied) {
        setMessage(
          `You applied ${formatCents(applied)}, but only ${formatCents(mode.receipt.unapplied)} is unapplied.`,
        );
        return;
      }
      if (rowProblems) {
        setMessage("Some amounts need attention. They are marked in the list.");
        return;
      }
      setPreview(null);
      requestKey.current = newKey();
      setStep("review");
      return;
    }
    startTransition(async () => {
      let r: Awaited<ReturnType<typeof previewReceiptAction>>;
      try {
        r = await previewReceiptAction(formData());
      } catch {
        setMessage("The server could not be reached. Your entries are still here — try again.");
        return;
      }
      if (!r.ok) {
        failed(r);
        return;
      }
      setPreview(r.preview);
      requestKey.current = newKey();
      setStep("review");
    });
  }

  function post() {
    setMessage(null);
    startTransition(async () => {
      const fd = formData();
      requestKey.current ??= newKey();
      fd.set("requestKey", requestKey.current);
      let r: Awaited<ReturnType<typeof postReceiptAction>>;
      try {
        r = mode.kind === "post" ? await postReceiptAction(fd) : await applyReceiptAction(fd);
      } catch {
        setMessage(
          "The server could not be reached, so we cannot tell yet whether this was saved. Press the button again: it will not post twice.",
        );
        return;
      }
      if (!r.ok) {
        failed(r);
        return;
      }
      requestKey.current = null;
      if (r.redirectTo) router.push(r.redirectTo);
    });
  }

  const fieldError = (name: string) => errors[name];
  const customerName =
    mode.kind === "apply"
      ? mode.receipt.customerName
      : (mode.customers.find((c) => c.id === customerId)?.name ?? "");

  return (
    <div className="receipt-entry">
      <div ref={messageRef} tabIndex={-1} aria-live="polite">
        {message ? (
          <div className="notice err" role="alert">
            <AlertCircle size={18} aria-hidden />
            <div>
              {message}
              {errors._form ? <div>{errors._form}</div> : null}
            </div>
          </div>
        ) : null}
      </div>

      <div className="builder receipt-builder">
        <div className="stack">
          {mode.kind === "post" ? (
            <section className="card" aria-labelledby="receipt-facts-h" hidden={step === "review"}>
              <h2 id="receipt-facts-h">Payment</h2>
              <div className="form-grid receipt-facts">
                <Field label="Customer" error={fieldError("customer_id")} required>
                  {(p) => (
                    <select {...p} value={customerId} onChange={(e) => void chooseCustomer(e.target.value)}>
                      <option value="">Choose…</option>
                      {mode.customers.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <Field label="Received" error={fieldError("received_on")} required>
                  {(p) => (
                    <input
                      {...p}
                      type="date"
                      max={mode.today}
                      value={receivedOn}
                      onChange={(e) => setReceivedOn(e.target.value)}
                    />
                  )}
                </Field>
                <Field label="Method" error={fieldError("payment_method_id")} required>
                  {(p) => (
                    <select {...p} value={methodId} onChange={(e) => setMethodId(e.target.value)}>
                      {mode.methods.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <Field label="Reference" error={fieldError("reference")} hint="Cheque or transfer number">
                  {(p) => (
                    <input
                      {...p}
                      type="text"
                      value={reference}
                      onChange={(e) => setReference(e.target.value)}
                    />
                  )}
                </Field>
                <Field label="Receipt amount (CAD)" error={fieldError("amount")} required>
                  {(p) => (
                    <input
                      {...p}
                      type="text"
                      inputMode="decimal"
                      className="money-input"
                      placeholder="0.00"
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      onBlur={() => {
                        const c = parseMoneyInput(amount);
                        if (typeof c === "number") setAmount(centsToInput(c));
                      }}
                    />
                  )}
                </Field>
                <Field
                  label="Remittance (optional)"
                  error={fieldError("file")}
                  hint="PDF or photo of the customer's advice"
                >
                  {(p) => (
                    <input {...p} ref={fileRef} type="file" accept="application/pdf,image/png,image/jpeg" />
                  )}
                </Field>
                <Field label="Note (optional)" error={fieldError("note")} className="span-all">
                  {(p) => <input {...p} type="text" value={note} onChange={(e) => setNote(e.target.value)} />}
                </Field>
              </div>
            </section>
          ) : null}

          <section className="card" aria-labelledby="receipt-grid-h" hidden={step === "review"}>
            <div className="card-header">
              <h2 id="receipt-grid-h">Open tickets{customerName ? ` · ${customerName}` : ""}</h2>
            </div>
            {!customerId ? (
              <div className="empty">
                <strong>Choose the customer who paid</strong>
                Their issued invoices with money still open appear here, one row per ticket.
              </div>
            ) : loading ? (
              <div className="empty" role="status">
                Loading open tickets…
              </div>
            ) : tickets.length === 0 ? (
              <div className="empty">
                <strong>Nothing is open for this customer</strong>
                Every issued invoice is paid. Money received now stays unapplied on their account until you
                apply it.
              </div>
            ) : (
              <>
                <div className="picker-bar">
                  <div className="search-inline">
                    <Search size={16} aria-hidden />
                    <label className="sr-only" htmlFor="receipt-search">
                      Find an invoice or ticket
                    </label>
                    <input
                      id="receipt-search"
                      type="search"
                      placeholder="Find invoice, workslip, ticket or truck"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={fillSelected}
                    disabled={selected.size === 0}
                  >
                    Fill selected ({selected.size})
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={clearAmounts}
                    disabled={applied === 0}
                  >
                    Clear amounts
                  </button>
                </div>
                {hiddenWithAmounts > 0 ? (
                  <p className="small warn-text" role="status">
                    {hiddenWithAmounts === 1 ? "1 ticket" : `${hiddenWithAmounts} tickets`} with an amount{" "}
                    {hiddenWithAmounts === 1 ? "is" : "are"} hidden by the search. The amounts are kept.
                  </p>
                ) : null}
                <div className="table-wrap tall">
                  <table className="allocation-grid">
                    <thead>
                      <tr>
                        <th scope="col">
                          <span className="sr-only">Select</span>
                        </th>
                        <th scope="col">Workslip · ticket</th>
                        <th scope="col">Truck</th>
                        <th scope="col" className="num">
                          Open
                        </th>
                        <th scope="col" className="num">
                          Apply
                        </th>
                        <th scope="col" className="num">
                          Remaining
                        </th>
                      </tr>
                    </thead>
                    {groups.length === 0 ? (
                      <tbody>
                        <tr>
                          <td colSpan={6} className="empty">
                            No open ticket matches “{search}”.
                          </td>
                        </tr>
                      </tbody>
                    ) : null}
                    {groups.map((g) => (
                      <tbody key={g.id}>
                        <tr className="group-row">
                          <th scope="rowgroup" colSpan={6}>
                            <span className="group-title">{g.number}</span>
                            <span className="meta">
                              {" "}
                              · {formatDate(g.date)} · due {formatDate(g.due)}
                              {g.ref ? ` · your ref. ${g.ref}` : ""}
                            </span>
                          </th>
                        </tr>
                        {g.rows.map((r) => {
                          const err =
                            errors[`line:${r.line_id}`] ??
                            (r.apply === "invalid"
                              ? "Enter an amount such as 125.00."
                              : typeof r.apply === "number" && r.apply > r.open
                                ? `Only ${formatCents(r.open)} is open.`
                                : undefined);
                          const inputId = `apply-${r.line_id}`;
                          return (
                            <tr
                              key={r.line_id}
                              className={selected.has(r.line_id) ? "row-selected" : undefined}
                            >
                              <td>
                                <input
                                  type="checkbox"
                                  aria-label={`Select ${r.workslip_number}`}
                                  checked={selected.has(r.line_id)}
                                  onChange={(e) =>
                                    setSelected((prev) => {
                                      const next = new Set(prev);
                                      if (e.target.checked) next.add(r.line_id);
                                      else next.delete(r.line_id);
                                      return next;
                                    })
                                  }
                                />
                              </td>
                              <td className="cell-links">
                                <Link href={`/workslips/${r.workslip_id}`} target="_blank">
                                  {r.workslip_number}
                                </Link>
                                <div className="meta">
                                  {formatDate(r.service_date)} · ticket {r.ticket_reference}
                                </div>
                              </td>
                              <td>
                                {r.unit_number}
                                <div className="meta">
                                  {r.assignment_type === "brokered"
                                    ? `Broker · ${r.payee_name}`
                                    : r.payee_name}
                                </div>
                              </td>
                              <td className="num">
                                {formatCents(r.open)}
                                {r.open !== r.gross ? (
                                  <div className="meta">of {formatCents(r.gross)}</div>
                                ) : null}
                              </td>
                              <td className="num">
                                <label className="sr-only" htmlFor={inputId}>
                                  Apply to {r.workslip_number}
                                </label>
                                <input
                                  id={inputId}
                                  type="text"
                                  inputMode="decimal"
                                  className="money-input apply-input"
                                  placeholder="0.00"
                                  value={amounts[r.line_id] ?? ""}
                                  aria-invalid={err ? true : undefined}
                                  aria-describedby={err ? `${inputId}-err` : undefined}
                                  onChange={(e) => setAmount1(r.line_id, e.target.value)}
                                  onBlur={() => {
                                    const c = parseMoneyInput(amounts[r.line_id] ?? "");
                                    if (typeof c === "number")
                                      setAmount1(r.line_id, c === 0 ? "" : centsToInput(c));
                                  }}
                                />
                                {err ? (
                                  <div className="error" id={`${inputId}-err`}>
                                    {err}
                                  </div>
                                ) : null}
                              </td>
                              <td className="num">
                                <RemainingCell after={r.after} gross={r.gross} />
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    ))}
                  </table>
                </div>
              </>
            )}
          </section>

          {step === "review" ? (
            <ReviewPanel
              mode={mode}
              reviewRef={reviewRef}
              preview={preview}
              rows={rows}
              facts={{
                customer: customerName,
                receivedOn: mode.kind === "post" ? receivedOn : mode.receipt.receivedOn,
                method: mode.kind === "post" ? (mode.methods.find((m) => m.id === methodId)?.name ?? "") : "",
                reference,
                amount: receivedCents,
              }}
              duplicateReason={duplicateReason}
              setDuplicateReason={setDuplicateReason}
              duplicateError={errors.duplicate_reason}
              pending={pending}
              onBack={() => setStep("edit")}
              onPost={post}
            />
          ) : null}
        </div>

        <aside className="builder-side" aria-label="Receipt summary">
          <section className="card builder-summary" aria-labelledby="receipt-sum-h">
            <h2 id="receipt-sum-h">{mode.kind === "post" ? "Receipt" : `Apply ${mode.receipt.number}`}</h2>
            <dl className="totals" aria-live="polite">
              <div>
                <dt>{mode.kind === "post" ? "Received" : "Unapplied before"}</dt>
                <dd>{typeof received === "number" ? formatCents(received) : "—"}</dd>
              </div>
              <div>
                <dt>Applied</dt>
                <dd>{formatCents(applied)}</dd>
              </div>
              <div className="totals-grand">
                <dt>Unapplied</dt>
                <dd className={unapplied < 0 ? "err-text" : undefined}>
                  {typeof received === "number" ? formatCents(unapplied) : "—"}
                </dd>
              </div>
            </dl>
            {unapplied < 0 && typeof received === "number" ? (
              <p className="small err-text">Applied is {formatCents(-unapplied)} more than received.</p>
            ) : unapplied > 0 && typeof received === "number" ? (
              <p className="small">
                {formatCents(unapplied)} stays on {customerName || "the customer"}&apos;s account as unapplied
                money until you apply it.
              </p>
            ) : null}
            <h3 className="small-heading">After posting</h3>
            <ul className="plain-list after-counts">
              <li>
                <span className="dot dot-ok" aria-hidden /> {counts.paid}{" "}
                {counts.paid === 1 ? "ticket" : "tickets"} fully paid
              </li>
              <li>
                <span className="dot dot-warn" aria-hidden /> {counts.partly} partly paid
              </li>
              <li>
                <span className="dot dot-muted" aria-hidden /> {counts.unpaid} still unpaid
              </li>
            </ul>
            {partNotes.length ? (
              <div className="small part-notes">
                {partNotes.map((n) => (
                  <p key={n}>{n}</p>
                ))}
              </div>
            ) : null}
            {step === "edit" ? (
              <div className="form-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={review}
                  disabled={pending || !customerId}
                  aria-busy={pending || undefined}
                >
                  {pending ? "Checking…" : mode.kind === "post" ? "Review receipt" : "Review"}
                </button>
              </div>
            ) : null}
          </section>
        </aside>
      </div>
    </div>
  );
}

function mergeTickets(prev: OpenTicket[], fresh: OpenTicket[]): OpenTicket[] {
  // Keep rows the user has typed into even if they are now paid, so the amount stays visible.
  const byId = new Map(fresh.map((t) => [t.line_id, t]));
  const kept = prev.filter((t) => !byId.has(t.line_id)).map((t) => ({ ...t, applied: t.gross, open: 0 }));
  return [...fresh, ...kept];
}

function RemainingCell({ after, gross }: { after: number; gross: number }) {
  const status: Status = after <= 0 ? "paid" : after < gross ? "partly_paid" : "unpaid";
  if (after < 0) return <span className="err-text">{formatCents(after)}</span>;
  return (
    <span className={status === "paid" ? "ok-text" : status === "partly_paid" ? "warn-text" : undefined}>
      {formatCents(after)}
      <span className="sr-only">
        {status === "paid" ? " (paid)" : status === "partly_paid" ? " (partly paid)" : " (unpaid)"}
      </span>
    </span>
  );
}

function Field({
  label,
  error,
  hint,
  required,
  className,
  children,
}: {
  label: string;
  error?: string;
  hint?: string;
  required?: boolean;
  className?: string;
  children: (p: {
    id: string;
    "aria-invalid"?: boolean;
    "aria-describedby"?: string;
    required?: boolean;
    className?: string;
  }) => React.ReactNode;
}) {
  const id = `rf-${label.toLowerCase().replace(/\W+/g, "-")}`;
  const described =
    [hint ? `${id}-hint` : null, error ? `${id}-err` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div className={`field ${className ?? ""}`}>
      <label htmlFor={id}>
        {label}
        {required ? (
          <span className="req" aria-hidden>
            *
          </span>
        ) : null}
      </label>
      {children({ id, "aria-invalid": error ? true : undefined, "aria-describedby": described, required })}
      {hint ? (
        <span className="hint" id={`${id}-hint`}>
          {hint}
        </span>
      ) : null}
      {error ? (
        <span className="error" id={`${id}-err`}>
          {error}
        </span>
      ) : null}
    </div>
  );
}

function ReviewPanel({
  mode,
  reviewRef,
  preview,
  rows,
  facts,
  duplicateReason,
  setDuplicateReason,
  duplicateError,
  pending,
  onBack,
  onPost,
}: {
  mode: Mode;
  reviewRef: React.RefObject<HTMLHeadingElement | null>;
  preview: ReceiptPreview | null;
  rows: LocalTicket[];
  facts: { customer: string; receivedOn: string; method: string; reference: string; amount: number };
  duplicateReason: string;
  setDuplicateReason: (v: string) => void;
  duplicateError?: string;
  pending: boolean;
  onBack: () => void;
  onPost: () => void;
}) {
  // In "apply" mode the review is built from the same balances the grid shows; the server
  // checks them again when applying.
  const invoices =
    preview?.invoices ??
    Object.values(
      rows.reduce<Record<string, { invoice_id: string; number: string; tickets: LocalTicket[] }>>(
        (acc, r) => {
          (acc[r.invoice_id] ??= {
            invoice_id: r.invoice_id,
            number: r.invoice_number,
            tickets: [],
          }).tickets.push(r);
          return acc;
        },
        {},
      ),
    ).map((g) => ({
      invoice_id: g.invoice_id,
      number: g.number,
      open_after: g.tickets.reduce((s, t) => s + t.after, 0),
      tickets: g.tickets.map((t) => ({
        line_id: t.line_id,
        workslip_number: t.workslip_number,
        unit_number: t.unit_number,
        assignment_type: t.assignment_type,
        open_before: t.open,
        apply: typeof t.apply === "number" ? t.apply : 0,
        open_after: t.after,
      })),
    }));
  const touched = invoices
    .map((i) => ({ ...i, tickets: i.tickets.filter((t) => t.apply > 0) }))
    .filter((i) => i.tickets.length > 0);
  const applied = touched.reduce((s, i) => s + i.tickets.reduce((x, t) => x + t.apply, 0), 0);
  const duplicates = preview?.duplicates ?? [];
  const notes =
    preview?.notes ??
    touched.flatMap((i) =>
      i.tickets
        .filter((t) => t.open_after > 0)
        .map(
          (t) =>
            `${t.assignment_type === "brokered" ? "The brokered ticket" : "Ticket"} ${t.workslip_number} still has ${formatCents(t.open_after)} outstanding.`,
        ),
    );

  return (
    <section className="card review-panel" aria-labelledby="review-h">
      <h2 id="review-h" ref={reviewRef} tabIndex={-1}>
        {mode.kind === "post" ? "Review before posting" : "Review before applying"}
      </h2>
      {mode.kind === "post" ? (
        <dl className="kv">
          <div>
            <dt>Customer</dt>
            <dd>{facts.customer}</dd>
          </div>
          <div>
            <dt>Received</dt>
            <dd>{formatDate(facts.receivedOn)}</dd>
          </div>
          <div>
            <dt>Method</dt>
            <dd>
              {facts.method}
              {facts.reference ? ` · ${facts.reference}` : ""}
            </dd>
          </div>
          <div>
            <dt>Amount</dt>
            <dd className="num">{formatCents(facts.amount)} CAD</dd>
          </div>
        </dl>
      ) : null}
      {duplicates.length ? (
        <div className="notice warn" role="alert">
          <AlertCircle size={18} aria-hidden />
          <div>
            <strong>This may already be recorded.</strong>{" "}
            {duplicates.map((d) => (
              <span key={d.id}>
                <Link href={`/receipts/${d.id}`} target="_blank">
                  {d.number}
                </Link>{" "}
                ({d.customer_name}, {formatDate(d.received_on)}, {formatCents(d.amount)}
                {d.reference ? `, ref. ${d.reference}` : ""}){" "}
              </span>
            ))}
            <div className="field">
              <label htmlFor="duplicate-reason">
                Why is this a different payment?
                <span className="req" aria-hidden>
                  *
                </span>
              </label>
              <input
                id="duplicate-reason"
                type="text"
                value={duplicateReason}
                onChange={(e) => setDuplicateReason(e.target.value)}
                aria-invalid={duplicateError ? true : undefined}
                aria-describedby={duplicateError ? "duplicate-reason-err" : undefined}
              />
              {duplicateError ? (
                <span className="error" id="duplicate-reason-err">
                  {duplicateError}
                </span>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
      {touched.length === 0 ? (
        <p>
          Nothing is applied to a ticket. All {formatCents(facts.amount)} stays unapplied on the
          customer&apos;s account until you apply it.
        </p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Invoice · workslip</th>
                <th scope="col">Truck</th>
                <th scope="col" className="num">
                  Open now
                </th>
                <th scope="col" className="num">
                  Applied
                </th>
                <th scope="col" className="num">
                  Open after
                </th>
              </tr>
            </thead>
            <tbody>
              {touched.flatMap((i) =>
                i.tickets.map((t) => (
                  <tr key={t.line_id}>
                    <td>
                      {i.number} · {t.workslip_number}
                    </td>
                    <td>
                      {t.unit_number}
                      {t.assignment_type === "brokered" ? <span className="meta"> · broker</span> : null}
                    </td>
                    <td className="num">{formatCents(t.open_before)}</td>
                    <td className="num">{formatCents(t.apply)}</td>
                    <td className="num">
                      <RemainingCell after={t.open_after} gross={t.open_before} />
                    </td>
                  </tr>
                )),
              )}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={3}>Total applied</td>
                <td className="num">{formatCents(applied)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {notes.length ? (
        <ul className="plain-list part-notes small" aria-label="Tickets left partly paid">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
      {preview?.pay_notes.length ? (
        <ul className="plain-list small" aria-label="Driver and broker pay">
          {preview.pay_notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
      {preview ? (
        <p className="small">
          Unapplied after posting: <strong>{formatCents(preview.unapplied)}</strong>. Posting records the
          money and issues a numbered customer receipt (PDF). It does not create any new GST/HST.
        </p>
      ) : (
        <p className="small">
          Unapplied after this: <strong>{formatCents(Math.max(0, facts.amount - applied))}</strong>. The
          customer receipt (PDF) gets a new version showing these tickets.
        </p>
      )}
      <div className="form-actions">
        <button type="button" className="btn" onClick={onBack} disabled={pending}>
          <ArrowLeft size={16} aria-hidden /> Back to amounts
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={onPost}
          disabled={pending}
          aria-busy={pending || undefined}
        >
          {pending ? "Posting…" : mode.kind === "post" ? "Post receipt" : "Apply money"}
        </button>
      </div>
    </section>
  );
}
