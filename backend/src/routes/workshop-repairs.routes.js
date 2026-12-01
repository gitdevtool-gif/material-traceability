/**
 * Workshop Repairs (2026-12-01) — /api/workshop-repairs
 *
 * Items the Workshop sends outside for repair. Who does what:
 *   Workshop staff (assigned to the Workshop Mat Centre) / Workshop HOD
 *        raise the job, send it out, record the return
 *   Workshop HOD        approves sending it out
 *   repairer            confirms receipt + quotes through their link
 *                       (routes/repair-public.routes.js); staff can record
 *                       it for them here
 *   Director            approves / rejects the quote, or asks for a new one
 *   Procurement         raises the LPO in Busy (routes/procurement/busy-lpo.routes.js
 *                       /repair-preview, /repair-push, /repair-link)
 * See services/workshop-repair.service.js.
 */
const express = require('express');
const { getPool, sql } = require('../db');
const { getErpPool } = require('../erpDb');
const { authenticate } = require('../middleware/auth');
const { writeAuditLog } = require('../services/audit.service');
const { listBusyStores, TAX_TYPES } = require('../services/busy-po.service');
const { getItemOptions } = require('../services/requisition-item-catalog.service');
const { getRequisitionUnits } = require('../services/settings.service');
const R = require('../services/workshop-repair.service');

const router = express.Router();
const { S } = R;

const bad = (res, error, status = 400) => res.status(status).json({ error });
const clean = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));

async function ctx(req) {
  const pool = await getPool();
  return { pool, access: await R.accessFor(pool, req.user) };
}

function shape(job, access) {
  const out = { ...job, StatusLabel: R.STATUS_LABELS[job.Status] || job.Status };
  delete out.Token;
  // The repairer's link is only for the people who pass it on.
  if (access.send || access.quote || access.lpo) {
    out.repairerLink = R.linkUrl(job.Token);
    out.whatsappText = R.whatsappText(job);
    out.whatsappNumber = R.whatsappNumber(job.RepairerPhone);
  }
  return out;
}

async function loadOr404(pool, req, res) {
  const id = parseInt(req.params.id, 10);
  const job = id ? await R.loadJob(pool, id) : null;
  if (!job) bad(res, 'Repair job not found', 404);
  return job;
}

const stale = (res, job) => bad(res, `${job.JobNo} has moved on (${R.STATUS_LABELS[job.Status] || job.Status}) — reload it`, 409);

// ── GET /meta — the user's rights and the form's dropdowns ────────────────────
router.get('/meta', authenticate, async (req, res, next) => {
  try {
    const { pool, access } = await ctx(req);
    if (!access.view) return bad(res, 'You do not have access to Workshop Repairs', 403);
    const out = { access, statuses: R.STATUS_LABELS, vatOptions: R.VAT_OPTIONS, taxTypes: TAX_TYPES, taxTypeForVat: R.TAX_TYPE_FOR_VAT, repairItem: R.REPAIR_PO_ITEM };
    if (access.create || access.lpo) {
      const [stores, suppliers, units] = await Promise.all([
        getErpPool().then(listBusyStores),
        pool.request().query(`SELECT SupplierId, SupplierName, SupplierCode, Email, Phone, WhatsApp
                              FROM dbo.Suppliers WHERE IsActive = 1 ORDER BY SupplierName`).then((r) => r.recordset),
        getRequisitionUnits(),
      ]);
      Object.assign(out, { stores, suppliers, units });
    }
    res.json(out);
  } catch (err) { next(err); }
});

// ── GET /item-options — Busy items for the item dropdown (any can be typed instead)
router.get('/item-options', authenticate, async (req, res, next) => {
  try {
    const { access } = await ctx(req);
    if (!access.create) return bad(res, 'Only Workshop staff raise repair jobs', 403);
    res.json((await getItemOptions()).map((i) => i.Name));
  } catch (err) { next(err); }
});

