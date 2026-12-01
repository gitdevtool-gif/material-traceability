/**
 * Busy LPO Routes (2026-10-15)
 *
 * Lets Procurement mark an awarded supplier as "LPO raised in Busy" by
 * pointing at the actual Busy Purchase Order, and lists every LPO raised
 * that way with its live Busy status.
 *
 * Raising the PO from here (2026-10-17): POST /push saves the PO through
 * Busy's own COM API (services/busy-bridge.service.js), so Busy allocates
 * the number itself. Everything else in this file stays read-only.
 *
 * We still never write Busy's tables directly: a Busy Purchase Order (VchType 13) spans Tran1 (header), Tran2
 * (item + VAT bill-sundry lines), Tran3 (pending-order references Busy
 * uses to link later purchases/GRNs), ItemDesc and VchOtherInfo, and its
 * keys (Tran1.VchCode, Tran3.RefCode, Tran1.AutoVchNo series counter) are
 * allocated by the Busy desktop app itself — there is no IDENTITY column
 * or sequence. Inserting from outside would race Busy users for the same
 * numbers and skip Busy's own tax/pending-order calculations. See the
 * reverse-engineering notes in the 2026-10-15 change summary.
 *
 * Marking raised reuses createReconciliation(), so it is the same record
 * the LPO Reconciliation page and the auto-matcher create: the award
 * leaves the Awarded Suppliers queue and the requisitions move to
 * 'Reconciled' exactly as before. The ordno is verified against Busy
 * before anything is written — the amounts stored come from Busy, never
 * from the browser.
 *
 * Busy facts used here (verified against Pur-2194---2026-27):
 *   Tran1.VchType = 13           Purchase Order
 *   Tran1.MasterCode1            supplier = Master1.Code = our Suppliers.SupplierCode
 *   Tran1.VchAmtBaseCur          grand total incl. VAT
 *   Tran1.ApprovalStatus         1 = Approved, 2 = Pending approval
 *   Tran2.RecType = 4            item line: ABS(D1) qty, D2 price, D5 amount excl. VAT
 *   Tran2.RecType = 15           same item line while the PO is pending approval
 *                                (Busy rewrites 15 -> 4 and 10 -> 3 on approval)
 *   Tran12                       one row per print (Date, UserName)
 */
const express = require('express');
const { getPool, sql } = require('../../db');
const { getErpPool, sql: erpSql } = require('../../erpDb');
const { authenticate, authorize } = require('../../middleware/auth');
const { createReconciliation } = require('../../services/lpo-reconciliation.service');
const { writeAuditLog } = require('../../services/audit.service');
const config = require('../../config');
const logger = require('../../logger');
const busyBridge = require('../../services/busy-bridge.service');
const { PO_VCHTYPE, TAX_TYPES, buildPurchaseOrder, buildFuelPurchaseOrder, buildDirectPurchaseOrder, buildAmendedPurchaseOrder, listFuelSuppliers, findExistingPushedPo, listBusyStores, markPendingApproval, makeEditableInBusy, resolveBusyUser, attributeToBusyUser } = require('../../services/busy-po.service');
const directSupply = require('../../services/direct-supply.service');

const router = express.Router();

const VIEW_ROLES = ['Admin', 'Procurement', 'Director'];
const MARK_ROLES = ['Admin', 'Procurement'];
const BUSY_PO_VCHTYPE = 13;

const APPROVAL_LABELS = { 1: 'Approved', 2: 'Pending approval' };

/**
 * Load Busy POs (header + item lines) matching one filter. Exactly one of
 * vchNos / autoVchNo / supplierCode should be given.
 */
async function fetchBusyLpos(erpPool, { vchNos, autoVchNo, supplierCode, supplierName, since, limit = 50 }) {
  const req = erpPool.request().input('vchType', erpSql.Int, BUSY_PO_VCHTYPE);
  let where = 't1.VchType = @vchType';

  if (vchNos) {
    if (vchNos.length === 0) return [];
    where += ` AND LTRIM(RTRIM(t1.VchNo)) IN (${vchNos.map((_, i) => `@v${i}`).join(',')})`;
    vchNos.forEach((v, i) => req.input(`v${i}`, erpSql.NVarChar(50), String(v).trim()));
  } else if (autoVchNo) {
    where += ' AND t1.AutoVchNo = @autoVchNo';
    req.input('autoVchNo', erpSql.Int, autoVchNo);
  } else if (supplierCode) {
    where += ' AND t1.MasterCode1 = @supplierCode';
    req.input('supplierCode', erpSql.Int, supplierCode);
  } else if (supplierName) {
    where += ' AND LTRIM(RTRIM(sup.Name)) LIKE @supplierName';
    req.input('supplierName', erpSql.NVarChar(210), `%${String(supplierName).trim()}%`);
  } else {
    return [];
  }
  if (since) {
    where += ' AND t1.[Date] >= @since';
    req.input('since', erpSql.DateTime, since);
  }

  const headers = await req.query(`
    SELECT TOP (${Math.max(1, Math.min(500, parseInt(limit, 10) || 50))})
      t1.VchCode, LTRIM(RTRIM(t1.VchNo)) AS VchNo, t1.[Date], t1.MasterCode1 AS SupplierCode,
      LTRIM(RTRIM(sup.Name)) AS Supplier, t1.VchAmtBaseCur AS GrandTotal,
      t1.ApprovalStatus, t1.DocPrinted,
      prints.PrintCount, prints.LastPrintedAt, prints.LastPrintedBy
    FROM dbo.Tran1 t1
    LEFT JOIN dbo.Master1 sup ON sup.Code = t1.MasterCode1
    OUTER APPLY (
      SELECT COUNT(*) AS PrintCount, MAX(p.[Date]) AS LastPrintedAt,
             (SELECT TOP 1 LTRIM(RTRIM(p2.UserName)) FROM dbo.Tran12 p2
               WHERE p2.VchCode = t1.VchCode ORDER BY p2.[Date] DESC) AS LastPrintedBy
      FROM dbo.Tran12 p WHERE p.VchCode = t1.VchCode
    ) prints
    WHERE ${where}
    ORDER BY t1.[Date] DESC, t1.VchCode DESC
  `);
  const rows = headers.recordset;
  if (rows.length === 0) return [];

  const linesReq = erpPool.request();
  rows.forEach((r, i) => linesReq.input(`c${i}`, erpSql.Int, r.VchCode));
  const lines = await linesReq.query(`
    SELECT t2.VchCode, t2.SrNo, LTRIM(RTRIM(it.Name)) AS itemName,
           ABS(t2.D1) AS Qty, t2.D2 AS Price, t2.D5 AS Amt,
           LTRIM(RTRIM(mc.Name)) AS MatCenter
    FROM dbo.Tran2 t2
    LEFT JOIN dbo.Master1 it ON it.Code = t2.MasterCode1
    LEFT JOIN dbo.Master1 mc ON mc.Code = t2.MasterCode2
    WHERE t2.RecType IN (4, 15) AND t2.VchCode IN (${rows.map((_, i) => `@c${i}`).join(',')})
    ORDER BY t2.VchCode, t2.SrNo
  `);
  const linesByVch = {};
  for (const l of lines.recordset) (linesByVch[l.VchCode] ||= []).push(l);

  return rows.map((r) => {
    const items = linesByVch[r.VchCode] || [];
    return {
      vchCode: r.VchCode,
      ordno: r.VchNo,
      date: r.Date,
      supplierCode: r.SupplierCode,
      supplier: r.Supplier,
      matCenter: [...new Set(items.map((i) => i.MatCenter).filter(Boolean))].join(', '),
      totalAmt: items.reduce((s, i) => s + (Number(i.Amt) || 0), 0), // excl. VAT, same basis as PurOrder.Amt
      grandTotal: Number(r.GrandTotal) || 0,                          // incl. VAT
      approvalStatus: r.ApprovalStatus,
      approvalLabel: APPROVAL_LABELS[r.ApprovalStatus] || `Status ${r.ApprovalStatus}`,
      printCount: r.PrintCount || 0,
      lastPrintedAt: r.LastPrintedAt,
      lastPrintedBy: r.LastPrintedBy,
      items,
    };
  });
}

/** Map of BusyPurOrdNo -> { RFQNumber } for ordnos already linked in our system. */
async function getLinkedOrdnos(pool, ordnos) {
  if (!ordnos || ordnos.length === 0) return {};
  const req = pool.request();
  ordnos.forEach((o, i) => req.input(`o${i}`, sql.VarChar(50), String(o).trim()));
  const result = await req.query(`
    SELECT rec.BusyPurOrdNo, rfq.RFQNumber
    FROM dbo.LPOReconciliation rec
    LEFT JOIN dbo.Requisitions legacyReq ON legacyReq.RequisitionId = rec.RequisitionId
    LEFT JOIN dbo.RFQs rfq ON rfq.RFQId = COALESCE(rec.RFQId, legacyReq.RFQId)
    WHERE rec.BusyPurOrdNo IN (${ordnos.map((_, i) => `@o${i}`).join(',')})
  `);
  const map = {};
  for (const r of result.recordset) map[String(r.BusyPurOrdNo).trim()] = { rfqNumber: r.RFQNumber };
  return map;
}

async function getSupplier(pool, supplierId) {
  const result = await pool.request()
    .input('supplierId', sql.Int, supplierId)
    .query('SELECT SupplierId, SupplierName, SupplierCode FROM dbo.Suppliers WHERE SupplierId = @supplierId');
  return result.recordset[0] || null;
}

const busyCodeOf = (supplier) => {
  const code = parseInt(String(supplier?.SupplierCode || '').trim(), 10);
  return Number.isFinite(code) && code > 0 ? code : null;
};

