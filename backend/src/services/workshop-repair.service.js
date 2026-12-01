/**
 * Workshop repairs (2026-12-01) — items the Workshop sends outside for repair.
 * See add-workshop-repairs.sql for the flow and tables.
 *
 * Every step is a guarded status change (UPDATE ... WHERE Status IN (...)),
 * so two people acting on the same job at once can't both win, and each
 * step is written to RepairJobEvents for the job's history.
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { getPool, sql } = require('../db');
const config = require('../config');
const logger = require('../logger');
const { sendSimpleEmail } = require('./email.service');

// The Busy service item every repair LPO is raised on (55 hand-keyed repair POs
// this FY use it: qty 1 at the quoted price, the work in the narration).
const REPAIR_PO_ITEM = process.env.REPAIR_PO_ITEM || 'Repair and Maintenance';
const WORKSHOP_MAT_CENTER = 'Workshop';

const S = {
  PendingHOD: 'PendingHOD',
  RejectedByHOD: 'RejectedByHOD',
  ApprovedToSend: 'ApprovedToSend',
  SentOut: 'SentOut',
  WithRepairer: 'WithRepairer',
  PendingDirector: 'PendingDirector',
  RejectedByDirector: 'RejectedByDirector',
  ApprovedForLpo: 'ApprovedForLpo',
  InRepair: 'InRepair',
  Returned: 'Returned',
  Cancelled: 'Cancelled',
};

const STATUS_LABELS = {
  PendingHOD: 'Awaiting Workshop HOD',
  RejectedByHOD: 'Rejected by HOD',
  ApprovedToSend: 'Approved — to send out',
  SentOut: 'Sent — awaiting repairer',
  WithRepairer: 'With repairer — awaiting quote',
  PendingDirector: 'Awaiting Director',
  RejectedByDirector: 'Quote rejected — collect item',
  ApprovedForLpo: 'Approved — awaiting LPO',
  InRepair: 'LPO raised — in repair',
  Returned: 'Returned',
  Cancelled: 'Cancelled',
};

// The item is outside the factory in these states.
const OUT_STATES = [S.SentOut, S.WithRepairer, S.PendingDirector, S.RejectedByDirector, S.ApprovedForLpo, S.InRepair];
// The repairer can act on their link in these states.
const LINK_RECEIVE_STATES = [S.SentOut];
const LINK_QUOTE_STATES = [S.SentOut, S.WithRepairer];

const VAT_OPTIONS = ['Inclusive', 'Exclusive', 'Exempt'];
// Quote VAT -> Busy tax type used on the LPO (the buyer can change it).
const TAX_TYPE_FOR_VAT = { Inclusive: 'VAT/TaxIncl.', Exclusive: 'VAT/16%', Exempt: 'VAT/Exempt' };

const WORKSHOP_ROLES = ['WorkshopHOD', 'Admin'];
const HOD_ROLES = ['WorkshopHOD', 'Admin'];
const DIRECTOR_ROLES = ['Director', 'Admin'];
const LPO_ROLES = ['Procurement', 'Admin'];
// Staff who may record the repairer's receipt / quote on their behalf.
const QUOTE_ROLES = ['WorkshopHOD', 'Procurement', 'Admin'];
const VIEW_ROLES = ['WorkshopHOD', 'Director', 'Procurement', 'Admin', 'Viewer', 'Auditor', 'GrnReviewer'];

async function assignedMatCenter(pool, userId) {
  const r = await pool.request().input('id', sql.Int, userId).query('SELECT AssignedMatCenter FROM dbo.Users WHERE UserId = @id');
  return String(r.recordset[0]?.AssignedMatCenter || '').trim();
}

/** What this user may do on Workshop Repairs. Workshop staff = anyone assigned to the Workshop Mat Centre. */
async function accessFor(pool, user) {
  const role = user.role;
  const workshopStaff = (await assignedMatCenter(pool, user.userId)).toLowerCase() === WORKSHOP_MAT_CENTER.toLowerCase();
  const workshop = workshopStaff || WORKSHOP_ROLES.includes(role);
  return {
    view: workshop || VIEW_ROLES.includes(role),
    create: workshop,
    send: workshop,
    hod: HOD_ROLES.includes(role),
    director: DIRECTOR_ROLES.includes(role),
    lpo: LPO_ROLES.includes(role),
    quote: workshop || QUOTE_ROLES.includes(role),
    returns: workshop,
  };
}

