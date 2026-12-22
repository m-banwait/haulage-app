"use client";

import { AlertCircle, CheckCircle2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useRef, useState, useTransition, type FormEvent } from "react";
import type { ActionResult, FormAction } from "@/server/action";

interface PreviewRow {
  line: number;
  kind: string;
  reference: string;
  date: string;
  description: string;
  base: number;
  tax: number;
  status: "new" | "already" | "error";
  message: string | null;
}

interface Preview {
  fileName: string;
  rows: PreviewRow[];
  headerErrors: string[];
  previous: { imported_at: string; rows_added: number } | null;
  counts: { new: number; already: number; error: number };
}

const STATUS: Record<PreviewRow["status"], { cls: string; label: string }> = {
  new: { cls: "ok", label: "✓ New" },
  already: { cls: "", label: "Already recorded" },
  error: { cls: "err", label: "✕ Error" },
};

const money = new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" });

/**
 * T06 · Outside entries from a CSV (for example an export from the accounting system). Nothing is
 * saved until "Import" is pressed; a file with any error row is refused whole, and importing the
 * same file again adds nothing.
 */
export function OutsideImport({
  periodId,
  preview: previewAction,
  commit,
  template,
  columns,
}: {
  periodId: string;
  preview: FormAction;
  commit: FormAction;
  template: string;
  columns: readonly string[];
}) {
  const router = useRouter();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [checked, setChecked] = useState<{ text: string; fileName: string } | null>(null);
  const [result, setResult] = useState<ActionResult | null>(null);
  const [requestKey, setRequestKey] = useState(() =>
    typeof crypto !== "undefined" ? crypto.randomUUID() : "",
  );
  const [pending, start] = useTransition();
  const fileRef = useRef<HTMLInputElement>(null);
  const ids = useId();

  function runPreview(fd: FormData, afterCommit?: ActionResult) {
    fd.set("period_id", periodId);
    start(async () => {
      let r: ActionResult;
      try {
        r = await previewAction(fd);
      } catch {
        r = { ok: false, message: "The server could not be reached. Try again." };
      }
      if (r.ok && r.data?.preview) {
        setPreview(r.data.preview as Preview);
        setChecked({ text: String(r.data.text ?? ""), fileName: String(r.data.fileName ?? "") });
        setResult(afterCommit ?? null);
      } else {
        setPreview(null);
        setChecked(null);
        setResult(r);
      }
    });
  }

  function onCheck(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData();
    const file = fileRef.current?.files?.[0];
    if (file) fd.set("file", file);
    setRequestKey(crypto.randomUUID());
    runPreview(fd);
  }

  function onCommit() {
    if (!checked) return;
    const fd = new FormData();
    fd.set("period_id", periodId);
    fd.set("text", checked.text);
    fd.set("file_name", checked.fileName);
    fd.set("requestKey", requestKey);
    start(async () => {
      let r: ActionResult;
      try {
        r = await commit(fd);
      } catch {
        r = {
          ok: false,
          message: "The server could not be reached. Press Import again — it will not add entries twice.",
        };
      }
      if (r.ok) {
        setRequestKey(crypto.randomUUID());
        const again = new FormData();
        again.set("text", checked.text);
        again.set("file_name", checked.fileName);
        runPreview(again, r);
        router.refresh();
      } else {
        setResult(r);
      }
    });
  }

  const blocking = preview?.headerErrors.filter((h) => !h.startsWith("Unknown")) ?? [];
  const canImport = preview && preview.counts.new > 0 && preview.counts.error === 0 && blocking.length === 0;

  return (
    <div className="stack" style={{ gap: 14 }}>
      <form className="stack-form" onSubmit={onCheck} aria-label="Import outside entries from a CSV file">
        <div className="field">
          <label htmlFor={`${ids}-file`}>CSV file</label>
          <input
            id={`${ids}-file`}
            ref={fileRef}
            type="file"
            name="file"
            accept=".csv,text/csv"
            aria-describedby={`${ids}-hint`}
            onChange={() => {
              setPreview(null);
              setResult(null);
            }}
          />
          <span className="hint" id={`${ids}-hint`}>
            Columns: {columns.join(", ")}. Amounts in dollars. Each entry still needs a tax reviewer to accept
            it.
          </span>
        </div>
        <div className="form-actions">
          <button className="btn" type="submit" disabled={pending}>
            {pending && !preview ? "Checking…" : "Check file"}
          </button>
          <a
            className="btn btn-ghost"
            href={`data:text/csv;charset=utf-8,${encodeURIComponent(template)}`}
            download="outside-entries-template.csv"
          >
            Download template
          </a>
        </div>
      </form>

      <div aria-live="polite">
        {result ? (
          <div className={`notice ${result.ok ? "ok" : "err"}`} role={result.ok ? "status" : "alert"}>
            {result.ok ? <CheckCircle2 size={18} aria-hidden /> : <AlertCircle size={18} aria-hidden />}
            <div>
              {result.message}
              {!result.ok && result.fieldErrors?.file ? <div>{result.fieldErrors.file}</div> : null}
            </div>
          </div>
        ) : null}
      </div>

      {preview ? (
        <section className="stack" aria-labelledby={`${ids}-preview`} style={{ gap: 10 }}>
          <div className="card-header">
            <div>
              <h3 id={`${ids}-preview`}>Preview</h3>
              <p className="meta">
                {preview.fileName} · {preview.rows.length} row{preview.rows.length === 1 ? "" : "s"}
              </p>
            </div>
            <div className="badge-row">
              <span className="badge ok">{preview.counts.new} new</span>
              <span className="badge">{preview.counts.already} already recorded</span>
              <span className="badge err">{preview.counts.error} with errors</span>
            </div>
          </div>
          {preview.headerErrors.map((h) => (
            <div key={h} className={`notice ${h.startsWith("Unknown") ? "warn" : "err"}`}>
              <AlertCircle size={18} aria-hidden />
              <div>{h}</div>
            </div>
          ))}
          {preview.previous ? (
            <div className="notice info">
              <AlertCircle size={18} aria-hidden />
              <div>
                This exact file was imported before ({preview.previous.rows_added} entr
                {preview.previous.rows_added === 1 ? "y" : "ies"} added). Importing it again adds nothing.
              </div>
            </div>
          ) : null}
          {preview.counts.error > 0 ? (
            <div className="notice err">
              <AlertCircle size={18} aria-hidden />
              <div>
                Fix the rows with errors in the file and check it again. Nothing is imported until every row
                is valid.
              </div>
            </div>
          ) : null}
          {preview.rows.length > 0 ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col" className="num">
                      Row
                    </th>
                    <th scope="col">Result</th>
                    <th scope="col">Kind</th>
                    <th scope="col">Reference</th>
                    <th scope="col">Date</th>
                    <th scope="col">Description</th>
                    <th scope="col" className="num">
                      Before tax
                    </th>
                    <th scope="col" className="num">
                      GST/HST
                    </th>
                    <th scope="col">Problem</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((r) => (
                    <tr key={r.line}>
                      <td className="num">{r.line}</td>
                      <td>
                        <span className={`badge ${STATUS[r.status].cls}`}>{STATUS[r.status].label}</span>
                      </td>
                      <td>{r.kind || "—"}</td>
                      <td>{r.reference || "—"}</td>
                      <td className="nowrap">{r.date || "—"}</td>
                      <td>{r.description || "—"}</td>
                      <td className="num">{money.format(r.base / 100)}</td>
                      <td className="num">{money.format(r.tax / 100)}</td>
                      <td
                        className="small"
                        style={{ color: r.status === "error" ? "var(--err-fg)" : undefined }}
                      >
                        {r.message ?? <span className="muted">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          <div className="form-actions">
            <button
              className="btn btn-primary"
              type="button"
              onClick={onCommit}
              disabled={pending || !canImport}
            >
              {pending
                ? "Working…"
                : `Import ${preview.counts.new} new entr${preview.counts.new === 1 ? "y" : "ies"}`}
            </button>
            <span className="meta">Rows already recorded are skipped.</span>
          </div>
        </section>
      ) : null}
    </div>
  );
}
