import { createMaterialAction, listItemStatusAction } from "@/app/actions/settings";
import { ActionButton, ActionForm, SubmitButton, TextField } from "@/components/forms";
import { Badge, EmptyState, PageHeader } from "@/components/ui";
import { listMaterials } from "@/domain/operations";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Materials" };

export default async function MaterialsPage() {
  const ctx = await requireCtx();
  const manage = can(ctx, "directory.manage");
  const materials = await listMaterials(ctx, true);
  return (
    <>
      <PageHeader
        title="Materials"
        crumbs={[{ href: "/settings", label: "Settings" }]}
        subtitle="Materials hauled. Archiving hides a material from new workslips; past work keeps it."
      />
      <section className="card flush" aria-label="Materials">
        {materials.length === 0 ? (
          <EmptyState title="No materials yet" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Material</th>
                  <th scope="col">Code</th>
                  <th scope="col">Status</th>
                  {manage ? <th scope="col">Change</th> : null}
                </tr>
              </thead>
              <tbody>
                {materials.map((m) => (
                  <tr key={m.id}>
                    <td>{m.name}</td>
                    <td>{m.code ?? <span className="muted">—</span>}</td>
                    <td>
                      {m.status === "active" ? <Badge tone="ok">✓ Active</Badge> : <Badge>Archived</Badge>}
                    </td>
                    {manage ? (
                      <td>
                        <ActionButton
                          action={listItemStatusAction}
                          hidden={{
                            id: m.id,
                            table: "material",
                            status: m.status === "active" ? "archived" : "active",
                          }}
                          small
                        >
                          {m.status === "active" ? "Archive" : "Reactivate"}
                        </ActionButton>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {manage ? (
        <section className="card" aria-labelledby="add-material" style={{ maxWidth: 720 }}>
          <h2 id="add-material">Add a material</h2>
          <ActionForm
            action={createMaterialAction}
            className="stack-form"
            resetOnSuccess
            aria-label="Add a material"
          >
            <div className="form-grid">
              <TextField name="name" label="Name" required />
              <TextField name="code" label="Code" hint="Optional short code." />
            </div>
            <div className="form-actions">
              <SubmitButton>Add material</SubmitButton>
            </div>
          </ActionForm>
        </section>
      ) : null}
    </>
  );
}