// ── GET / — list (?status=open|<Status>|all, ?search=) with counts per status ─
router.get('/', authenticate, async (req, res, next) => {
  try {
    const { pool, access } = await ctx(req);
    if (!access.view) return bad(res, 'You do not have access to Workshop Repairs', 403);
    const status = String(req.query.status || 'open');
    const request = pool.request();
    let where = '1=1';
    if (status === 'open') where += ` AND j.Status NOT IN ('${S.Returned}', '${S.Cancelled}', '${S.RejectedByHOD}')`;
    else if (status === 'closed') where += ` AND j.Status IN ('${S.Returned}', '${S.Cancelled}', '${S.RejectedByHOD}')`;
    else if (status !== 'all') {
      if (!R.STATUS_LABELS[status]) return bad(res, 'Unknown status');
      where += ' AND j.Status = @status';
      request.input('status', sql.VarChar(30), status);
    }
    const search = clean(req.query.search, 100);
    if (search) {
      where += ' AND (j.JobNo LIKE @q OR j.ItemName LIKE @q OR j.RepairerName LIKE @q OR j.SerialNo LIKE @q OR j.BusyPurOrdNo LIKE @q)';
      request.input('q', sql.NVarChar(110), `%${search}%`);
    }
    const [rows, counts] = await Promise.all([
      request.query(`
        SELECT TOP 500 j.RepairJobId, j.JobNo, j.ItemName, j.IsBusyItem, j.Qty, j.Unit, j.SerialNo, j.BusyStore,
               COALESCE(s.SupplierName, j.RepairerName) AS Repairer, j.Status, j.CreatedAt, j.SentAt, j.QuoteAmount, j.QuoteVat,
               j.BusyPurOrdNo, j.ReturnOutcome, j.UpdatedAt, uc.FullName AS CreatedByName,
               (SELECT MAX(e.At) FROM dbo.RepairJobEvents e WHERE e.RepairJobId = j.RepairJobId) AS LastEventAt
        FROM dbo.RepairJobs j
        LEFT JOIN dbo.Suppliers s ON s.SupplierId = j.RepairerSupplierId
        LEFT JOIN dbo.Users uc ON uc.UserId = j.CreatedBy
        WHERE ${where}
        ORDER BY j.CreatedAt DESC`),
      pool.request().query('SELECT Status, COUNT(*) AS n FROM dbo.RepairJobs GROUP BY Status'),
    ]);
    res.json({
      rows: rows.recordset.map((r) => ({ ...r, StatusLabel: R.STATUS_LABELS[r.Status] || r.Status })),
      counts: Object.fromEntries(counts.recordset.map((c) => [c.Status, c.n])),
    });
  } catch (err) { next(err); }
});

// ── GET /:id — one job with its history ──────────────────────────────────────
router.get('/:id', authenticate, async (req, res, next) => {
  try {
    const { pool, access } = await ctx(req);
    if (!access.view) return bad(res, 'You do not have access to Workshop Repairs', 403);
    const job = await loadOr404(pool, req, res);
    if (!job) return;
    res.json({ job: shape(job, access), events: await R.loadEvents(pool, job.RepairJobId), access });
  } catch (err) { next(err); }
});

