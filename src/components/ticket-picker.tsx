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
  const selectable = rows.filter((r) => !r.unavailable && !r.onThisInvoice);
  const chosen = selectable.filter((r) => selected.has(r.id));
  const priced = chosen.filter((r) => r.gross !== null);
  const total = priced.reduce((s, r) => s + (r.gross ?? 0), 0);
  const allChosen = selectable.length > 0 && chosen.length === selectable.length;

  function toggle(id: string, on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  return (
    <ActionForm action={addTicketsAction} aria-label="Add tickets to this invoice">
      <input type="hidden" name="id" value={invoiceId} />
      <input type="hidden" name="revision" value={revision} />
      <div className="picker-bar">
        <label className="check">
          <input
            type="checkbox"
            checked={allChosen}
            disabled={selectable.length === 0}
            onChange={(e) => setSelected(e.target.checked ? new Set(selectable.map((r) => r.id)) : new Set())}
          />
          <span>Select all available ({selectable.length})</span>
        </label>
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
      <div className="table-wrap tall">
        <table>
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">Select</span>
              </th>
              <th scope="col">Date · ticket</th>
              <th scope="col">Truck</th>
              <th scope="col" className="num">
                Quantity × rate
              </th>
              <th scope="col" className="num">
                Total
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const disabled = Boolean(r.unavailable) || r.onThisInvoice;
              const checked = selected.has(r.id) && !disabled;
              return (
                <tr key={r.id} className={checked ? "row-selected" : disabled ? "row-muted" : undefined}>
                  <td>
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
                  <td className="cell-links">
                    <span className="nowrap">{r.date}</span> ·{" "}
                    <Link href={`/workslips/${r.id}`} target="_blank">
                      {r.number}
                    </Link>{" "}
                    {r.evidence ? (
                      <a
                        href={`/api/files/${r.evidence}`}
                        target="_blank"
                        rel="noopener"
                        className="meta"
                        title="Open the scanned ticket in a new tab"
                      >
                        <Paperclip size={12} aria-hidden />
                        <span className="sr-only">Open evidence for {r.number}</span>
                      </a>
                    ) : null}
                    <div className="meta">
                      Ticket {r.ticket}
                      {r.job ? ` · ${r.job}` : ""}
                    </div>
                    {r.onThisInvoice ? <div className="small">On this invoice</div> : null}
                    {r.unavailable ? (
                      <div className="small warn-text">
                        {r.holderHref ? <Link href={r.holderHref}>{r.unavailable}</Link> : r.unavailable}
                      </div>
                    ) : null}
                    {r.problem && !disabled ? <div className="small warn-text">{r.problem}</div> : null}
                  </td>
                  <td>
                    {r.truck}
                    <div className="meta">
                      {r.payee} · {r.brokered ? "Broker" : "Driver"}
                    </div>
                  </td>
                  <td className="num nowrap">
                    {r.quantity}
                    <div className="meta">
                      × {r.price} · {r.tax}
                    </div>
                  </td>
                  <td className="num nowrap">{r.gross === null ? "—" : formatCents(r.gross)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </ActionForm>
  );
}
