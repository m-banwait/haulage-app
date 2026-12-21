import {
  addMemberAction,
  memberStatusAction,
  resetPasswordAction,
  updateRolesAction,
} from "@/app/actions/settings";
import { ActionButton, ActionForm, SubmitButton, TextField } from "@/components/forms";
import { RoleCheckboxes } from "@/components/role-checkboxes";
import { Badge, Forbidden, PageHeader } from "@/components/ui";
import { listMembers } from "@/domain/users";
import { formatDateTime } from "@/lib/dates";
import { can } from "@/server/context";
import { ROLE_KEYS, ROLES } from "@/server/permissions";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Users and roles" };

export default async function UsersPage() {
  const ctx = await requireCtx();
  if (!can(ctx, "company.configure")) return <Forbidden what="users and roles" />;
  const members = await listMembers(ctx);
  const roleList = ROLE_KEYS.map((key) => ({
    key,
    label: ROLES[key].label,
    description: ROLES[key].description,
  }));
  return (
    <>
      <PageHeader
        title="Users and roles"
        crumbs={[{ href: "/settings", label: "Settings" }]}
        subtitle="Office users of this company. Drivers and brokers do not get sign-ins in this release."
      />

      <section className="card flush" aria-labelledby="people-h">
        <div className="card-header">
          <h2 id="people-h">People</h2>
          <span className="meta">{members.filter((m) => m.status === "active").length} active</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Email</th>
                <th scope="col">Roles</th>
                <th scope="col">Status</th>
                <th scope="col">Added</th>
              </tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.membership_id}>
                  <td>
                    {m.name}
                    {m.user_id === ctx.userId ? <span className="meta"> (you)</span> : null}
                  </td>
                  <td>{m.email}</td>
                  <td>
                    <div className="row" style={{ gap: 6 }}>
                      {m.roles.map((r) => (
                        <Badge key={r} tone={r === "administrator" ? "info" : undefined}>
                          {ROLES[r]?.label ?? r}
                        </Badge>
                      ))}
                    </div>
                  </td>
                  <td>
                    {m.status === "active" ? <Badge tone="ok">✓ Active</Badge> : <Badge>○ No access</Badge>}
                  </td>
                  <td className="meta">{formatDateTime(m.created_at, ctx.timezone)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="stack" aria-labelledby="manage-h">
        <h2 id="manage-h">Change access</h2>
        {members.map((m) => (
          <details key={m.membership_id} className="panel">
            <summary>
              {m.name} <span className="meta">· {m.roles.map((r) => ROLES[r]?.label ?? r).join(", ")}</span>
              {m.status !== "active" ? <Badge>No access</Badge> : null}
            </summary>
            <div className="panel-body">
              <div className="grid grid-2">
                <ActionForm
                  action={updateRolesAction}
                  className="stack-form"
                  aria-label={`Roles for ${m.name}`}
                >
                  <input type="hidden" name="membership_id" value={m.membership_id} />
                  <input type="hidden" name="revision" value={m.revision} />
                  <RoleCheckboxes roles={roleList} checked={m.roles} />
                  <div>
                    <SubmitButton variant="secondary">Save roles</SubmitButton>
                  </div>
                </ActionForm>
                <div className="stack">
                  {m.user_id !== ctx.userId ? (
                    <>
                      <ActionForm
                        action={resetPasswordAction}
                        className="stack-form"
                        resetOnSuccess
                        aria-label={`New starting password for ${m.name}`}
                      >
                        <input type="hidden" name="membership_id" value={m.membership_id} />
                        <h3>New starting password</h3>
                        <TextField
                          name="password"
                          label="Starting password"
                          type="password"
                          autoComplete="new-password"
                          hint="At least 8 characters. They are signed out everywhere and can change it from the user menu."
                        />
                        <div>
                          <SubmitButton variant="secondary">Set password</SubmitButton>
                        </div>
                      </ActionForm>
                      <div className="stack" style={{ gap: 6 }}>
                        <h3>Access</h3>
                        {m.status === "active" ? (
                          <ActionButton
                            action={memberStatusAction}
                            hidden={{
                              membership_id: m.membership_id,
                              status: "inactive",
                              revision: m.revision,
                            }}
                            variant="danger"
                            confirm={`Remove ${m.name}'s access to ${ctx.companyName}? Their history is kept.`}
                          >
                            Remove access
                          </ActionButton>
                        ) : (
                          <ActionButton
                            action={memberStatusAction}
                            hidden={{
                              membership_id: m.membership_id,
                              status: "active",
                              revision: m.revision,
                            }}
                          >
                            Restore access
                          </ActionButton>
                        )}
                      </div>
                    </>
                  ) : (
                    <p className="small muted">
                      This is you. Change your own password from the user menu. Another administrator must
                      change your access.
                    </p>
                  )}
                </div>
              </div>
            </div>
          </details>
        ))}
      </section>

      <section className="card" aria-labelledby="add-h" style={{ maxWidth: 960 }}>
        <h2 id="add-h">Add a person</h2>
        <ActionForm action={addMemberAction} className="stack-form" resetOnSuccess aria-label="Add a person">
          <div className="form-grid form-grid-3">
            <TextField name="name" label="Name" required autoComplete="off" />
            <TextField name="email" label="Email" type="email" required autoComplete="off" />
            <TextField
              name="password"
              label="Starting password"
              type="password"
              autoComplete="new-password"
              hint="At least 8 characters. Not needed if the email already signs in to another company."
            />
          </div>
          <RoleCheckboxes roles={roleList} checked={["office_clerk"]} />
          <p className="meta">Only Administrator and Finance can see customer prices and pay rates.</p>
          <div className="form-actions">
            <SubmitButton>Add person</SubmitButton>
          </div>
        </ActionForm>
      </section>
    </>
  );
}
