import { changePasswordAction } from "@/app/actions/session";
import { ActionForm, SubmitButton, TextField } from "@/components/forms";
import { PageHeader } from "@/components/ui";
import { requireViewer } from "@/server/session";

export const metadata = { title: "Change password" };

export default async function ChangePasswordPage() {
  const viewer = await requireViewer();
  return (
    <>
      <PageHeader
        title="Change password"
        subtitle={`For ${viewer.email}.`}
        crumbs={[{ href: "/settings", label: "Settings" }]}
      />
      <div className="card" style={{ maxWidth: 520 }}>
        <ActionForm
          action={changePasswordAction}
          className="stack-form"
          resetOnSuccess
          aria-label="Change password"
        >
          <TextField
            name="current_password"
            label="Current password"
            type="password"
            autoComplete="current-password"
            required
          />
          <TextField
            name="new_password"
            label="New password"
            type="password"
            autoComplete="new-password"
            required
            hint="At least 8 characters."
          />
          <TextField
            name="confirm_password"
            label="New password again"
            type="password"
            autoComplete="new-password"
            required
          />
          <div className="form-actions">
            <SubmitButton pendingLabel="Changing…">Change password</SubmitButton>
          </div>
          <p className="meta">Changing your password signs you out on your other devices.</p>
        </ActionForm>
      </div>
    </>
  );
}
