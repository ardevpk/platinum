'use client';

// Wraps a long docs table (see lib/remark-expandable-tables). Collapsed by
// default: the clip caps the height (CSS max-height) so the last row fades and
// blurs out, with a down-chevron to reveal the rest. Purely presentational —
// the table is server-rendered and passed as children, so no hydration risk.
import { useState, type ReactNode } from 'react';

export function ExpandableTable({
  rows,
  children,
}: {
  rows?: string | number;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const total = Number(rows) || 0;

  return (
    <div className={`pt-xtable ${open ? 'is-open' : 'is-collapsed'}`}>
      <div className="pt-xtable-clip">{children}</div>
      <button
        type="button"
        className="pt-xtable-toggle"
        aria-expanded={open}
        aria-label={open ? 'Collapse table' : `Show all ${total} rows`}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="pt-xtable-chev" aria-hidden="true" />
      </button>
    </div>
  );
}

export default ExpandableTable;
