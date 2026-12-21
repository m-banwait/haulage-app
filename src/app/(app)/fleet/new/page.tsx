import Link from "next/link";
import { createTruckAction } from "@/app/actions/fleet";
import { listPayees } from "@/domain/directory";
import { todayIn } from "@/lib/dates";
import { ActionForm, SelectField, SubmitButton, TextAreaField, TextField } from "@/components/forms";
import { Forbidden, Notice, PageHeader, Tabs } from "@/components/ui";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Add truck" };

export default async function NewTruckPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!can(ctx, "fleet.manage")) return <Forbidden what="adding trucks" />;
  const params = await readParams(searchParams);
  const ownership = params.ownership === "brokered" ? "brokered" : "own";
  const [drivers, brokers] = await Promise.all([listPayees(ctx, "driver"), listPayees(ctx, "broker")]);
  const today = todayIn(ctx.timezone);

  return (
    <>
      <PageHeader
        title="Add truck"
        subtitle="The truck gets a permanent internal ID. Its unit number and driver or broker are dated from the in-service date."
        crumbs={[{ href: `/fleet?view=${ownership}`, label: "Fleet" }]}
      />
      <Tabs
        current={ownership}
        tabs={[
          { key: "own", label: "One of my trucks", href: "/fleet/new" },
          { key: "brokered", label: "A broker's truck", href: "/fleet/new?ownership=brokered" },
        ]}
      />
      <div className="card" style={{ maxWidth: 960 }}>
        {ownership === "brokered" && brokers.length === 0 ? (
          <Notice tone="warn" title="Add the broker first">
            A brokered truck belongs to a broker in your directory.{" "}
            <Link href="/brokers/new">Add a broker</Link>, then come back.
          </Notice>
        ) : (
          <ActionForm action={createTruckAction} className="stack-form" aria-label="Add truck">
            <input type="hidden" name="ownership" value={ownership} />
            <fieldset className="form-section">
              <legend>{ownership === "own" ? "My truck" : "Broker's truck"}</legend>
              <div className="form-grid form-grid-3">
                {ownership === "brokered" ? (
                  <SelectField
                    name="broker_id"
                    label="Broker"
                    required
                    options={brokers.map((b) => ({ value: b.id, label: b.display_name }))}
                    defaultValue={params.broker ?? null}
                    hint="All work on this truck is paid to the broker."
                  />
                ) : null}
                <TextField
                  name="unit_number"
                  label="Unit number"
                  required
                  maxLength={20}
                  hint={
                    ownership === "brokered"
                      ? "The broker's own number, e.g. 07. Two brokers can both use 07."
                      : "As painted on the truck, e.g. 07."
                  }
                />
                <TextField
                  name="in_service_from"
                  label="In service from"
                  type="date"
                  required
                  defaultValue={today}
                  hint="First day it works for you."
                />
                {ownership === "own" ? (
                  <SelectField
                    name="driver_id"
                    label="Driver (optional)"
                    options={drivers.map((d) => ({ value: d.id, label: d.display_name }))}
                    placeholder="Unassigned for now"
                    hint="You can assign or change drivers later on the truck's page."
                  />
                ) : null}
              </div>
            </fieldset>
            <fieldset className="form-section">
              <legend>Vehicle (optional)</legend>
              <div className="form-grid form-grid-3">
                <TextField name="plate" label="Licence plate" maxLength={20} />
                <TextField name="vin" label="VIN" maxLength={40} />
                <TextField name="year" label="Year" inputMode="numeric" maxLength={4} />
                <TextField name="make" label="Make" maxLength={60} />
                <TextField name="model" label="Model" maxLength={60} />
              </div>
              <TextAreaField name="notes" label="Notes" rows={2} />
            </fieldset>
            <div className="form-actions">
              <SubmitButton pendingLabel="Adding…">Add truck</SubmitButton>
              <Link className="btn btn-ghost" href={`/fleet?view=${ownership}`}>
                Cancel
              </Link>
            </div>
          </ActionForm>
        )}
      </div>
    </>
  );
}
