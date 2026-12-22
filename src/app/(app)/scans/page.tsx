import { Camera, Plus } from "lucide-react";
import Link from "next/link";
import { listScans, readingState, scanView, type ScanView } from "@/domain/scans";
import { formatDateTime } from "@/lib/dates";
import { ScanStatusBadge } from "@/components/scan-parts";
import { Dash, EmptyState, Forbidden, Notice, PageHeader, Tabs, withParams } from "@/components/ui";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Scans" };

const VIEWS: Array<{ key: ScanView; label: string }> = [
  { key: "to_check", label: "To check" },
  { key: "in_progress", label: "Being read" },
  { key: "done", label: "Done" },
  { key: "all", label: "All" },
];

export default async function ScansPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!can(ctx, "workslip.enter")) return <Forbidden what="scanned tickets" />;
  const params = await readParams(searchParams);
  const view = (VIEWS.find((v) => v.key === params.view)?.key ?? "to_check") as ScanView;
  const [rows, state] = await Promise.all([listScans(ctx), readingState(ctx)]);
  const counts = Object.fromEntries(
    VIEWS.map((v) => [
      v.key,
      v.key === "all" ? rows.length : rows.filter((r) => scanView(r) === v.key).length,
    ]),
  ) as Record<ScanView, number>;
  const shown = view === "all" ? rows : rows.filter((r) => scanView(r) === view);

  return (
    <>
      <PageHeader
        title="Scans"
        subtitle="Scanned and photographed tickets. Each ticket becomes a draft workslip to check against the image; nothing is approved without a person."
        actions={
          <Link className="btn btn-primary" href="/scans/new">
            <Plus size={16} aria-hidden /> Scan or upload tickets
          </Link>
        }
      />
      {params.deleted && /^[A-Z]+-\d+$/.test(params.deleted) ? (
        <div role="status">
          <Notice tone="ok">{params.deleted} deleted.</Notice>
        </div>
      ) : null}
      <Notice tone={state.willRead && state.readerWorking ? "info" : "plain"}>
        {state.message}
        {can(ctx, "company.configure") ? (
          <>
            {" "}
            <Link href="/settings/scanning">Scanning settings</Link>
          </>
        ) : null}
      </Notice>
      <Tabs
        current={view}
        tabs={VIEWS.map((v) => ({
          key: v.key,
          label: v.label,
          count: counts[v.key],
          href: withParams("/scans", params, { view: v.key === "to_check" ? null : v.key, deleted: null }),
        }))}
      />
      <section className="card flush" aria-label="Scans">
        {shown.length === 0 ? (
          rows.length === 0 ? (
            <EmptyState
              title="No scans yet"
              action={
                <Link className="btn btn-primary" href="/scans/new">
                  <Camera size={16} aria-hidden /> Scan or upload tickets
                </Link>
              }
            >
              Upload a PDF from the office scanner or take photos with a phone. A PDF can hold many tickets.
            </EmptyState>
          ) : (
            <EmptyState title="Nothing here" action={<Link href="/scans?view=all">Show all scans</Link>} />
          )
        ) : (
          <div className="table-wrap tall dense-wrap">
            <table className="dense">
              <thead>
                <tr>
                  <th scope="col">Scan</th>
                  <th scope="col">Uploaded</th>
                  <th scope="col">File</th>
                  <th scope="col" className="num">
                    Pages
                  </th>
                  <th scope="col" className="num">
                    Drafts
                  </th>
                  <th scope="col" className="num">
                    Still open
                  </th>
                  <th scope="col" className="num">
                    Flagged
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">Note</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/scans/${r.id}`}>{r.number}</Link>
                    </td>
                    <td
                      className="clip-sm"
                      title={`${formatDateTime(r.created_at, ctx.timezone)} · ${r.uploaded_by_name}`}
                    >
                      {formatDateTime(r.created_at, ctx.timezone)}
                    </td>
                    <td className="clip" title={r.original_name}>
                      {r.capture === "camera" ? <span className="meta">Photo · </span> : null}
                      {r.original_name}
                    </td>
                    <td className="num">{r.page_count}</td>
                    <td className="num">{r.drafts || <Dash />}</td>
                    <td className="num">{r.open_drafts || <Dash />}</td>
                    <td className="num">{r.flagged || <Dash />}</td>
                    <td>
                      <ScanStatusBadge status={r.status} openDrafts={r.open_drafts} />
                    </td>
                    <td className="clip" title={r.error ?? undefined}>
                      {r.error ? <span className="warn-text">{r.error}</span> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