// ── GET /api/procurement/busy-lpo/lookup?ordno= ──────────────────────────────
// Accepts the full Busy number ("Pur-2194---2026-27") or just the running
// number ("2194"). Returns every match (normally one) with its items, and
// whether it's already linked to an RFQ in our system.
router.get('/lookup', authenticate, authorize(...VIEW_ROLES), async (req, res, next) => {
  try {
    const raw = String(req.query.ordno || '').trim();
    if (!raw) return res.status(400).json({ error: 'ordno is required' });

    const erpPool = await getErpPool();
    const lpos = /^\d+$/.test(raw)
      ? await fetchBusyLpos(erpPool, { autoVchNo: parseInt(raw, 10), limit: 10 })
      : await fetchBusyLpos(erpPool, { vchNos: [raw], limit: 10 });

    const linked = await getLinkedOrdnos(await getPool(), lpos.map((l) => l.ordno));
    res.json(lpos.map((l) => ({ ...l, linkedTo: linked[l.ordno] || null })));
  } catch (err) { next(err); }
});

// ── GET /api/procurement/busy-lpo/candidates?supplierId=&since= ──────────────
// Busy POs for this supplier, not yet linked to anything in our system —
// the likely LPO(s) Procurement just raised for an award. Matched on the
// Busy party code (exact) when the supplier has one, else on name.
router.get('/candidates', authenticate, authorize(...VIEW_ROLES), async (req, res, next) => {
  try {
    const supplierId = parseInt(req.query.supplierId, 10);
    if (!supplierId) return res.status(400).json({ error: 'supplierId is required' });

    const pool = await getPool();
    const supplier = await getSupplier(pool, supplierId);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    let since = req.query.since ? new Date(req.query.since) : null;
    if (since && Number.isNaN(since.getTime())) since = null;
    if (since) since.setDate(since.getDate() - 3); // allow an LPO raised just before the in-app approval

    const erpPool = await getErpPool();
    const code = busyCodeOf(supplier);
    const lpos = code
      ? await fetchBusyLpos(erpPool, { supplierCode: code, since, limit: 30 })
      : await fetchBusyLpos(erpPool, { supplierName: supplier.SupplierName, since, limit: 30 });

    const linked = await getLinkedOrdnos(pool, lpos.map((l) => l.ordno));
    res.json({
      matchedBy: code ? 'busyCode' : 'name',
      lpos: lpos.filter((l) => !linked[l.ordno]),
    });
  } catch (err) { next(err); }
});

// ── POST /api/procurement/busy-lpo/mark-raised ───────────────────────────────
// Body: { busyOrdNo, rfqId, quoteEvaluationId, supplierId, awardType,
//         notes?, confirmSupplierMismatch? }
router.post('/mark-raised', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  try {
    const { busyOrdNo, rfqId, quoteEvaluationId, supplierId, awardType, notes, confirmSupplierMismatch } = req.body;
    const parsedRfqId = parseInt(rfqId, 10);
    const parsedSupplierId = parseInt(supplierId, 10);
    const ordno = String(busyOrdNo || '').trim();
    if (!ordno || !parsedRfqId || !parsedSupplierId) {
      return res.status(400).json({ error: 'busyOrdNo, rfqId and supplierId are required' });
    }
    const isSplit = awardType === 'split';

    const pool = await getPool();

    // Award still pending? (guards double-clicks and a second user marking it)
    const already = await pool.request()
      .input('rfqId', sql.Int, parsedRfqId)
      .input('supplierId', sql.Int, parsedSupplierId)
      .input('isSplit', sql.Bit, isSplit ? 1 : 0)
      .query(`
        SELECT TOP 1 BusyPurOrdNo FROM dbo.LPOReconciliation
        WHERE RFQId = @rfqId AND (@isSplit = 0 OR SupplierId = @supplierId)
      `);
    if (already.recordset.length > 0) {
      return res.status(409).json({
        error: `This award is already linked to Busy LPO ${String(already.recordset[0].BusyPurOrdNo).trim()}`,
      });
    }

    const supplier = await getSupplier(pool, parsedSupplierId);
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    // Verify the LPO really exists in Busy and take the amounts from there.
    const erpPool = await getErpPool();
    const [lpo] = await fetchBusyLpos(erpPool, { vchNos: [ordno], limit: 1 });
    if (!lpo) {
      return res.status(404).json({ error: `LPO "${ordno}" was not found in Busy. Save it in Busy first, then try again.` });
    }

    const code = busyCodeOf(supplier);
    const supplierMatches = code
      ? lpo.supplierCode === code
      : String(lpo.supplier || '').trim().toLowerCase() === String(supplier.SupplierName || '').trim().toLowerCase();
    if (!supplierMatches && !confirmSupplierMismatch) {
      return res.status(409).json({
        code: 'SUPPLIER_MISMATCH',
        error: `Busy LPO ${lpo.ordno} is for "${lpo.supplier}", but this award is for "${supplier.SupplierName}".`,
      });
    }

    const noteParts = [
      `Marked LPO raised in Busy from Awarded Suppliers page by ${req.user.fullName || req.user.username}.`,
      !supplierMatches ? `Supplier differs in Busy ("${lpo.supplier}") — confirmed by user.` : null,
      notes ? String(notes).trim() : null,
    ].filter(Boolean);

    const outcome = await createReconciliation(pool, {
      busyPurOrdNo: lpo.ordno,
      rfqId: parsedRfqId,
      quoteEvaluationId,
      // Same rule as the Awards page -> Reconciliation link: SupplierId is
      // only recorded for split awards (full awards match on RFQId alone).
      supplierId: isSplit ? parsedSupplierId : null,
      busySupplier: lpo.supplier,
      busyDate: lpo.date,
      totalActualAmt: lpo.totalAmt,
      notes: noteParts.join(' ').substring(0, 1000),
      reconciledByUserId: req.user.userId,
    });

    if (!outcome.created) {
      const status = outcome.reason.includes('already been reconciled') ? 409 : 404;
      return res.status(status).json({ error: outcome.reason });
    }

    await writeAuditLog({
      entityType: 'LPO', entityId: lpo.ordno, action: 'MarkRaisedInBusy',
      userId: req.user.userId,
      newValues: { rfqId: parsedRfqId, supplierId: parsedSupplierId, awardType, busyOrdNo: lpo.ordno, totalAmt: lpo.totalAmt },
      ipAddress: req.ip, userAgent: req.get('User-Agent'),
    });

    res.status(201).json({ record: outcome.record, lpo });
  } catch (err) { next(err); }
});

// ── GET /api/procurement/busy-lpo/raised?search=&dateFrom=&dateTo= ───────────
// Every LPO linked to our system (marked raised, reconciled manually, or
// auto-reconciled), enriched with its live Busy status.
router.get('/raised', authenticate, authorize(...VIEW_ROLES), async (req, res, next) => {
  try {
    const { search, dateFrom, dateTo } = req.query;
    const pool = await getPool();
    const request = pool.request();
    let where = '1=1';
    if (dateFrom) { where += ' AND rec.BusyDate >= @dateFrom'; request.input('dateFrom', sql.Date, dateFrom); }
    if (dateTo)   { where += ' AND rec.BusyDate <= @dateTo';   request.input('dateTo', sql.Date, dateTo); }
    if (search) {
      where += ` AND (rec.BusyPurOrdNo LIKE @search OR rec.BusySupplier LIKE @search
                 OR rfq.RFQNumber LIKE @search OR reqAgg.BusyOrdNoList LIKE @search OR legacyReq.BusyOrdNo LIKE @search)`;
      request.input('search', sql.NVarChar(100), `%${String(search).trim()}%`);
    }

    const result = await request.query(`
      SELECT TOP 500
        rec.LPOReconciliationId, LTRIM(RTRIM(rec.BusyPurOrdNo)) AS BusyPurOrdNo, rec.BusySupplier, rec.BusyDate,
        rec.TotalQuotedAmt, rec.TotalActualAmt, rec.VarianceAmt, rec.Notes, rec.ReconciledAt,
        rec.RFQId, rfq.RFQNumber,
        -- Direct-supply and fuel POs hang off the requisition itself, not an RFQ
        COALESCE(reqAgg.BusyOrdNoList, legacyReq.BusyOrdNo) AS RequisitionOrdNo,
        COALESCE(splitSup.SupplierName, s.SupplierName) AS AwardedSupplierName,
        u.FullName AS MarkedByName,
        CASE WHEN rec.ReconciledByUserId IS NULL THEN 'Auto-matched'
             WHEN rec.Notes LIKE 'Marked LPO raised in Busy%' THEN 'Marked raised'
             WHEN rec.Notes LIKE 'Direct supply PO keyed in Busy by hand%' THEN 'Direct supply (keyed in Busy)'
             WHEN rec.Notes LIKE 'Direct supply%' THEN 'Direct supply'
             WHEN rec.Notes LIKE 'Fuel for%' THEN 'Fuel'
             WHEN rec.Notes LIKE 'Raised in Busy%' THEN 'Raised from award'
             ELSE 'Manual reconciliation' END AS Source
      FROM dbo.LPOReconciliation rec
      LEFT JOIN dbo.Requisitions legacyReq ON legacyReq.RequisitionId = rec.RequisitionId
      LEFT JOIN dbo.RFQs rfq ON rfq.RFQId = COALESCE(rec.RFQId, legacyReq.RFQId)
      OUTER APPLY (
        SELECT STRING_AGG(r2.BusyOrdNo, ', ') AS BusyOrdNoList
        FROM dbo.Requisitions r2
        WHERE r2.RFQId = COALESCE(rec.RFQId, legacyReq.RFQId)
      ) reqAgg
      LEFT JOIN dbo.QuoteEvaluations ev ON ev.QuoteEvaluationId = rec.QuoteEvaluationId
      LEFT JOIN dbo.Quotations q ON q.QuotationId = ev.WinningQuotationId
      LEFT JOIN dbo.Suppliers s ON s.SupplierId = q.SupplierId
      LEFT JOIN dbo.Suppliers splitSup ON splitSup.SupplierId = rec.SupplierId
      LEFT JOIN dbo.Users u ON u.UserId = rec.ReconciledByUserId
      WHERE ${where}
      ORDER BY rec.ReconciledAt DESC
    `);
    const rows = result.recordset;

    // Live Busy status — non-fatal if Busy is unreachable; the page still
    // shows what we stored.
    let busyByOrdno = {};
    let busyError = null;
    try {
      const erpPool = await getErpPool();
      const ordnos = [...new Set(rows.map((r) => r.BusyPurOrdNo).filter(Boolean))];
      for (let i = 0; i < ordnos.length; i += 200) {
        const chunk = ordnos.slice(i, i + 200);
        const lpos = await fetchBusyLpos(erpPool, { vchNos: chunk, limit: chunk.length });
        for (const l of lpos) busyByOrdno[l.ordno] = l;
      }
    } catch (e) {
      busyError = 'Busy is unreachable right now — showing stored details only.';
    }

    res.json({
      busyError,
      data: rows.map((r) => ({ ...r, busy: busyByOrdno[r.BusyPurOrdNo] || null })),
    });
  } catch (err) { next(err); }
});