// ── POST / — raise a repair job ──────────────────────────────────────────────
// { itemName, isBusyItem, qty, unit, serialNo, fault, busyStore,
//   repairerSupplierId? | repairerName, repairerPhone, repairerEmail }
router.post('/', authenticate, async (req, res, next) => {
  try {
    const { pool, access } = await ctx(req);
    if (!access.create) return bad(res, 'Only Workshop staff raise repair jobs', 403);
    const b = req.body || {};
    const itemName = clean(b.itemName, 200);
    const fault = clean(b.fault, 1000);
    const qty = Number(b.qty || 1);
    if (!itemName) return bad(res, 'Choose or type the item being sent for repair');
    if (fault.length < 3) return bad(res, 'Describe the fault');
    if (!(qty > 0 && qty < 100000)) return bad(res, 'Enter the quantity');

    const stores = await listBusyStores(await getErpPool());
    const busyStore = stores.find((s) => s.toLowerCase() === clean(b.busyStore, 60).toLowerCase());
    if (!busyStore) return bad(res, 'Choose the Busy store the repair LPO is raised against');

    let supplier = null;
    const supplierId = parseInt(b.repairerSupplierId, 10) || null;
    if (supplierId) {
      supplier = (await pool.request().input('id', sql.Int, supplierId)
        .query('SELECT SupplierId, SupplierName, Email, Phone, WhatsApp FROM dbo.Suppliers WHERE SupplierId = @id')).recordset[0];
      if (!supplier) return bad(res, 'That supplier no longer exists — choose again');
    }
    const repairerName = supplier?.SupplierName || clean(b.repairerName, 200);
    if (!repairerName) return bad(res, 'Choose the repairer, or type the name of the person or firm repairing it');
    const repairerEmail = clean(b.repairerEmail, 200) || supplier?.Email || null;
    if (repairerEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(repairerEmail)) return bad(res, 'The repairer email is not valid');
    const repairerPhone = clean(b.repairerPhone, 40) || supplier?.WhatsApp || supplier?.Phone || null;

    const tx = new sql.Transaction(pool);
    await tx.begin();
    let jobId;
    try {
      const jobNo = await R.generateJobNo(tx);
      const r = await new sql.Request(tx)
        .input('jobNo', sql.VarChar(20), jobNo)
        .input('item', sql.NVarChar(200), itemName)
        .input('isBusy', sql.Bit, b.isBusyItem ? 1 : 0)
        .input('qty', sql.Decimal(12, 2), qty)
        .input('unit', sql.NVarChar(30), clean(b.unit, 30) || null)
        .input('serial', sql.NVarChar(100), clean(b.serialNo, 100) || null)
        .input('fault', sql.NVarChar(1000), fault)
        .input('store', sql.NVarChar(60), busyStore)
        .input('sid', sql.Int, supplier?.SupplierId || null)
        .input('rname', sql.NVarChar(200), repairerName)
        .input('rphone', sql.NVarChar(40), repairerPhone)
        .input('remail', sql.NVarChar(200), repairerEmail)
        .input('status', sql.VarChar(30), S.PendingHOD)
        .input('by', sql.Int, req.user.userId)
        .query(`INSERT INTO dbo.RepairJobs (JobNo, ItemName, IsBusyItem, Qty, Unit, SerialNo, Fault, BusyStore,
                  RepairerSupplierId, RepairerName, RepairerPhone, RepairerEmail, Status, CreatedBy)
                OUTPUT INSERTED.RepairJobId
                VALUES (@jobNo, @item, @isBusy, @qty, @unit, @serial, @fault, @store, @sid, @rname, @rphone, @remail, @status, @by)`);
      jobId = r.recordset[0].RepairJobId;
      await R.addEvent({ request: () => new sql.Request(tx) }, { jobId, action: 'Created', to: S.PendingHOD, userId: req.user.userId, remarks: fault });
      await tx.commit();
    } catch (err) {
      try { await tx.rollback(); } catch { /* ignore */ }
      throw err;
    }
    const job = await R.loadJob(pool, jobId);
    await writeAuditLog({ entityType: 'RepairJob', entityId: jobId, action: 'Create', userId: req.user.userId,
      newValues: { jobNo: job.JobNo, itemName, repairerName, busyStore }, ipAddress: req.ip, userAgent: req.get('User-Agent') });
    R.notifyHod(pool, job);
    res.status(201).json({ job: shape(job, access) });
  } catch (err) { next(err); }
});

// ── POST /:id/hod { decision: approve|reject, remarks } ──────────────────────
router.post('/:id/hod', authenticate, async (req, res, next) => {
  try {
    const { pool, access } = await ctx(req);
    if (!access.hod) return bad(res, 'Only the Workshop HOD approves sending items out', 403);
    const job = await loadOr404(pool, req, res);
    if (!job) return;
    const approve = req.body.decision === 'approve';
    const remarks = clean(req.body.remarks, 500);
    if (!approve && remarks.length < 3) return bad(res, 'Give the reason for rejecting');
    const to = approve ? S.ApprovedToSend : S.RejectedByHOD;
    const ok = await R.transition(pool, job, {
      from: [S.PendingHOD], to, action: approve ? 'HODApproved' : 'HODRejected', userId: req.user.userId, remarks,
      set: { HodBy: [sql.Int, req.user.userId], HodAt: [sql.DateTime2, new Date()], HodRemarks: [sql.NVarChar(500), remarks || null] },
    });
    if (!ok) return stale(res, job);
    const fresh = await R.loadJob(pool, job.RepairJobId);
    R.notifyCreator(pool, fresh, `Repair job ${job.JobNo} ${approve ? 'approved — send it out' : 'rejected by the HOD'}`,
      approve ? 'The Workshop HOD approved sending this item out for repair.' : `The Workshop HOD rejected sending this item out: ${remarks}`);
    res.json({ job: shape(fresh, access) });
  } catch (err) { next(err); }
});

// ── POST /:id/send { notes } — the item has left for the repairer ─────────────
router.post('/:id/send', authenticate, async (req, res, next) => {
  try {
    const { pool, access } = await ctx(req);
    if (!access.send) return bad(res, 'Only Workshop staff send items out', 403);
    const job = await loadOr404(pool, req, res);
    if (!job) return;
    const notes = clean(req.body.notes, 500);
    const ok = await R.transition(pool, job, {
      from: [S.ApprovedToSend], to: S.SentOut, action: 'SentOut', userId: req.user.userId, remarks: notes,
      set: { SentBy: [sql.Int, req.user.userId], SentAt: [sql.DateTime2, new Date()], SentNotes: [sql.NVarChar(500), notes || null] },
    });
    if (!ok) return stale(res, job);
    const fresh = await R.loadJob(pool, job.RepairJobId);
    const emailed = await R.notifyRepairer(pool, fresh);
    res.json({ job: shape(fresh, access), emailed });
  } catch (err) { next(err); }
});

