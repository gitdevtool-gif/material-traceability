import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import Select from 'react-select';
import CreatableSelect from 'react-select/creatable';
import api from '../services/api';
import { useAuth } from '../context/AuthContext';
import BusyLoginLink from '../components/BusyLoginLink';

/**
 * Workshop Repairs (2026-12-01) — Workshop items sent outside for repair.
 * Raise → Workshop HOD approves → sent out → repairer confirms + quotes (their
 * link, or staff record it) → Director approves → Procurement raises the LPO
 * in Busy → Workshop records the return. What each person can do comes from
 * the server (GET /workshop-repairs/meta).
 */

const TABS = [
  { key: 'open', label: 'All open', match: (s) => !['Returned', 'Cancelled', 'RejectedByHOD'].includes(s) },
  { key: 'hod', label: 'Awaiting HOD', match: (s) => s === 'PendingHOD' },
  { key: 'send', label: 'To send out', match: (s) => s === 'ApprovedToSend' },
  { key: 'repairer', label: 'With repairer', match: (s) => s === 'SentOut' || s === 'WithRepairer' },
  { key: 'director', label: 'Awaiting Director', match: (s) => s === 'PendingDirector' },
  { key: 'lpo', label: 'Awaiting LPO', match: (s) => s === 'ApprovedForLpo' },
  { key: 'inrepair', label: 'In repair', match: (s) => s === 'InRepair' || s === 'RejectedByDirector' },
  { key: 'closed', label: 'Closed', match: (s) => ['Returned', 'Cancelled', 'RejectedByHOD'].includes(s) },
];

const BADGE = {
  PendingHOD: 'badge-yellow', ApprovedToSend: 'badge-blue', SentOut: 'badge-blue', WithRepairer: 'badge-blue',
  PendingDirector: 'badge-yellow', ApprovedForLpo: 'badge-orange', InRepair: 'badge-purple',
  RejectedByDirector: 'badge-red', RejectedByHOD: 'badge-red', Returned: 'badge-green', Cancelled: 'badge-gray',
};

const STEPS = [
  { key: 'raised', label: 'Raised' },
  { key: 'hod', label: 'HOD approval' },
  { key: 'sent', label: 'Sent out' },
  { key: 'received', label: 'Repairer received' },
  { key: 'quoted', label: 'Quotation' },
  { key: 'director', label: 'Director approval' },
  { key: 'lpo', label: 'LPO in Busy' },
  { key: 'returned', label: 'Returned' },
];
// The step each status is waiting on.
const WAITING = {
  PendingHOD: 'hod', ApprovedToSend: 'sent', SentOut: 'received', WithRepairer: 'quoted',
  PendingDirector: 'director', ApprovedForLpo: 'lpo', InRepair: 'returned', RejectedByDirector: 'returned',
};