// ── Raise the PO in Busy from here ───────────────────────────────────────────
// Body/query: { rfqId, quoteEvaluationId, supplierId, awardType, taxType?, storeOverride? }
// storeOverride: Busy store used for lines whose requisition store isn't a
// Busy store (e.g. manual requisitions raised for "ENGINEERING").

function parsePushParams(src) {
  return {
    rfqId: parseInt(src.rfqId, 10),
    quoteEvaluationId: parseInt(src.quoteEvaluationId, 10),
    supplierId: parseInt(src.supplierId, 10),
    awardType: src.awardType === 'split' ? 'split' : 'full',
    taxType: src.taxType ? String(src.taxType) : undefined,
    storeOverride: src.storeOverride ? String(src.storeOverride).trim() : undefined,
  };
}

async function awardAlreadyLinked(pool, { rfqId, supplierId, awardType }) {
  const result = await pool.request()
    .input('rfqId', sql.Int, rfqId)
    .input('supplierId', sql.Int, supplierId)
    .input('isSplit', sql.Bit, awardType === 'split' ? 1 : 0)
    .query(`
      SELECT TOP 1 LTRIM(RTRIM(BusyPurOrdNo)) AS BusyPurOrdNo FROM dbo.LPOReconciliation
      WHERE RFQId = @rfqId AND (@isSplit = 0 OR SupplierId = @supplierId)
    `);
  return result.recordset[0]?.BusyPurOrdNo || null;
}

// The Busy login recorded as "Added by" for POs this user raises (Users.BusyUserName).
// Only a login the user has proved with their Busy password counts
// (Users.BusyUserVerifiedAt, 2026-10-19) — raising a PO requires one, so
// Busy never records a pushed PO as Supervisor.
async function getRaisingBusyUser(pool, erpPool, userId) {
  const r = await pool.request().input('id', sql.Int, userId)
    .query('SELECT BusyUserName, BusyUserVerifiedAt FROM dbo.Users WHERE UserId = @id');
  const u = r.recordset[0];
  if (!u?.BusyUserVerifiedAt) return null;
  return resolveBusyUser(erpPool, u.BusyUserName);
}

// The fixes every PO this system saves in Busy needs (pending approval,
// editable in Busy, "Added by" the raiser). A retry that finds the PO Busy
// already saved (e.g. the bridge timed out) gets them too — approval and
// editability only if the PO is still exactly as the API left it.
async function finishPushedPo(erpPool, { vchCode, vchNo, busyUser, fresh }) {
  let approvalWarning = null;
  let userWarning = null;
  if (fresh) {
    try {
      await markPendingApproval(erpPool, vchCode);
    } catch (err) {
      approvalWarning = `${vchNo} was saved in Busy but could not be set to "pending approval" — it is already approved.`;
      logger.error(`[BusyPush] Could not set ${vchNo} pending approval: ${err.message}`);
    }
    try {
      await makeEditableInBusy(erpPool, vchCode);
    } catch (err) {
      approvalWarning = [approvalWarning, `${vchNo} may be locked for changes in Busy — tell Admin.`].filter(Boolean).join(' ');
      logger.error(`[BusyPush] Could not make ${vchNo} editable in Busy: ${err.message}`);
    }
  }
  try {
    await attributeToBusyUser(erpPool, { vchCode, vchNo, busyUserName: busyUser });
  } catch (err) {
    userWarning = `${vchNo} shows as added by Supervisor in Busy — could not record who raised it.`;
    logger.error(`[BusyPush] Could not set Busy "added by" on ${vchNo}: ${err.message}`);
  }
  return { approvalWarning, userWarning };
}

const BUSY_LINK_PROBLEM = 'Link your own Busy login first (your Busy user name and password) so Busy records you as the person who raised this PO.';

// Awards currently being pushed — stops a double click raising two POs.
const pushesInFlight = new Set();

// ── GET /api/procurement/busy-lpo/push-preview ───────────────────────────────
// Exactly what would be sent to Busy, resolved against Busy's masters, with
// any blocking problems. Nothing is written.
router.get('/push-preview', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  try {
    const params = parsePushParams(req.query);
    if (!params.rfqId || !params.quoteEvaluationId || !params.supplierId) {
      return res.status(400).json({ error: 'rfqId, quoteEvaluationId and supplierId are required' });
    }
    if (!config.busyCom.enabled) {
      return res.json({ enabled: false, problems: ['Raising POs in Busy from this system is not switched on yet.'] });
    }
    const pool = await getPool();
    const erpPool = await getErpPool();
    const po = await buildPurchaseOrder(pool, erpPool, { ...params, seriesName: config.busyCom.poSeriesName });
    const linked = await awardAlreadyLinked(pool, params);
    if (linked) po.problems.unshift(`This award is already linked to Busy LPO ${linked}.`);
    delete po.xml;
    const stores = po.needsStore ? await listBusyStores(erpPool) : [];
    const busyUser = await getRaisingBusyUser(pool, erpPool, req.user.userId);
    if (!busyUser) po.problems.push(BUSY_LINK_PROBLEM);
    res.json({ enabled: true, ...po, stores, busyUser, needsBusyLink: !busyUser });
  } catch (err) { next(err); }
});

// ── POST /api/procurement/busy-lpo/push ──────────────────────────────────────
// Saves the PO in Busy (Busy assigns the number), then links it to the
// award exactly like /mark-raised does.
router.post('/push', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  const params = parsePushParams(req.body);
  const lockKey = `${params.rfqId}:${params.awardType === 'split' ? params.supplierId : '*'}`;
  let locked = false;
  try {
    if (!params.rfqId || !params.quoteEvaluationId || !params.supplierId) {
      return res.status(400).json({ error: 'rfqId, quoteEvaluationId and supplierId are required' });
    }
    if (!config.busyCom.enabled) {
      return res.status(503).json({ error: 'Raising POs in Busy from this system is not switched on yet.' });
    }
    if (pushesInFlight.has(lockKey)) {
      return res.status(409).json({ error: 'This PO is already being raised in Busy — wait a moment.' });
    }
    pushesInFlight.add(lockKey);
    locked = true;

    const pool = await getPool();
    const erpPool = await getErpPool();

    const linked = await awardAlreadyLinked(pool, params);
    if (linked) return res.status(409).json({ error: `This award is already linked to Busy LPO ${linked}` });

    const busyUser = await getRaisingBusyUser(pool, erpPool, req.user.userId);
    if (!busyUser) return res.status(403).json({ error: BUSY_LINK_PROBLEM, needsBusyLink: true });

    const po = await buildPurchaseOrder(pool, erpPool, { ...params, seriesName: config.busyCom.poSeriesName });
    if (po.problems.length > 0) return res.status(422).json({ error: po.problems[0], problems: po.problems });

    // A previous push may have saved in Busy and then failed on our side —
    // link that PO instead of raising a second one.
    const existing = await findExistingPushedPo(erpPool, { rfqNumber: po.rfqNumber, partyCode: po.party.Code });
    const reused = !!existing;
    let saved = existing;
    if (!saved) {
      const r = await busyBridge.addVoucher(PO_VCHTYPE, po.xml);
      if (!r.ok) {
        logger.warn(`[BusyPush] Busy rejected PO for RFQ ${po.rfqNumber} / ${po.supplierName}: ${r.error}`);
        return res.status(502).json({ error: `Busy did not save the PO: ${r.error}` });
      }
      saved = { vchNo: r.vchNo, vchCode: r.vchCode, untouched: true };
      logger.info(`[BusyPush] Busy saved ${saved.vchNo} (VchCode ${saved.vchCode}) for RFQ ${po.rfqNumber} / ${po.supplierName}`);
    }
    const vchNo = saved.vchNo;
    const { approvalWarning, userWarning } = await finishPushedPo(erpPool, { ...saved, busyUser, fresh: saved.untouched });

    // Read the PO back from Busy — amounts stored come from Busy, never from us.
    const [lpo] = await fetchBusyLpos(erpPool, { vchNos: [vchNo], limit: 1 });
    if (!lpo) {
      return res.status(502).json({ error: `Busy reported saving ${vchNo} but it can't be read back. Check Busy, then use "Mark raised".` });
    }
    let totalWarning = null;
    if (!reused && Math.abs(lpo.grandTotal - po.total) > 0.5) {
      totalWarning = `Busy's total for ${lpo.ordno} is ${lpo.grandTotal}, expected ${po.total}. Check the PO in Busy before approving.`;
      logger.warn(`[BusyPush] ${totalWarning}`);
    }

    const outcome = await createReconciliation(pool, {
      busyPurOrdNo: lpo.ordno,
      rfqId: params.rfqId,
      quoteEvaluationId: params.quoteEvaluationId,
      supplierId: params.awardType === 'split' ? params.supplierId : null,
      busySupplier: lpo.supplier,
      busyDate: lpo.date,
      totalActualAmt: lpo.totalAmt,
      notes: `Raised in Busy from Awarded Suppliers page by ${req.user.fullName || req.user.username} (${po.taxType}).`,
      reconciledByUserId: req.user.userId,
    });
    if (!outcome.created) {
      return res.status(500).json({ error: `PO ${lpo.ordno} was saved in Busy but could not be linked: ${outcome.reason}. Use "Mark raised" with ${lpo.ordno}.`, lpo });
    }

    await writeAuditLog({
      entityType: 'LPO', entityId: lpo.ordno, action: reused ? 'LinkPushedToBusy' : 'RaisedInBusy',
      userId: req.user.userId,
      newValues: { ...params, busyOrdNo: lpo.ordno, taxType: po.taxType, expectedTotal: po.total, busyGrandTotal: lpo.grandTotal },
      ipAddress: req.ip, userAgent: req.get('User-Agent'),
    });

    res.status(201).json({ record: outcome.record, lpo, expectedTotal: po.total, reused, approvalWarning, totalWarning, userWarning });
  } catch (err) {
    next(err);
  } finally {
    if (locked) pushesInFlight.delete(lockKey);
  }
});

