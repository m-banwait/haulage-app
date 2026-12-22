import { describe, expect, it } from "vitest";
import { ctxFor } from "@/domain/ctx";
import { getApiKeyState, readCompanyApiKey, removeApiKey, saveApiKey } from "@/domain/apiKeys";
import { claimNextJob, heartbeat, runOnce, type WorkerOptions } from "@/domain/scanWorker";
import {
  attachScanToWorkslip,
  deleteScan,
  duplicateOf,
  getScan,
  getScanSettings,
  listScans,
  monthCost,
  readingState,
  readScanAgain,
  scanDeleteBlockers,
  scanMetrics,
  scanOrigin,
  splitScanByHand,
  submitScan,
  updateScanSettings,
} from "@/domain/scans";
import { getWorkslip, updateWorkslip } from "@/domain/workslips";
import { resetDemo } from "@/demo/seed";
import { pdfPageCount } from "@/server/scanFiles";
import { ReaderError, fakeReader, type FakeFixture, type TicketReader } from "@/server/scanReaders";
import { forgetSecretsKeyForTests } from "@/server/secrets";
import { readStoredFile } from "@/server/storage";
import type { Ctx } from "@/server/context";
import { solidPng } from "../images";
import { ticketPdf } from "../scanFixtures";
import { db, fleet, join, newCompany, newUser, sql, submitted, ticket } from "./helpers";

/** Invented; never sent anywhere (SCAN_KEY_CHECK is off in tests). */
const TEST_KEY = "sk-ant-api03-invented-test-key-not-real-0000";

const worker: WorkerOptions = {
  readers: { provider: "fake", model: "test-reader", make: () => fakeReader() },
  note: "Test reader",
  workerId: "test-worker",
  retrySeconds: [0, 0],
};

async function aiOn(ctx: Ctx, extra: Record<string, unknown> = {}) {
  // Each company reads with its own key (BYOK), so the key comes first.
  if (!(await getApiKeyState(ctx)).present) await saveApiKey(ctx, { api_key: TEST_KEY });
  const s = await getScanSettings(ctx);
  await updateScanSettings(ctx, { ai_enabled: "on", approve_data: "on", revision: s.revision, ...extra });
}

async function upload(ctx: Ctx, fixture: FakeFixture | null, pages = 1, name = "scan.pdf") {
  const bytes = await ticketPdf(
    Array.from({ length: pages }, (_, i) => [`Invented test ticket, page ${i + 1}`]),
    fixture,
  );
  return submitScan(ctx, { name, bytes });
}

async function drafts(ctx: Ctx, scanId: string) {
  const s = await getScan(ctx, scanId);
  return Promise.all(
    s.tickets
      .filter((t) => t.workslip_id)
      .map(async (t) => ({ t, ws: await getWorkslip(ctx, t.workslip_id!) })),
  );
}

const fields = (n: string, extra: Record<string, string> = {}) => ({
  ticket_issuer: "Test Scale",
  ticket_number: n,
  service_date: "2026-03-02",
  customer: "Sample Paving Co.",
  truck_number: "08",
  quantity: "12.5",
  quantity_unit: "tonnes",
  ...extra,
});

