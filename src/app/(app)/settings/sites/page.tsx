import { createSiteAction, updateSiteAction } from "@/app/actions/settings";
import {
  ActionButton,
  ActionForm,
  SelectField,
  SubmitButton,
  TextAreaField,
  TextField,
} from "@/components/forms";
import { Badge, EmptyState, PageHeader } from "@/components/ui";
import { listSites, SITE_PROVINCES } from "@/domain/operations";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Sites" };

const PROVINCE_OPTIONS = SITE_PROVINCES.map((p) => ({ value: p.value, label: p.label }));
const PROVINCE_HINT =
  "Decides where the work is supplied for GST/HST. Sites outside Ontario need tax review before invoicing.";

function provinceLabel(code: string) {
  return SITE_PROVINCES.find((p) => p.value === code)?.label ?? code;
}

export default async function SitesPage() {
  const ctx = await requireCtx();
  const manage = can(ctx, "directory.manage");
  const sites = await listSites(ctx, true);
  return (
    <>
      <PageHeader
        title="Sites"
        crumbs={[{ href: "/settings", label: "Settings" }]}
        subtitle="Pits, plants, yards and job sites used as pickup and drop-off on workslips. Archived sites stay on past work."
      />
      <section className="stack" aria-label="Sites">
        {sites.length === 0 ? (
          <div className="card">
            <EmptyState title="No sites yet">Add the places your trucks load and unload.</EmptyState>
          </div>
        ) : (
          sites.map((s) => (
            <details key={s.id} className="panel">
              <summary>
                {s.name}
                {s.address ? <span className="meta">· {s.address}</span> : null}
                {s.province !== "ON" ? <Badge tone="warn">{provinceLabel(s.province)}</Badge> : null}
                {s.status === "archived" ? <Badge>Archived</Badge> : null}
              </summary>
              <div className="panel-body">
                {s.notes ? <p className="small">{s.notes}</p> : null}
                {manage ? (
                  <>
                    <ActionForm
                      action={updateSiteAction}
                      className="stack-form"
                      aria-label={`Edit ${s.name}`}
                    >
                      <input type="hidden" name="id" value={s.id} />
                      <input type="hidden" name="revision" value={s.revision} />
                      <input type="hidden" name="status" value={s.status} />
                      <div className="form-grid">
                        <TextField name="name" label="Name" required defaultValue={s.name} />
                        <TextField name="address" label="Address or directions" defaultValue={s.address} />
                        <SelectField
                          name="province"
                          label="Province"
                          options={PROVINCE_OPTIONS}
                          defaultValue={s.province}
                          allowEmpty={false}
                          hint={PROVINCE_HINT}
                        />
                        <TextAreaField
                          name="notes"
                          label="Notes"
                          defaultValue={s.notes}
                          className="span-all"
                          rows={2}
                        />
                      </div>
                      <div>
                        <SubmitButton variant="secondary">Save site</SubmitButton>
                      </div>
                    </ActionForm>
                    <ActionButton
                      action={updateSiteAction}
                      hidden={{
                        id: s.id,
                        revision: s.revision,
                        name: s.name,
                        address: s.address,
                        province: s.province,
                        notes: s.notes,
                        status: s.status === "active" ? "archived" : "active",
                        _archive: "1",
                      }}
                      variant={s.status === "active" ? "danger" : "secondary"}
                      small
                    >
                      {s.status === "active" ? "Archive site" : "Reactivate site"}
                    </ActionButton>
                  </>
                ) : (
                  <p className="meta">Ask an administrator to change sites.</p>
                )}
              </div>
            </details>
          ))
        )}
      </section>
      {manage ? (
        <section className="card" aria-labelledby="add-site" style={{ maxWidth: 900 }}>
          <h2 id="add-site">Add a site</h2>
          <ActionForm action={createSiteAction} className="stack-form" resetOnSuccess aria-label="Add a site">
            <div className="form-grid">
              <TextField name="name" label="Name" required />
              <TextField name="address" label="Address or directions" />
              <SelectField
                name="province"
                label="Province"
                options={PROVINCE_OPTIONS}
                defaultValue="ON"
                allowEmpty={false}
                hint={PROVINCE_HINT}
              />
              <TextAreaField name="notes" label="Notes" className="span-all" rows={2} />
            </div>
            <div className="form-actions">
              <SubmitButton>Add site</SubmitButton>
            </div>
          </ActionForm>
        </section>
      ) : null}
    </>
  );
}