// ── Amend a PO already pushed to Busy (2026-10-22) ──────────────────────────
// The same Busy PO is changed in place — same Pur- number — while nothing has
// been received against it. The amended PO goes back to "pending approval"
// in Busy so the Director approves the change, Busy records the user's own
// login as having modified it, and our linked record takes the new total.
//   GET  /amend-preview?ordno=     the PO as it stands in Busy (edit form)
//   POST /amend-preview            { ordno, lines, taxType } → re-checked, nothing saved
//   POST /amend                    { ordno, lines, taxType, reason } → saved in Busy

async function linkedPo(pool, erpPool, ordno) {
  const no = String(ordno || '').trim();
  if (!no) return { error: 'ordno is required', status: 400 };
  const link = (await pool.request().input('no', sql.NVarChar(50), no).query(
    'SELECT TOP 1 LPOReconciliationId, TotalQuotedAmt FROM dbo.LPOReconciliation WHERE LTRIM(RTRIM(BusyPurOrdNo)) = @no')).recordset[0];
  if (!link) return { error: `${no} is not linked to an award or requisition in this system`, status: 404 };
  const [lpo] = await fetchBusyLpos(erpPool, { vchNos: [no], limit: 1 });
  if (!lpo) return { error: `${no} was not found in Busy`, status: 404 };
  return { link, lpo };
}

const parseAmendLines = (lines) => (Array.isArray(lines) ? lines : []).slice(0, 100).map((l) => ({
  itemName: String(l.itemName || '').trim(), qty: Number(l.qty), price: Number(l.price), store: String(l.store || '').trim(),
}));

router.get('/amend-preview', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  try {
    const pool = await getPool();
    const erpPool = await getErpPool();
    const found = await linkedPo(pool, erpPool, req.query.ordno);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const po = await buildAmendedPurchaseOrder(erpPool, { vchCode: found.lpo.vchCode });
    delete po.xml;
    const busyUser = await getRaisingBusyUser(pool, erpPool, req.user.userId);
    res.json({ enabled: config.busyCom.enabled, ...po, stores: await listBusyStores(erpPool), busyUser, needsBusyLink: !busyUser });
  } catch (err) { next(err); }
});

router.post('/amend-preview', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  try {
    const pool = await getPool();
    const erpPool = await getErpPool();
    const found = await linkedPo(pool, erpPool, req.body.ordno);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const po = await buildAmendedPurchaseOrder(erpPool, {
      vchCode: found.lpo.vchCode, lines: parseAmendLines(req.body.lines), taxType: req.body.taxType ? String(req.body.taxType) : undefined,
    });
    delete po.xml;
    res.json(po);
  } catch (err) { next(err); }
});

router.post('/amend', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  const lockKey = `amend:${String(req.body.ordno || '').trim()}`;
  let locked = false;
  try {
    if (!config.busyCom.enabled) return res.status(503).json({ error: 'Changing POs in Busy from this system is not switched on.' });
    const reason = String(req.body.reason || '').trim();
    if (reason.length < 3) return res.status(400).json({ error: 'Give the reason for the change' });
    if (pushesInFlight.has(lockKey)) return res.status(409).json({ error: 'This PO is already being changed — wait a moment.' });
    pushesInFlight.add(lockKey);
    locked = true;

    const pool = await getPool();
    const erpPool = await getErpPool();
    const busyUser = await getRaisingBusyUser(pool, erpPool, req.user.userId);
    if (!busyUser) return res.status(403).json({ error: BUSY_LINK_PROBLEM, needsBusyLink: true });

    const found = await linkedPo(pool, erpPool, req.body.ordno);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const before = found.lpo;
    const po = await buildAmendedPurchaseOrder(erpPool, {
      vchCode: before.vchCode, lines: parseAmendLines(req.body.lines), taxType: req.body.taxType ? String(req.body.taxType) : undefined,
    });
    if (po.problems.length) return res.status(422).json({ error: po.problems[0], problems: po.problems });

    const saved = await busyBridge.modifyVoucher(PO_VCHTYPE, before.vchCode, po.xml);
    if (!saved.ok) {
      logger.warn(`[BusyAmend] Busy refused the change to ${before.ordno}: ${saved.error}`);
      return res.status(502).json({ error: `Busy did not save the change: ${saved.error}` });
    }
    logger.info(`[BusyAmend] ${before.ordno} (VchCode ${before.vchCode}) amended by user ${req.user.userId}`);

    const warnings = [];
    try {
      await markPendingApproval(erpPool, before.vchCode);
    } catch (err) {
      warnings.push(`${before.ordno} was changed but could not be set back to "pending approval" in Busy.`);
      logger.error(`[BusyAmend] Could not set ${before.ordno} pending approval: ${err.message}`);
    }
    try {
      await makeEditableInBusy(erpPool, before.vchCode);
    } catch (err) {
      warnings.push(`${before.ordno} may be locked for changes in Busy — tell Admin.`);
      logger.error(`[BusyAmend] Could not make ${before.ordno} editable in Busy: ${err.message}`);
    }
    try {
      await attributeToBusyUser(erpPool, { vchCode: before.vchCode, vchNo: before.ordno, busyUserName: busyUser });
    } catch (err) {
      warnings.push(`${before.ordno} shows the change as made by Supervisor in Busy.`);
      logger.error(`[BusyAmend] Could not set Busy user on ${before.ordno}: ${err.message}`);
    }

    // Read back from Busy — amounts stored come from Busy.
    const [after] = await fetchBusyLpos(erpPool, { vchNos: [before.ordno], limit: 1 });
    if (after && Math.abs(after.grandTotal - po.total) > 0.5) {
      warnings.push(`Busy's total for ${before.ordno} is ${after.grandTotal}, expected ${po.total} — check it in Busy.`);
    }
    if (after && after.ordno !== before.ordno) warnings.push(`Busy changed the PO number to ${after.ordno}.`);
    if (after) {
      await pool.request()
        .input('id', sql.Int, found.link.LPOReconciliationId)
        .input('amt', sql.Decimal(14, 4), after.totalAmt)
        .input('var', sql.Decimal(14, 4), found.link.TotalQuotedAmt != null ? after.totalAmt - Number(found.link.TotalQuotedAmt) : null)
        .input('note', sql.NVarChar(400), `Amended in Busy ${new Date().toISOString().slice(0, 10)} by ${req.user.fullName || req.user.username || `user ${req.user.userId}`}: ${reason}`)
        .query(`UPDATE dbo.LPOReconciliation
                SET TotalActualAmt = @amt, VarianceAmt = @var,
                    Notes = LEFT(CONCAT(NULLIF(Notes, '') + ' | ', @note), 1000)
                WHERE LPOReconciliationId = @id`);
    }

    await writeAuditLog({
      entityType: 'LPO', entityId: before.ordno, action: 'Update', userId: req.user.userId,
      oldValues: { total: before.grandTotal, lines: before.items.map((i) => ({ item: i.itemName, qty: i.Qty, price: i.Price, store: i.MatCenter })) },
      newValues: { event: 'AmendedInBusy', reason, total: after?.grandTotal ?? po.total, taxType: po.taxType, lines: po.lines.map((l) => ({ item: l.itemName, qty: l.qty, price: l.price, store: l.store })) },
      ipAddress: req.ip, userAgent: req.get('User-Agent'),
    });

    res.json({ ordno: after?.ordno || before.ordno, lpo: after || null, previousTotal: before.grandTotal, expectedTotal: po.total, warnings });
  } catch (err) {
    next(err);
  } finally {
    if (locked) pushesInFlight.delete(lockKey);
  }
});