const fmt = (d) => (d ? new Date(d).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' }) : '');
const money = (n) => (n == null ? '—' : `KES ${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const errOf = (e, fallback) => e?.response?.data?.error || fallback;
function ago(d) {
  if (!d) return '';
  const h = (Date.now() - new Date(d).getTime()) / 36e5;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  if (h < 48) return `${Math.round(h)} h`;
  return `${Math.round(h / 24)} days`;
}

const field = { width: '100%', padding: '8px 10px', border: '1px solid var(--gray-300)', borderRadius: 'var(--radius)', fontSize: 14, boxSizing: 'border-box' };
const label = { display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 4, color: 'var(--gray-700)' };

function Modal({ title, onClose, children, width = 860 }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }} style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000,
      display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '4vh 12px', overflowY: 'auto',
    }}>
      <div style={{ background: '#fff', borderRadius: 10, padding: 20, width, maxWidth: '100%', boxSizing: 'border-box' }}>
        <div className="flex-between" style={{ marginBottom: 12, gap: 12 }}>
          <h2 style={{ margin: 0, fontSize: 18 }}>{title}</h2>
          <button type="button" className="btn btn-outline btn-sm" onClick={onClose}>Close</button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ── New repair job ────────────────────────────────────────────────────────────
function NewJobForm({ meta, onCreated, onClose }) {
  const [items, setItems] = useState(null);
  const [form, setForm] = useState({ item: null, qty: 1, unit: 'Pcs', serialNo: '', fault: '', store: null, repairer: null, repairerPhone: '', repairerEmail: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));

  useEffect(() => {
    api.get('/workshop-repairs/item-options').then((r) => setItems(r.data)).catch(() => setItems([]));
  }, []);
  useEffect(() => {
    const ws = (meta.stores || []).find((s) => s.toLowerCase() === 'workshop');
    if (ws) set({ store: { value: ws, label: ws } });
  }, [meta.stores]);

  const itemOptions = useMemo(() => (items || []).map((n) => ({ value: n, label: n, busy: true })), [items]);
  const supplierOptions = useMemo(() => (meta.suppliers || []).map((s) => ({ value: s.SupplierId, label: s.SupplierName, s })), [meta.suppliers]);
  const storeOptions = useMemo(() => (meta.stores || []).map((s) => ({ value: s, label: s })), [meta.stores]);
  const unitOptions = meta.units?.length ? meta.units : ['Pcs', 'Nos', 'Sets', 'Kgs', 'Ltrs', 'Mtrs'];

  const pickRepairer = (opt) => {
    if (!opt) return set({ repairer: null });
    if (opt.__isNew__ || !opt.s) return set({ repairer: { value: null, label: opt.label, typed: true } });
    set({ repairer: opt, repairerPhone: opt.s.WhatsApp || opt.s.Phone || '', repairerEmail: opt.s.Email || '' });
  };

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const r = await api.post('/workshop-repairs', {
        itemName: form.item?.value || '',
        isBusyItem: !!form.item?.busy,
        qty: form.qty, unit: form.unit, serialNo: form.serialNo, fault: form.fault,
        busyStore: form.store?.value || '',
        repairerSupplierId: form.repairer && !form.repairer.typed ? form.repairer.value : null,
        repairerName: form.repairer?.label || '',
        repairerPhone: form.repairerPhone, repairerEmail: form.repairerEmail,
      });
      onCreated(r.data.job);
    } catch (err) {
      setError(errOf(err, 'Could not save the repair job'));
    } finally { setSaving(false); }
  };

  return (
    <Modal title="Send an item for repair" onClose={onClose}>
      <form onSubmit={submit}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 14 }}>
          <div style={{ gridColumn: '1 / -1' }}>
            <span style={label}>Item *</span>
            <CreatableSelect
              options={itemOptions} value={form.item} isClearable isLoading={items === null}
              onChange={(opt) => set({ item: opt ? { ...opt, busy: !opt.__isNew__ && opt.busy } : null })}
              formatCreateLabel={(v) => `Use "${v}" (not in Busy)`}
              placeholder="Search Busy items, or type the item if it is not in Busy…"
            />
            {form.item && !form.item.busy && <div className="text-muted" style={{ fontSize: 12, marginTop: 4 }}>Not a Busy item — fine for repairs; the LPO is raised on “{meta.repairItem}”.</div>}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <div style={{ flex: 1 }}>
              <span style={label}>Quantity *</span>
              <input type="number" min="0.01" step="any" style={field} value={form.qty} onChange={(e) => set({ qty: e.target.value })} />
            </div>
            <div style={{ flex: 1 }}>
              <span style={label}>Unit</span>
              <select style={field} value={form.unit} onChange={(e) => set({ unit: e.target.value })}>
                {unitOptions.map((u) => <option key={u} value={u}>{u}</option>)}
              </select>
            </div>
          </div>
          <div>
            <span style={label}>Serial no. / asset tag / machine</span>
            <input style={field} value={form.serialNo} onChange={(e) => set({ serialNo: e.target.value })} placeholder="e.g. Motor off Seamer 3" />
          </div>
          <div style={{ gridColumn: '1 / -1' }}>
            <span style={label}>Fault — what is wrong *</span>
            <textarea rows={3} style={field} value={form.fault} onChange={(e) => set({ fault: e.target.value })} placeholder="e.g. Burnt winding, motor not starting" />
          </div>
          <div>
            <span style={label}>Repairer *</span>
            <CreatableSelect
              options={supplierOptions} value={form.repairer} isClearable onChange={pickRepairer}
              formatCreateLabel={(v) => `Repairer not in the list: "${v}"`}
              placeholder="Search suppliers, or type a name…"
            />
          </div>
          <div>
            <span style={label}>Busy store for the LPO *</span>
            <Select options={storeOptions} value={form.store} onChange={(opt) => set({ store: opt })} placeholder="Choose the store…" />
          </div>
          <div>
            <span style={label}>Repairer phone / WhatsApp</span>
            <input style={field} value={form.repairerPhone} onChange={(e) => set({ repairerPhone: e.target.value })} placeholder="07…" />
          </div>
          <div>
            <span style={label}>Repairer email</span>
            <input type="email" style={field} value={form.repairerEmail} onChange={(e) => set({ repairerEmail: e.target.value })} placeholder="For the quotation link" />
          </div>
        </div>
        {error && <div className="alert alert-error mt-4">{error}</div>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <button type="button" className="btn btn-outline" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={saving}>{saving ? 'Saving…' : 'Send to Workshop HOD for approval'}</button>
        </div>
      </form>
    </Modal>
  );
}

// ── Steps bar ─────────────────────────────────────────────────────────────────
function Steps({ job }) {
  const closed = ['Returned', 'Cancelled', 'RejectedByHOD'].includes(job.Status);
  const waitIdx = closed ? STEPS.length : STEPS.findIndex((s) => s.key === WAITING[job.Status]);
  const when = {
    raised: job.CreatedAt, hod: job.HodAt, sent: job.SentAt, received: job.ReceivedAt, quoted: job.QuotedAt,
    director: job.DirectorAt, lpo: job.LpoAt, returned: job.ReturnedAt,
  };
  const failedAt = job.Status === 'RejectedByHOD' ? 'hod' : job.Status === 'RejectedByDirector' ? 'director' : null;
  return (
    <ol style={{ display: 'flex', flexWrap: 'wrap', listStyle: 'none', padding: 0, margin: '0 0 16px', rowGap: 10 }}>
      {STEPS.map((s, i) => {
        let state = i < waitIdx ? (when[s.key] ? 'done' : 'skipped') : i === waitIdx ? 'current' : 'todo';
        if (s.key === failedAt) state = 'failed';
        if (job.Status === 'Cancelled' && !when[s.key]) state = 'skipped';
        if (job.Status === 'RejectedByHOD' && i > 1) state = 'skipped';
        const color = { done: 'var(--success)', current: 'var(--primary)', failed: 'var(--danger)', skipped: 'var(--gray-300)', todo: 'var(--gray-300)' }[state];
        return (
          <li key={s.key} style={{ flex: '1 1 100px', minWidth: 100, paddingRight: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center' }}>
              <span style={{
                width: 22, height: 22, flex: '0 0 22px', borderRadius: '50%', border: `2px solid ${color}`,
                background: state === 'done' || state === 'failed' || state === 'current' ? color : '#fff',
                color: state === 'todo' || state === 'skipped' ? 'var(--gray-500)' : '#fff',
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 700,
              }}>{state === 'done' ? '✓' : state === 'failed' ? '✕' : state === 'skipped' ? '–' : i + 1}</span>
              {i < STEPS.length - 1 && <span style={{ flex: 1, height: 2, marginLeft: 4, background: state === 'done' ? 'var(--success)' : 'var(--gray-200)' }} />}
            </div>
            <div style={{ fontSize: 12, fontWeight: 600, marginTop: 4, color: state === 'todo' || state === 'skipped' ? 'var(--gray-500)' : 'var(--gray-900)' }}>{s.label}</div>
            <div style={{ fontSize: 11, color: 'var(--gray-500)' }}>{state === 'current' ? <span style={{ color: 'var(--primary)', fontWeight: 600 }}>Now</span> : fmtDate(when[s.key])}</div>
          </li>
        );
      })}
    </ol>
  );
}

// ── Action panels ─────────────────────────────────────────────────────────────
function Panel({ title, children, tone }) {
  return (
    <div style={{ border: `1px solid ${tone === 'warn' ? 'var(--warning)' : 'var(--gray-200)'}`, background: tone === 'warn' ? '#fffbeb' : 'var(--gray-50)', borderRadius: 'var(--radius)', padding: 14, marginTop: 12 }}>
      <div style={{ fontWeight: 700, marginBottom: 8 }}>{title}</div>
      {children}
    </div>
  );
}

function DecisionPanel({ title, buttons, onDone, needRemarksFor = [], placeholder }) {
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');
  const go = async (b) => {
    if (needRemarksFor.includes(b.key) && remarks.trim().length < 3) { setError(b.remarksHint || 'Give the reason'); return; }
    if (b.confirm && !window.confirm(b.confirm)) return;
    setError(''); setBusy(b.key);
    try { await b.run(remarks.trim()); onDone(); } catch (e) { setError(errOf(e, 'Could not save')); } finally { setBusy(null); }
  };
  return (
    <Panel title={title}>
      <textarea rows={2} style={field} value={remarks} onChange={(e) => setRemarks(e.target.value)} placeholder={placeholder || 'Remarks'} />
      {error && <div className="alert alert-error mt-2">{error}</div>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
        {buttons.map((b) => (
          <button key={b.key} type="button" className={`btn ${b.cls || 'btn-primary'}`} disabled={!!busy} onClick={() => go(b)}>
            {busy === b.key ? 'Saving…' : b.label}
          </button>
        ))}
      </div>
    </Panel>
  );
}

function RepairerLinkPanel({ job, onDone }) {
  const [copied, setCopied] = useState(false);
  const [email, setEmail] = useState(job.RepairerEmail || '');
  const [msg, setMsg] = useState('');
  const copy = async () => {
    try { await navigator.clipboard.writeText(job.repairerLink); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { window.prompt('Copy the link:', job.repairerLink); }
  };
  const wa = `https://wa.me/${job.whatsappNumber || ''}?text=${encodeURIComponent(job.whatsappText || '')}`;
  const sendEmail = async () => {
    setMsg('');
    try { await api.post(`/workshop-repairs/${job.RepairJobId}/resend-link`, { email }); setMsg(`Link emailed to ${email}.`); onDone(); } catch (e) { setMsg(errOf(e, 'Could not email the link')); }
  };
  return (
    <Panel title="Repairer's link — they confirm receipt and send the quotation here">
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <code style={{ fontSize: 12, background: '#fff', border: '1px solid var(--gray-200)', padding: '6px 8px', borderRadius: 6, wordBreak: 'break-all', flex: '1 1 260px' }}>{job.repairerLink}</code>
        <button type="button" className="btn btn-outline btn-sm" onClick={copy}>{copied ? 'Copied ✓' : 'Copy link'}</button>
        <a className="btn btn-success btn-sm" href={wa} target="_blank" rel="noreferrer">Send on WhatsApp</a>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
        <input type="email" style={{ ...field, flex: '1 1 220px', width: 'auto' }} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Repairer email" />
        <button type="button" className="btn btn-outline btn-sm" onClick={sendEmail} disabled={!email}>Email the link</button>
      </div>
      {msg && <div className="text-muted mt-2" style={{ fontSize: 13 }}>{msg}</div>}
    </Panel>
  );
}

function QuoteForm({ job, meta, onDone }) {
  const [f, setF] = useState({ amount: '', vat: 'Inclusive', days: '', notes: '', noFileReason: '' });
  const [file, setFile] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    setError(''); setSaving(true);
    try {
      const fd = new FormData();
      Object.entries(f).forEach(([k, v]) => fd.append(k, v));
      if (file) fd.append('file', file);
      await api.post(`/workshop-repairs/${job.RepairJobId}/quote`, fd);
      onDone();
    } catch (err) { setError(errOf(err, 'Could not save the quotation')); } finally { setSaving(false); }
  };
  return (
    <Panel title="Record the repairer's quotation for them">
      <form onSubmit={submit}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10 }}>
          <div><span style={label}>Repair cost (KES) *</span><input style={field} inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></div>
          <div><span style={label}>VAT *</span>
            <select style={field} value={f.vat} onChange={(e) => setF({ ...f, vat: e.target.value })}>
              {(meta.vatOptions || []).map((v) => <option key={v} value={v}>{v === 'Inclusive' ? 'Cost includes VAT' : v === 'Exclusive' ? 'Cost excludes VAT (+16%)' : 'VAT exempt'}</option>)}
            </select>
          </div>
          <div><span style={label}>Days to repair</span><input style={field} type="number" min="0" value={f.days} onChange={(e) => setF({ ...f, days: e.target.value })} /></div>
          <div><span style={label}>Quotation (PDF / photo)</span><input type="file" accept="application/pdf,image/*" onChange={(e) => setFile(e.target.files?.[0] || null)} style={{ fontSize: 13 }} /></div>
          <div style={{ gridColumn: '1 / -1' }}><span style={label}>What the repair covers</span><textarea rows={2} style={field} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></div>
          {!file && !job.QuoteFileUrl && (
            <div style={{ gridColumn: '1 / -1' }}><span style={label}>No document? Say why</span><input style={field} value={f.noFileReason} onChange={(e) => setF({ ...f, noFileReason: e.target.value })} placeholder="e.g. Quoted by phone" /></div>
          )}
        </div>
        {error && <div className="alert alert-error mt-2">{error}</div>}
        <button type="submit" className="btn btn-primary mt-2" disabled={saving}>{saving ? 'Saving…' : 'Send quotation to the Director'}</button>
      </form>
    </Panel>
  );
}

