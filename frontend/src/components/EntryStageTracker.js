import React from 'react';

// Where a delivery is in its journey, built from the traceability report
// (GET /reports/traceability/:entryNo). Factory deliveries go Gate →
// Weighbridge → QA → Ops Manager → GRN → Director approval; Central Store
// deliveries skip QA and the Ops Manager.

const STAGES = {
  gate:     { label: 'Gate',                 done: ['GateReceived'] },
  weigh:    { label: 'Weighbridge',          done: ['WeighbridgeCompleted', 'CentralStoreReceived'] },
  qa:       { label: 'QA inspection',        done: ['QAAccepted', 'QARejected'] },
  ops:      { label: 'Ops Manager approval', done: ['OpsManagerApproved'] },
  grn:      { label: 'GRN (Stores)',         done: ['GRNCreated'] },
  director: { label: 'Director approval',    done: [] },
};

// Entry status → the stage it is waiting on.
const WAITING_ON = {
  GateReceived: 'weigh', WeighbridgePending: 'weigh',
  WeighbridgeCompleted: 'qa', QAPending: 'qa', QAInProgress: 'qa', Quarantine: 'qa', QARejected: 'qa',
  QAAccepted: 'ops',
  OpsManagerApproved: 'grn', CentralStoreReceived: 'grn', RoutingPending: 'grn',
  GRNCreated: 'director', Closed: 'director',
};

const COLORS = {
  done: 'var(--success)', current: 'var(--primary)', failed: 'var(--danger)',
  queried: 'var(--warning)', skipped: 'var(--gray-300)', todo: 'var(--gray-300)', unknown: 'var(--gray-300)',
};

