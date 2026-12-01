import React, { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import './SupplierQuotePage.css';

/**
 * The repairer's page (2026-12-01) — no login. Reached from the link the
 * Workshop sends by WhatsApp or email (https://rfq.njorocanning.co.ke/repair-quote/<token>).
 * The repairer confirms they received the item, then sends the repair cost
 * with the quotation document. Talks to the public /repair-link/:token API
 * (backend routes/repair-public.routes.js), never /api.
 */

const money = (n) => `KES ${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const VAT_LABEL = { Inclusive: 'Cost includes VAT', Exclusive: 'Cost excludes VAT (VAT 16% added)', Exempt: 'VAT exempt' };

async function call(url, options) {
  const res = await fetch(url, options);
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw new Error(body?.error || 'Something went wrong — please try again');
  return body;
}

function Shell({ children, sub }) {
  return (
    <div className="sq-page">
      <div className="sq-card">
        <div className="sq-header">
          <div className="sq-header-title">Njoro Canning Factory</div>
          <div className="sq-header-sub">{sub || 'Workshop repair request'}</div>
        </div>
        <div className="sq-body">{children}</div>
      </div>
    </div>
  );
}

export default function RepairQuotePage() {
  const { token } = useParams();
  const [job, setJob] = useState(null);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState('');
  const [f, setF] = useState({ amount: '', vat: 'Inclusive', days: '', notes: '' });
  const [file, setFile] = useState(null);
  const [sent, setSent] = useState(false);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    call(`/repair-link/${token}`).then(setJob).catch((e) => setError(e.message));
  }, [token]);

  const confirmReceived = async () => {
    setBusy(true); setFormError('');
    try {
      setJob(await call(`/repair-link/${token}/received`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) }));
    } catch (e) { setFormError(e.message); } finally { setBusy(false); }
  };

  const sendQuote = async (e) => {
    e.preventDefault();
    setBusy(true); setFormError('');
    try {
      const fd = new FormData();
      Object.entries({ ...f, name }).forEach(([k, v]) => fd.append(k, v));
      if (file) fd.append('file', file);
      setJob(await call(`/repair-link/${token}/quote`, { method: 'POST', body: fd }));
      setSent(true); setEditing(false);
    } catch (err) { setFormError(err.message); } finally { setBusy(false); }
  };

  if (error) {
    return (
      <Shell>
        <div className="sq-state">
          <div className="sq-state-icon">⚠️</div>
          <p className="sq-state-title" style={{ color: '#dc2626' }}>{error}</p>
          <p className="sq-state-sub">Please contact the Njoro Canning Factory Workshop.</p>
        </div>
      </Shell>
    );
  }
  if (!job) return <Shell><div style={{ textAlign: 'center', color: '#6b7280' }}>Loading…</div></Shell>;

  const showForm = job.canQuote && (!job.quote || editing || job.requoteReason);

  return (
    <Shell sub={`Repair request ${job.jobNo}`}>
      <p className="sq-greeting">Dear <strong>{job.repairerName}</strong>,</p>
      <p style={{ marginTop: 0 }}>Njoro Canning Factory has sent you the item below for repair.</p>

      <div className="sq-item-card" style={{ marginBottom: 16 }}>
        <div className="sq-item-name">{job.itemName}</div>
        <div className="sq-item-meta" style={{ marginTop: 6, lineHeight: 1.6 }}>
          <div><strong>Quantity:</strong> {job.qty} {job.unit || ''}</div>
          {job.serialNo && <div><strong>Serial / machine:</strong> {job.serialNo}</div>}
          <div><strong>Fault:</strong> {job.fault}</div>
          {job.sentAt && <div><strong>Sent to you:</strong> {new Date(job.sentAt).toLocaleDateString()}</div>}
        </div>
      </div>

      {(job.canConfirm || job.canQuote) && (
        <div className="sq-form-group">
          <label className="sq-label">Your name</label>
          <input className="sq-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Who is confirming / quoting" />
        </div>
      )}

      {job.canConfirm && (
        <div className="sq-callout sq-callout-info">
          <p style={{ marginTop: 0 }}><strong>Step 1.</strong> Confirm that you have received the item.</p>
          <button type="button" className="sq-submit-btn" disabled={busy} onClick={confirmReceived}>{busy ? 'Saving…' : 'I have received the item'}</button>
          <p style={{ marginBottom: 0, fontSize: 13 }}>Already checked it? You can send the quotation below straight away.</p>
        </div>
      )}
      {!job.canConfirm && job.receivedAt && job.stage === 'quote' && (
        <div className="sq-callout sq-callout-info">✓ Received on {new Date(job.receivedAt).toLocaleDateString()}. Now send your repair quotation.</div>
      )}

      {job.requoteReason && (
        <div className="sq-callout sq-callout-warn"><strong>A new quotation is needed:</strong> {job.requoteReason}</div>
      )}

      {job.quote && !showForm && (
        <div className="sq-callout sq-callout-info">
          <p style={{ marginTop: 0 }}><strong>{sent ? 'Thank you — your quotation has been sent.' : 'Your quotation'}</strong></p>
          <div>{money(job.quote.amount)} — {VAT_LABEL[job.quote.vat] || job.quote.vat}{job.quote.days != null ? `, ${job.quote.days} day(s) to repair` : ''}</div>
          {job.quote.notes && <div style={{ marginTop: 4 }}>{job.quote.notes}</div>}
          <div style={{ marginTop: 8, fontSize: 13 }}>
            {job.stage === 'submitted' && 'It is with our Director for approval. You will receive our LPO once it is approved — please do not start the repair before then.'}
            {job.stage === 'approved' && (job.lpoNo ? `Approved — LPO ${job.lpoNo} has been raised. You can go ahead with the repair.` : 'Approved — our LPO is being raised.')}
            {job.stage === 'rejected' && 'The quotation was not approved. Please return the item; our Workshop will contact you.'}
            {job.stage === 'closed' && 'This repair job is closed. Thank you.'}
          </div>
          {job.canQuote && <button type="button" className="sq-submit-btn" style={{ marginTop: 10 }} onClick={() => setEditing(true)}>Change the quotation</button>}
        </div>
      )}

      {showForm && (
        <form onSubmit={sendQuote}>
          <h3 style={{ fontSize: 16, margin: '16px 0 8px' }}>{job.canConfirm ? 'Step 2. ' : ''}Your repair quotation</h3>
          <div className="sq-form-group">
            <label className="sq-label">Repair cost (KES) *</label>
            <input className="sq-input" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} placeholder="e.g. 25000" required />
          </div>
          <div className="sq-form-group">
            <label className="sq-label">VAT *</label>
            <select className="sq-input" value={f.vat} onChange={(e) => setF({ ...f, vat: e.target.value })}>
              {(job.vatOptions || ['Inclusive', 'Exclusive', 'Exempt']).map((v) => <option key={v} value={v}>{VAT_LABEL[v] || v}</option>)}
            </select>
          </div>
          <div className="sq-form-group">
            <label className="sq-label">Days needed to repair</label>
            <input className="sq-input" type="number" min="0" value={f.days} onChange={(e) => setF({ ...f, days: e.target.value })} />
          </div>
          <div className="sq-form-group">
            <label className="sq-label">What the repair covers (parts, labour)</label>
            <textarea className="sq-textarea" rows={3} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
          </div>
          <div className="sq-form-group">
            <label className="sq-label">Attach your quotation (PDF or photo)</label>
            <input type="file" accept="application/pdf,image/*" onChange={(e) => setFile(e.target.files?.[0] || null)} />
          </div>
          {formError && <div className="sq-error">{formError}</div>}
          <button type="submit" className="sq-submit-btn" disabled={busy}>{busy ? 'Sending…' : 'Send quotation'}</button>
        </form>
      )}
      {!showForm && formError && <div className="sq-error">{formError}</div>}

      <p className="sq-state-hint" style={{ marginTop: 20 }}>Questions? Contact the Njoro Canning Factory Workshop.</p>
    </Shell>
  );
}
