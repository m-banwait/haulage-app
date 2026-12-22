import { removeDayDriverAction, setDayDriversAction } from "@/app/actions/fleet";
import type { DayDriverRow } from "@/domain/fleet";
import { formatDate } from "@/lib/dates";
import { ActionForm, SelectField, SubmitButton, TextField } from "./forms";
import { Dash } from "./ui";

/**
 * Settings → Fleet → truck → Drivers: any active driver on this company truck for a day or a run
 * of days. Tickets that day suggest this driver instead of the default; each ticket can still name
 * someone else.
 */
export function DayDrivers({
  truckId,
  rows,
  drivers,
  today,
  canEdit,
}: {
  truckId: string;
  rows: DayDriverRow[];
  drivers: Array<{ id: string; display_name: string }>;
  today: string;
  canEdit: boolean;
}) {
  return (
    <section className="card flush" aria-labelledby="day-drivers-h">
      <div className="card-header">
        <h2 id="day-drivers-h">Drivers by day</h2>
        <span className="meta">Last 30 days and ahead</span>
      </div>
      <div className="card-body stack">
        <p className="small muted" style={{ margin: 0 }}>
          Put any driver on this truck for a day without changing its default driver. Tickets for that day
          suggest this driver; a ticket can still name someone else, for example when drivers swap trucks
          mid-day.
        </p>
      </div>
      {rows.length === 0 ? (
        <div className="empty">No drivers set by day. Tickets suggest the truck&apos;s default driver.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Day</th>
                <th scope="col">Driver</th>
                <th scope="col">Note</th>
                <th scope="col">Set by</th>
                {canEdit ? (
                  <th scope="col">
                    <span className="sr-only">Remove</span>
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className={r.work_date === today ? "row-selected" : undefined}>
                  <td className="nowrap">
                    {formatDate(r.work_date)}
                    {r.work_date === today ? <div className="meta">Today</div> : null}
                  </td>
                  <td>
                    <a href={`/drivers/${r.driver_id}`}>{r.driver_name}</a>
                  </td>
                  <td className="small">
                    <Dash value={r.note} />
                  </td>
                  <td className="small">{r.created_by_name ?? "—"}</td>
                  {canEdit ? (
                    <td>
                      <ActionForm
                        action={removeDayDriverAction}
                        aria-label={`Remove ${r.driver_name} from ${formatDate(r.work_date)}`}
                        confirm={`Remove ${r.driver_name} from ${formatDate(r.work_date)}?`}
                      >
                        <input type="hidden" name="day_driver_id" value={r.id} />
                        <SubmitButton variant="secondary" small>
                          Remove
                        </SubmitButton>
                      </ActionForm>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {canEdit ? (
        <div className="card-body">
          <ActionForm
            action={setDayDriversAction}
            className="stack-form"
            resetOnSuccess
            aria-label="Set the driver for a day"
          >
            <input type="hidden" name="id" value={truckId} />
            <div className="form-grid form-grid-4">
              <SelectField
                name="driver_id"
                label="Driver"
                required
                options={drivers.map((d) => ({ value: d.id, label: d.display_name }))}
              />
              <TextField name="from_date" label="Day" type="date" required defaultValue={today} />
              <TextField
                name="to_date"
                label="Until (optional)"
                type="date"
                hint="For a run of days, up to 31."
              />
              <TextField name="note" label="Note" maxLength={300} />
            </div>
            <div>
              <SubmitButton>Set driver</SubmitButton>
            </div>
          </ActionForm>
        </div>
      ) : null}
    </section>
  );
}
