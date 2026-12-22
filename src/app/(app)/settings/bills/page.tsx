import { updateBillSettingsAction } from "@/app/actions/bills";
import { getBillSettings } from "@/domain/payables";
import { PAY_PERIOD_LABEL, payPeriodFor, type PayPeriodKind } from "@/lib/payPeriods";
import { formatDate, todayIn } from "@/lib/dates";
import { ActionForm, CheckboxField, SelectField, SubmitButton, TextField } from "@/components/forms";
import { Forbidden, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Bill settings" };

const WHO = [
  { value: "finance", label: "Administrators and Finance" },
  { value: "administrator", label: "Administrators only" },
];

/** v0.4 settings: pay periods, payee terms, bill numbers, approval and payment rights. */
export default async function BillSettingsPage() {
  const ctx = await requireCtx();
  if (!can(ctx, "bill.manage")) return <Forbidden what="bill settings" />;
  const s = await getBillSettings(ctx);
  const editable = can(ctx, "company.configure");
  const now = payPeriodFor(todayIn(ctx.timezone), s.pay_period, s.pay_period_anchor);
  const pad = (n: number) => String(n).padStart(4, "0");

  return (
    <>
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="Driver and broker bills"
        subtitle="How fully paid tickets are grouped into bills, when payees are due to be paid, and who may approve bills or record that they were paid."
      />
      <section className="card" aria-labelledby="bills-h" style={{ maxWidth: 860 }}>
        <h2 id="bills-h">Bill settings</h2>
        <p className="small">
          The current pay period is {formatDate(now.start)} to {formatDate(now.end)}. A ticket joins the open
          draft of the pay period in which it became fully paid.
        </p>
        {editable ? (
          <ActionForm action={updateBillSettingsAction} className="stack-form" aria-label="Bill settings">
            <input type="hidden" name="revision" value={s.revision} />
            <div className="form-grid">
              <SelectField
                name="pay_period"
                label="Pay period"
                allowEmpty={false}
                defaultValue={s.pay_period}
                options={(Object.keys(PAY_PERIOD_LABEL) as PayPeriodKind[]).map((k) => ({
                  value: k,
                  label: PAY_PERIOD_LABEL[k],
                }))}
              />
              <TextField
                name="pay_period_anchor"
                label="First day of any pay period"
                type="date"
                defaultValue={s.pay_period_anchor}
                hint="Weekly and two-week periods repeat from this day (for example a Monday)."
                required
              />
              <TextField
                name="payee_terms_days"
                label="Days to pay a payee"
                inputMode="numeric"
                defaultValue={s.payee_terms_days}
                hint={'Used when a driver or broker has no "Net N" in their payment terms.'}
                required
              />
            </div>
            <div className="form-grid form-grid-4">
              <TextField
                name="driver_prefix"
                label="Driver bill prefix"
                defaultValue={s.driver_prefix}
                required
                maxLength={12}
              />
              <TextField
                name="driver_next"
                label="Next driver bill number"
                inputMode="numeric"
                defaultValue={s.driver_next}
                hint={`Next: ${s.driver_prefix}${pad(s.driver_next)}`}
                required
              />
              <TextField
                name="broker_prefix"
                label="Broker bill prefix"
                defaultValue={s.broker_prefix}
                required
                maxLength={12}
              />
              <TextField
                name="broker_next"
                label="Next broker bill number"
                inputMode="numeric"
                defaultValue={s.broker_next}
                hint={`Next: ${s.broker_prefix}${pad(s.broker_next)}`}
                required
              />
            </div>
            <div className="form-grid">
              <SelectField
                name="bill_approval_policy"
                label="Who may approve bills"
                allowEmpty={false}
                defaultValue={s.bill_approval_policy}
                options={WHO}
              />
              <SelectField
                name="settlement_policy"
                label="Who may record that a bill was paid"
                allowEmpty={false}
                defaultValue={s.settlement_policy}
                options={WHO}
              />
            </div>
            <CheckboxField
              name="settlement_second_person"
              label="The person who approved a bill cannot also record its payment"
              hint="A second pair of eyes on every payment."
              defaultChecked={s.settlement_second_person}
            />
            <div>
              <SubmitButton>Save bill settings</SubmitButton>
            </div>
          </ActionForm>
        ) : (
          <dl className="kv">
            <div>
              <dt>Pay period</dt>
              <dd>{PAY_PERIOD_LABEL[s.pay_period]}</dd>
            </div>
            <div>
              <dt>Days to pay a payee</dt>
              <dd>{s.payee_terms_days}</dd>
            </div>
            <div>
              <dt>Next bills</dt>
              <dd>
                {s.driver_prefix}
                {pad(s.driver_next)} · {s.broker_prefix}
                {pad(s.broker_next)}
              </dd>
            </div>
            <div>
              <dt>Approve bills</dt>
              <dd>{WHO.find((w) => w.value === s.bill_approval_policy)!.label}</dd>
            </div>
            <div>
              <dt>Record payments</dt>
              <dd>
                {WHO.find((w) => w.value === s.settlement_policy)!.label}
                {s.settlement_second_person ? " · not the approver" : ""}
              </dd>
            </div>
          </dl>
        )}
      </section>
    </>
  );
}
