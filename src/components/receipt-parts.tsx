import { COLLECTION_LABEL, type CollectionStatus } from "@/domain/receipts";

/** Receipt status: posted (fully applied or with money left) or reversed. Symbols plus text. */
export function ReceiptStatusBadge({
  status,
  unapplied,
}: {
  status: "posted" | "reversed";
  unapplied: number;
}) {
  if (status === "reversed") {
    return (
      <span className="badge err">
        <span aria-hidden>↺</span>
        Reversed
      </span>
    );
  }
  return unapplied > 0 ? (
    <span className="badge warn">
      <span aria-hidden>◐</span>
      Money to apply
    </span>
  ) : (
    <span className="badge ok">
      <span aria-hidden>✓</span>
      Fully applied
    </span>
  );
}

const COLLECTION_STYLE: Record<CollectionStatus, { cls: string; symbol: string }> = {
  paid: { cls: "ok", symbol: "✓" },
  partly_paid: { cls: "warn", symbol: "◐" },
  unpaid: { cls: "", symbol: "○" },
};

/** Customer payment status of a ticket or invoice. Separate from work approval and payee status. */
export function CollectionBadge({
  status,
  overdue = false,
}: {
  status: CollectionStatus;
  overdue?: boolean;
}) {
  const s = COLLECTION_STYLE[status];
  return (
    <span className="badge-row">
      <span className={`badge ${s.cls}`}>
        <span aria-hidden>{s.symbol}</span>
        {COLLECTION_LABEL[status]}
      </span>
      {overdue ? (
        <span className="badge err">
          <span aria-hidden>!</span>
          Overdue
        </span>
      ) : null}
    </span>
  );
}