async function generateJobNo(transaction) {
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const result = await new sql.Request(transaction)
    .input('seqType', sql.VarChar(20), 'REPAIR')
    .input('seqDate', sql.Date, new Date())
    .query(`
      MERGE dbo.NumberSequences AS tgt
      USING (SELECT @seqType AS SequenceType, @seqDate AS SequenceDate) AS src
        ON tgt.SequenceType = src.SequenceType AND tgt.SequenceDate = src.SequenceDate
      WHEN MATCHED THEN UPDATE SET LastNumber = tgt.LastNumber + 1
      WHEN NOT MATCHED THEN INSERT (SequenceType, SequenceDate, LastNumber) VALUES (src.SequenceType, src.SequenceDate, 1)
      OUTPUT INSERTED.LastNumber;`);
  return `REP-${today}-${String(result.recordset[0].LastNumber).padStart(4, '0')}`;
}

const JOB_SELECT = `
  SELECT j.*, s.SupplierName AS RepairerSupplierName, s.SupplierCode AS RepairerSupplierCode,
         ls.SupplierName AS LpoSupplierName,
         uc.FullName AS CreatedByName, uh.FullName AS HodByName, us.FullName AS SentByName,
         ud.FullName AS DirectorByName, ul.FullName AS LpoByName, ur.FullName AS ReturnedByName
  FROM dbo.RepairJobs j
  LEFT JOIN dbo.Suppliers s  ON s.SupplierId = j.RepairerSupplierId
  LEFT JOIN dbo.Suppliers ls ON ls.SupplierId = j.LpoSupplierId
  LEFT JOIN dbo.Users uc ON uc.UserId = j.CreatedBy
  LEFT JOIN dbo.Users uh ON uh.UserId = j.HodBy
  LEFT JOIN dbo.Users us ON us.UserId = j.SentBy
  LEFT JOIN dbo.Users ud ON ud.UserId = j.DirectorBy
  LEFT JOIN dbo.Users ul ON ul.UserId = j.LpoBy
  LEFT JOIN dbo.Users ur ON ur.UserId = j.ReturnedBy`;

async function loadJob(pool, id) {
  const r = await pool.request().input('id', sql.Int, id).query(`${JOB_SELECT} WHERE j.RepairJobId = @id`);
  return r.recordset[0] || null;
}

async function loadJobByToken(pool, token) {
  const r = await pool.request().input('t', sql.UniqueIdentifier, token).query(`${JOB_SELECT} WHERE j.Token = @t`);
  return r.recordset[0] || null;
}

async function loadEvents(pool, id) {
  const r = await pool.request().input('id', sql.Int, id).query(`
    SELECT e.EventId, e.Action, e.FromStatus, e.ToStatus, e.Remarks, e.At,
           COALESCE(u.FullName, e.Actor) AS ActorName
    FROM dbo.RepairJobEvents e LEFT JOIN dbo.Users u ON u.UserId = e.UserId
    WHERE e.RepairJobId = @id ORDER BY e.At, e.EventId`);
  return r.recordset;
}

async function addEvent(runner, { jobId, action, from, to, userId, actor, remarks }) {
  await runner.request()
    .input('id', sql.Int, jobId).input('a', sql.VarChar(40), action)
    .input('f', sql.VarChar(30), from || null).input('t', sql.VarChar(30), to || null)
    .input('u', sql.Int, userId || null).input('actor', sql.NVarChar(200), actor || null)
    .input('r', sql.NVarChar(1000), remarks || null)
    .query(`INSERT INTO dbo.RepairJobEvents (RepairJobId, Action, FromStatus, ToStatus, UserId, Actor, Remarks)
            VALUES (@id, @a, @f, @t, @u, @actor, @r)`);
}

/**
 * Move a job from one of `from` to `to`, setting the given columns.
 *   set: { Column: [sqlType, value] }
 * Returns false when the job was not in an allowed status (someone else got
 * there first) — the caller reports that.
 */
async function transition(pool, job, { from, to, action, userId, actor, remarks, set = {} }) {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const req = new sql.Request(tx).input('id', sql.Int, job.RepairJobId).input('to', sql.VarChar(30), to);
    from.forEach((s, i) => req.input(`f${i}`, sql.VarChar(30), s));
    const sets = Object.entries(set).map(([col, [type, value]], i) => {
      req.input(`c${i}`, type, value);
      return `${col} = @c${i}`;
    });
    const r = await req.query(`
      UPDATE dbo.RepairJobs SET Status = @to, UpdatedAt = SYSUTCDATETIME()${sets.length ? `, ${sets.join(', ')}` : ''}
      WHERE RepairJobId = @id AND Status IN (${from.map((_, i) => `@f${i}`).join(',')})`);
    if (r.rowsAffected[0] !== 1) { await tx.rollback(); return false; }
    await addEvent({ request: () => new sql.Request(tx) }, { jobId: job.RepairJobId, action, from: job.Status, to, userId, actor, remarks });
    await tx.commit();
    return true;
  } catch (err) {
    try { await tx.rollback(); } catch { /* already rolled back */ }
    throw err;
  }
}

