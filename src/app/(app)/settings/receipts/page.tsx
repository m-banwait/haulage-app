import { savePaymentMethodAction, updateReceiptSettingsAction } from "@/app/actions/receipts";
import { getReceiptSettings, listPaymentMethods, receiptPeople } from "@/domain/receipts";
import { ActionForm, SelectField, SubmitButton, TextField } from "@/components/forms";
import { Badge, Forbidden, PageHeader } from "@/components/ui";
import { ROLES, type RoleKey } from "@/server/permissions";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Receipt settings" };

/** v0.3 settings: payment methods, receipt numbering, posting rights and reversal permissions. */
export default async function ReceiptSettingsPage() {
  const ctx = await requireCtx();
  if (!can(ctx, "receipt.post") && !can(ctx, "receipt.reverse")) return <Forbidden what="receipt settings" />;
  const [s, methods, people] = await Promise.all([
    getReceiptSettings(ctx),
    listPaymentMethods(ctx),
    receiptPeople(ctx),
  ]);
  const editable = can(ctx, "company.configure");
  const sample = `${s.prefix}${String(s.next).padStart(4, "0")}`;

  return (
    <>
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="Receipts"
        subtitle="How customer receipts are numbered, the ways customers pay, and who may correct posted money."
      />
      <div className="grid grid-main-side">
        <div className="stack">
          <section className="card" aria-labelledby="numbering-h">
            <h2 id="numbering-h">Numbering and corrections</h2>
            {editable ? (
              <ActionForm
                action={updateReceiptSettingsAction}
                className="stack-form"
                aria-label="Receipt settings"
              >
                <input type="hidden" name="revision" value={s.revision} />
                <div className="form-grid">
                  <TextField
                    name="prefix"
                    label="Receipt prefix"
                    defaultValue={s.prefix}
                    required
                    maxLength={12}
                  />
                  <TextField
                    name="next"
                    label="Next receipt number"
                    defaultValue={s.next}
                    inputMode="numeric"
                    required
                    hint={`The next receipt will be ${sample}.`}
                  />
                </div>
                <SelectField
                  name="reversal_policy"
                  label="Who may reverse or move posted money"
                  required
                  allowEmpty={false}
                  defaultValue={s.reversal_policy}
                  options={[
                    { value: "finance", label: "Administrators and Finance" },
                    { value: "administrator", label: "Administrators only" },
                  ]}
                  hint="Recording receipts and applying unapplied money stays with Administrators and Finance."
                />
                <div>
                  <SubmitButton>Save receipt settings</SubmitButton>
                </div>
              </ActionForm>
            ) : (
              <dl className="kv">
                <div>
                  <dt>Next receipt</dt>
                  <dd>{sample}</dd>
                </div>
                <div>
                  <dt>Reversing and moving money</dt>
                  <dd>
                    {s.reversal_policy === "finance" ? "Administrators and Finance" : "Administrators only"}
                  </dd>
                </div>
              </dl>
            )}
          </section>

          <section className="card" aria-labelledby="methods-h">
            <h2 id="methods-h">Payment methods</h2>
            <p className="small">
              Shown when recording a receipt. A method already used stays on its receipts; switch it off to
              hide it.
            </p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Method</th>
                    <th scope="col" className="num">
                      Receipts
                    </th>
                    <th scope="col">Status</th>
                    {editable ? (
                      <th scope="col">
                        <span className="sr-only">Actions</span>
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {methods.map((m) => (
                    <tr key={m.id}>
                      <td>
                        {editable ? (
                          <ActionForm
                            action={savePaymentMethodAction}
                            className="inline-row"
                            showSuccess={false}
                          >
                            <input type="hidden" name="id" value={m.id} />
                            <input type="hidden" name="intent" value="save" />
                            <TextField
                              name="name"
                              label={<span className="sr-only">Name of {m.name}</span>}
                              defaultValue={m.name}
                              required
                            />
                            <SubmitButton variant="secondary">Rename</SubmitButton>
                          </ActionForm>
                        ) : (
                          m.name
                        )}
                      </td>
                      <td className="num">{m.used}</td>
                      <td>{m.active ? <Badge tone="ok">✓ In use</Badge> : <Badge>Off</Badge>}</td>
                      {editable ? (
                        <td>
                          <ActionForm action={savePaymentMethodAction} showSuccess={false}>
                            <input type="hidden" name="id" value={m.id} />
                            <input type="hidden" name="name" value={m.name} />
                            <input type="hidden" name="intent" value="toggle" />
                            <SubmitButton variant="secondary">
                              {m.active ? "Switch off" : "Switch on"}
                            </SubmitButton>
                          </ActionForm>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {editable ? (
              <ActionForm
                action={savePaymentMethodAction}
                className="inline-row"
                resetOnSuccess
                aria-label="Add a payment method"
              >
                <TextField name="name" label="Add a method" required />
                <SubmitButton>Add</SubmitButton>
              </ActionForm>
            ) : null}
          </section>
        </div>

        <aside className="card" aria-labelledby="who-h">
          <h2 id="who-h">Who can record and correct money</h2>
          <ul className="plain-list">
            {people.map((p) => (
              <li key={p.email}>
                <strong>{p.name}</strong>
                <div className="meta">
                  {p.roles
                    .filter((r): r is RoleKey => r in ROLES)
                    .map((r) => ROLES[r].label)
                    .join(", ")}
                  {" · "}
                  {p.roles.includes("administrator") || s.reversal_policy === "finance"
                    ? "records, applies, reverses and moves"
                    : "records and applies"}
                </div>
              </li>
            ))}
          </ul>
          <p className="small">
            Change roles in Settings → Users. Office clerks and reviewers do not see receipts.
          </p>
        </aside>
      </div>
    </>
  );
}
