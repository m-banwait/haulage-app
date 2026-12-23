"use client";

import { useState, type ReactNode } from "react";

/**
 * A <details> panel that starts open or closed and then keeps whatever the person chose, even when
 * the page's data is re-read after a form inside it is saved. A plain `open={…}` worked out from the
 * data would close the panel (and hide the form's confirmation) as soon as the data changed.
 */
export function Disclosure({
  initiallyOpen,
  summary,
  className = "panel",
  children,
}: {
  initiallyOpen: boolean;
  summary: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details className={className} open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{summary}</summary>
      {children}
    </details>
  );
}
