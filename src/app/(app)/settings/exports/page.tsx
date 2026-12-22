import { exportPolicyAction } from "@/app/actions/launch";
import { ActionForm, SelectField, SubmitButton } from "@/components/forms";
import { Forbidden, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { EXPORT_POLICY_LABEL, exportPolicy } from "@/server/exports";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Exports" };

export default async function ExportsPage() {
  const ctx = await requireCtx();
  if (!can(ctx, "company.configure")) return <Forbidden what="export settings" />;
  const policy = await exportPolicy(ctx.companyId);

  return (
    <>
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="Exports"
        subtitle="Who may download financial files, and a dated copy of every record of this company."
      />
      <div className="grid grid-main-side">
        <div className="stack">
          <section className="card stack" aria-labelledby="rights-h">
            <h2 id="rights-h">Download rights</h2>
            <p className="small muted">
              Financial downloads are the CSV files on reports, the GST/HST worksheet and accountant package,
              the fleet comparison and the change history. Everyone still needs the right to see the screen
              the file comes from.
            </p>
            <ActionForm action={exportPolicyAction} className="stack-form" aria-label="Download rights">
              <SelectField
                name="export_policy"
                label="Who may download financial files"
                allowEmpty={false}
                defaultValue={policy}
                options={[
                  { value: "viewers", label: EXPORT_POLICY_LABEL.viewers },
                  { value: "administrators", label: EXPORT_POLICY_LABEL.administrators },
                ]}
              />
              <div>
                <SubmitButton>Save</SubmitButton>
              </div>
            </ActionForm>
          </section>

          <section className="card stack" aria-labelledby="data-h">
            <h2 id="data-h">Company data export</h2>
            <p className="small">
              A ZIP with one CSV file per kind of record (customers, tickets, invoices, receipts, bills,
              GST/HST registers, the change history and more), read at one moment so the files agree with each
              other, and a manifest with each file&apos;s row count and fingerprint. It is named with
              today&apos;s date.
            </p>
            <p className="small muted">
              PDFs and attachments are not inside; they are in the backups. Sign-in passwords are never
              exported. Each download is recorded in the change history.
            </p>
            <div>
              <a className="btn" href="/api/export/company-data" download>
                Download company data (ZIP)
              </a>
            </div>
          </section>
        </div>
        <aside className="stack">
          <section className="card stack" aria-labelledby="hist-h">
            <h2 id="hist-h">Configuration history</h2>
            <p className="small">
              Every change to company settings, rates, tax settings and launch sign-offs.
            </p>
            <div>
              <a className="btn" href="/settings/history?config=1">
                Open configuration history
              </a>
            </div>
          </section>
        </aside>
      </div>
    </>
  );
}