// ── Transport fuel orders (2026-10-19) ───────────────────────────────────────
// A fuel requisition goes straight to Procurement, who raise the Busy PO from
// it directly — no RFQ or award. Same safeguards as /push: preview first,
// double-click lock, retry links the PO already saved, amounts read back
// from Busy, and the requisition is closed through createReconciliation.

async function requisitionAlreadyLinked(pool, requisitionId) {
  const result = await pool.request().input('id', sql.Int, requisitionId).query(
    'SELECT TOP 1 LTRIM(RTRIM(BusyPurOrdNo)) AS BusyPurOrdNo FROM dbo.LPOReconciliation WHERE RequisitionId = @id');
  return result.recordset[0]?.BusyPurOrdNo || null;
}

function parseFuelParams(src) {
  return { requisitionId: parseInt(src.requisitionId, 10), supplierId: parseInt(src.supplierId, 10) || null };
}

// ── GET /api/procurement/busy-lpo/fuel-preview?requisitionId=&supplierId= ───
router.get('/fuel-preview', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  try {
    const params = parseFuelParams(req.query);
    if (!params.requisitionId) return res.status(400).json({ error: 'requisitionId is required' });
    if (!config.busyCom.enabled) {
      return res.json({ enabled: false, problems: ['Raising POs in Busy from this system is not switched on yet.'] });
    }
    const pool = await getPool();
    const erpPool = await getErpPool();
    const po = await buildFuelPurchaseOrder(pool, erpPool, { ...params, seriesName: config.busyCom.poSeriesName });
    const linked = await requisitionAlreadyLinked(pool, params.requisitionId);
    if (linked) po.problems.unshift(`This requisition is already linked to Busy LPO ${linked}.`);
    delete po.xml;
    const [suppliers, busyUser] = await Promise.all([
      listFuelSuppliers(pool, erpPool),
      getRaisingBusyUser(pool, erpPool, req.user.userId),
    ]);
    if (!busyUser) po.problems.push(BUSY_LINK_PROBLEM);
    res.json({ enabled: true, ...po, suppliers, busyUser, needsBusyLink: !busyUser });
  } catch (err) { next(err); }
});

// ── POST /api/procurement/busy-lpo/fuel-push  { requisitionId, supplierId } ──
router.post('/fuel-push', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  const params = parseFuelParams(req.body);
  const lockKey = `req:${params.requisitionId}`;
  let locked = false;
  try {
    if (!params.requisitionId || !params.supplierId) {
      return res.status(400).json({ error: 'requisitionId and supplierId are required' });
    }
    if (!config.busyCom.enabled) {
      return res.status(503).json({ error: 'Raising POs in Busy from this system is not switched on yet.' });
    }
    if (pushesInFlight.has(lockKey)) {
      return res.status(409).json({ error: 'This PO is already being raised in Busy — wait a moment.' });
    }
    pushesInFlight.add(lockKey);
    locked = true;

    const pool = await getPool();
    const erpPool = await getErpPool();

    const linked = await requisitionAlreadyLinked(pool, params.requisitionId);
    if (linked) return res.status(409).json({ error: `This requisition is already linked to Busy LPO ${linked}` });

    const busyUser = await getRaisingBusyUser(pool, erpPool, req.user.userId);
    if (!busyUser) return res.status(403).json({ error: BUSY_LINK_PROBLEM, needsBusyLink: true });

    const po = await buildFuelPurchaseOrder(pool, erpPool, { ...params, seriesName: config.busyCom.poSeriesName });
    if (po.problems.length > 0) return res.status(422).json({ error: po.problems[0], problems: po.problems });

    const existing = await findExistingPushedPo(erpPool, { rfqNumber: po.requisitionNo, partyCode: po.party.Code });
    const reused = !!existing;
    let saved = existing;
    if (!saved) {
      const r = await busyBridge.addVoucher(PO_VCHTYPE, po.xml);
      if (!r.ok) {
        logger.warn(`[BusyPush] Busy rejected fuel PO for ${po.requisitionNo} / ${po.supplierName}: ${r.error}`);
        return res.status(502).json({ error: `Busy did not save the PO: ${r.error}` });
      }
      saved = { vchNo: r.vchNo, vchCode: r.vchCode, untouched: true };
      logger.info(`[BusyPush] Busy saved ${saved.vchNo} (VchCode ${saved.vchCode}) for fuel ${po.requisitionNo} / ${po.vehicle} / ${po.supplierName}`);
    }
    const vchNo = saved.vchNo;
    const { approvalWarning, userWarning } = await finishPushedPo(erpPool, { ...saved, busyUser, fresh: saved.untouched });

    const [lpo] = await fetchBusyLpos(erpPool, { vchNos: [vchNo], limit: 1 });
    if (!lpo) {
      return res.status(502).json({ error: `Busy reported saving ${vchNo} but it can't be read back. Check Busy before raising it again.` });
    }
    let totalWarning = null;
    if (!reused && Math.abs(lpo.grandTotal - po.total) > 0.5) {
      totalWarning = `Busy's total for ${lpo.ordno} is ${lpo.grandTotal}, expected ${po.total}. Check the PO in Busy before approving.`;
      logger.warn(`[BusyPush] ${totalWarning}`);
    }

    const outcome = await createReconciliation(pool, {
      busyPurOrdNo: lpo.ordno,
      requisitionId: params.requisitionId,
      supplierId: params.supplierId,
      busySupplier: lpo.supplier,
      busyDate: lpo.date,
      totalActualAmt: lpo.totalAmt,
      notes: `Fuel for ${po.vehicle || po.store} raised in Busy from Requisitions by ${req.user.fullName || req.user.username}${po.litresOpen ? ' (litres open)' : ''}.`,
      reconciledByUserId: req.user.userId,
    });
    if (!outcome.created) {
      return res.status(500).json({ error: `PO ${lpo.ordno} was saved in Busy but could not be linked: ${outcome.reason}.`, lpo });
    }

    await writeAuditLog({
      entityType: 'Requisition', entityId: params.requisitionId, action: reused ? 'LinkPushedToBusy' : 'RaisedInBusy',
      userId: req.user.userId,
      newValues: { ...params, orderType: 'Fuel', vehicle: po.vehicle, busyOrdNo: lpo.ordno, expectedTotal: po.total, busyGrandTotal: lpo.grandTotal },
      ipAddress: req.ip, userAgent: req.get('User-Agent'),
    });

    res.status(201).json({ record: outcome.record, lpo, expectedTotal: po.total, reused, approvalWarning, totalWarning, userWarning });
  } catch (err) {
    next(err);
  } finally {
    if (locked) pushesInFlight.delete(lockKey);
  }
});


// ── Direct-supply orders (2026-11-24) ────────────────────────────────────────
// Sawdust and offcuts for F8 (AppSettings 'directSupply.items'): standing
// suppliers at their standing price, so no RFQ. Procurement shares each direct
// line of the requisition across one or more suppliers; each supplier gets one
// Busy PO for its share (as buyers do in Busy), priced from that supplier's
// last PO for the item. Other lines on the same requisition (e.g. firewood)
// carry on through the RFQ path. See services/direct-supply.service.js.
// Same safeguards as /fuel-push.
//   POST /direct-preview  { requisitionId, allocations? }  nothing saved
//   POST /direct-push     { requisitionId, allocations, priceReason?, closeRest? }
//   POST /direct-link     { requisitionId, ordnos, closeRest? }  POs keyed in Busy by hand
//   allocations: [{ supplierId, itemName, qty, price?, taxType? }] — price /
//   taxType only to depart from the standing ones (needs priceReason)
//   closeRest: nothing more is to be ordered on the direct lines

const QTY_TOLERANCE = 0.01;
const r3 = (n) => Math.round((Number(n) + Number.EPSILON) * 1000) / 1000;

function parseAllocations(list) {
  return (Array.isArray(list) ? list : []).slice(0, 40).map((a) => ({
    supplierId: parseInt(a.supplierId, 10) || null,
    itemName: String(a.itemName || '').trim(),
    qty: Number(a.qty),
    price: a.price === '' || a.price == null ? null : Number(a.price),
    taxType: a.taxType ? String(a.taxType) : null,
  })).filter((a) => a.supplierId && a.itemName && Number(a.qty) > 0);
}

/**
 * The direct-supply picture for a requisition (per direct item: asked,
 * already ordered, left, standing suppliers) and, for each supplier in the
 * allocations, the PO that would be raised. `problems` blocks the whole push.
 */