function linkUrl(token) {
  return `${config.appUrl}/repair-quote/${String(token).toLowerCase()}`;
}

/** WhatsApp text for the repairer, with their link. */
function whatsappText(job) {
  return `Njoro Canning Factory — repair job ${job.JobNo}: ${job.ItemName}${job.Qty > 1 ? ` x${Number(job.Qty)}` : ''}.`
    + ` Please confirm you have received it and send your repair quotation here: ${linkUrl(job.Token)}`;
}

function whatsappNumber(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.startsWith('0')) d = `254${d.slice(1)}`;
  if (d.length === 9) d = `254${d}`;
  return d;
}

// ── Notifications (best effort: a failed email never blocks the step) ─────────

async function emailsForRoles(pool, roles) {
  const req = pool.request();
  roles.forEach((r, i) => req.input(`r${i}`, sql.VarChar(30), r));
  const r = await req.query(`SELECT Email FROM dbo.Users WHERE IsActive = 1 AND Email LIKE '%@%' AND Role IN (${roles.map((_, i) => `@r${i}`).join(',')})`);
  return r.recordset.map((x) => x.Email);
}

async function emailOfUser(pool, userId) {
  if (!userId) return null;
  const r = await pool.request().input('id', sql.Int, userId).query('SELECT Email FROM dbo.Users WHERE UserId = @id AND IsActive = 1');
  return r.recordset[0]?.Email || null;
}

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const money = (n) => (n == null ? '—' : `KES ${Number(n).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

function jobHtml(job, lead, { link } = {}) {
  const pageUrl = `${config.appUrl}/workshop/repairs?job=${job.RepairJobId}`;
  return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#111">
    <p>${lead}</p>
    <table cellpadding="6" style="border-collapse:collapse;border:1px solid #ddd">
      <tr><td><b>Job</b></td><td>${esc(job.JobNo)}</td></tr>
      <tr><td><b>Item</b></td><td>${esc(job.ItemName)}${job.SerialNo ? ` (${esc(job.SerialNo)})` : ''} — qty ${Number(job.Qty)}</td></tr>
      <tr><td><b>Fault</b></td><td>${esc(job.Fault)}</td></tr>
      <tr><td><b>Repairer</b></td><td>${esc(job.RepairerSupplierName || job.RepairerName)}</td></tr>
      ${job.QuoteAmount != null ? `<tr><td><b>Quote</b></td><td>${money(job.QuoteAmount)} (VAT ${esc(job.QuoteVat || '')})${job.QuoteDays ? `, ${job.QuoteDays} day(s)` : ''}</td></tr>` : ''}
    </table>
    <p><a href="${link || pageUrl}">${link ? 'Open the repair job' : 'Open in Workshop Repairs'}</a></p>
  </div>`;
}

async function notify(pool, to, subject, html) {
  try {
    const list = [...new Set((Array.isArray(to) ? to : [to]).filter(Boolean).map((e) => e.trim().toLowerCase()))];
    if (list.length) await sendSimpleEmail({ to: list, subject, html });
  } catch (err) {
    logger.warn(`[WorkshopRepairs] email "${subject}" failed: ${err.message}`);
  }
}

// Fired without awaiting in the routes, so they must never reject.
const safe = (name, fn) => async (...args) => {
  try { return await fn(...args); } catch (err) { logger.warn(`[WorkshopRepairs] ${name} failed: ${err.message}`); return false; }
};

const notifyHod = async (pool, job) => notify(pool,
  [config.email.requisitionWorkshopHodEmail, ...(await emailsForRoles(pool, ['WorkshopHOD']))],
  `Repair job ${job.JobNo} needs your approval`, jobHtml(job, 'The Workshop wants to send this item out for repair. Please approve or reject sending it out.'));

const notifyDirectors = async (pool, job) => notify(pool, await emailsForRoles(pool, ['Director']),
  `Repair quotation ${job.JobNo} — ${money(job.QuoteAmount)} needs approval`, jobHtml(job, 'A repair quotation is waiting for your approval before the LPO is raised.'));

