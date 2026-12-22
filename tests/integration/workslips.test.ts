import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  approveWorkslip,
  changeWorkslipStatus,
  createWorkslip,
  decideDuplicate,
  getWorkslip,
  listApprovedUnbilled,
  updateWorkslip,
} from "@/domain/workslips";
import { addAssignment, db, fleet, newCompany, newUser, sql, submitted, ticket } from "./helpers";

describe("approval copies exactly one payee (F03, FL02)", async () => {
  const admin = await newUser("Approver");
  const { ctx } = await newCompany(admin);
  const f = await fleet(ctx);

  it("approves a drivered ticket with the driver only", async () => {
    const ws = await submitted(ctx, ticket(f, f.own07, "2026-03-02"));
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    const a = await db().one<{
      driver_id: string | null;
      broker_id: string | null;
      assignment_type: string;
      unit_number: string;
    }>(
      sql`SELECT driver_id, broker_id, assignment_type, unit_number FROM workslip_approval WHERE workslip_id = ${ws.id}`,
    );
    expect(a).toEqual({
      driver_id: f.driverA,
      broker_id: null,
      assignment_type: "drivered",
      unit_number: "07",
    });
  });

  it("approves a brokered ticket with the broker only, even when a name is written on the paper", async () => {
    const ws = await submitted(
      ctx,
      ticket(f, f.north07, "2026-03-02", { paper_driver_name: "Someone On Paper" }),
    );
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    const a = await db().one<{ driver_id: string | null; broker_id: string | null }>(
      sql`SELECT driver_id, broker_id FROM workslip_approval WHERE workslip_id = ${ws.id}`,
    );
    expect(a).toEqual({ driver_id: null, broker_id: f.north });
  });

  it("the database refuses both payees, or neither, on an approval", async () => {
    const ws = await submitted(ctx, ticket(f, f.own08, "2026-03-03"));
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    await expect(
      db().exec(sql`UPDATE workslip_approval SET broker_id = ${f.north} WHERE workslip_id = ${ws.id}`),
    ).rejects.toThrow();
    await expect(
      db().exec(sql`UPDATE workslip_approval SET driver_id = NULL WHERE workslip_id = ${ws.id}`),
    ).rejects.toThrow();
  });

  it("refuses a driver on a brokered revision in the database", async () => {
    const ws = await submitted(ctx, ticket(f, f.west07, "2026-03-04"));
    await expect(
      db().exec(sql`UPDATE workslip_revision SET driver_id = ${f.driverA} WHERE workslip_id = ${ws.id}`),
    ).rejects.toThrow();
  });

  it("blocks approval when the truck's default driver changed after a ticket relying on it was saved", async () => {
    const ws = await submitted(ctx, ticket(f, f.own08, "2026-04-10"));
    await addAssignment(ctx, f.own08, { driver_id: f.driverA, start_date: "2026-04-01" });
    await expect(approveWorkslip(ctx, ws.id, { revision: ws.revision })).rejects.toThrow(
      /driver for that day changed after this ticket was saved \(saved: Blair Example; now: Alex Example\)/i,
    );
    // Saving the ticket again picks up the new payee; then it can be approved.
    const cur = await getWorkslip(ctx, ws.id);
    await updateWorkslip(ctx, ws.id, {
      ...ticket(f, f.own08, "2026-04-10", { ticket_number: cur.current.ticket_number }),
      revision: cur.revision,
      intent: "submit",
    });
    const again = await getWorkslip(ctx, ws.id);
    expect(again.current.payee_name).toBe("Alex Example");
    await approveWorkslip(ctx, ws.id, { revision: again.revision });
  });

  it("only approved tickets reach the invoice picker", async () => {
    const draft = await createWorkslip(ctx, ticket(f, f.own07, "2026-05-01"));
    const picker = await listApprovedUnbilled(ctx, f.customer);
    expect(picker.map((p) => p.workslip_id)).not.toContain(draft.id);
    expect(picker.length).toBeGreaterThan(0);
  });

  it("requires a reason to reject and keeps a withdrawn approval on record", async () => {
    const ws = await submitted(ctx, ticket(f, f.own07, "2026-05-02"));
    await expect(
      changeWorkslipStatus(ctx, ws.id, { action: "reject", revision: ws.revision }),
    ).rejects.toThrow(/reason/i);
    await approveWorkslip(ctx, ws.id, { revision: ws.revision });
    const approved = await getWorkslip(ctx, ws.id);
    await changeWorkslipStatus(ctx, ws.id, {
      action: "reopen",
      reason: "Wrong quantity",
      revision: approved.revision,
    });
    const rows = await db().many<{ superseded_at: Date | null }>(
      sql`SELECT superseded_at FROM workslip_approval WHERE workslip_id = ${ws.id}`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.superseded_at).not.toBeNull();
    expect((await getWorkslip(ctx, ws.id)).status).toBe("needs_correction");
  });
});

