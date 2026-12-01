/**
 * The repairer's link (2026-12-01) — NO login. Mounted at /repair-link with
 * the same strict rate limit as the supplier RFQ link (index.js). The page
 * is /repair-quote/:token (frontend RepairQuotePage.js), reached publicly on
 * https://rfq.njorocanning.co.ke like the RFQ link.
 *
 * The token is a random GUID per repair job. The repairer can only:
 *   - see the item, its fault, and the state of their quote
 *   - confirm they received the item              (while SentOut)
 *   - send / resend the quotation (+ PDF or photo) (while SentOut / WithRepairer)
 * Nothing internal (who approved, LPO, store) is shown.
 */
const express = require('express');
const { sql } = require('../db');
const R = require('../services/workshop-repair.service');

const router = express.Router();
const { S } = R;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function jobForToken(req, res) {
  const token = req.params.token;
  if (!UUID_RE.test(token)) { res.status(400).json({ error: 'Invalid link' }); return null; }
  const pool = await R.getPool();
  const job = await R.loadJobByToken(pool, token);
  if (!job || [S.PendingHOD, S.ApprovedToSend, S.RejectedByHOD, S.Cancelled].includes(job.Status)) {
    res.status(404).json({ error: 'This repair link is not valid' });
    return null;
  }
  return { pool, job };
}

// What the repairer sees.
function publicView(job) {
  const stage = {
    [S.SentOut]: 'confirm',
    [S.WithRepairer]: 'quote',
    [S.PendingDirector]: 'submitted',
    [S.ApprovedForLpo]: 'approved',
    [S.InRepair]: 'approved',
    [S.RejectedByDirector]: 'rejected',
    [S.Returned]: 'closed',
  }[job.Status] || 'closed';
  return {
    jobNo: job.JobNo,
    itemName: job.ItemName,
    qty: Number(job.Qty),
    unit: job.Unit,
    serialNo: job.SerialNo,
    fault: job.Fault,
    repairerName: job.RepairerSupplierName || job.RepairerName,
    sentAt: job.SentAt,
    receivedAt: job.ReceivedAt,
    stage,
    canConfirm: R.LINK_RECEIVE_STATES.includes(job.Status),
    canQuote: R.LINK_QUOTE_STATES.includes(job.Status),
    // A new quote asked for: show what to change.
    requoteReason: job.Status === S.WithRepairer && job.DirectorRemarks && job.QuoteAmount != null ? job.DirectorRemarks : null,
    quote: job.QuoteAmount != null ? {
      amount: Number(job.QuoteAmount), vat: job.QuoteVat, days: job.QuoteDays, notes: job.QuoteNotes,
      hasFile: !!job.QuoteFileUrl, quotedAt: job.QuotedAt,
    } : null,
    lpoNo: [S.InRepair, S.Returned].includes(job.Status) ? job.BusyPurOrdNo : null,
    vatOptions: R.VAT_OPTIONS,
  };
}

// ── GET /repair-link/:token ──────────────────────────────────────────────────
router.get('/:token', async (req, res, next) => {
  try {
    const found = await jobForToken(req, res);
    if (!found) return;
    res.json(publicView(found.job));
  } catch (err) { next(err); }
});

// ── POST /repair-link/:token/received { name } ───────────────────────────────
router.post('/:token/received', express.json(), async (req, res, next) => {
  try {
    const found = await jobForToken(req, res);
    if (!found) return;
    const { pool, job } = found;
    if (job.Status !== S.SentOut) return res.json(publicView(job)); // already confirmed — nothing to do
    const name = String(req.body?.name || '').trim().slice(0, 100);
    const ok = await R.transition(pool, job, {
      from: R.LINK_RECEIVE_STATES, to: S.WithRepairer, action: 'Received',
      actor: `${job.RepairerSupplierName || job.RepairerName} (via link)`, remarks: name ? `Confirmed by ${name}` : 'Confirmed on the repair link',
      set: { ReceivedAt: [sql.DateTime2, new Date()], ReceivedVia: [sql.VarChar(10), 'Link'] },
    });
    if (!ok) return res.status(409).json({ error: 'This job has changed — reload the page' });
    res.json(publicView(await R.loadJob(pool, job.RepairJobId)));
  } catch (err) { next(err); }
});

// ── POST /repair-link/:token/quote (multipart: amount, vat, days, notes, name, file?) ─
router.post('/:token/quote', async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.token)) return res.status(400).json({ error: 'Invalid link' });
    const fileUrl = await R.receiveQuoteFile(req, res);
    const found = await jobForToken(req, res);
    if (!found) { R.removeUploaded(req); return; }
    const { pool, job } = found;
    if (!R.LINK_QUOTE_STATES.includes(job.Status)) {
      R.removeUploaded(req);
      return res.status(409).json({ error: 'A quotation can no longer be sent on this job — contact the Njoro Canning Workshop' });
    }
    const { quote, error } = R.parseQuote(req.body);
    if (error) { R.removeUploaded(req); return res.status(400).json({ error }); }
    const name = String(req.body?.name || '').trim().slice(0, 100);
    const ok = await R.transition(pool, job, {
      from: R.LINK_QUOTE_STATES, to: S.PendingDirector, action: 'Quoted',
      actor: `${job.RepairerSupplierName || job.RepairerName} (via link)`,
      remarks: `KES ${quote.amount} (VAT ${quote.vat})${quote.days != null ? `, ${quote.days} day(s)` : ''}${name ? ` — sent by ${name}` : ''}`,
      set: {
        ...R.quoteSet(quote, fileUrl, 'Link'),
        ...(job.ReceivedAt ? {} : { ReceivedAt: [sql.DateTime2, new Date()], ReceivedVia: [sql.VarChar(10), 'Link'] }),
      },
    });
    if (!ok) { R.removeUploaded(req); return res.status(409).json({ error: 'This job has changed — reload the page' }); }
    const fresh = await R.loadJob(pool, job.RepairJobId);
    R.notifyDirectors(pool, fresh);
    res.json(publicView(fresh));
  } catch (err) {
    R.removeUploaded(req);
    if (err.status === 400) return res.status(400).json({ error: err.message });
    next(err);
  }
});

module.exports = router;
