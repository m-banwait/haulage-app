"use client";

import { Paperclip } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { addTicketsAction } from "@/app/actions/invoices";
import { ActionForm, SubmitButton } from "@/components/forms";
import { formatCents } from "@/lib/money";

export interface PickerRow {
  id: string;
  number: string;
  date: string;
  ticket: string;
  truck: string;
  truckId: string;
  payee: string;
  brokered: boolean;
  job: string | null;
  quantity: string;
  price: string;
  tax: string;
  gross: number | null;
  evidence: string | null;
  /** Why it cannot be added (reserved elsewhere, issued), or null when it can. */
  unavailable: string | null;
  holderHref: string | null;
  onThisInvoice: boolean;
  problem: string | null;
}

/**
 * I01: approved, unbilled tickets for the draft's customer. Ticking shows the running total of
 * the selection; "Add" reserves them for this draft. Evidence opens in a new tab, so the
 * selection is kept.
 */
export function TicketPicker({
  invoiceId,
  revision,
  rows,
}: {
  invoiceId: string;
  revision: number;
  rows: PickerRow[];
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const visible = words.length
    ? rows.filter((r) => {
        const hay = [r.number, r.date, r.ticket, r.truck, r.payee, r.job ?? ""].join(" ").toLowerCase();
        return words.every((w) => hay.includes(w));
      })
    : rows;
  const selectable = rows.filter((r) => !r.unavailable && !r.onThisInvoice);
  const visibleSelectable = visible.filter((r) => !r.unavailable && !r.onThisInvoice);
  const chosen = selectable.filter((r) => selected.has(r.id));
  const priced = chosen.filter((r) => r.gross !== null);
  const total = priced.reduce((s, r) => s + (r.gross ?? 0), 0);
  const allChosen = visibleSelectable.length > 0 && visibleSelectable.every((r) => selected.has(r.id));

  function toggle(id: string, on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function toggleVisible(on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const r of visibleSelectable) {
        if (on) next.add(r.id);
        else next.delete(r.id);
      }
      return next;
    });
  }

  return (
    <ActionForm action={addTicketsAction} aria-label="Add tickets to this invoice">
      <input type="hidden" name="id" value={invoiceId} />
      <input type="hidden" name="revision" value={revision} />
      {/* Ticked tickets hidden by the filter are still sent. */}
      {chosen
        .filter((r) => !visible.includes(r))
        .map((r) => (
          <input key={r.id} type="hidden" name="workslip_ids" value={r.id} />
        ))}
      <div className="picker-bar">
        <label className="check">
          <input
            type="checkbox"
            checked={allChosen}
            disabled={visibleSelectable.length === 0}
            onChange={(e) => toggleVisible(e.target.checked)}
          />
          <span>
            Select all {words.length ? "shown" : "available"} ({visibleSelectable.length})
          </span>
        </label>
        <input
          type="search"
          className="picker-filter"
          placeholder="Filter: ticket, truck, job, driver…"
          aria-label="Filter the tickets in this list"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <span className="picker-sum" aria-live="polite">
          {chosen.length === 0 ? (
            "Nothing selected"
          ) : (
            <>
              <strong>{chosen.length}</strong> selected ·{" "}
              {priced.length === chosen.length ? (
                <strong>{formatCents(total)}</strong>
              ) : (
                <>
                  {formatCents(total)} + {chosen.length - priced.length} without a price
                </>
              )}
            </>
          )}
        </span>
        <SubmitButton disabled={chosen.length === 0} pendingLabel="Adding…">
          Add {chosen.length === 0 ? "selected" : chosen.length} to invoice
        </SubmitButton>
      </div>
      <div className="table-wrap tall dense-wrap">
        <table className="dense">
          <thead>
            <tr>
              <th scope="col" className="check">
                <span className="sr-only">Select</span>
              </th>
              <th scope="col">Date</th>
              <th scope="col">Workslip</th>
              <th scope="col">Ticket</th>
              <th scope="col">Job</th>
              <th scope="col">Truck</th>
              <th scope="col">Driver or broker</th>
              <th scope="col" className="num">
                Quantity
              </th>
              <th scope="col" className="num">
                Rate
              </th>
              <th scope="col">Tax</th>
              <th scope="col" className="num">
                Total
              </th>
              <th scope="col">Note</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => {
              const disabled = Boolean(r.unavailable) || r.onThisInvoice;
              const checked = selected.has(r.id) && !disabled;
              const note = r.onThisInvoice
                ? "On this invoice"
                : (r.unavailable ?? (disabled ? null : r.problem));
              return (
                <tr key={r.id} className={checked ? "row-selected" : disabled ? "row-muted" : undefined}>
                  <td className="check">
                    <input
                      type="checkbox"
                      name="workslip_ids"
                      value={r.id}
                      checked={checked}
                      disabled={disabled}
                      onChange={(e) => toggle(r.id, e.target.checked)}
                      aria-label={`Select ${r.number}, ticket ${r.ticket}`}
                    />
                  </td>
                  <td>{r.date}</td>
                  <td>
                    <Link href={`/workslips/${r.id}`} target="_blank">
                      {r.number}
                    </Link>
                    {r.evidence ? (
                      <>
                        {" "}
                        <a
                          href={`/api/files/${r.evidence}`}
                          target="_blank"
                          rel="noopener"
                          className="meta icon-target"
                          title="Open the scanned ticket in a new tab"
                        >
                          <Paperclip size={12} aria-hidden />
                          <span className="sr-only">Open evidence for {r.number}</span>
                        </a>
                      </>
                    ) : null}
                  </td>
                  <td className="clip-sm" title={r.ticket}>
                    {r.ticket}
                  </td>
                  <td className="clip-sm" title={r.job ?? undefined}>
                    {r.job ?? "—"}
                  </td>
                  <td>{r.truck}</td>
                  <td className="clip-sm" title={`${r.payee} · ${r.brokered ? "Broker" : "Driver"}`}>
                    {r.payee}
                    <span className="meta"> · {r.brokered ? "B" : "D"}</span>
                  </td>
                  <td className="num">{r.quantity}</td>
                  <td className="num">{r.price}</td>
                  <td className="clip-sm" title={r.tax}>
                    {r.tax}
                  </td>
                  <td className="num">{r.gross === null ? "—" : formatCents(r.gross)}</td>
                  <td
                    className={`clip${note && !r.onThisInvoice ? " warn-text" : ""}`}
                    title={note ?? undefined}
                  >
                    {note ? (
                      r.unavailable && r.holderHref ? (
                        <Link href={r.holderHref}>{note}</Link>
                      ) : (
                        note
                      )
                    ) : null}
                  </td>
                </tr>
              );
            })}
            {visible.length === 0 ? (
              <tr>
                <td colSpan={12} className="meta">
                  No tickets match “{filter}”.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </ActionForm>
  );
}