describe("shifts on one truck in a day (FL02)", async () => {
  const admin = await newUser("Shift");
  const { ctx } = await newCompany(admin);
  const f = await fleet(ctx);
  // Driver B takes truck 07 at noon on May 20.
  await addAssignment(ctx, f.own07, { driver_id: f.driverB, start_date: "2026-05-20", start_time: "12:00" });

  it("needs a start time or a chosen driver", async () => {
    const ws = await submitted(ctx, ticket(f, f.own07, "2026-05-20"));
    expect(ws.current.assignment_id).toBeNull();
    expect(ws.current.driver_id).toBeNull();
    await expect(approveWorkslip(ctx, ws.id, { revision: ws.revision })).rejects.toThrow(
      /start time or choose the driver for this ticket/i,
    );
  });

  it("a brokered truck with two shifts in a day still needs a start time or a chosen shift", async () => {
    await addAssignment(ctx, f.north07, {
      start_date: "2026-05-21",
      start_time: "12:00",
      notes: "Split shift",
    });
    const ws = await submitted(ctx, ticket(f, f.north07, "2026-05-21"));
    await expect(approveWorkslip(ctx, ws.id, { revision: ws.revision })).rejects.toThrow(
      /start time or choose the shift/i,
    );
  });

  it("uses the start time to pick the driver", async () => {
    const morning = await submitted(ctx, ticket(f, f.own07, "2026-05-20", { start_time: "07:00" }));
    const afternoon = await submitted(
      ctx,
      ticket(f, f.own07, "2026-05-20", { start_time: "13:00", customer_id: f.customer }),
    );
    expect(morning.current.payee_name).toBe("Alex Example");
    expect(afternoon.current.payee_name).toBe("Blair Example");
  });
});

describe("duplicates (manual duplicate check)", async () => {
  const admin = await newUser("Dupes");
  const { ctx } = await newCompany(admin);
  const f = await fleet(ctx);

  it("flags the same ticket reference and needs a reasoned decision", async () => {
    const first = await submitted(ctx, ticket(f, f.own07, "2026-06-01", { ticket_number: "SB-1" }));
    await approveWorkslip(ctx, first.id, { revision: first.revision });
    const second = await submitted(ctx, ticket(f, f.own08, "2026-06-01", { ticket_number: "sb 1" }));
    await expect(approveWorkslip(ctx, second.id, { revision: second.revision })).rejects.toThrow(
      /Possible duplicate/,
    );
    await expect(
      decideDuplicate(ctx, second.id, {
        other_workslip_id: first.id,
        decision: "distinct",
        reason: "",
        revision: second.revision,
      }),
    ).rejects.toThrow();
    await decideDuplicate(ctx, second.id, {
      other_workslip_id: first.id,
      decision: "duplicate",
      reason: "Same scale ticket",
      revision: second.revision,
    });
    expect((await getWorkslip(ctx, second.id)).status).toBe("rejected");
  });

  it("allows a distinct decision with a reason, then approval", async () => {
    const a = await submitted(ctx, ticket(f, f.own08, "2026-06-02"));
    const b = await submitted(ctx, ticket(f, f.own08, "2026-06-02"));
    await decideDuplicate(ctx, b.id, {
      other_workslip_id: a.id,
      decision: "distinct",
      reason: "Second load",
      revision: b.revision,
    });
    const fresh = await getWorkslip(ctx, b.id);
    await approveWorkslip(ctx, b.id, { revision: fresh.revision });
  });
});

describe("resubmitting a form (idempotency)", async () => {
  const admin = await newUser("Retry");
  const { ctx } = await newCompany(admin);
  const f = await fleet(ctx);

  it("returns the same workslip for the same request key", async () => {
    const key = randomUUID();
    const input = ticket(f, f.own07, "2026-07-01");
    const one = await createWorkslip(ctx, input, { requestKey: key });
    const two = await createWorkslip(ctx, input, { requestKey: key });
    expect(two).toEqual(one);
    const n = await db().one<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM workslip WHERE company_id = ${ctx.companyId} AND number = ${one.number}`,
    );
    expect(n.n).toBe(1);
  });

  it("refuses the same key with different content", async () => {
    const key = randomUUID();
    await createWorkslip(ctx, ticket(f, f.own07, "2026-07-02"), { requestKey: key });
    await expect(
      createWorkslip(ctx, ticket(f, f.own07, "2026-07-03"), { requestKey: key }),
    ).rejects.toThrow();
  });

  it("approving twice with the same key returns the original approval", async () => {
    const ws = await submitted(ctx, ticket(f, f.own08, "2026-07-04"));
    const key = randomUUID();
    const a = await approveWorkslip(ctx, ws.id, { revision: ws.revision }, { requestKey: key });
    const b = await approveWorkslip(ctx, ws.id, { revision: ws.revision }, { requestKey: key });
    expect(b).toEqual(a);
  });
});