const fmt = (d) => (d ? new Date(d).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

function ago(d) {
  if (!d) return '';
  const mins = Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 60000));
  if (mins < 60) return `${mins} min`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs} h`;
  return `${Math.round(hrs / 24)} days`;
}

function isCentralStore(data) {
  const e = data.entry;
  return e.Destination === 'CentralStore' || e.Status === 'CentralStoreReceived'
    || data.statusHistory.some((h) => h.ToStatus === 'CentralStoreReceived');
}

/** What finished a stage (when, by whom, a short note), or null if nothing shows it happened. */
function evidence(key, data) {
  const e = data.entry;
  const hist = data.statusHistory.filter((h) => h.EntityType === 'DeliveryEntry' && STAGES[key].done.includes(h.ToStatus));
  const h = hist[hist.length - 1];
  const fromHist = h ? { at: h.ChangedAt, by: h.ChangedByName } : null;
  switch (key) {
    case 'gate':
      return { at: e.CreatedAt, by: e.CreatedByName, note: e.VehicleRegNo };
    case 'weigh': {
      const w = data.weighings || [];
      if (!w.length && !fromHist) return null;
      const tickets = [...new Set(w.map((x) => x.TicketNo).filter(Boolean))].join(', ');
      return { at: fromHist?.at || w[0]?.WeighmentDate || w[0]?.CreatedAt, by: w[0]?.OperatorName || fromHist?.by,
        note: [tickets && `Ticket ${tickets}`, e.NetWeight != null && `${Number(e.NetWeight).toLocaleString()} kg`].filter(Boolean).join(' · ') };
    }
    case 'qa': {
      const q = data.qaInspection;
      if (!q && !fromHist) return null;
      return { at: fromHist?.at || q?.ApprovedAt || q?.CreatedAt, by: q?.InspectorName || fromHist?.by,
        note: q ? `${q.InspectionNo} · ${q.OverallStatus}` : '' };
    }
    case 'ops':
      return fromHist;
    case 'grn': {
      const g = data.grns[0];
      const no = e.BusyGRNNo || g?.GRNNo;
      if (!no && !fromHist) return null;
      return { at: fromHist?.at || e.BusyGRNLinkedAt || g?.ReceivedAt, by: fromHist?.by || g?.ReceivedByName, note: no || '' };
    }
    default:
      return null;
  }
}

export function buildStages(data) {
  const e = data.entry;
  const keys = isCentralStore(data)
    ? ['gate', 'weigh', 'grn', 'director']
    : ['gate', 'weigh', 'qa', 'ops', 'grn', 'director'];
  let waitIdx = keys.indexOf(WAITING_ON[e.Status] || 'weigh');
  if (waitIdx < 0) waitIdx = keys.indexOf('grn');

  const a = data.grnApproval;
  const lastChange = data.statusHistory.length ? data.statusHistory[data.statusHistory.length - 1].ChangedAt : e.CreatedAt;

  return keys.map((key, i) => {
    const stage = { key, label: STAGES[key].label, state: 'todo' };
    if (key === 'director') {
      if (i > waitIdx) return stage;
      if (!a) return { ...stage, state: 'unknown', note: 'No GRN approval record yet' };
      if (a.Status === 'Approved') return { ...stage, state: 'done', at: a.ApprovedAt, by: a.ApprovedByName, note: a.GrnNo };
      if (a.Status === 'Queried') return { ...stage, state: 'queried', at: a.QueriedAt, by: a.QueriedByName, note: `Queried: ${a.QueryReason || ''}`.trim() };
      const seen = a.ResubmittedAt || a.FirstSeenAt;
      const since = seen && new Date(seen) > new Date(lastChange) ? seen : lastChange;
      return { ...stage, state: 'current', since, note: `${a.GrnNo} pending` };
    }
    if (i < waitIdx) {
      const ev = evidence(key, data);
      return ev ? { ...stage, state: 'done', ...ev } : { ...stage, state: 'skipped', note: 'Skipped' };
    }
    if (i === waitIdx) {
      if (e.Status === 'QARejected') return { ...stage, state: 'failed', ...evidence('qa', data) };
      return { ...stage, state: 'current', since: lastChange };
    }
    return stage;
  });
}

export default function EntryStageTracker({ data }) {
  const e = data.entry;
  const stages = buildStages(data);
  const cancelled = e.Status === 'Cancelled';
  const now = stages.find((s) => ['current', 'failed', 'queried'].includes(s.state));
  const complete = !cancelled && stages.every((s) => ['done', 'skipped'].includes(s.state));

  let headline;
  if (cancelled) headline = <span style={{ color: 'var(--danger)' }}>Cancelled</span>;
  else if (complete) headline = <span style={{ color: 'var(--success)' }}>Complete — all stages done</span>;
  else if (now?.state === 'failed') headline = <span style={{ color: 'var(--danger)' }}>Rejected at {now.label}</span>;
  else if (now?.state === 'queried') headline = <span style={{ color: '#b45309' }}>Queried at {now.label}</span>;
  else if (now) headline = <>Waiting on <strong>{now.label}</strong>{now.since && <span className="text-muted"> — {ago(now.since)}</span>}</>;
  else headline = <span className="text-muted">Director approval not recorded for this GRN</span>;

  return (
    <div className="card">
      <div className="flex-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h3 style={{ margin: 0 }}>Stage — {e.EntryNo}</h3>
        <div style={{ fontSize: 15 }}>{headline}</div>
      </div>
      <ol style={{ display: 'flex', flexWrap: 'wrap', listStyle: 'none', padding: 0, margin: '16px 0 0', gap: 0 }}>
        {stages.map((s, i) => {
          const color = COLORS[s.state];
          const filled = ['done', 'failed', 'queried'].includes(s.state);
          return (
            <li key={s.key} style={{ flex: '1 1 140px', minWidth: 140, position: 'relative', padding: '0 8px 12px 0' }}>
              <div style={{ display: 'flex', alignItems: 'center' }}>
                <span style={{
                  width: 26, height: 26, borderRadius: '50%', flex: '0 0 26px', display: 'inline-flex',
                  alignItems: 'center', justifyContent: 'center', fontSize: 13, fontWeight: 700,
                  border: `2px solid ${color}`, background: filled ? color : s.state === 'current' ? 'var(--primary)' : '#fff',
                  color: filled || s.state === 'current' ? '#fff' : 'var(--gray-500)',
                  boxShadow: s.state === 'current' ? '0 0 0 4px rgba(26,115,232,.18)' : 'none',
                }}>
                  {s.state === 'done' ? '✓' : s.state === 'failed' ? '✕' : s.state === 'queried' ? '?' : s.state === 'skipped' ? '–' : i + 1}
                </span>
                {i < stages.length - 1 && (
                  <span style={{ flex: 1, height: 2, marginLeft: 6, background: s.state === 'done' || s.state === 'skipped' ? 'var(--success)' : 'var(--gray-200)' }} />
                )}
              </div>
              <div style={{ marginTop: 6, fontWeight: 600, fontSize: 14, color: s.state === 'todo' || s.state === 'skipped' ? 'var(--gray-500)' : 'var(--gray-900)' }}>
                {s.label}
              </div>
              <div style={{ fontSize: 12, color: 'var(--gray-500)', lineHeight: 1.4 }}>
                {s.state === 'current' && <div style={{ color: 'var(--primary)', fontWeight: 600 }}>In progress{s.since ? ` · ${ago(s.since)}` : ''}</div>}
                {s.state === 'todo' && <div>Not started</div>}
                {s.note && <div style={{ color: s.state === 'failed' ? 'var(--danger)' : undefined }}>{s.note}</div>}
                {s.at && <div>{fmt(s.at)}</div>}
                {s.by && <div>{s.by}</div>}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
