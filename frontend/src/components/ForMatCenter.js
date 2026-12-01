/**
 * The section a requisition item is for (2026-12-01). Workshop orders are
 * raised under "Workshop" but each item is for F1, F2, CENTRAL STORES,
 * Admin…; the clerk names it per item (RequisitionItems.ForMatCenter).
 */
import React from 'react';

const style = {
  display: 'inline-block', fontSize: 11, fontWeight: 700, padding: '1px 7px', borderRadius: 10,
  background: '#ede9fe', color: '#5b21b6', whiteSpace: 'nowrap',
};

/** Table cell content: the Mat Centre the item is for, or a dash. */
export function ForMatCenterCell({ item }) {
  if (!item?.ForMatCenter) return <span style={{ color: '#9ca3af' }}>—</span>;
  return <span style={style} title="The section this item is for">{item.ForMatCenter}</span>;
}

/** Small tag under an item name, for tables without a "For" column. */
export function ForMatCenterNote({ item }) {
  if (!item?.ForMatCenter) return null;
  return (
    <div style={{ marginTop: 2 }}>
      <span style={style} title="The section this item is for">For {item.ForMatCenter}</span>
    </div>
  );
}

/** True when any item in the list names a section — show the column only then. */
export const anyForMatCenter = (items) => (items || []).some((i) => i?.ForMatCenter);