async function buildDirectPlan(pool, erpPool, requisitionId, allocations, priceReason) {
  const problems = [];
  const reqn = await directSupply.loadDirectRequisition(pool, requisitionId);
  if (!reqn) return { notFound: true, problems: ['Requisition not found'] };
  if (!reqn.isDirect) {
    return { requisition: { RequisitionId: reqn.RequisitionId, BusyOrdNo: reqn.BusyOrdNo }, items: [], pos: [], problems: ['This requisition has no direct-supply items (e.g. SAW DUST IN TONNES).'] };
  }
  if (/^Rejected|Cancelled|OnHold/.test(reqn.Status) || /^Pending(Ops|CentralStores)/.test(reqn.Status)) {
    problems.push(`This requisition is ${reqn.Status} — it is not with Procurement.`);
  }

  const busyItems = [];
  for (const name of reqn.directItems) {
    const it = await directSupply.resolveItem(erpPool, name);
    if (!it) problems.push(`Item "${name}" does not exist in Busy.`);
    else busyItems.push(it);
  }
  const pos = await directSupply.posForRequisition(pool, erpPool, reqn, busyItems);
  if (pos.handRaised.length) {
    problems.push(`Busy already has ${pos.handRaised.map((o) => `${o.ordno} (${o.party}: ${o.lines.map((l) => `${l.itemName} ${l.ordered}`).join(', ')})`).join('; ')} for ${reqn.BusyOrdNo}, keyed by hand. Link ${pos.handRaised.length === 1 ? 'it' : 'them'} first so nothing is ordered twice.`);
  }

  // Per item: asked (in the Busy unit), ordered so far, left, standing suppliers
  const items = [];
  for (const it of busyItems) {
    const lines = reqn.lines.filter((l) => l.directItem && l.directItem.toLowerCase() === it.Name.toLowerCase());
    const notes = [];
    let requested = 0;
    for (const l of lines) {
      const c = directSupply.toBusyUnit(l.Qty, l.Unit || it.Unit, it.Unit);
      requested += c.qty;
      if (c.note) notes.push(c.note);
    }
    const ordered = pos.orderedByItem(it.Name);
    const closed = lines.every((l) => l.DirectOrderedAt);
    items.push({
      code: it.Code, name: it.Name, unit: it.Unit, masterPrice: Number(it.MasterPrice) || 0,
      requested: r3(requested), ordered: r3(ordered),
      remaining: closed ? 0 : r3(Math.max(0, requested - ordered)),
      closed, closedPos: [...new Set(lines.map((l) => l.DirectPurOrdNos).filter(Boolean))].join(', '),
      unitNotes: notes,
      suppliers: await directSupply.standingSuppliers(pool, erpPool, it),
    });
  }
  const itemByName = new Map(items.map((i) => [i.name.toLowerCase(), i]));

  // Group the allocations by supplier: one PO each.
  const bySupplier = new Map();
  for (const a of allocations) {
    const item = itemByName.get(a.itemName.toLowerCase());
    if (!item) { problems.push(`"${a.itemName}" is not a direct-supply item on this requisition.`); continue; }
    const g = bySupplier.get(a.supplierId) || [];
    if (g.some((x) => x.item === item)) { problems.push(`The same supplier is given ${item.name} twice — give it one quantity.`); continue; }
    g.push({ ...a, item });
    bySupplier.set(a.supplierId, g);
  }

  const linkedSupplierIds = new Set(pos.linked.map((l) => l.SupplierId).filter(Boolean));
  const built = [];
  let needsReason = false;
  for (const [supplierId, allocs] of bySupplier) {
    const s = (await pool.request().input('id', sql.Int, supplierId).query('SELECT SupplierCode FROM dbo.Suppliers WHERE SupplierId = @id')).recordset[0];
    const partyCode = parseInt(String(s?.SupplierCode || '').trim(), 10);
    const lineInfo = [];
    for (const a of allocs) {
      const standingRow = a.item.suppliers.find((x) => x.supplierId === supplierId);
      let standing = standingRow ? { price: standingRow.standingPrice, taxType: standingRow.taxType, vchNo: standingRow.lastPoNo } : null;
      if (!standing && Number.isFinite(partyCode) && partyCode > 0) standing = await directSupply.standingPriceFor(erpPool, a.item.code, partyCode);
      const price = a.price != null && Number.isFinite(a.price) ? a.price : standing?.price ?? null;
      const taxType = a.taxType || standing?.taxType || null;
      const departs = !standing || (price != null && Math.abs(price - standing.price) > 0.001) || (taxType && taxType !== standing.taxType);
      if (departs) needsReason = true;
      lineInfo.push({ a, standing, price, taxType, departs, isStandingSupplier: !!standingRow });
    }
    const taxTypesUsed = [...new Set(lineInfo.map((l) => l.taxType).filter(Boolean))];
    const po = await buildDirectPurchaseOrder(pool, erpPool, {
      requisitionNo: reqn.BusyOrdNo, store: reqn.MatCenter, supplierId,
      lines: lineInfo.map((l) => ({ itemName: l.a.item.name, qty: l.a.qty, price: l.price })),
      taxType: taxTypesUsed.length === 1 ? taxTypesUsed[0] : null, seriesName: config.busyCom.poSeriesName,
    });
    if (taxTypesUsed.length > 1) {
      po.problems.unshift(`${po.supplierName}'s standing tax types differ between items (${taxTypesUsed.join(' / ')}) — choose one tax type for its PO.`);
    }
    if (linkedSupplierIds.has(supplierId)) {
      const l = pos.linked.find((x) => x.SupplierId === supplierId);
      po.problems.unshift(`${po.supplierName} already has ${l.BusyPurOrdNo} for this requisition — raise any more in Busy or amend that PO.`);
    }
    po.lines.forEach((l, i) => {
      l.standing = lineInfo[i].standing;
      l.departsFromStanding = lineInfo[i].departs;
      l.isStandingSupplier = lineInfo[i].isStandingSupplier;
    });
    po.departsFromStanding = lineInfo.some((l) => l.departs);
    built.push(po);
  }

  for (const item of items) {
    const allocated = r3(allocations.filter((a) => a.itemName.toLowerCase() === item.name.toLowerCase()).reduce((s, a) => s + a.qty, 0));
    item.allocated = allocated;
    if (allocated > item.remaining + QTY_TOLERANCE) {
      problems.push(item.closed
        ? `${item.name} on ${reqn.BusyOrdNo} is already closed.`
        : `${item.name}: ${allocated} ${item.unit} is more than the ${item.remaining} ${item.unit} still to order.`);
    }
  }
  if (needsReason && String(priceReason || '').trim().length < 3) {
    problems.push('A price or tax type differs from the supplier\'s standing one (or the supplier has none for the item) — give the reason.');
  }
  for (const p of built) {
    for (const x of p.problems) problems.push(p.supplierName && !x.includes(p.supplierName) ? `${p.supplierName}: ${x}` : x);
  }

  return {
    requisition: {
      RequisitionId: reqn.RequisitionId, BusyOrdNo: reqn.BusyOrdNo, MatCenter: reqn.MatCenter, Status: reqn.Status, BusyDate: reqn.BusyDate,
      allDirect: reqn.allDirect,
      lines: reqn.lines.map((l) => ({ ItemName: l.ItemName, Qty: l.Qty, Unit: l.Unit, direct: !!l.directItem, DirectOrderedAt: l.DirectOrderedAt, DirectPurOrdNos: l.DirectPurOrdNos, RFQId: l.RFQId })),
    },
    items, linked: pos.linked, handRaised: pos.handRaised,
    pos: built, needsReason, taxTypes: TAX_TYPES,
    problems: [...new Set(problems)],
  };
}

/** After POs are raised/linked: close the direct lines that are now fully ordered (or all of them with closeRest). */
async function closeFinishedLines(pool, requisitionId, items, addedByItem, ordnos, closeRest) {
  const done = items.filter((it) => !it.closed && (closeRest || r3(it.remaining - (addedByItem.get(it.name.toLowerCase()) || 0)) <= QTY_TOLERANCE));
  const requisitionDone = await directSupply.closeDirectLines(pool, requisitionId, done.map((i) => i.name), ordnos);
  return { closedItems: done.map((i) => i.name), requisitionDone };
}

router.post('/direct-preview', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  try {
    const requisitionId = parseInt(req.body.requisitionId, 10);
    if (!requisitionId) return res.status(400).json({ error: 'requisitionId is required' });
    const pool = await getPool();
    const erpPool = await getErpPool();
    const plan = await buildDirectPlan(pool, erpPool, requisitionId, parseAllocations(req.body.allocations), req.body.priceReason);
    if (plan.notFound) return res.status(404).json({ error: 'Requisition not found' });
    for (const p of plan.pos || []) delete p.xml;
    const busyUser = await getRaisingBusyUser(pool, erpPool, req.user.userId);
    if (!config.busyCom.enabled) plan.problems.unshift('Raising POs in Busy from this system is not switched on yet.');
    if (!busyUser) plan.problems.push(BUSY_LINK_PROBLEM);
    res.json({ enabled: config.busyCom.enabled, ...plan, busyUser, needsBusyLink: !busyUser });
  } catch (err) { next(err); }
});

