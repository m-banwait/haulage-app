import { ExternalLink, Pencil } from "lucide-react";
import Link from "next/link";
import {
  closeScanAction,
  deleteScanAction,
  readScanAgainAction,
  reopenScanAction,
  splitScanAction,
} from "@/app/actions/scans";
import { formatUsd, getScan, readingState, scanDeleteBlockers } from "@/domain/scans";
import { STATUS_LABEL } from "@/domain/workslips";
import { formatDateTime } from "@/lib/dates";
import { ActionButton, ActionForm, SubmitButton, TextField } from "@/components/forms";
import { FlagCount, formatPages, ScanStatusBadge } from "@/components/scan-parts";
import { Badge, Dash, Forbidden, Notice, PageHeader, StatusBadge } from "@/components/ui";
import { can } from "@/server/context";
import { loadOr404, readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Scan" };

export default async function ScanPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  const ctx = await requireCtx();
  if (!can(ctx, "workslip.enter")) return <Forbidden what="scanned tickets" />;
  const { id } = await params;
  const sp = await readParams(searchParams);
  const [s, state] = await Promise.all([loadOr404(getScan(ctx, id)), readingState(ctx)]);
  const blockers = await scanDeleteBlockers(ctx, s.id);
  const drafts = s.tickets.filter((t) => t.status === "draft_created");
  const open = drafts.filter(
    (t) => t.workslip_status === "draft" || t.workslip_status === "needs_correction",
  );
  const firstOpen = open[0];
  const busy = s.status === "queued" || s.status === "reading";
  const canRead =
    state.settings.ai_enabled && !busy && s.status !== "closed" && s.page_count <= state.settings.max_pages;
  const viewerSrc = `/api/files/${s.work_file_id}`;
  const cost = s.readings.reduce((sum, r) => sum + Number(r.cost_microusd ?? 0), 0);

  return (
    <>
      <PageHeader
        title={
          <>
            {s.number} <ScanStatusBadge status={s.status} openDrafts={open.length} />
          </>
        }
        subtitle={`${s.original_name} · ${s.page_count} page${s.page_count === 1 ? "" : "s"} · uploaded ${formatDateTime(s.created_at, ctx.timezone)} by ${s.uploaded_by_name}`}
        crumbs={[{ href: "/scans", label: "Scans" }]}
        actions={
          <>
            <a className="btn" href={`/api/files/${s.file_id}`} target="_blank" rel="noopener">
              <ExternalLink size={16} aria-hidden /> Open the original
            </a>
            {firstOpen?.workslip_id ? (
              <Link className="btn btn-primary" href={`/workslips/${firstOpen.workslip_id}/edit`}>
                <Pencil size={16} aria-hidden /> Check drafts ({open.length})
              </Link>
            ) : null}
          </>
        }
      />

      {sp.prev ? (
        <Notice tone="ok">
          {sp.prev} {sp.prev_done === "submitted" ? "submitted for review" : "saved"}.{" "}
          {open.length
            ? `${open.length} draft${open.length === 1 ? "" : "s"} from this scan still to check.`
            : "Every draft from this scan has been checked."}
        </Notice>
      ) : null}
      {busy ? (
        <Notice tone="info" title={s.status === "reading" ? "Being read now" : "Waiting to be read"}>
          {state.readerWorking
            ? "Drafts appear here when reading finishes. Reload in a minute."
            : "The scan worker is not reading right now. You can split this scan by hand instead."}
          {s.error ? <div>{s.error}</div> : null}
        </Notice>
      ) : s.error ? (
        <Notice tone={s.status === "failed" ? "err" : "warn"}>{s.error}</Notice>
      ) : null}
      {s.status === "duplicate_file" ? (
        <Notice tone="warn" title="This exact file was uploaded before">
          {s.same_file_as ? (
            <>
              Same file as <Link href={`/scans/${s.same_file_as}`}>{s.same_file_number}</Link>.{" "}
            </>
          ) : null}
          {s.same_file_workslips.length ? (
            <>Already attached to {s.same_file_workslips.join(", ")}. </>
          ) : null}
          It was not read. Read it anyway under More, split it by hand, or delete it.
        </Notice>
      ) : s.same_file_as || s.same_file_workslips.length ? (
        <Notice tone="plain" title="Uploaded again on purpose">
          {s.same_file_as ? (
            <>
              Same file as <Link href={`/scans/${s.same_file_as}`}>{s.same_file_number}</Link>.{" "}
            </>
          ) : null}
          {s.same_file_workslips.length ? <>Also attached to {s.same_file_workslips.join(", ")}. </> : null}
          Drafts for tickets that already have workslips are flagged as possible duplicates.
        </Notice>
      ) : null}
      {s.reading_note ? <Notice tone="plain">{s.reading_note}</Notice> : null}
      {s.status === "closed" ? (
        <Notice tone="plain" title="Closed">
          {s.close_reason ?? "No reason given."} Drafts made from it are not affected.
        </Notice>
      ) : null}

      <div className="scan-review">
        <section className="scan-review-image" aria-label="Scanned file">
          {s.work_kind === "pdf" ? (
            <iframe className="scan-viewer" src={viewerSrc} title={`${s.number}: scanned pages`} />
          ) : (
            <div className="scan-image-frame">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={viewerSrc} alt={`${s.number}: the photographed ticket`} />
            </div>
          )}
          <span className="meta">
            {s.rotation ? `Turned ${s.rotation}° before upload. ` : ""}The original is kept unchanged.
          </span>
        </section>

        <div className="stack">
          <section className="card flush" aria-labelledby="tickets-h">
            <div className="card-header">
              <h2 id="tickets-h">Tickets ({drafts.length})</h2>
            </div>
            {drafts.length === 0 ? (
              <p className="card-note small">
                {busy ? "No tickets yet." : "No drafts yet. Split the scan into tickets below."}
              </p>
            ) : (
              <div className="table-wrap">
                <table className="dense">
                  <thead>
                    <tr>
                      <th scope="col">#</th>
                      <th scope="col">Pages</th>
                      <th scope="col">Workslip</th>
                      <th scope="col">Ticket</th>
                      <th scope="col">Truck</th>
                      <th scope="col">Read by</th>
                      <th scope="col">Flags</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {drafts.map((t) => (
                      <tr key={t.id}>
                        <td>{t.seq}</td>
                        <td title={t.region ?? undefined}>
                          {t.file_id ? (
                            <a href={`/api/files/${t.file_id}`} target="_blank" rel="noopener">
                              {formatPages(t.pages)}
                            </a>
                          ) : (
                            formatPages(t.pages)
                          )}
                        </td>
                        <td>
                          {t.workslip_id ? (
                            <Link
                              href={
                                t.workslip_status === "draft" || t.workslip_status === "needs_correction"
                                  ? `/workslips/${t.workslip_id}/edit`
                                  : `/workslips/${t.workslip_id}`
                              }
                            >
                              {t.workslip_number}
                            </Link>
                          ) : (
                            <Dash />
                          )}
                        </td>
                        <td className="clip-sm">{t.ticket_number ?? <Dash />}</td>
                        <td>{t.unit_number ?? <Dash />}</td>
                        <td>
                          {t.agreement === "both" ? (
                            "Both readers"
                          ) : t.agreement === "one_reader" ? (
                            <Badge tone="warn">One reader</Badge>
                          ) : (
                            <span className="meta">By hand</span>
                          )}
                        </td>
                        <td>{t.origin === "reading" ? <FlagCount flags={t.flags} /> : <Dash />}</td>
                        <td>{t.workslip_status ? <StatusBadge status={t.workslip_status} /> : <Dash />}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {drafts.length ? (
              <p className="card-note meta">
                {open.length} of {drafts.length} still {open.length === 1 ? "a draft" : "drafts"} (
                {STATUS_LABEL.draft.toLowerCase()} or needing correction). Page links open just that
                ticket&apos;s pages, the same file attached to its workslip.
              </p>
            ) : null}
          </section>

          {s.status !== "closed" && !busy ? (
            <section className="card" aria-labelledby="split-h">
              <h2 id="split-h">Split by hand</h2>
              <p className="small">
                {s.work_kind === "pdf"
                  ? "Make one draft per ticket yourself. Each draft gets its own pages attached. Drafts already made from this scan are kept."
                  : "Make one draft per ticket in the photo. Each draft gets the photo attached."}
              </p>
              <ActionForm action={splitScanAction} className="stack-form" aria-label="Split the scan by hand">
                <input type="hidden" name="id" value={s.id} />
                <input type="hidden" name="revision" value={s.revision} />
                {s.work_kind === "pdf" ? (
                  <>
                    <fieldset className="plain-fieldset">
                      <legend className="sr-only">How to split</legend>
                      <label className="check">
                        <input type="radio" name="mode" value="each_page" defaultChecked />
                        <span>One ticket per page ({s.page_count})</span>
                      </label>
                      <label className="check">
                        <input type="radio" name="mode" value="pages" />
                        <span>By the pages I list</span>
                      </label>
                    </fieldset>
                    <TextField
                      name="pages"
                      label="Pages for each ticket"
                      hint="For example 1-2, 3, 4, 4: pages 1 and 2 are one ticket, page 3 is one, page 4 holds two."
                    />
                  </>
                ) : (
                  <>
                    <input type="hidden" name="mode" value="count" />
                    <TextField name="count" label="Tickets in this photo" type="number" defaultValue="1" />
                  </>
                )}
                <div>
                  <SubmitButton pendingLabel="Making drafts…">Make drafts</SubmitButton>
                </div>
              </ActionForm>
            </section>
          ) : null}

          {s.status !== "closed" ? (
            <section className="card" aria-labelledby="more-h">
              <h2 id="more-h">More</h2>
              <div className="row">
                {canRead ? (
                  <ActionButton
                    action={readScanAgainAction}
                    hidden={{ id: s.id, revision: s.revision }}
                    pendingLabel="Queueing…"
                  >
                    {s.ai_requested && s.readings.length ? "Read again" : "Read with AI"}
                  </ActionButton>
                ) : null}
              </div>
              {!busy ? (
                <ActionForm action={closeScanAction} className="stack-form" aria-label="Close this scan">
                  <input type="hidden" name="id" value={s.id} />
                  <input type="hidden" name="revision" value={s.revision} />
                  <TextField
                    name="reason"
                    label="Close this scan"
                    hint="For example: not a ticket, or a copy of a scan already done. Drafts made from it stay."
                  />
                  <div>
                    <SubmitButton variant="secondary" pendingLabel="Closing…">
                      Close scan
                    </SubmitButton>
                  </div>
                </ActionForm>
              ) : null}
            </section>
          ) : (
            <div>
              <ActionButton action={reopenScanAction} hidden={{ id: s.id, revision: s.revision }}>
                Reopen
              </ActionButton>
            </div>
          )}

          <section className="card" aria-labelledby="delete-h">
            <h2 id="delete-h">Delete this scan</h2>
            {blockers.length ? (
              <p className="small">
                It can&apos;t be deleted: {blockers.join(", ")} {blockers.length === 1 ? "was" : "were"} made
                from it or {blockers.length === 1 ? "has" : "have"} its pages attached, so its pages are{" "}
                {blockers.length === 1 ? "that workslip's" : "their"} evidence. Close it instead.
              </p>
            ) : s.status === "reading" ? (
              <p className="small">
                It is being read right now. It can be deleted once the reading finishes.
              </p>
            ) : (
              <>
                <p className="small">
                  Removes the scan and its file for good. What it cost to read stays in this month&apos;s
                  total.
                </p>
                <div>
                  <ActionButton
                    action={deleteScanAction}
                    hidden={{ id: s.id, revision: s.revision }}
                    variant="danger"
                    confirm={`Delete ${s.number} and its file for good? This cannot be undone.`}
                    pendingLabel="Deleting…"
                  >
                    Delete scan
                  </ActionButton>
                </div>
              </>
            )}
          </section>

          {s.readings.length ? (
            <details className="panel">
              <summary>
                Readings ({s.readings.length}) · estimated cost {formatUsd(cost)}
              </summary>
              <div className="panel-body table-wrap">
                <table className="dense">
                  <thead>
                    <tr>
                      <th scope="col">Attempt</th>
                      <th scope="col">Reader</th>
                      <th scope="col">Pages</th>
                      <th scope="col">Result</th>
                      <th scope="col" className="num">
                        Seconds
                      </th>
                      <th scope="col" className="num">
                        Tokens in / out
                      </th>
                      <th scope="col" className="num">
                        Cost
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.readings.map((r, i) => (
                      <tr key={i}>
                        <td>{r.attempt}</td>
                        <td>{r.reader.toUpperCase()}</td>
                        <td>
                          {r.first_page === r.last_page ? r.first_page : `${r.first_page}–${r.last_page}`}
                        </td>
                        <td className="clip" title={r.error ?? undefined}>
                          {r.status === "ok" ? (
                            <Badge tone="ok">✓ Read</Badge>
                          ) : (
                            <Badge tone="err">{r.status}</Badge>
                          )}
                          {r.error ? <span className="meta"> {r.error}</span> : null}
                        </td>
                        <td className="num">{r.seconds}</td>
                        <td className="num">
                          {r.input_tokens ?? "—"} / {r.output_tokens ?? "—"}
                        </td>
                        <td className="num">{formatUsd(r.cost_microusd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="meta">
                  Model: {s.readings.find((r) => r.model)?.model ?? "—"}. Cost is an estimate from the tokens
                  used, in US dollars.
                </p>
              </div>
            </details>
          ) : null}
        </div>
      </div>
    </>
  );
}
