import { createCompanyAction } from "@/app/actions/session";
import { CompanyFields } from "@/components/company-fields";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Forbidden, Notice, PageHeader } from "@/components/ui";
import { requireViewer } from "@/server/session";

export const metadata = { title: "New company" };

export default async function NewCompanyPage() {
  const viewer = await requireViewer();
  if (!viewer.canCreateCompanies) return <Forbidden what="company creation" />;
  return (
    <>
      <PageHeader
        title="New company"
        subtitle="Your real company's records are kept separate from the demo company and are never touched by a demo reset."
      />
      <div className="card" style={{ maxWidth: 900 }}>
        <ActionForm action={createCompanyAction} className="stack-form" aria-label="New company">
          <CompanyFields />
          <Notice tone="info">
            After saving you become this company&apos;s Administrator. The Overview shows a setup checklist:
            GST/HST account and filing method, people, customers, drivers and brokers, trucks and rates.
          </Notice>
          <div className="form-actions">
            <SubmitButton pendingLabel="Creating…">Create company</SubmitButton>
          </div>
        </ActionForm>
      </div>
    </>
  );
}
