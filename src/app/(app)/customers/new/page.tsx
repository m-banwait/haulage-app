import { createCustomerAction } from "@/app/actions/directory";
import { CustomerFields } from "@/components/directory-fields";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Forbidden, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Add customer" };

export default async function NewCustomerPage() {
  const ctx = await requireCtx();
  if (!can(ctx, "directory.manage")) return <Forbidden what="adding customers" />;
  return (
    <>
      <PageHeader title="Add customer" crumbs={[{ href: "/customers", label: "Customers" }]} />
      <div className="card" style={{ maxWidth: 960 }}>
        <ActionForm action={createCustomerAction} className="stack-form" aria-label="Add customer">
          <CustomerFields />
          <div className="form-actions">
            <SubmitButton>Add customer</SubmitButton>
          </div>
        </ActionForm>
      </div>
    </>
  );
}
