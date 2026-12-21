import { updateCompanyAction } from "@/app/actions/settings";
import { CompanyFields } from "@/components/company-fields";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge, Forbidden, Notice, PageHeader } from "@/components/ui";
import { getCompany } from "@/domain/companies";
import { db } from "@/lib/db";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Company details" };

export default async function CompanySettingsPage() {
  const ctx = await requireCtx();
  if (!can(ctx, "company.configure")) return <Forbidden what="company settings" />;
  const company = await getCompany(db(), ctx);
  return (
    <>
      <PageHeader
        title="Company details"
        crumbs={[{ href: "/settings", label: "Settings" }]}
        subtitle="These details identify the company on invoices and in the GST/HST settings."
        actions={company.is_demo ? <Badge tone="warn">Demo company</Badge> : null}
      />
      {company.is_demo ? (
        <Notice tone="warn">
          This is the demo company. Resetting the demo data restores these details; your own company is never
          touched by a demo reset.
        </Notice>
      ) : null}
      <div className="card" style={{ maxWidth: 960 }}>
        <ActionForm action={updateCompanyAction} className="stack-form" aria-label="Company details">
          <input type="hidden" name="revision" value={company.revision} />
          <CompanyFields values={company} />
          <dl className="kv">
            <dt>Province</dt>
            <dd>{company.province === "ON" ? "Ontario" : company.province} (fixed for the first release)</dd>
            <dt>Currency</dt>
            <dd>{company.currency} — Canadian dollars (fixed)</dd>
          </dl>
          <div className="form-actions">
            <SubmitButton>Save company details</SubmitButton>
          </div>
        </ActionForm>
      </div>
    </>
  );
}