function LpoPanel({ job, meta, onDone }) {
  const [supplierId, setSupplierId] = useState(null);
  const [taxType, setTaxType] = useState(null);
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(true);
  const [pushing, setPushing] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [ordno, setOrdno] = useState('');

  const load = useCallback(async (sid, tax) => {
    setLoading(true); setError('');
    try {
      const r = await api.get('/procurement/busy-lpo/repair-preview', { params: { jobId: job.RepairJobId, supplierId: sid || undefined, taxType: tax || undefined } });
      setPreview(r.data);
      setSupplierId(r.data.supplierId || null);
      setTaxType(r.data.taxType || null);
    } catch (e) { setError(errOf(e, 'Could not prepare the LPO')); } finally { setLoading(false); }
  }, [job.RepairJobId]);
  useEffect(() => { load(); }, [load]);

  const busySuppliers = useMemo(() => (meta.suppliers || []).filter((s) => /^\d+$/.test(String(s.SupplierCode || '').trim()))
    .map((s) => ({ value: s.SupplierId, label: s.SupplierName })), [meta.suppliers]);

  const push = async () => {
    setPushing(true); setError('');
    try {
      const r = await api.post('/procurement/busy-lpo/repair-push', { jobId: job.RepairJobId, supplierId, taxType });
      setResult(r.data);
      onDone(false);
    } catch (e) { setError(errOf(e, 'Busy did not save the LPO')); } finally { setPushing(false); }
  };
  const link = async () => {
    setError('');
    try { await api.post('/procurement/busy-lpo/repair-link', { jobId: job.RepairJobId, ordno }); onDone(); } catch (e) { setError(errOf(e, 'Could not link the PO')); }
  };

  if (result) {
    return (
      <Panel title="LPO raised in Busy">
        <div><strong>{result.lpo.ordno}</strong> — {result.lpo.supplier}, total {money(result.lpo.grandTotal)}{result.reused ? ' (found already saved in Busy and linked)' : ''}.</div>
        {[result.approvalWarning, result.totalWarning, result.userWarning].filter(Boolean).map((w) => <div key={w} className="alert alert-warning mt-2">{w}</div>)}
        <div className="text-muted mt-2" style={{ fontSize: 13 }}>It is waiting for approval in Busy like any other PO.</div>
      </Panel>
    );
  }
  const problems = preview?.problems || [];
  const ready = preview?.enabled && !preview?.needsBusyLink && problems.length === 0 && !loading;
  return (
    <Panel title={`Raise the LPO in Busy — “${meta.repairItem}”, qty 1 at the approved quote`}>
      {loading && !preview ? <div>Preparing…</div> : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
            <div>
              <span style={label}>Busy supplier</span>
              <Select options={busySuppliers} value={busySuppliers.find((o) => o.value === supplierId) || null}
                onChange={(o) => load(o?.value, taxType)} placeholder="Choose the Busy supplier…" />
              {preview?.defaultSupplierId && preview.defaultSupplierId !== job.RepairerSupplierId && !job.RepairerSupplierCode && (
                <div className="text-muted" style={{ fontSize: 12, marginTop: 4 }}>The repairer is not a Busy supplier, so the sundry cash vendor is suggested.</div>
              )}
            </div>
            <div>
              <span style={label}>Tax type</span>
              <select style={field} value={taxType || ''} onChange={(e) => load(supplierId, e.target.value)}>
                <option value="">Choose…</option>
                {(preview?.taxTypes || meta.taxTypes || []).map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
              {preview?.taxDiffersFromQuote && <div style={{ fontSize: 12, marginTop: 4, color: '#b45309' }}>Differs from the quote (VAT {job.QuoteVat}) — the LPO total will differ from the quotation.</div>}
            </div>
          </div>
          {preview?.lines?.length > 0 && (
            <table className="data-table" style={{ marginTop: 10, fontSize: 13 }}>
              <thead><tr><th>Item</th><th>Store</th><th>Qty</th><th>Price</th><th>Amount</th></tr></thead>
              <tbody>{preview.lines.map((l) => <tr key={l.srNo}><td>{l.itemName}</td><td>{l.store}</td><td>{l.qty}</td><td>{Number(l.price).toLocaleString()}</td><td>{Number(l.amount).toLocaleString()}</td></tr>)}</tbody>
            </table>
          )}
          {preview?.narration && <div style={{ fontSize: 13, marginTop: 6 }}><span className="text-muted">Narration:</span> {preview.narration}</div>}
          {preview?.total != null && <div style={{ fontSize: 14, marginTop: 4 }}><strong>LPO total {money(preview.total)}</strong>{preview.vat ? <span className="text-muted"> (VAT {money(preview.vat)})</span> : null}</div>}
          {problems.map((p) => <div key={p} className="alert alert-warning mt-2">{p}</div>)}
          {preview?.needsBusyLink && <div className="mt-2"><BusyLoginLink onLinked={() => load(supplierId, taxType)} /></div>}
          {error && <div className="alert alert-error mt-2">{error}</div>}
          <button type="button" className="btn btn-primary mt-2" disabled={!ready || pushing} onClick={push}>{pushing ? 'Raising in Busy…' : 'Raise LPO in Busy'}</button>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12, alignItems: 'center', fontSize: 13 }}>
            <span className="text-muted">Already keyed in Busy?</span>
            <input style={{ ...field, width: 200 }} value={ordno} onChange={(e) => setOrdno(e.target.value)} placeholder="PO no. e.g. 3478" />
            <button type="button" className="btn btn-outline btn-sm" disabled={!ordno.trim()} onClick={link}>Link that PO</button>
          </div>
        </>
      )}
    </Panel>
  );
}

