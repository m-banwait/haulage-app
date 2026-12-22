import { ExternalLink } from "lucide-react";
import Link from "next/link";
import { attachScanAction } from "@/app/actions/scans";
import type { ScanOrigin } from "@/domain/scans";
import { FIELD_LABEL, SCAN_FIELDS } from "@/domain/scanReading";
import type { FieldSuggestion } from "@/domain/scanCompare";
import type { DuplicateMatch } from "@/domain/workslips";
import { ActionButton } from "@/components/forms";
import { formatPages } from "@/components/scan-parts";
import { Badge } from "@/components/ui";

const STATUS_TEXT: Record<FieldSuggestion["status"], { label: string; tone?: "ok" | "warn" | "err" }> = {
  agreed: { label: "Same", tone: "ok" },
  unclear: { label: "Unclear", tone: "warn" },
  one_reader: { label: "One reader", tone: "warn" },
  conflict: { label: "Differ", tone: "err" },
  blank: { label: "Blank" },
};

function shown(r: FieldSuggestion["a"]): string {
  if (!r || r.legibility === "blank") return "—";
  const t = r.text ?? r.value ?? "";
  return r.legibility === "unclear" ? `${t} (?)` : t || "—";
}

/** The scanned pages of this ticket, shown beside the draft (S03). */
export function ScanViewer({ origin }: { origin: ScanOrigin }) {
  const t = origin.ticket;
  const fileId = t.file_id ?? origin.work_file_id;
  const isPdf =
    (origin.ticket_file_type ?? (origin.work_kind === "pdf" ? "application/pdf" : "")) === "application/pdf";
  return (
    <section className="scan-review-image" aria-label="The scanned ticket">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span className="small">
          <Link href={`/scans/${origin.submission_id}`}>{origin.submission_number}</Link> · ticket {t.seq} ·{" "}
          {formatPages(t.pages)} of {origin.page_count}
          {t.region ? ` · ${t.region}` : ""}
        </span>
        <span className="row" style={{ gap: 8 }}>
          <a className="small" href={`/api/files/${fileId}`} target="_blank" rel="noopener">
            <ExternalLink size={13} aria-hidden /> Open larger
          </a>
          <a className="small" href={`/api/files/${origin.original_file_id}`} target="_blank" rel="noopener">
            Original file
          </a>
        </span>
      </div>
      {isPdf ? (
        <iframe
          className="scan-viewer"
          src={`/api/files/${fileId}`}
          title={`Scanned ticket, ${formatPages(t.pages)}`}
        />
      ) : (
        <div className="scan-image-frame">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`/api/files/${fileId}`} alt={`Scanned ticket from ${origin.submission_number}`} />
        </div>
      )}
    </section>
  );
}

/** What the readers saw, the flags to check, and the way to the next ticket. */
export function ScanChecks({
  origin,
  workslipId,
  duplicates,
}: {
  origin: ScanOrigin;
  workslipId: string;
  duplicates: DuplicateMatch[];
}) {
  const t = origin.ticket;
  const fields = t.suggestion.fields ?? {};
  const flags = t.flags.filter((f) => f.level !== "info");
  const info = t.flags.filter((f) => f.level === "info");
  const rows = SCAN_FIELDS.filter((f) => fields[f.key] && fields[f.key]!.status !== "blank");
  const sameRef = duplicates.filter((d) => d.match_type === "same_reference" && d.id !== workslipId);
  return (
    <section className="card stack" aria-labelledby="scan-checks-h">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h2 id="scan-checks-h" style={{ margin: 0 }}>
          {t.origin === "reading" ? "Check against the image" : "Fill in from the image"}
        </h2>
        {t.origin === "reading" ? (
          t.agreement === "both" ? (
            <Badge>Read by both readers</Badge>
          ) : (
            <Badge tone="warn">Only one reader found this ticket</Badge>
          )
        ) : (
          <Badge>Split by hand</Badge>
        )}
      </div>
      {t.origin === "reading" ? (
        <p className="small muted" style={{ margin: 0 }}>
          The readers&apos; values are suggestions. Where they differ or a value was unclear, the field was
          left for you to read. A truck, customer or driver is filled in only when it matches your records
          exactly.
        </p>
      ) : null}
      {flags.length ? (
        <ul className="scan-flags" aria-label="Things to check">
          {flags.map((f, i) => (
            <li key={i} className={f.level === "err" ? "flag-err" : "flag-warn"}>
              <span aria-hidden>{f.level === "err" ? "!" : "•"}</span>
              <span>
                {f.field !== "ticket" ? <span className="flag-field">{FIELD_LABEL[f.field]}: </span> : null}
                {f.message}
              </span>
            </li>
          ))}
        </ul>
      ) : t.origin === "reading" ? (
        <p className="small" style={{ margin: 0 }}>
          <Badge tone="ok">✓ No flags</Badge> Still compare each value with the image.
        </p>
      ) : null}
      {info.length ? (
        <ul className="scan-flags meta" aria-label="Notes">
          {info.map((f, i) => (
            <li key={i}>
              <span aria-hidden>·</span>
              <span>{f.message}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {sameRef.length && t.file_id ? (
        <div className="stack" style={{ gap: 6 }}>
          {sameRef.slice(0, 3).map((d) => (
            <div key={d.id} className="row" style={{ gap: 8 }}>
              <span className="small">
                Same ticket number as <Link href={`/workslips/${d.id}`}>{d.number}</Link>?
              </span>
              <ActionButton
                action={attachScanAction}
                hidden={{ scan_ticket_id: t.id, workslip_id: d.id }}
                small
                pendingLabel="Attaching…"
              >
                Attach these pages to {d.number}
              </ActionButton>
            </div>
          ))}
          <span className="meta">
            Then mark this draft as a duplicate on <Link href={`/workslips/${workslipId}`}>its page</Link>.
          </span>
        </div>
      ) : null}
      {rows.length ? (
        <details className="panel">
          <summary>What each reader saw ({rows.length} fields)</summary>
          <div className="panel-body table-wrap">
            <table className="dense">
              <thead>
                <tr>
                  <th scope="col">Field</th>
                  <th scope="col">Reader A</th>
                  <th scope="col">Reader B</th>
                  <th scope="col">Suggested</th>
                  <th scope="col">Result</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((f) => {
                  const s = fields[f.key]!;
                  const st = STATUS_TEXT[s.status];
                  return (
                    <tr key={f.key}>
                      <td>{f.label}</td>
                      <td className="clip-sm" title={shown(s.a)}>
                        {shown(s.a)}
                      </td>
                      <td className="clip-sm" title={shown(s.b)}>
                        {shown(s.b)}
                      </td>
                      <td className="clip-sm" title={s.value ?? undefined}>
                        {s.status === "conflict" ? (
                          <span className="meta">Read it yourself</span>
                        ) : (
                          (s.value ?? s.text ?? "—")
                        )}
                      </td>
                      <td>
                        <Badge tone={st.tone}>{st.label}</Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
    </section>
  );
}

/** The next draft from the same scan that still needs checking, after this one. */
export function nextScanTicket(origin: ScanOrigin, workslipId: string) {
  const open = origin.siblings.filter((s) => s.status === "draft" || s.status === "needs_correction");
  const me = origin.siblings.find((s) => s.workslip_id === workslipId);
  const after = open.find((s) => me && s.seq > me.seq && s.workslip_id !== workslipId);
  const before = open.find((s) => s.workslip_id !== workslipId);
  return after ?? before ?? null;
}