router.post('/direct-push', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  const requisitionId = parseInt(req.body.requisitionId, 10);
  const lockKey = `req:${requisitionId}`;
  let locked = false;
  try {
    if (!requisitionId) return res.status(400).json({ error: 'requisitionId is required' });
    if (!config.busyCom.enabled) return res.status(503).json({ error: 'Raising POs in Busy from this system is not switched on yet.' });
    const allocations = parseAllocations(req.body.allocations);
    if (!allocations.length) return res.status(400).json({ error: 'Give at least one supplier and quantity.' });
    if (pushesInFlight.has(lockKey)) return res.status(409).json({ error: 'POs for this requisition are already being raised in Busy — wait a moment.' });
    pushesInFlight.add(lockKey);
    locked = true;

    const pool = await getPool();
    const erpPool = await getErpPool();
    const busyUser = await getRaisingBusyUser(pool, erpPool, req.user.userId);
    if (!busyUser) return res.status(403).json({ error: BUSY_LINK_PROBLEM, needsBusyLink: true });

    const priceReason = String(req.body.priceReason || '').trim();
    const plan = await buildDirectPlan(pool, erpPool, requisitionId, allocations, priceReason);
    if (plan.notFound) return res.status(404).json({ error: 'Requisition not found' });
    if (plan.problems.length) return res.status(422).json({ error: plan.problems[0], problems: plan.problems });

    // One Busy PO per supplier, one after the other. If Busy refuses one, stop:
    // the ones already saved stay saved and linked, the rest can be retried.
    const raised = [];
    const addedByItem = new Map();
    let failure = null;
    for (const po of plan.pos) {
      const existing = await findExistingPushedPo(erpPool, { rfqNumber: po.requisitionNo, partyCode: po.party.Code });
      let saved = existing;
      if (!saved) {
        const r = await busyBridge.addVoucher(PO_VCHTYPE, po.xml);
        if (!r.ok) {
          logger.warn(`[BusyPush] Busy rejected direct PO for ${po.requisitionNo} / ${po.supplierName}: ${r.error}`);
          failure = `Busy did not save the PO for ${po.supplierName}: ${r.error}`;
          break;
        }
        saved = { vchNo: r.vchNo, vchCode: r.vchCode, untouched: true };
        logger.info(`[BusyPush] Busy saved ${saved.vchNo} (VchCode ${saved.vchCode}) direct supply ${po.requisitionNo} / ${po.supplierName}: ${po.narration}`);
      }
      const warnings = Object.values(await finishPushedPo(erpPool, { ...saved, busyUser, fresh: saved.untouched })).filter(Boolean);
      const [lpo] = await fetchBusyLpos(erpPool, { vchNos: [saved.vchNo], limit: 1 });
      if (!lpo) {
        failure = `Busy reported saving ${saved.vchNo} for ${po.supplierName} but it can't be read back. Check Busy before raising it again.`;
        break;
      }
      if (!existing && Math.abs(lpo.grandTotal - po.total) > 0.5) {
        warnings.push(`Busy's total for ${lpo.ordno} is ${lpo.grandTotal}, expected ${po.total}. Check it in Busy before approving.`);
      }
      const what = po.lines.map((l) => `${l.itemName} ${l.qty} @${l.price}${l.departsFromStanding ? (l.standing ? ` (standing ${l.standing.price} ${l.standing.taxType})` : ' (no standing price)') : ''}`).join('; ');
      const outcome = await createReconciliation(pool, {
        busyPurOrdNo: lpo.ordno,
        requisitionId,
        supplierId: po.supplierId,
        busySupplier: lpo.supplier,
        busyDate: lpo.date,
        totalActualAmt: lpo.totalAmt,
        notes: `Direct supply raised in Busy from Requisitions by ${req.user.fullName || req.user.username}: ${what}, ${po.taxType}.${po.departsFromStanding ? ` Reason: ${priceReason}.` : ''}`.slice(0, 1000),
        reconciledByUserId: req.user.userId,
        markRequisitionsReconciled: false,
      });
      if (!outcome.created) warnings.push(`${lpo.ordno} was saved in Busy but could not be linked: ${outcome.reason}.`);
      for (const l of po.lines) addedByItem.set(l.itemName.toLowerCase(), r3((addedByItem.get(l.itemName.toLowerCase()) || 0) + l.qty));
      await writeAuditLog({
        entityType: 'Requisition', entityId: requisitionId, action: existing ? 'LinkPushedToBusy' : 'RaisedInBusy',
        userId: req.user.userId,
        newValues: {
          orderType: 'DirectSupply', supplierId: po.supplierId, supplier: po.supplierName, taxType: po.taxType,
          lines: po.lines.map((l) => ({ item: l.itemName, qty: l.qty, price: l.price, standing: l.standing })),
          priceReason: po.departsFromStanding ? priceReason : undefined, busyOrdNo: lpo.ordno, busyGrandTotal: lpo.grandTotal,
        },
        ipAddress: req.ip, userAgent: req.get('User-Agent'),
      });
      raised.push({ supplierName: po.supplierName, lines: po.lines.map((l) => ({ itemName: l.itemName, qty: l.qty, unit: l.unitName })), lpo, reused: !!existing, warnings });
    }

    let closed = { closedItems: [], requisitionDone: false };
    if (raised.length) {
      closed = await closeFinishedLines(pool, requisitionId, plan.items, addedByItem, raised.map((r) => r.lpo.ordno), !failure && req.body.closeRest === true);
    }
    if (failure && raised.length === 0) return res.status(502).json({ error: failure });
    res.status(failure ? 207 : 201).json({ raised, failure, ...closed });
  } catch (err) {
    next(err);
  } finally {
    if (locked) pushesInFlight.delete(lockKey);
  }
});

// Link POs Busy users keyed by hand for this requisition (narration = the
// requisition number) — so nothing is ordered twice and the lines close.
router.post('/direct-link', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  try {
    const requisitionId = parseInt(req.body.requisitionId, 10);
    const wanted = new Set((Array.isArray(req.body.ordnos) ? req.body.ordnos : []).map((o) => String(o).trim()).filter(Boolean));
    if (!requisitionId || !wanted.size) return res.status(400).json({ error: 'requisitionId and ordnos are required' });
    const pool = await getPool();
    const erpPool = await getErpPool();
    const plan = await buildDirectPlan(pool, erpPool, requisitionId, [], '');
    if (plan.notFound) return res.status(404).json({ error: 'Requisition not found' });
    if (!plan.items.length) return res.status(422).json({ error: plan.problems[0] || 'This requisition has no direct-supply items.' });
    const toLink = plan.handRaised.filter((o) => wanted.has(o.ordno));
    if (toLink.length !== wanted.size) {
      return res.status(422).json({ error: 'Only unlinked Busy POs naming this requisition in their narration can be linked here.' });
    }
    const linked = [];
    for (const o of toLink) {
      const sup = (await pool.request().input('c', sql.VarChar(20), String(o.partyCode)).query(
        'SELECT TOP 1 SupplierId FROM dbo.Suppliers WHERE LTRIM(RTRIM(SupplierCode)) = @c ORDER BY IsActive DESC, SupplierId')).recordset[0];
      const [lpo] = await fetchBusyLpos(erpPool, { vchNos: [o.ordno], limit: 1 });
      const outcome = await createReconciliation(pool, {
        busyPurOrdNo: o.ordno, requisitionId, supplierId: sup?.SupplierId || null,
        busySupplier: o.party, busyDate: o.date,
        totalActualAmt: lpo ? lpo.totalAmt : o.lines.reduce((s, l) => s + l.ordered * l.price, 0),
        notes: `Direct supply PO keyed in Busy by hand; linked from Requisitions by ${req.user.fullName || req.user.username}.`,
        reconciledByUserId: req.user.userId,
        markRequisitionsReconciled: false,
      });
      if (outcome.created) {
        linked.push(o.ordno);
        await writeAuditLog({
          entityType: 'Requisition', entityId: requisitionId, action: 'MarkRaisedInBusy', userId: req.user.userId,
          newValues: { orderType: 'DirectSupply', busyOrdNo: o.ordno, supplier: o.party, lines: o.lines },
          ipAddress: req.ip, userAgent: req.get('User-Agent'),
        });
      }
    }
    // Hand-raised quantities were already counted as ordered in the plan, so
    // only the lines Busy now covers in full (or all, with closeRest) close.
    const zero = new Map();
    const closed = linked.length
      ? await closeFinishedLines(pool, requisitionId, plan.items, zero, linked, req.body.closeRest === true)
      : { closedItems: [], requisitionDone: false };
    res.json({ linked, ...closed });
  } catch (err) { next(err); }
});

// ── Workshop repair LPOs (2026-12-01) ────────────────────────────────────────
// A repair quotation the Director approved (services/workshop-repair.service.js)
// becomes one Busy PO the way buyers key repairs by hand: the service item
// "Repair and Maintenance", qty 1 at the quoted cost, the job's store, and
// "[MTS REP-…] Repair of <item>" as the narration. Same safeguards as /fuel-push.
//   GET  /repair-preview?jobId=&supplierId=&taxType=   nothing saved
//   POST /repair-push   { jobId, supplierId, taxType }
//   POST /repair-link   { jobId, ordno }                a PO keyed in Busy by hand
const repairs = require('../../services/workshop-repair.service');

const repairNarration = (job) => `Repair of ${job.ItemName}${job.SerialNo ? ` (${job.SerialNo})` : ''}${Number(job.Qty) > 1 ? ` x${Number(job.Qty)}` : ''}`;

function parseRepairParams(src) {
  return {
    jobId: parseInt(src.jobId, 10) || null,
    supplierId: parseInt(src.supplierId, 10) || null,
    taxType: src.taxType ? String(src.taxType) : null,
  };
}

function repairJobProblem(job) {
  if (!job) return 'Repair job not found';
  if (job.BusyPurOrdNo) return `${job.JobNo} already has LPO ${job.BusyPurOrdNo}.`;
  if (job.Status !== repairs.S.ApprovedForLpo) return `${job.JobNo} is not approved by a Director yet (${repairs.STATUS_LABELS[job.Status] || job.Status}).`;
  return null;
}

async function buildRepairPo(pool, erpPool, job, { supplierId, taxType }) {
  const po = await buildDirectPurchaseOrder(pool, erpPool, {
    requisitionNo: job.JobNo, store: job.BusyStore, supplierId, taxType,
    lines: [{ itemName: repairs.REPAIR_PO_ITEM, qty: 1, price: Number(job.QuoteAmount) }],
    seriesName: config.busyCom.poSeriesName, narrationText: repairNarration(job),
  });
  if (!supplierId) po.problems = ['Choose the Busy supplier the LPO goes to.', ...po.problems.filter((p) => !/^Supplier not found/.test(p))];
  const expectedTax = repairs.TAX_TYPE_FOR_VAT[job.QuoteVat];
  po.taxDiffersFromQuote = !!(taxType && expectedTax && taxType !== expectedTax);
  return po;
}