// ── One job ───────────────────────────────────────────────────────────────────
function JobDetail({ jobId, meta, onClose, onChanged }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    api.get(`/workshop-repairs/${jobId}`).then((r) => setData(r.data)).catch((e) => setError(errOf(e, 'Could not load the job')));
  }, [jobId]);
  useEffect(() => { load(); }, [load]);
  const done = (reload = true) => { if (reload) load(); onChanged(); };
  const post = (path, body) => api.post(`/workshop-repairs/${jobId}/${path}`, body);

  const job = data?.job;
  const a = data?.access || {};
  const out = job && ['SentOut', 'WithRepairer', 'PendingDirector', 'RejectedByDirector', 'ApprovedForLpo', 'InRepair'].includes(job.Status);

  return (
    <Modal title={job ? `${job.JobNo} — ${job.ItemName}` : 'Repair job'} onClose={onClose} width={960}>
      {error && <div className="alert alert-error">{error}</div>}
      {!job ? (!error && <div>Loading…</div>) : (
        <>
          <div className="flex-between" style={{ flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
            <span className={`badge ${BADGE[job.Status] || 'badge-gray'}`} style={{ fontSize: 13 }}>{job.StatusLabel}</span>
            {job.UpdatedAt && !['Returned', 'Cancelled', 'RejectedByHOD'].includes(job.Status) && <span className="text-muted" style={{ fontSize: 13 }}>at this stage for {ago(data.events[data.events.length - 1]?.At || job.CreatedAt)}</span>}
          </div>
          <Steps job={job} />

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 8, fontSize: 14 }}>
            <div><strong>Item:</strong> {job.ItemName} {!job.IsBusyItem && <span className="badge badge-gray">not in Busy</span>}</div>
            <div><strong>Qty:</strong> {Number(job.Qty)} {job.Unit || ''}</div>
            {job.SerialNo && <div><strong>Serial / machine:</strong> {job.SerialNo}</div>}
            <div><strong>Repairer:</strong> {job.RepairerSupplierName || job.RepairerName}</div>
            {job.RepairerPhone && <div><strong>Phone:</strong> {job.RepairerPhone}</div>}
            {job.RepairerEmail && <div><strong>Email:</strong> {job.RepairerEmail}</div>}
            <div><strong>Busy store:</strong> {job.BusyStore}</div>
            <div><strong>Raised by:</strong> {job.CreatedByName} · {fmtDate(job.CreatedAt)}</div>
            <div style={{ gridColumn: '1 / -1' }}><strong>Fault:</strong> {job.Fault}</div>
            {job.SentAt && <div><strong>Sent out:</strong> {fmt(job.SentAt)}{job.SentNotes ? ` — ${job.SentNotes}` : ''}</div>}
            {job.ReceivedAt && <div><strong>Repairer received:</strong> {fmt(job.ReceivedAt)} ({job.ReceivedVia === 'Link' ? 'on their link' : 'recorded by staff'})</div>}
          </div>

          {job.QuoteAmount != null && (
            <Panel title="Quotation">
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 6, fontSize: 14 }}>
                <div><strong>{money(job.QuoteAmount)}</strong> — VAT {job.QuoteVat}</div>
                {job.QuoteDays != null && <div>{job.QuoteDays} day(s) to repair</div>}
                <div className="text-muted">{fmt(job.QuotedAt)} · {job.QuotedVia === 'Link' ? 'sent by the repairer' : 'recorded by staff'}</div>
                {job.QuoteFileUrl && <div><a href={job.QuoteFileUrl} target="_blank" rel="noreferrer">📎 Open the quotation</a></div>}
                {job.QuoteNotes && <div style={{ gridColumn: '1 / -1' }}>{job.QuoteNotes}</div>}
              </div>
            </Panel>
          )}
          {job.DirectorAt && <div style={{ fontSize: 14, marginTop: 8 }}><strong>Director:</strong> {job.DirectorByName} · {fmt(job.DirectorAt)}{job.DirectorRemarks ? ` — ${job.DirectorRemarks}` : ''}</div>}
          {job.BusyPurOrdNo && <div style={{ fontSize: 14, marginTop: 4 }}><strong>LPO:</strong> {job.BusyPurOrdNo} — {job.LpoSupplierName || ''} {job.LpoTotal != null && `· ${money(job.LpoTotal)}`} · {job.LpoByName} {fmtDate(job.LpoAt)}</div>}
          {job.ReturnedAt && <div style={{ fontSize: 14, marginTop: 4 }}><strong>Returned:</strong> {job.ReturnOutcome === 'Repaired' ? 'Repaired' : 'Not repaired'} · {fmt(job.ReturnedAt)} · {job.ReturnedByName}{job.ReturnRemarks ? ` — ${job.ReturnRemarks}` : ''}</div>}

          {/* What this person can do now */}
          {job.Status === 'PendingHOD' && a.hod && (
            <DecisionPanel title="Workshop HOD — approve sending this item out?" needRemarksFor={['reject']} onDone={done}
              buttons={[
                { key: 'approve', label: 'Approve sending out', cls: 'btn-success', run: (r) => post('hod', { decision: 'approve', remarks: r }) },
                { key: 'reject', label: 'Reject', cls: 'btn-danger', remarksHint: 'Give the reason for rejecting', run: (r) => post('hod', { decision: 'reject', remarks: r }) },
              ]} />
          )}
          {job.Status === 'ApprovedToSend' && a.send && (
            <DecisionPanel title="Send it out — the item is leaving for the repairer" onDone={done} placeholder="Notes, e.g. gate pass no., who took it"
              buttons={[{ key: 'send', label: 'Mark as sent out', run: (r) => post('send', { notes: r }) }]} />
          )}
          {['SentOut', 'WithRepairer'].includes(job.Status) && (a.send || a.quote) && job.repairerLink && <RepairerLinkPanel job={job} onDone={load} />}
          {job.Status === 'WithRepairer' && job.DirectorRemarks && job.QuoteAmount != null && (
            <Panel title="New quotation asked for" tone="warn">{job.DirectorRemarks}</Panel>
          )}
          {job.Status === 'SentOut' && a.quote && (
            <DecisionPanel title="Repairer has the item but can't use the link?" onDone={done} placeholder="Optional note"
              buttons={[{ key: 'rcv', label: 'Record: repairer received it', cls: 'btn-outline', run: (r) => post('received', { remarks: r }) }]} />
          )}
          {['SentOut', 'WithRepairer'].includes(job.Status) && a.quote && <QuoteForm job={job} meta={meta} onDone={done} />}
          {job.Status === 'PendingDirector' && a.director && (
            <DecisionPanel title={`Director — approve the repair at ${money(job.QuoteAmount)}?`} needRemarksFor={['reject', 'requote']} onDone={done}
              buttons={[
                { key: 'approve', label: 'Approve — raise the LPO', cls: 'btn-success', run: (r) => post('director', { decision: 'approve', remarks: r }) },
                { key: 'requote', label: 'Ask for a new quote', cls: 'btn-outline', remarksHint: 'Say what the repairer must change', run: (r) => post('director', { decision: 'requote', remarks: r }) },
                { key: 'reject', label: 'Reject', cls: 'btn-danger', remarksHint: 'Give the reason for rejecting', confirm: 'Reject this repair? The item will have to be collected back.', run: (r) => post('director', { decision: 'reject', remarks: r }) },
              ]} />
          )}
          {job.Status === 'ApprovedForLpo' && a.lpo && <LpoPanel job={job} meta={meta} onDone={done} />}
          {job.Status === 'ApprovedForLpo' && !a.lpo && <div className="text-muted mt-2">Waiting for Procurement to raise the LPO in Busy.</div>}
          {out && a.returns && (
            <DecisionPanel title="Item back from the repairer?" needRemarksFor={['not']} onDone={done} placeholder="Remarks (condition, who received it)"
              buttons={[
                ...(job.Status === 'InRepair' ? [{ key: 'ok', label: 'Returned — repaired', cls: 'btn-success', run: (r) => post('return', { outcome: 'Repaired', remarks: r }) }] : []),
                { key: 'not', label: 'Returned — not repaired', cls: 'btn-outline', remarksHint: 'Say why it was not repaired', run: (r) => post('return', { outcome: 'NotRepaired', remarks: r }) },
              ]} />
          )}
          {['PendingHOD', 'ApprovedToSend'].includes(job.Status) && (a.create || a.hod) && (
            <details style={{ marginTop: 12 }}>
              <summary className="text-muted" style={{ cursor: 'pointer', fontSize: 13 }}>Cancel this job</summary>
              <DecisionPanel title="Cancel — the item will not be sent out" needRemarksFor={['cancel']} onDone={done} placeholder="Reason"
                buttons={[{ key: 'cancel', label: 'Cancel job', cls: 'btn-danger', run: (r) => post('cancel', { remarks: r }) }]} />
            </details>
          )}

          <h3 style={{ fontSize: 15, marginTop: 20 }}>History</h3>
          <div className="timeline" style={{ marginTop: 8 }}>
            {data.events.map((e) => (
              <div className="timeline-item" key={e.EventId}>
                <div className="tl-time">{fmt(e.At)}</div>
                <div className="tl-title">{e.ToStatus ? (meta.statuses?.[e.ToStatus] || e.ToStatus) : e.Action}</div>
                <div className="tl-detail">{e.ActorName || 'System'}{e.Remarks ? ` — ${e.Remarks}` : ''}</div>
              </div>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────
export default function WorkshopRepairsPage() {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const [meta, setMeta] = useState(null);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState(null);
  const [search, setSearch] = useState('');
  const [showNew, setShowNew] = useState(false);
  const openId = parseInt(params.get('job'), 10) || null;

  const loadRows = useCallback(() => {
    return api.get('/workshop-repairs', { params: { status: 'all' } })
      .then((r) => setRows(r.data.rows))
      .catch((e) => setError(errOf(e, 'Could not load repair jobs')))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    api.get('/workshop-repairs/meta').then((r) => {
      setMeta(r.data);
      const a = r.data.access;
      setTab((t) => t || (a.director && user.role === 'Director' ? 'director' : a.hod && user.role === 'WorkshopHOD' ? 'hod' : a.lpo && user.role === 'Procurement' ? 'lpo' : 'open'));
    }).catch((e) => { setError(errOf(e, 'You do not have access to Workshop Repairs')); setLoading(false); });
    loadRows();
  }, [loadRows, user.role]);

  const counts = useMemo(() => Object.fromEntries(TABS.map((t) => [t.key, rows.filter((r) => t.match(r.Status)).length])), [rows]);
  const visible = useMemo(() => {
    const t = TABS.find((x) => x.key === tab) || TABS[0];
    const q = search.trim().toLowerCase();
    return rows.filter((r) => t.match(r.Status) && (!q || [r.JobNo, r.ItemName, r.Repairer, r.SerialNo, r.BusyPurOrdNo].some((v) => String(v || '').toLowerCase().includes(q))));
  }, [rows, tab, search]);

  const openJob = (id) => setParams(id ? { job: String(id) } : {});

  if (error && !meta) return <div><div className="page-header"><h1>Workshop Repairs</h1></div><div className="alert alert-error">{error}</div></div>;

  return (
    <div>
      <div className="page-header flex-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h1>Workshop Repairs</h1>
        {meta?.access?.create && <button type="button" className="btn btn-primary" onClick={() => setShowNew(true)}>+ Send an item for repair</button>}
      </div>
      <p className="text-muted" style={{ marginTop: -8 }}>
        Items sent outside for repair: Workshop HOD approves → repairer confirms and quotes → Director approves → Procurement raises the LPO in Busy → Workshop records the return.
      </p>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
        {TABS.map((t) => (
          <button key={t.key} type="button" onClick={() => setTab(t.key)}
            className={`btn btn-sm ${tab === t.key ? 'btn-primary' : 'btn-outline'}`}>
            {t.label} <span style={{ opacity: 0.8 }}>({counts[t.key] || 0})</span>
          </button>
        ))}
      </div>

      <div className="card">
        <input style={{ ...field, marginBottom: 12 }} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search job no, item, repairer, serial, LPO…" />
        {loading ? <div>Loading…</div> : (
          <div className="table-wrapper">
            <table className="data-table">
              <thead>
                <tr><th>Job</th><th>Item</th><th>Repairer</th><th>Quote</th><th>LPO</th><th>Status</th><th>Since</th></tr>
              </thead>
              <tbody>
                {visible.map((r) => (
                  <tr key={r.RepairJobId} onClick={() => openJob(r.RepairJobId)} style={{ cursor: 'pointer' }} title="Open the job">
                    <td><strong style={{ color: 'var(--primary)' }}>{r.JobNo}</strong><div className="text-muted" style={{ fontSize: 12 }}>{fmtDate(r.CreatedAt)}</div></td>
                    <td>{r.ItemName}{Number(r.Qty) !== 1 ? ` × ${Number(r.Qty)}` : ''}{r.SerialNo && <div className="text-muted" style={{ fontSize: 12 }}>{r.SerialNo}</div>}</td>
                    <td>{r.Repairer}</td>
                    <td>{r.QuoteAmount != null ? money(r.QuoteAmount) : '—'}</td>
                    <td>{r.BusyPurOrdNo || '—'}</td>
                    <td><span className={`badge ${BADGE[r.Status] || 'badge-gray'}`}>{r.StatusLabel}{r.Status === 'Returned' && r.ReturnOutcome === 'NotRepaired' ? ' (not repaired)' : ''}</span></td>
                    <td className="text-muted" style={{ fontSize: 13 }}>{['Returned', 'Cancelled', 'RejectedByHOD'].includes(r.Status) ? fmtDate(r.LastEventAt) : ago(r.LastEventAt || r.CreatedAt)}</td>
                  </tr>
                ))}
                {visible.length === 0 && <tr><td colSpan={7} className="text-center text-muted">No repair jobs here</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {showNew && meta && (
        <NewJobForm meta={meta} onClose={() => setShowNew(false)}
          onCreated={(job) => { setShowNew(false); loadRows(); setTab('hod'); openJob(job.RepairJobId); }} />
      )}
      {openId && meta && <JobDetail jobId={openId} meta={meta} onClose={() => openJob(null)} onChanged={loadRows} />}
    </div>
  );
}
