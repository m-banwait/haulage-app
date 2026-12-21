import { createUnitAction, listItemStatusAction } from "@/app/actions/settings";
import { ActionButton, ActionForm, SelectField, SubmitButton, TextField } from "@/components/forms";
import { Badge, PageHeader } from "@/components/ui";
import { listUnits } from "@/domain/operations";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Units" };

const KIND_LABEL = { time: "Time", weight: "Weight", count: "Count" } as const;
const BASE_LABEL = { time: "hours", weight: "metric tonnes", count: "loads" } as const;

function trimFactor(v: string) {
  return v.includes(".") ? v.replace(/0+$/, "").replace(/\.$/, "") : v;
}

export default async function UnitsPage() {
  const ctx = await requireCtx();
  const manage = can(ctx, "directory.manage");
  const units = await listUnits(ctx, true);
  return (
    <>
      <PageHeader
        title="Units"
        crumbs={[{ href: "/settings", label: "Settings" }]}
        subtitle="Every quantity keeps the value written on the ticket and a converted value. Hours, tonnes and loads are never added together."
      />
      <section className="card flush" aria-label="Units of measure">
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Code</th>
                <th scope="col">Name</th>
                <th scope="col">Measures</th>
                <th scope="col" className="num">
                  1 unit equals
                </th>
                <th scope="col">Status</th>
                {manage ? <th scope="col">Change</th> : null}
              </tr>
            </thead>
            <tbody>
              {units.map((u) => (
                <tr key={u.id}>
                  <td>
                    <strong>{u.code}</strong>
                  </td>
                  <td>{u.label}</td>
                  <td>{KIND_LABEL[u.kind]}</td>
                  <td className="num">
                    {trimFactor(u.to_base)} {BASE_LABEL[u.kind]}
                  </td>
                  <td>
                    {u.status === "active" ? <Badge tone="ok">✓ Active</Badge> : <Badge>Archived</Badge>}
                  </td>
                  {manage ? (
                    <td>
                      <ActionButton
                        action={listItemStatusAction}
                        hidden={{
                          id: u.id,
                          table: "unit_of_measure",
                          status: u.status === "active" ? "archived" : "active",
                        }}
                        small
                      >
                        {u.status === "active" ? "Archive" : "Reactivate"}
                      </ActionButton>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <p className="meta">
        Weight is never guessed: a ticket in short tons (2,000 lb) must use “ton”, a ticket in metric tonnes
        must use “t”.
      </p>
      {manage ? (
        <section className="card" aria-labelledby="add-unit" style={{ maxWidth: 900 }}>
          <h2 id="add-unit">Add a unit</h2>
          <ActionForm action={createUnitAction} className="stack-form" resetOnSuccess aria-label="Add a unit">
            <div className="form-grid form-grid-4">
              <TextField name="code" label="Code" required hint="Short, e.g. min" />
              <TextField name="label" label="Name" required hint="e.g. Minutes" />
              <SelectField
                name="kind"
                label="Measures"
                required
                options={[
                  { value: "time", label: "Time (converts to hours)" },
                  { value: "weight", label: "Weight (converts to metric tonnes)" },
                  { value: "count", label: "Count (converts to loads)" },
                ]}
              />
              <TextField
                name="to_base"
                label="1 unit equals"
                required
                inputMode="decimal"
                hint="e.g. 0.0166666667 hours per minute"
              />
            </div>
            <div className="form-actions">
              <SubmitButton>Add unit</SubmitButton>
            </div>
          </ActionForm>
        </section>
      ) : null}
    </>
  );
}