describe("scanned PDFs become one draft per ticket (S01–S03)", async () => {
  const admin = await newUser("ScanAdmin");
  const { ctx, companyId } = await newCompany(admin);
  const f = await fleet(ctx);
  await aiOn(ctx);

  it("splits a three-page PDF with two tickets on page 2 into four drafts, each with its own pages", async () => {
    const sub = await upload(
      ctx,
      {
        both: {
          tickets: [
            { pages: [1], fields: fields("A-100") },
            { pages: [2], region: "top half", fields: fields("A-101") },
            { pages: [2], region: "bottom half", fields: fields("A-102", { quantity: "9" }) },
            { pages: [3], fields: fields("A-103", { truck_number: "Truck #008" }) },
          ],
        },
      },
      3,
    );
    expect(sub.status).toBe("queued");
    expect(await runOnce(worker)).toBe(1);

    const scan = await getScan(ctx, sub.id);
    expect(scan.status).toBe("ready");
    const made = await drafts(ctx, sub.id);
    expect(made.map((d) => d.t.pages)).toEqual([[1], [2], [2], [3]]);
    expect(made.every((d) => d.ws.status === "draft")).toBe(true);

    // Every draft has the pages of its own ticket attached; two tickets on one page share that page.
    for (const d of made) {
      expect(d.ws.attachments).toHaveLength(1);
      expect(d.ws.attachments[0]!.file_id).toBe(d.t.file_id);
      expect(d.ws.scan_ticket_id).toBe(d.t.id);
      const file = await db().one<{ storage_key: string; content_type: string }>(
        sql`SELECT storage_key, content_type FROM stored_file WHERE id = ${d.t.file_id}`,
      );
      expect(file.content_type).toBe("application/pdf");
      expect(await pdfPageCount(await readStoredFile(file.storage_key))).toBe(1);
    }
    expect(made[1]!.t.file_id).toBe(made[2]!.t.file_id);
    expect(made[0]!.t.file_id).not.toBe(made[1]!.t.file_id);

    // The suggestion is matched to the company's own records.
    const first = made[0]!.ws.current;
    expect(first.ticket_number).toBe("A-100");
    expect(first.service_date).toBe("2026-03-02");
    expect(first.customer_id).toBe(f.customer);
    expect(first.truck_id).toBe(f.own08);
    expect(first.unit_id).toBe(f.tonnes);
    expect(Number(first.quantity)).toBe(12.5);
    expect(made[3]!.ws.current.truck_id).toBe(f.own08);

    // The original file is kept and traceable from each draft.
    const origin = await scanOrigin(ctx, made[2]!.ws.id);
    expect(origin?.submission_number).toBe(scan.number);
    expect(origin?.original_file_id).toBe(scan.file_id);
    expect(origin?.siblings).toHaveLength(4);

    // Reading never approves work or creates anything financial.
    const money = await db().one<{ approvals: number; lines: number; bills: number }>(sql`
      SELECT (SELECT count(*)::int FROM workslip_approval WHERE company_id = ${companyId}) AS approvals,
             (SELECT count(*)::int FROM invoice_line WHERE company_id = ${companyId}) AS lines,
             (SELECT count(*)::int FROM bill WHERE company_id = ${companyId}) AS bills`);
    expect(money).toEqual({ approvals: 0, lines: 0, bills: 0 });
  });

  it("leaves a value the readers disagree on for a person, and flags it", async () => {
    const sub = await upload(ctx, {
      a: { tickets: [{ pages: [1], fields: fields("B-200", { quantity: "10" }) }] },
      b: { tickets: [{ pages: [1], fields: fields("B-200", { quantity: "16" }) }] },
    });
    await runOnce(worker);
    const [d] = await drafts(ctx, sub.id);
    expect(d!.ws.current.quantity).toBeNull();
    expect(d!.t.agreement).toBe("both");
    expect(d!.t.flags.some((x) => x.field === "quantity" && x.level === "err")).toBe(true);
  });

  it("flags a ticket only one reader found", async () => {
    const sub = await upload(ctx, {
      a: {
        tickets: [
          { pages: [1], region: "left", fields: fields("C-300") },
          { pages: [1], region: "right", fields: fields("C-301") },
        ],
      },
      b: { tickets: [{ pages: [1], region: "left", fields: fields("C-300") }] },
    });
    await runOnce(worker);
    const made = await drafts(ctx, sub.id);
    expect(made.map((d) => d.t.agreement)).toEqual(["both", "one_reader"]);
    expect(made[1]!.t.flags.some((x) => x.field === "ticket" && x.level === "warn")).toBe(true);
    // Two tickets on one sheet are grouped, so they are not each other's duplicates.
    expect(made[0]!.ws.source_group_id).toBe(made[1]!.ws.source_group_id);
  });

  it("does not guess a unit written only as T", async () => {
    const sub = await upload(ctx, {
      both: { tickets: [{ pages: [1], fields: fields("D-400", { quantity: "14", quantity_unit: "T" }) }] },
    });
    await runOnce(worker);
    const scan = await getScan(ctx, sub.id);
    expect(scan.error).toBeNull();
    const [d] = await drafts(ctx, sub.id);
    expect(d!.ws.current.unit_id).toBeNull();
    expect(d!.t.flags.some((x) => x.field === "quantity_unit")).toBe(true);
  });

  it("a photo of a ticket already typed in is flagged, and its pages can go on the first workslip", async () => {
    const typed = await submitted(ctx, ticket(f, f.own07, "2026-03-04", { ticket_number: "M-500" }));
    const sub = await upload(ctx, {
      both: {
        tickets: [
          { pages: [1], fields: fields("M-500", { service_date: "2026-03-04", truck_number: "07" }) },
        ],
      },
    });
    await runOnce(worker);
    const [d] = await drafts(ctx, sub.id);
    expect(d!.t.flags.some((x) => x.level === "err" && x.message.includes(typed.number))).toBe(true);
    const res = await attachScanToWorkslip(ctx, { scan_ticket_id: d!.t.id, workslip_id: typed.id });
    expect(res).toEqual({ number: typed.number, already: false });
    const after = await getWorkslip(ctx, typed.id);
    expect(after.attachments.map((a) => a.file_id)).toContain(d!.t.file_id);
  });

  it("reading again keeps drafts people already changed and adds only new tickets", async () => {
    const sub = await upload(
      ctx,
      {
        both: {
          tickets: [
            { pages: [1], fields: fields("E-600") },
            { pages: [2], fields: fields("E-601") },
          ],
        },
      },
      2,
    );
    await runOnce(worker);
    const [one] = await drafts(ctx, sub.id);
    const ws = one!.ws;
    await updateWorkslip(ctx, ws.id, {
      ...ws.current,
      quantity: "13",
      unit_id: f.tonnes,
      revision: ws.revision,
    } as never);
    const before = await getScan(ctx, sub.id);
    await readScanAgain(ctx, sub.id, { revision: before.revision });
    await runOnce(worker);
    const after = await drafts(ctx, sub.id);
    expect(after).toHaveLength(2);
    expect(Number((await getWorkslip(ctx, ws.id)).current.quantity)).toBe(13);
    expect((await getScan(ctx, sub.id)).reading_note).toMatch(/already had drafts/);
  });

  it("the same file uploaded twice is stored only after the person confirms, then read again", async () => {
    const bytes = await ticketPdf([["Invented duplicate file"]], { both: { tickets: [{ pages: [1] }] } });
    const first = await submitScan(ctx, { name: "same.pdf", bytes });
    expect(first.status).toBe("queued");
    const count = async () =>
      (
        await db().one<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM scan_submission WHERE company_id = ${ctx.companyId}`,
        )
      ).n;
    const before = await count();
    const asked = await submitScan(ctx, { name: "same-again.pdf", bytes }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(duplicateOf(asked)).toEqual({ scan: { id: first.id, number: first.number }, workslips: [] });
    expect((asked as Error).message).toMatch(new RegExp(`uploaded before as ${first.number}`));
    expect(await count()).toBe(before);

    const again = await submitScan(ctx, { name: "same-again.pdf", bytes, allow_duplicate: "1" });
    expect(again.status).toBe("queued");
    expect((await getScan(ctx, again.id)).same_file_as).toBe(first.id);
    expect(await count()).toBe(before + 1);
  });

  it("an upload retried with the same request key is stored once", async () => {
    const bytes = await ticketPdf([["Invented retried upload"]], null);
    const key = "6f1d2b8e-1c3a-4b5d-9e7f-0a1b2c3d4e5f";
    const a = await submitScan(ctx, { name: "retry.pdf", bytes }, { requestKey: key });
    const b = await submitScan(ctx, { name: "retry.pdf", bytes }, { requestKey: key });
    expect(b.id).toBe(a.id);
  });

  it("reports what was read and what it cost", async () => {
    const m = await scanMetrics(ctx, { from: "2026-01-01", to: "2030-12-31" });
    expect(m.ticketsRead).toBeGreaterThan(5);
    expect(m.calls.ok).toBe(m.calls.total);
    expect(m.costMicroUsd).toBe(m.calls.total * 14_000);
    expect(m.fieldStatus.find((x) => x.field === "quantity")?.conflict).toBeGreaterThanOrEqual(1);
  });
});

describe("when reading fails or is off, the office still finishes the work", async () => {
  const admin = await newUser("ScanFail");
  const { ctx } = await newCompany(admin);
  await fleet(ctx);

  it("retries a timed-out reading, then leaves the scan to split by hand", async () => {
    await aiOn(ctx);
    const sub = await upload(ctx, { simulate: "timeout" }, 2);
    // Other companies' queued scans may be read in the same pass.
    expect(await runOnce(worker)).toBeGreaterThanOrEqual(3);
    const s = await getScan(ctx, sub.id);
    expect(s.status).toBe("failed");
    expect(s.job?.status).toBe("dead");
    expect(s.job?.attempts).toBe(3);
    expect(s.readings.filter((r) => r.status === "timeout")).toHaveLength(6);
    expect(s.error).toMatch(/did not answer in time/);

    const res = await splitScanByHand(ctx, sub.id, { mode: "each_page", revision: s.revision });
    expect(res.created).toHaveLength(2);
    const made = await drafts(ctx, sub.id);
    expect(made.map((d) => d.t.origin)).toEqual(["manual", "manual"]);
    expect(made.every((d) => d.ws.attachments.length === 1)).toBe(true);
    expect((await getScan(ctx, sub.id)).status).toBe("ready");
  });

  it("splits by the pages listed, with a page listed twice holding two tickets", async () => {
    const sub = await upload(ctx, { simulate: "refusal" }, 3);
    await runOnce(worker);
    const s = await getScan(ctx, sub.id);
    expect(s.status).toBe("failed");
    await expect(
      splitScanByHand(ctx, sub.id, { mode: "pages", pages: "1-2, 4", revision: s.revision }),
    ).rejects.toThrow(/outside pages 1 to 3/);
    const res = await splitScanByHand(ctx, sub.id, {
      mode: "pages",
      pages: "1-2, 3, 3",
      revision: s.revision,
    });
    expect(res.created).toHaveLength(3);
    const made = await drafts(ctx, sub.id);
    expect(made.map((d) => d.t.pages)).toEqual([[1, 2], [3], [3]]);
  });

  it("with AI reading off nothing is read; a photo is split by hand", async () => {
    const s0 = await getScanSettings(ctx);
    await updateScanSettings(ctx, { ai_enabled: "", revision: s0.revision });
    const photo = await submitScan(ctx, {
      name: "ticket.png",
      bytes: solidPng(40, 60, [240, 240, 230, 255]),
    });
    expect(photo.status).toBe("manual");
    expect(await runOnce(worker)).toBe(0);
    const s = await getScan(ctx, photo.id);
    expect(s.work_kind).toBe("image");
    expect(s.readings).toHaveLength(0);
    const res = await splitScanByHand(ctx, photo.id, { mode: "count", count: "2", revision: s.revision });
    expect(res.created).toHaveLength(2);
    const made = await drafts(ctx, photo.id);
    expect(made.every((d) => d.ws.attachments[0]!.file_id === s.work_file_id)).toBe(true);
  });

  it("turning AI on needs the image-handling approval first", async () => {
    const other = await newCompany(await newUser("NoApproval"));
    await expect(updateScanSettings(other.ctx, { ai_enabled: "on", revision: 0 })).rejects.toThrow(/Confirm/);
  });

  it("stops reading for the month once the budget is used", async () => {
    await aiOn(ctx, { monthly_budget: "0.01" });
    const sub = await upload(ctx, { both: { tickets: [{ pages: [1] }] } });
    expect(sub.status).toBe("queued");
    await runOnce(worker);
    const next = await upload(ctx, { both: { tickets: [{ pages: [1] }] } }, 2);
    expect(next.status).toBe("manual");
    expect((await getScan(ctx, next.id)).error).toMatch(/budget/);
  });

  it("only people who enter workslips can upload scans", async () => {
    const finance = await join(ctx.companyId, await newUser("FinanceOnly"), ["finance"]);
    await expect(
      submitScan(finance, { name: "x.pdf", bytes: await ticketPdf([["x"]], null) }),
    ).rejects.toThrow();
    await expect(listScans(finance)).rejects.toThrow();
  });
});

describe("deleting scans", async () => {
  const admin = await newUser("DeleteAdmin");
  const { ctx, companyId } = await newCompany(admin);
  await aiOn(ctx);

  it("deletes a scan nothing depends on, with its files; its reading cost stays in the month", async () => {
    const sub = await upload(ctx, { both: { tickets: [] } });
    await runOnce(worker);
    expect((await getScan(ctx, sub.id)).status).toBe("manual");
    const costBefore = await monthCost(ctx);
    expect(costBefore).toBeGreaterThan(0);
    const files = await db().many<{ id: string; storage_key: string }>(sql`
      SELECT f.id, f.storage_key FROM stored_file f JOIN scan_submission s ON f.id IN (s.file_id, s.work_file_id)
      WHERE s.id = ${sub.id}`);
    expect(files.length).toBeGreaterThan(0);

    const s = await getScan(ctx, sub.id);
    expect(await deleteScan(ctx, sub.id, { revision: s.revision })).toEqual({ number: sub.number });
    await expect(getScan(ctx, sub.id)).rejects.toThrow(/not found/);
    const left = await db().one<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM stored_file WHERE id = ANY(${files.map((f) => f.id)}::uuid[])`,
    );
    expect(left.n).toBe(0);
    for (const f of files) await expect(readStoredFile(f.storage_key)).rejects.toThrow();
    // The readings stay for the totals, without what they read.
    const readings = await db().many<{ submission_id: string | null; output: unknown }>(sql`
      SELECT submission_id, output FROM scan_reading WHERE company_id = ${companyId}`);
    expect(readings.length).toBeGreaterThan(0);
    expect(readings.every((r) => r.submission_id === null && r.output === null)).toBe(true);
    expect(await monthCost(ctx)).toBe(costBefore);
    const history = await db().one<{ details: { number: string; file: string } }>(sql`
      SELECT details FROM audit_event WHERE company_id = ${companyId} AND operation = 'scan.deleted'`);
    expect(history.details).toMatchObject({ number: sub.number, file: "scan.pdf" });
  });

  it("keeps a scan that workslips were made from", async () => {
    const sub = await upload(ctx, { both: { tickets: [{ pages: [1], fields: fields("DEL-1") }] } });
    await runOnce(worker);
    const [d] = await drafts(ctx, sub.id);
    expect(await scanDeleteBlockers(ctx, sub.id)).toEqual([d!.ws.number]);
    const s = await getScan(ctx, sub.id);
    await expect(deleteScan(ctx, sub.id, { revision: s.revision })).rejects.toThrow(
      new RegExp(`${d!.ws.number} was made from this scan`),
    );
  });

  it("waits while the scan is being read, and checks it was not changed meanwhile", async () => {
    const sub = await upload(ctx, { both: { tickets: [] } });
    const s = await getScan(ctx, sub.id);
    await expect(deleteScan(ctx, sub.id, { revision: s.revision + 1 })).rejects.toThrow(/changed after/);
    const job = await claimNextJob(worker);
    expect(job?.submission_id).toBe(sub.id);
    const reading = await getScan(ctx, sub.id);
    await expect(deleteScan(ctx, sub.id, { revision: reading.revision })).rejects.toThrow(/being read/);
  });

  it("deleting the first copy of a file leaves a later copy on its own", async () => {
    const bytes = await ticketPdf([["Invented copied file"]], { both: { tickets: [] } });
    const first = await submitScan(ctx, { name: "copy.pdf", bytes });
    const second = await submitScan(ctx, { name: "copy.pdf", bytes, allow_duplicate: "on" });
    await runOnce(worker);
    await deleteScan(ctx, first.id, { revision: (await getScan(ctx, first.id)).revision });
    const later = await getScan(ctx, second.id);
    expect(later.same_file_as).toBeNull();
    // Uploading the file once more still asks, and names the copy that is left.
    const again = await submitScan(ctx, { name: "copy.pdf", bytes }).then(
      () => null,
      (err: unknown) => duplicateOf(err),
    );
    expect(again?.scan?.number).toBe(second.number);
  });

  it("only people who enter workslips can delete scans", async () => {
    const sub = await upload(ctx, { both: { tickets: [] } }, 3);
    const finance = await join(companyId, await newUser("FinanceDelete"), ["finance"]);
    const s = await getScan(ctx, sub.id);
    await expect(deleteScan(finance, sub.id, { revision: s.revision })).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("each company reads scans with its own API key (bring your own key)", async () => {
  const admin = await newUser("KeyAdmin");
  const a = await newCompany(admin);

  it("only an administrator can add or remove it, and only its last 4 characters are readable", async () => {
    for (const role of ["office_clerk", "reviewer", "finance"] as const) {
      const someone = await join(a.companyId, await newUser(`Key-${role}`), [role]);
      await expect(saveApiKey(someone, { api_key: TEST_KEY })).rejects.toThrow(/permission/);
      await expect(removeApiKey(someone)).rejects.toThrow(/permission/);
    }
    await expect(saveApiKey(a.ctx, { api_key: "hello" })).rejects.toThrow(/does not look like/);
    await expect(
      saveApiKey(a.ctx, { api_key: "sk-ant-admin01-invented-admin-key-not-real-0000" }),
    ).rejects.toThrow(/Admin key/);

    // Spaces and line breaks copied with the key are dropped.
    const saved = await saveApiKey(a.ctx, { api_key: ` ${TEST_KEY.slice(0, 20)}\n${TEST_KEY.slice(20)} ` });
    expect(saved.last4).toBe("0000");
    const state = await getApiKeyState(a.ctx);
    expect(state).toMatchObject({
      present: true,
      last4: "0000",
      check_status: "not_checked",
      readable: true,
    });

    // Stored encrypted: neither the table, the history nor the page data shows the key.
    const rows = await db().many<Record<string, unknown>>(
      sql`SELECT * FROM company_secret WHERE company_id = ${a.companyId}`,
    );
    expect(rows).toHaveLength(1);
    const stored = rows.map((r) =>
      Object.values(r).map((v) => (Buffer.isBuffer(v) ? v.toString("latin1") : String(v))),
    );
    expect(JSON.stringify(stored)).not.toContain("invented-test-key");
    const history = await db().many<{ details: string }>(sql`
      SELECT details::text AS details FROM audit_event
      WHERE company_id = ${a.companyId} AND operation LIKE 'scan.api_key%'`);
    expect(history.length).toBeGreaterThan(0);
    expect(history.every((h) => !h.details.includes("invented-test-key"))).toBe(true);
    expect(JSON.stringify(await readingState(a.ctx))).not.toContain("invented-test-key");

    // Only the worker decrypts it, and only for its own company.
    expect(await readCompanyApiKey(a.companyId)).toMatchObject({ ok: true, apiKey: TEST_KEY });
    const other = await newCompany(await newUser("NoKeyCo"));
    expect(await readCompanyApiKey(other.companyId)).toMatchObject({ ok: false });
  });

  it("a key Anthropic refuses is not saved; an accepted one replaces the old one", async () => {
    const replacement = "sk-ant-api03-invented-replacement-key-1111";
    await expect(
      saveApiKey(
        a.ctx,
        { api_key: replacement },
        { check: async () => ({ status: "refused", message: "Anthropic did not accept this key." }) },
      ),
    ).rejects.toThrow(/did not accept/);
    expect(await getApiKeyState(a.ctx)).toMatchObject({ last4: "0000" });
    await saveApiKey(a.ctx, { api_key: replacement }, { check: async () => ({ status: "accepted" }) });
    expect(await getApiKeyState(a.ctx)).toMatchObject({ last4: "1111", check_status: "accepted" });
    expect(await readCompanyApiKey(a.companyId)).toMatchObject({ ok: true, apiKey: replacement });
  });

  it("AI reading needs a key to turn on, and removing the key turns it off", async () => {
    const c = await newCompany(await newUser("KeyFirst"));
    await expect(
      updateScanSettings(c.ctx, { ai_enabled: "on", approve_data: "on", revision: 0 }),
    ).rejects.toThrow(/API key/);
    await aiOn(c.ctx);
    expect((await getScanSettings(c.ctx)).ai_enabled).toBe(true);
    expect(await removeApiKey(c.ctx)).toEqual({ removed: true, aiTurnedOff: true });
    expect((await getScanSettings(c.ctx)).ai_enabled).toBe(false);
    expect((await getApiKeyState(c.ctx)).present).toBe(false);
    expect(await removeApiKey(c.ctx)).toEqual({ removed: false, aiTurnedOff: false });
  });

  it("the worker uses the key of the company whose scan it reads", async () => {
    const b = await newCompany(await newUser("KeyCoB"));
    const keyA = "sk-ant-api03-invented-company-a-key-aaaa";
    const keyB = "sk-ant-api03-invented-company-b-key-bbbb";
    await saveApiKey(a.ctx, { api_key: keyA });
    await saveApiKey(b.ctx, { api_key: keyB });
    await aiOn(a.ctx);
    await aiOn(b.ctx);
    const used = new Map<string, string>();
    const tracking: WorkerOptions = {
      ...worker,
      readers: {
        provider: "fake",
        model: "test-reader",
        make: (key) => {
          const r = fakeReader();
          return {
            ...r,
            read: (call, which) => {
              used.set(key, which);
              return r.read(call, which);
            },
          };
        },
      },
    };
    const sa = await upload(a.ctx, { both: { tickets: [{ pages: [1], fields: fields("KEY-A") }] } });
    const sb = await upload(b.ctx, { both: { tickets: [{ pages: [1], fields: fields("KEY-B") }] } });
    await runOnce(tracking);
    expect([...used.keys()]).toEqual(expect.arrayContaining([keyA, keyB]));
    expect((await getScan(a.ctx, sa.id)).status).toBe("ready");
    expect((await getScan(b.ctx, sb.id)).status).toBe("ready");
  });

  it("a key that cannot be read on this computer leaves scans to split by hand, until it is entered again", async () => {
    const c = await newCompany(await newUser("MovedCo"));
    await aiOn(c.ctx);
    const queued = await upload(c.ctx, { both: { tickets: [{ pages: [1], fields: fields("MOVED-1") }] } });
    expect(queued.status).toBe("queued");
    // As after restoring a backup on another computer: the key was encrypted with another key.
    await db().exec(
      sql`UPDATE company_secret SET key_id = 'another-computer' WHERE company_id = ${c.companyId}`,
    );
    expect(await getApiKeyState(c.ctx)).toMatchObject({ present: true, readable: false });
    const state = await readingState(c.ctx);
    expect(state.willRead).toBe(false);
    expect(state.message).toMatch(/cannot be read on this computer/);

    await runOnce(worker);
    const left = await getScan(c.ctx, queued.id);
    expect(left.status).toBe("manual");
    expect(left.error).toMatch(/cannot be read on this computer/);
    const later = await upload(c.ctx, { both: { tickets: [{ pages: [1] }] } }, 2);
    expect(later.status).toBe("manual");
    expect((await getScan(c.ctx, later.id)).error).toMatch(/cannot be read on this computer/);
    await expect(readScanAgain(c.ctx, queued.id, { revision: left.revision })).rejects.toThrow(
      /cannot be read on this computer/,
    );

    await saveApiKey(c.ctx, { api_key: TEST_KEY });
    expect(await getApiKeyState(c.ctx)).toMatchObject({ readable: true });
    await readScanAgain(c.ctx, queued.id, { revision: (await getScan(c.ctx, queued.id)).revision });
    await runOnce(worker);
    expect((await getScan(c.ctx, queued.id)).status).toBe("ready");
  });

  it("a key Anthropic refuses while reading is marked refused, and the scan is left to the office", async () => {
    const c = await newCompany(await newUser("RefusedCo"));
    await aiOn(c.ctx);
    const refusing: TicketReader = {
      provider: "fake",
      model: "test-reader",
      read: async () => {
        throw new ReaderError(
          "Anthropic refused the company's API key. An administrator can check it in Settings → Scanning.",
          "auth",
          false,
        );
      },
    };
    const sub = await upload(c.ctx, { both: { tickets: [{ pages: [1] }] } });
    await runOnce({ ...worker, readers: { provider: "fake", model: "test-reader", make: () => refusing } });
    const s = await getScan(c.ctx, sub.id);
    expect(s.status).toBe("failed");
    expect(s.error).toMatch(/refused the company's API key/);
    expect(await getApiKeyState(c.ctx)).toMatchObject({ check_status: "refused" });
    expect((await readingState(c.ctx)).message).toMatch(/refused/);
    // Entering the key again clears it.
    await saveApiKey(c.ctx, { api_key: TEST_KEY });
    expect(await getApiKeyState(c.ctx)).toMatchObject({ check_status: "not_checked" });
  });

  it("a key saved earlier can still be read after the worker restarts", async () => {
    forgetSecretsKeyForTests();
    expect(await readCompanyApiKey(a.companyId)).toMatchObject({ ok: true });
  });
});

describe("monitoring the scan worker (C02)", () => {
  it("reports a stopped worker only while some company reads scans with AI", async () => {
    const { opsStatus } = await import("@/domain/ops");
    const c = await newCompany(await newUser("Monitored"));
    await aiOn(c.ctx);
    await heartbeat(worker);
    const now = await opsStatus({ backupSource: "aws" });
    expect(now.scanning.worker_running).toBe(true);
    expect(now.problems.some((p) => /scan worker/.test(p))).toBe(false);

    // Ten minutes without a heartbeat: the worker has stopped.
    const later = await opsStatus({ backupSource: "aws", now: new Date(Date.now() + 10 * 60_000) });
    expect(later.scanning.ai_companies).toBeGreaterThan(0);
    expect(later.scanning.worker_running).toBe(false);
    expect(later.problems).toContain(
      "AI reading of scans is on, but the scan worker is not running or cannot read.",
    );
  });
});

describe("demo reset with scans", () => {
  it("removes the demo company's scans with it", async () => {
    const demo = await resetDemo();
    const admin = await db().one<{ user_id: string }>(sql`
      SELECT m.user_id FROM membership m
      JOIN membership_role r ON r.membership_id = m.id AND r.role = 'administrator'
      WHERE m.company_id = ${demo} LIMIT 1`);
    const ctx = await ctxFor(db(), admin.user_id, demo);
    await aiOn(ctx);
    await upload(ctx, { both: { tickets: [{ pages: [1], fields: { ticket_number: "DEMO-1" } }] } });
    await runOnce(worker);
    const again = await resetDemo();
    expect(again).not.toBe(demo);
    const left = await db().one<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM scan_submission WHERE company_id = ${demo}`,
    );
    expect(left.n).toBe(0);
  }, 120_000);
});
