"use client";

import { useEffect, useMemo, useState } from "react";
import { loadPayeeTicketsAction, recordSupplierDocumentAction } from "@/app/actions/bills";
import { formatDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { formatQuantity } from "@/lib/quantities";
import {
  ActionForm,
  CheckboxField,
  FileField,
  SelectField,
  SubmitButton,
  TextAreaField,
  TextField,
} from "@/components/forms";
import { Notice } from "@/components/ui";

type Kind = "driver" | "broker";
type Ticket = {
  workslip_id: string;
  workslip_number: string;
  ticket_reference: string;
  service_date: string;
  unit_number: string;
  quantity: string;
  unit_code: string;
  booked_on: string | null;
  expected_net: number | null;
  expected_tax: number | null;
};

/** "1,234.50" or "$80" → cents; null when empty or not a number. */
function cents(v: string): number | null {
  const s = v.trim().replace(/^\$/, "").replace(/[,\s]/g, "");
  if (!s || !/^\d+(\.\d{0,2})?$/.test(s)) return null;
  return Math.round(Number(s) * 100);
}
const input = (c: number | null) => (c === null ? "" : (c / 100).toFixed(2));

/** T04/B05: record a driver's or broker's own invoice or note, ticket by ticket. */
export function SupplierDocForm({
  payees,
  initialType,
  initialPayee,
  today,
}: {
  payees: Record<Kind, Array<{ id: string; name: string }>>;
  initialType: Kind;
  initialPayee: string | null;
  today: string;
}) {
  const [type, setType] = useState<Kind>(initialType);
  const [payee, setPayee] = useState<string>(initialPayee ?? "");
  const [kind, setKind] = useState<"invoice" | "credit_note" | "debit_note">("invoice");
  // What was loaded for which payee; anything loaded for another payee is ignored.
  const [loaded, setLoaded] = useState<{
    key: string;
    tickets: Ticket[];
    invoices: Array<{ id: string; number: string; document_date: string }>;
    error: string | null;
  }>({ key: "", tickets: [], invoices: [], error: null });
  const [rows, setRows] = useState<Record<string, { on: boolean; net: string; tax: string }>>({});
  const [net, setNet] = useState("");
  const [tax, setTax] = useState("");
  const [total, setTotal] = useState("");
  const [filter, setFilter] = useState("");
  // Changes only when the totals are filled in from the tickets, so typing never remounts the boxes.
  const [fill, setFill] = useState(0);

  useEffect(() => {
    if (!payee) return;
    let live = true;
    const key = `${type}:${payee}`;
    loadPayeeTicketsAction(type, payee).then((r) => {
      if (!live) return;
      setLoaded(
        r.ok
          ? { key, tickets: r.tickets, invoices: r.invoices, error: null }
          : { key, tickets: [], invoices: [], error: r.message },
      );
    });
    return () => {
      live = false;
    };
  }, [type, payee]);
  const current = payee && loaded.key === `${type}:${payee}` ? loaded : null;
  const tickets = useMemo(() => current?.tickets ?? [], [current]);
  const invoices = current?.invoices ?? [];
  const loadError = current?.error ?? null;

  const chosen = useMemo(
    () =>
      tickets
        .filter((t) => rows[t.workslip_id]?.on)
        .map((t) => ({
          t,
          net: cents(rows[t.workslip_id]!.net),
          tax: cents(rows[t.workslip_id]!.tax || "0"),
        })),
    [tickets, rows],
  );
  const sumNet = chosen.reduce((s, c) => s + (c.net ?? 0), 0);
  const sumTax = chosen.reduce((s, c) => s + (c.tax ?? 0), 0);
  const docNet = cents(net);
  const docTax = cents(tax || "0");
  const docTotal = cents(total);
  const mismatch =
    chosen.length > 0 && docNet !== null && docTax !== null && (sumNet !== docNet || sumTax !== docTax);
  const totalWrong = docNet !== null && docTax !== null && docTotal !== null && docNet + docTax !== docTotal;
  const lines = JSON.stringify(
    chosen.map((c) => ({ workslip_id: c.t.workslip_id, net: input(c.net), tax: input(c.tax ?? 0) })),
  );
  const visible = tickets.filter(
    (t) =>
      !filter ||
      `${t.workslip_number} ${t.ticket_reference} ${t.unit_number}`
        .toLowerCase()
        .includes(filter.toLowerCase()),
  );

  function toggle(t: Ticket, on: boolean) {
    setRows((r) => ({
      ...r,
      [t.workslip_id]: {
        on,
        net: r[t.workslip_id]?.net || input(t.expected_net),
        tax: r[t.workslip_id]?.tax || input(t.expected_tax ?? 0),
      },
    }));
  }

  function useTicketTotals() {
    setNet(input(sumNet));
    setTax(input(sumTax));
    setTotal(input(sumNet + sumTax));
    setFill((f) => f + 1);
  }

  return (
    <ActionForm
      action={recordSupplierDocumentAction}
      className="stack"
      aria-label="Record a supplier document"
    >
      <section className="card stack-form" aria-labelledby="who-h">
        <h2 id="who-h">Who sent it</h2>
        <div className="form-grid">
          <SelectField
            name="payee_type"
            label="From a"
            value={type}
            allowEmpty={false}
            onChange={(v) => {
              setType(v === "broker" ? "broker" : "driver");
              setPayee("");
              setRows({});
            }}
            options={[
              { value: "driver", label: "Driver" },
              { value: "broker", label: "Broker" },
            ]}
          />
          <SelectField
            name="payee_id"
            label={type === "driver" ? "Driver" : "Broker"}
            value={payee}
            onChange={(v) => {
              setPayee(v);
              setRows({});
            }}
            required
            options={payees[type].map((p) => ({ value: p.id, label: p.name }))}
          />
          <SelectField
            name="kind"
            label="Document"
            value={kind}
            allowEmpty={false}
            onChange={(v) =>
              setKind(v === "credit_note" ? "credit_note" : v === "debit_note" ? "debit_note" : "invoice")
            }
            options={[
              { value: "invoice", label: "Invoice" },
              { value: "credit_note", label: "Credit note (reduces an invoice)" },
              { value: "debit_note", label: "Debit note (adds to an invoice)" },
            ]}
          />
          {kind !== "invoice" ? (
            <SelectField
              name="original_id"
              label="Original invoice"
              required
              options={invoices.map((i) => ({
                value: i.id,
                label: `${i.number} · ${formatDate(i.document_date)}`,
              }))}
              hint={invoices.length ? undefined : "No recorded invoices from this supplier yet."}
            />
          ) : null}
        </div>
      </section>

      <section className="card stack-form" aria-labelledby="doc-h">
        <h2 id="doc-h">The document</h2>
        <div className="form-grid form-grid-3">
          <TextField name="number" label="Number on the document" required maxLength={60} />
          <TextField name="document_date" label="Date on the document" type="date" required max={today} />
          <TextField
            name="received_on"
            label="Received on"
            type="date"
            defaultValue={today}
            required
            max={today}
          />
          <TextField
            name="net"
            label="Amount before tax"
            inputMode="decimal"
            required
            defaultValue={net}
            key={`net-${fill}`}
            onChange={setNet}
          />
          <TextField
            name="tax"
            label="GST/HST"
            inputMode="decimal"
            defaultValue={tax}
            key={`tax-${fill}`}
            onChange={setTax}
          />
          <TextField
            name="total"
            label="Total"
            inputMode="decimal"
            required
            defaultValue={total}
            key={`total-${fill}`}
            onChange={setTotal}
          />
        </div>
        {totalWrong ? (
          <p className="warn-text small" role="status">
            The amount before tax plus GST/HST is {formatCents((docNet ?? 0) + (docTax ?? 0))}, not{" "}
            {formatCents(docTotal ?? 0)}.
          </p>
        ) : null}
        <FileField
          name="file"
          label="Scan or PDF of the document"
          hint="Keep the original as tax evidence."
        />
      </section>

      <section className="card flush" aria-labelledby="tickets-h">
        <div className="card-header">
          <h2 id="tickets-h">Tickets it covers</h2>
          {tickets.length > 8 ? (
            <input
              type="search"
              className="input"
              aria-label="Find a ticket"
              placeholder="Find a ticket"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          ) : null}
        </div>
        <input type="hidden" name="lines" value={lines} />
        {loadError ? (
          <div className="card-note">
            <Notice tone="err">{loadError}</Notice>
          </div>
        ) : !payee ? (
          <p className="card-note small">Choose who sent it to see their approved tickets.</p>
        ) : tickets.length === 0 ? (
          <p className="card-note small">No approved tickets for this {type}.</p>
        ) : (
          <div className="table-wrap tall dense-wrap">
            <table className="dense">
              <thead>
                <tr>
                  <th scope="col">On it</th>
                  <th scope="col">Workslip · ticket</th>
                  <th scope="col">Work date</th>
                  <th scope="col">Truck</th>
                  <th scope="col" className="num">
                    Quantity
                  </th>
                  <th scope="col" className="num">
                    Agreed pay
                  </th>
                  <th scope="col" className="num">
                    Amount on the document
                  </th>
                  <th scope="col" className="num">
                    GST/HST on the document
                  </th>
                </tr>
              </thead>
              <tbody>
                {visible.map((t) => {
                  const r = rows[t.workslip_id];
                  const booked = kind === "invoice" && Boolean(t.booked_on);
                  const n = r?.on ? cents(r.net) : null;
                  const x = r?.on ? cents(r.tax || "0") : null;
                  const differs =
                    r?.on &&
                    t.expected_net !== null &&
                    (n !== t.expected_net || (t.expected_tax !== null && x !== t.expected_tax));
                  return (
                    <tr
                      key={t.workslip_id}
                      className={r?.on ? "row-selected" : booked ? "row-muted" : undefined}
                    >
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`${t.workslip_number} is on this document`}
                          checked={Boolean(r?.on)}
                          disabled={booked}
                          onChange={(e) => toggle(t, e.target.checked)}
                        />
                      </td>
                      <td>
                        {t.workslip_number}
                        <div className="meta">
                          {t.ticket_reference}
                          {booked ? ` · already on ${t.booked_on}` : ""}
                        </div>
                      </td>
                      <td className="nowrap">{formatDate(t.service_date)}</td>
                      <td>{t.unit_number}</td>
                      <td className="num nowrap">{formatQuantity(t.quantity, t.unit_code)}</td>
                      <td className="num">
                        {t.expected_net === null ? (
                          <span className="meta">—</span>
                        ) : (
                          <>
                            {formatCents(t.expected_net)}
                            {t.expected_tax ? (
                              <div className="meta">+ {formatCents(t.expected_tax)}</div>
                            ) : null}
                          </>
                        )}
                      </td>
                      <td className="num">
                        <input
                          className="apply-input"
                          inputMode="decimal"
                          aria-label={`Amount for ${t.workslip_number}`}
                          disabled={!r?.on}
                          value={r?.net ?? ""}
                          onChange={(e) =>
                            setRows((s) => ({
                              ...s,
                              [t.workslip_id]: { ...s[t.workslip_id]!, net: e.target.value },
                            }))
                          }
                        />
                      </td>
                      <td className="num">
                        <input
                          className="apply-input"
                          inputMode="decimal"
                          aria-label={`GST/HST for ${t.workslip_number}`}
                          disabled={!r?.on}
                          value={r?.tax ?? ""}
                          onChange={(e) =>
                            setRows((s) => ({
                              ...s,
                              [t.workslip_id]: { ...s[t.workslip_id]!, tax: e.target.value },
                            }))
                          }
                        />
                        {differs ? <div className="meta warn-text">Differs from the agreed pay</div> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={6}>
                    {chosen.length} ticket{chosen.length === 1 ? "" : "s"} chosen{" "}
                    {chosen.length ? (
                      <button type="button" className="link-button" onClick={useTicketTotals}>
                        Use these totals for the document
                      </button>
                    ) : null}
                  </td>
                  <td className="num">{formatCents(sumNet)}</td>
                  <td className="num">{formatCents(sumTax)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        {mismatch ? (
          <p className="card-note warn-text small" role="status">
            The tickets add up to {formatCents(sumNet)} + {formatCents(sumTax)} GST/HST, but the document says{" "}
            {formatCents(docNet ?? 0)} + {formatCents(docTax ?? 0)}. They must match to save.
          </p>
        ) : null}
      </section>

      <section className="card stack-form" aria-labelledby="ev-h">
        <h2 id="ev-h">What the document shows (for the input tax credit)</h2>
        <p className="small">
          Under $100 the supplier&apos;s name, the date and the total are enough. From $100 the GST/HST
          registration number and the tax are also needed; from $500 also your company&apos;s name, a
          description of the service and the payment terms.
        </p>
        <div className="form-grid">
          <TextField name="shown_supplier_name" label="Supplier name as printed" />
          <TextField
            name="shown_registration"
            label="GST/HST number as printed"
            placeholder="123456789RT0001"
          />
        </div>
        <div className="form-grid">
          <CheckboxField name="shows_tax" label="Shows the GST/HST amount (or says tax is included)" />
          <CheckboxField name="shows_buyer" label="Shows your company's name" />
          <CheckboxField name="shows_description" label="Describes the service" />
          <CheckboxField name="shows_terms" label="Shows the payment terms" />
        </div>
        <TextField
          name="business_use_pct"
          label="Business use (%)"
          inputMode="decimal"
          defaultValue="100"
          hint="Haulage work is normally 100%."
        />
        <TextAreaField name="note" label="Note" rows={2} />
      </section>

      <div className="form-actions">
        <SubmitButton disabled={mismatch || totalWrong} pendingLabel="Recording…">
          Record document
        </SubmitButton>
      </div>
    </ActionForm>
  );
}