/** Where the LPO normally goes: the repairer if it is a Busy supplier, else Busy's sundry cash vendor. */
async function defaultRepairSupplier(pool, job) {
  if (job.RepairerSupplierId && busyCodeOf({ SupplierCode: job.RepairerSupplierCode })) return job.RepairerSupplierId;
  const r = await pool.request().query(`SELECT TOP 1 SupplierId FROM dbo.Suppliers
    WHERE IsActive = 1 AND SupplierName LIKE 'CASH ACCOUNT SUNDRY VENDOR%' ORDER BY SupplierId`);
  return r.recordset[0]?.SupplierId || null;
}

router.get('/repair-preview', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  try {
    const params = parseRepairParams(req.query);
    if (!params.jobId) return res.status(400).json({ error: 'jobId is required' });
    if (!config.busyCom.enabled) return res.json({ enabled: false, problems: ['Raising POs in Busy from this system is not switched on yet.'] });
    const pool = await getPool();
    const erpPool = await getErpPool();
    const job = await repairs.loadJob(pool, params.jobId);
    if (!job) return res.status(404).json({ error: 'Repair job not found' });
    const defaultSupplierId = await defaultRepairSupplier(pool, job);
    const supplierId = params.supplierId || defaultSupplierId;
    const taxType = params.taxType || repairs.TAX_TYPE_FOR_VAT[job.QuoteVat] || null;
    const po = await buildRepairPo(pool, erpPool, job, { supplierId, taxType });
    const jobProblem = repairJobProblem(job);
    if (jobProblem) po.problems.unshift(jobProblem);
    delete po.xml;
    const busyUser = await getRaisingBusyUser(pool, erpPool, req.user.userId);
    if (!busyUser) po.problems.push(BUSY_LINK_PROBLEM);
    res.json({ enabled: true, ...po, supplierId, taxType, defaultSupplierId, taxTypes: TAX_TYPES, busyUser, needsBusyLink: !busyUser });
  } catch (err) { next(err); }
});

router.post('/repair-push', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  const params = parseRepairParams(req.body);
  const lockKey = `repair:${params.jobId}`;
  let locked = false;
  try {
    if (!params.jobId || !params.supplierId || !params.taxType) return res.status(400).json({ error: 'jobId, supplierId and taxType are required' });
    if (!config.busyCom.enabled) return res.status(503).json({ error: 'Raising POs in Busy from this system is not switched on yet.' });
    if (pushesInFlight.has(lockKey)) return res.status(409).json({ error: 'This LPO is already being raised in Busy — wait a moment.' });
    pushesInFlight.add(lockKey);
    locked = true;

    const pool = await getPool();
    const erpPool = await getErpPool();
    const job = await repairs.loadJob(pool, params.jobId);
    const jobProblem = repairJobProblem(job);
    if (jobProblem) return res.status(job ? 409 : 404).json({ error: jobProblem });

    const busyUser = await getRaisingBusyUser(pool, erpPool, req.user.userId);
    if (!busyUser) return res.status(403).json({ error: BUSY_LINK_PROBLEM, needsBusyLink: true });

    const po = await buildRepairPo(pool, erpPool, job, params);
    if (po.problems.length > 0) return res.status(422).json({ error: po.problems[0], problems: po.problems });

    const existing = await findExistingPushedPo(erpPool, { rfqNumber: job.JobNo, partyCode: po.party.Code });
    const reused = !!existing;
    let saved = existing;
    if (!saved) {
      const r = await busyBridge.addVoucher(PO_VCHTYPE, po.xml);
      if (!r.ok) {
        logger.warn(`[BusyPush] Busy rejected repair PO for ${job.JobNo} / ${po.supplierName}: ${r.error}`);
        return res.status(502).json({ error: `Busy did not save the PO: ${r.error}` });
      }
      saved = { vchNo: r.vchNo, vchCode: r.vchCode, untouched: true };
      logger.info(`[BusyPush] Busy saved ${saved.vchNo} (VchCode ${saved.vchCode}) for repair ${job.JobNo} / ${po.supplierName}`);
    }
    const { approvalWarning, userWarning } = await finishPushedPo(erpPool, { ...saved, busyUser, fresh: saved.untouched });

    const [lpo] = await fetchBusyLpos(erpPool, { vchNos: [saved.vchNo], limit: 1 });
    if (!lpo) return res.status(502).json({ error: `Busy reported saving ${saved.vchNo} but it can't be read back. Check Busy before raising it again.` });
    let totalWarning = null;
    if (!reused && Math.abs(lpo.grandTotal - po.total) > 0.5) {
      totalWarning = `Busy's total for ${lpo.ordno} is ${lpo.grandTotal}, expected ${po.total}. Check the PO in Busy before approving.`;
      logger.warn(`[BusyPush] ${totalWarning}`);
    }

    const ok = await repairs.transition(pool, job, {
      from: [repairs.S.ApprovedForLpo], to: repairs.S.InRepair, action: reused ? 'LpoLinked' : 'LpoRaised', userId: req.user.userId,
      remarks: `${lpo.ordno} — ${po.supplierName}, ${po.taxType}, total ${lpo.grandTotal}`,
      set: {
        LpoSupplierId: [sql.Int, params.supplierId], BusyPurOrdNo: [sql.VarChar(50), lpo.ordno], BusyVchCode: [sql.Int, lpo.vchCode],
        LpoTotal: [sql.Decimal(14, 2), lpo.grandTotal], LpoBy: [sql.Int, req.user.userId], LpoAt: [sql.DateTime2, new Date()],
      },
    });
    if (!ok) return res.status(500).json({ error: `PO ${lpo.ordno} was saved in Busy but the repair job had moved on — link it on the job.`, lpo });

    await writeAuditLog({
      entityType: 'RepairJob', entityId: job.RepairJobId, action: reused ? 'LinkPushedToBusy' : 'RaisedInBusy', userId: req.user.userId,
      newValues: { ...params, jobNo: job.JobNo, busyOrdNo: lpo.ordno, expectedTotal: po.total, busyGrandTotal: lpo.grandTotal },
      ipAddress: req.ip, userAgent: req.get('User-Agent'),
    });
    repairs.notifyCreator(pool, job, `Repair job ${job.JobNo} — LPO ${lpo.ordno} raised`, `LPO ${lpo.ordno} has been raised in Busy for this repair. Record the item's return when it comes back.`);
    res.status(201).json({ lpo, expectedTotal: po.total, reused, approvalWarning, totalWarning, userWarning });
  } catch (err) {
    next(err);
  } finally {
    if (locked) pushesInFlight.delete(lockKey);
  }
});

router.post('/repair-link', authenticate, authorize(...MARK_ROLES), async (req, res, next) => {
  try {
    const jobId = parseInt(req.body.jobId, 10) || null;
    const raw = String(req.body.ordno || '').trim();
    if (!jobId || !raw) return res.status(400).json({ error: 'jobId and the Busy PO number are required' });
    const pool = await getPool();
    const erpPool = await getErpPool();
    const job = await repairs.loadJob(pool, jobId);
    const jobProblem = repairJobProblem(job);
    if (jobProblem) return res.status(job ? 409 : 404).json({ error: jobProblem });

    const found = /^\d+$/.test(raw)
      ? await fetchBusyLpos(erpPool, { autoVchNo: parseInt(raw, 10), limit: 5 })
      : await fetchBusyLpos(erpPool, { vchNos: [raw], limit: 5 });
    if (found.length === 0) return res.status(404).json({ error: `Busy has no purchase order ${raw}` });
    if (found.length > 1) return res.status(409).json({ error: `More than one Busy PO matches ${raw} — enter the full number (e.g. Pur-3478---2026-27)` });
    const lpo = found[0];
    const other = (await pool.request().input('o', sql.VarChar(50), lpo.ordno).input('id', sql.Int, jobId)
      .query('SELECT JobNo FROM dbo.RepairJobs WHERE BusyPurOrdNo = @o AND RepairJobId <> @id')).recordset[0];
    if (other) return res.status(409).json({ error: `${lpo.ordno} is already linked to repair job ${other.JobNo}` });
    const supplier = (await pool.request().input('c', sql.VarChar(50), String(lpo.supplierCode))
      .query('SELECT TOP 1 SupplierId FROM dbo.Suppliers WHERE LTRIM(RTRIM(SupplierCode)) = @c ORDER BY IsActive DESC')).recordset[0];

    const ok = await repairs.transition(pool, job, {
      from: [repairs.S.ApprovedForLpo], to: repairs.S.InRepair, action: 'LpoLinked', userId: req.user.userId,
      remarks: `${lpo.ordno} keyed in Busy — ${lpo.supplier}, total ${lpo.grandTotal}`,
      set: {
        LpoSupplierId: [sql.Int, supplier?.SupplierId || null], BusyPurOrdNo: [sql.VarChar(50), lpo.ordno], BusyVchCode: [sql.Int, lpo.vchCode],
        LpoTotal: [sql.Decimal(14, 2), lpo.grandTotal], LpoBy: [sql.Int, req.user.userId], LpoAt: [sql.DateTime2, new Date()],
      },
    });
    if (!ok) return res.status(409).json({ error: `${job.JobNo} has moved on — reload it` });
    await writeAuditLog({ entityType: 'RepairJob', entityId: jobId, action: 'LinkBusyLpo', userId: req.user.userId,
      newValues: { jobNo: job.JobNo, busyOrdNo: lpo.ordno }, ipAddress: req.ip, userAgent: req.get('User-Agent') });
    repairs.notifyCreator(pool, job, `Repair job ${job.JobNo} — LPO ${lpo.ordno} raised`, `LPO ${lpo.ordno} has been raised in Busy for this repair. Record the item's return when it comes back.`);
    res.json({ lpo });
  } catch (err) { next(err); }
});

module.exports = router;
