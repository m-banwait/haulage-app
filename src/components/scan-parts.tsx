import { SCAN_STATUS_LABEL, type ScanStatus } from "@/domain/scans";
import type { ScanFlag } from "@/domain/scanMatching";

const TONE: Record<ScanStatus, { cls: string; symbol: string }> = {
  queued: { cls: "info", symbol: "◔" },
  reading: { cls: "info", symbol: "◔" },
  ready: { cls: "warn", symbol: "!" },
  failed: { cls: "err", symbol: "✕" },
  manual: { cls: "warn", symbol: "✎" },
  duplicate_file: { cls: "err", symbol: "=" },
  closed: { cls: "", symbol: "—" },
};

export function ScanStatusBadge({ status, openDrafts }: { status: ScanStatus; openDrafts?: number }) {
  const done = status === "ready" && openDrafts === 0;
  const t = done ? { cls: "ok", symbol: "✓" } : TONE[status];
  return (
    <span className={`badge ${t.cls}`}>
      <span aria-hidden>{t.symbol}</span>
      {done ? "All drafts checked" : SCAN_STATUS_LABEL[status]}
    </span>
  );
}

export function FlagCount({ flags }: { flags: ScanFlag[] }) {
  const err = flags.filter((f) => f.level === "err").length;
  const warn = flags.filter((f) => f.level === "warn").length;
  if (!err && !warn) return <span className="badge ok">✓ No flags</span>;
  return (
    <>
      {err ? <span className="badge err">! {err} to read from the image</span> : null}
      {err && warn ? " " : null}
      {warn ? <span className="badge warn">{warn} to check</span> : null}
    </>
  );
}

export function formatPages(pages: number[]): string {
  if (pages.length === 1) return `p. ${pages[0]}`;
  const sorted = [...pages].sort((a, b) => a - b);
  const contiguous = sorted.every((p, i) => i === 0 || p === sorted[i - 1]! + 1);
  return contiguous ? `pp. ${sorted[0]}–${sorted[sorted.length - 1]}` : `pp. ${sorted.join(", ")}`;
}