const notifyProcurement = async (pool, job) => notify(pool,
  [...(await emailsForRoles(pool, ['Procurement'])), await emailOfUser(pool, job.CreatedBy)],
  `Repair job ${job.JobNo} approved — raise the LPO`, jobHtml(job, 'The Director approved this repair quotation. Procurement can now raise the LPO in Busy.'));

const notifyCreator = async (pool, job, subject, lead) => notify(pool, await emailOfUser(pool, job.CreatedBy), subject, jobHtml(job, lead));

const notifyRepairer = async (pool, job) => {
  if (!job.RepairerEmail || !/@/.test(job.RepairerEmail)) return false;
  await notify(pool, job.RepairerEmail, `Repair request ${job.JobNo} from Njoro Canning Factory`,
    jobHtml(job, `Dear ${esc(job.RepairerName)},<br/>We have sent you the item below for repair. Please use the link to confirm you have received it and to send us your repair quotation.`, { link: linkUrl(job.Token) }));
  return true;
};

// ── Quotation file upload (PDF or photo) ──────────────────────────────────────

const QUOTE_DIR = path.join(__dirname, '..', 'uploads', 'repair-quotes');
fs.mkdirSync(QUOTE_DIR, { recursive: true });
const QUOTE_MIME = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

const quoteUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, QUOTE_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '') || (file.mimetype === 'application/pdf' ? '.pdf' : '.jpg');
      cb(null, `${crypto.randomUUID()}${ext}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => (QUOTE_MIME.has(file.mimetype) ? cb(null, true) : cb(new Error('The quotation must be a PDF or a photo (JPEG, PNG, WEBP, HEIC)'))),
}).single('file');

/** Runs the upload; resolves to the stored URL (or null with no file). */
function receiveQuoteFile(req, res) {
  return new Promise((resolve, reject) => {
    quoteUpload(req, res, (err) => {
      if (err) { err.status = 400; return reject(err); }
      resolve(req.file ? `/uploads/repair-quotes/${req.file.filename}` : null);
    });
  });
}

function removeUploaded(req) {
  if (req.file?.path) fs.unlink(req.file.path, () => {});
}

/** Validates a quotation from the form (staff or repairer). Returns { quote } or { error }. */
function parseQuote(body) {
  const amount = Number(String(body.amount ?? '').replace(/,/g, ''));
  const vat = String(body.vat || '').trim();
  const days = body.days === '' || body.days == null ? null : parseInt(body.days, 10);
  const notes = String(body.notes || '').trim().slice(0, 1000);
  if (!(amount > 0)) return { error: 'Enter the repair cost' };
  if (amount > 100000000) return { error: 'The repair cost is too large' };
  if (!VAT_OPTIONS.includes(vat)) return { error: 'Say whether the cost includes VAT, excludes VAT, or is VAT exempt' };
  if (days != null && !(days >= 0 && days <= 365)) return { error: 'Days to repair must be between 0 and 365' };
  return { quote: { amount: Math.round(amount * 100) / 100, vat, days, notes } };
}

const quoteSet = (q, fileUrl, via) => ({
  QuoteAmount: [sql.Decimal(14, 2), q.amount],
  QuoteVat: [sql.VarChar(10), q.vat],
  QuoteDays: [sql.Int, q.days],
  QuoteNotes: [sql.NVarChar(1000), q.notes || null],
  ...(fileUrl ? { QuoteFileUrl: [sql.NVarChar(300), fileUrl] } : {}),
  QuotedAt: [sql.DateTime2, new Date()],
  QuotedVia: [sql.VarChar(10), via],
});

const notifiers = {
  notifyHod: safe('notifyHod', notifyHod),
  notifyDirectors: safe('notifyDirectors', notifyDirectors),
  notifyProcurement: safe('notifyProcurement', notifyProcurement),
  notifyCreator: safe('notifyCreator', notifyCreator),
  notifyRepairer: safe('notifyRepairer', notifyRepairer),
};

module.exports = {
  ...notifiers,
  REPAIR_PO_ITEM, S, STATUS_LABELS, OUT_STATES, LINK_RECEIVE_STATES, LINK_QUOTE_STATES, VAT_OPTIONS, TAX_TYPE_FOR_VAT,
  accessFor, generateJobNo, loadJob, loadJobByToken, loadEvents, addEvent, transition,
  linkUrl, whatsappText, whatsappNumber,
  receiveQuoteFile, removeUploaded, parseQuote, quoteSet,
  getPool,
};
