import Link from "next/link";
import { billingSettingsAction } from "@/app/actions/invoices";
import { getBillingSettings } from "@/domain/billingSettings";
import { ActionForm, SubmitButton, TextAreaField, TextField } from "@/components/forms";
import { TERMS_HINT } from "@/components/invoice-parts";
import { Forbidden, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Invoicing settings" };

export default async function InvoicingSettingsPage() {
  const ctx = await requireCtx();
  if (!can(ctx, "invoice.manage")) return <Forbidden what="invoicing settings" />;
  const s = await getBillingSettings(ctx);
  const sample = (prefix: string, n: number) => `${prefix}${String(n).padStart(4, "0")}`;

  return (
    <>
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="Invoicing"
        subtitle="How invoices and credit notes are numbered, and the terms used when a customer has none of its own."
      />
      <div className="grid grid-main-side">
        <section className="card" aria-labelledby="inv-h">
          <h2 id="inv-h">Numbering and terms</h2>
          <ActionForm action={billingSettingsAction} className="stack-form" aria-label="Invoicing settings">
            <input type="hidden" name="revision" value={s.revision} />
            <div className="form-grid">
              <TextField
                name="invoice_prefix"
                label="Invoice prefix"
                defaultValue={s.invoice_prefix}
                required
                maxLength={12}
              />
              <TextField
                name="invoice_next"
                label="Next invoice number"
                defaultValue={s.invoice_next}
                inputMode="numeric"
                required
                hint={`The next invoice will be ${sample(s.invoice_prefix, s.invoice_next)}.`}
              />
              <TextField
                name="credit_prefix"
                label="Credit note prefix"
                defaultValue={s.credit_prefix}
                required
                maxLength={12}
              />
              <TextField
                name="credit_next"
                label="Next credit note number"
                defaultValue={s.credit_next}
                inputMode="numeric"
                required
                hint={`The next credit note will be ${sample(s.credit_prefix, s.credit_next)}.`}
              />
              <TextField
                name="default_terms_days"
                label="Default payment terms (days)"
                defaultValue={s.default_terms_days}
                inputMode="numeric"
                required
                hint={`${TERMS_HINT} Each customer can have its own terms.`}
              />
            </div>
            <TextAreaField
              name="invoice_note"
              label="Note printed on every invoice"
              defaultValue={s.invoice_note}
              rows={3}
              hint="For example how to pay: “Pay by EFT to … or cheque payable to …”. Up to 500 characters."
            />
            <div>
              <SubmitButton>Save invoicing settings</SubmitButton>
            </div>
          </ActionForm>
        </section>
        <aside className="card" aria-labelledby="about-h">
          <h2 id="about-h">Good to know</h2>
          <ul className="small">
            <li>Numbers are given out only when an invoice is issued, in order, never reused.</li>
            <li>
              To continue from your previous system, set the next number above the last one you used there. A
              number already used here cannot be chosen again.
            </li>
            <li>
              Customer terms and sales tax rules are on each{" "}
              <Link href="/customers">customer&apos;s page</Link>.
            </li>
            <li>
              Your GST/HST number on invoices comes from{" "}
              <Link href="/settings/gst-hst">GST/HST settings</Link>; the logo from{" "}
              <Link href="/settings/company">Company details</Link>.
            </li>
          </ul>
        </aside>
      </div>
    </>
  );
}