// ── POST /:id/resend-link — email the repairer their link again ──────────────
router.post('/:id/resend-link', authenticate, async (req, res, next) => {
  try {
    const { pool, access } = await ctx(req);
    if (!access.send && !access.quote) return bad(res, 'Not allowed', 403);
    const job = await loadOr404(pool, req, res);
    if (!job) return;
    if (!R.LINK_QUOTE_STATES.includes(job.Status)) return bad(res, 'The repairer has nothing to do on this job now');
    const email = clean(req.body.email, 200);
    if (email) {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad(res, 'The email is not valid');
      await pool.request().input('id', sql.Int, job.RepairJobId).input('e', sql.NVarChar(200), email)
        .query('UPDATE dbo.RepairJobs SET RepairerEmail = @e, UpdatedAt = SYSUTCDATETIME() WHERE RepairJobId = @id');
      job.RepairerEmail = email;
    }
    if (!job.RepairerEmail) return bad(res, 'No email for this repairer — send the link by WhatsApp instead');
    await R.notifyRepairer(pool, job);
    await R.addEvent(pool, { jobId: job.RepairJobId, action: 'LinkEmailed', userId: req.user.userId, remarks: job.RepairerEmail });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ── POST /:id/received — staff record that the repairer has the item ─────────
router.post('/:id/received', authenticate, async (req, res, next) => {
  try {
    const { pool, access } = await ctx(req);
    if (!access.quote) return bad(res, 'Not allowed', 403);
    const job = await loadOr404(pool, req, res);
    if (!job) return;
    const ok = await R.transition(pool, job, {
      from: R.LINK_RECEIVE_STATES, to: S.WithRepairer, action: 'Received', userId: req.user.userId,
      remarks: clean(req.body.remarks, 500) || 'Recorded by staff for the repairer',
      set: { ReceivedAt: [sql.DateTime2, new Date()], ReceivedVia: [sql.VarChar(10), 'Staff'] },
    });
    if (!ok) return stale(res, job);
    res.json({ job: shape(await R.loadJob(pool, job.RepairJobId), access) });
  } catch (err) { next(err); }
});

// ── POST /:id/quote (multipart: amount, vat, days, notes, file?) ──────────────
// Staff record the repairer's quotation for them.
router.post('/:id/quote', authenticate, async (req, res, next) => {
  try {
    const { pool, access } = await ctx(req);
    if (!access.quote) return bad(res, 'Not allowed', 403);
    const fileUrl = await R.receiveQuoteFile(req, res);
    const job = await R.loadJob(pool, parseInt(req.params.id, 10) || 0);
    if (!job) { R.removeUploaded(req); return bad(res, 'Repair job not found', 404); }
    const { quote, error } = R.parseQuote(req.body);
    if (error) { R.removeUploaded(req); return bad(res, error); }
    if (!fileUrl && !job.QuoteFileUrl && !String(req.body.noFileReason || '').trim()) {
      return bad(res, "Attach the repairer's quotation (PDF or photo), or say why there is none");
    }
    const ok = await R.transition(pool, job, {
      from: R.LINK_QUOTE_STATES, to: S.PendingDirector, action: 'Quoted', userId: req.user.userId,
      remarks: [`Recorded by staff: KES ${quote.amount} (VAT ${quote.vat})`, clean(req.body.noFileReason, 200) && `No document: ${clean(req.body.noFileReason, 200)}`].filter(Boolean).join(' — '),
      set: {
        ...R.quoteSet(quote, fileUrl, 'Staff'),
        // Quoting means the repairer has the item.
        ...(job.ReceivedAt ? {} : { ReceivedAt: [sql.DateTime2, new Date()], ReceivedVia: [sql.VarChar(10), 'Staff'] }),
      },
    });
    if (!ok) { R.removeUploaded(req); return stale(res, job); }
    const fresh = await R.loadJob(pool, job.RepairJobId);
    R.notifyDirectors(pool, fresh);
    res.json({ job: shape(fresh, access) });
  } catch (err) { R.removeUploaded(req); next(err); }
});

// ── POST /:id/director { decision: approve|reject|requote, remarks } ──────────
router.post('/:id/director', authenticate, async (req, res, next) => {
  try {
    const { pool, access } = await ctx(req);
    if (!access.director) return bad(res, 'Only a Director approves repair quotations', 403);
    const job = await loadOr404(pool, req, res);
    if (!job) return;
    const decision = String(req.body.decision || '');
    const remarks = clean(req.body.remarks, 500);
    const plan = {
      approve: { to: S.ApprovedForLpo, action: 'DirectorApproved' },
      reject: { to: S.RejectedByDirector, action: 'DirectorRejected' },
      requote: { to: S.WithRepairer, action: 'DirectorAskedRequote' },
    }[decision];
    if (!plan) return bad(res, 'Choose approve, reject or ask for a new quote');
    if (decision !== 'approve' && remarks.length < 3) return bad(res, decision === 'reject' ? 'Give the reason for rejecting' : 'Say what the repairer must change');
    const ok = await R.transition(pool, job, {
      from: [S.PendingDirector], to: plan.to, action: plan.action, userId: req.user.userId, remarks,
      set: { DirectorBy: [sql.Int, req.user.userId], DirectorAt: [sql.DateTime2, new Date()], DirectorRemarks: [sql.NVarChar(500), remarks || null] },
    });
    if (!ok) return stale(res, job);
    const fresh = await R.loadJob(pool, job.RepairJobId);
    if (decision === 'approve') R.notifyProcurement(pool, fresh);
    else if (decision === 'reject') R.notifyCreator(pool, fresh, `Repair quote ${job.JobNo} rejected — collect the item`, `The Director rejected the repair quotation: ${remarks}. Collect the item from the repairer and record its return.`);
    else {
      R.notifyCreator(pool, fresh, `Repair job ${job.JobNo} — new quote needed`, `The Director asked for a new quotation: ${remarks}. The repairer can send it on the same link.`);
      R.notifyRepairer(pool, fresh);
    }
    res.json({ job: shape(fresh, access) });
  } catch (err) { next(err); }
});

// ── POST /:id/return { outcome: Repaired|NotRepaired, remarks } ───────────────
router.post('/:id/return', authenticate, async (req, res, next) => {
  try {
    const { pool, access } = await ctx(req);
    if (!access.returns) return bad(res, 'Only Workshop staff record an item coming back', 403);
    const job = await loadOr404(pool, req, res);
    if (!job) return;
    const outcome = req.body.outcome === 'Repaired' ? 'Repaired' : req.body.outcome === 'NotRepaired' ? 'NotRepaired' : null;
    if (!outcome) return bad(res, 'Say whether the item came back repaired');
    const remarks = clean(req.body.remarks, 500);
    if (outcome === 'NotRepaired' && remarks.length < 3) return bad(res, 'Say why it was not repaired');
    // Repaired only once the LPO is out; an item can come back unrepaired from any point.
    const from = outcome === 'Repaired' ? [S.InRepair] : R.OUT_STATES;
    if (!from.includes(job.Status)) {
      return bad(res, outcome === 'Repaired' && R.OUT_STATES.includes(job.Status)
        ? 'The LPO has not been raised yet — it can only come back repaired after the LPO'
        : `${job.JobNo} is not out for repair`);
    }
    const ok = await R.transition(pool, job, {
      from, to: S.Returned, action: outcome === 'Repaired' ? 'ReturnedRepaired' : 'ReturnedNotRepaired', userId: req.user.userId, remarks,
      set: { ReturnOutcome: [sql.VarChar(15), outcome], ReturnedAt: [sql.DateTime2, new Date()], ReturnedBy: [sql.Int, req.user.userId], ReturnRemarks: [sql.NVarChar(500), remarks || null] },
    });
    if (!ok) return stale(res, job);
    res.json({ job: shape(await R.loadJob(pool, job.RepairJobId), access) });
  } catch (err) { next(err); }
});

// ── POST /:id/cancel { remarks } — only before the item leaves ───────────────
router.post('/:id/cancel', authenticate, async (req, res, next) => {
  try {
    const { pool, access } = await ctx(req);
    if (!access.create && !access.hod) return bad(res, 'Not allowed', 403);
    const job = await loadOr404(pool, req, res);
    if (!job) return;
    const remarks = clean(req.body.remarks, 500);
    if (remarks.length < 3) return bad(res, 'Give the reason for cancelling');
    if (R.OUT_STATES.includes(job.Status)) return bad(res, 'The item is already with the repairer — record its return instead');
    const ok = await R.transition(pool, job, {
      from: [S.PendingHOD, S.ApprovedToSend], to: S.Cancelled, action: 'Cancelled', userId: req.user.userId, remarks,
    });
    if (!ok) return stale(res, job);
    res.json({ job: shape(await R.loadJob(pool, job.RepairJobId), access) });
  } catch (err) { next(err); }
});

module.exports = router;
