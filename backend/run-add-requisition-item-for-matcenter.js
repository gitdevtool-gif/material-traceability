// One-off runner for add-requisition-item-for-matcenter.sql (root of repo).
// Adds RequisitionItems.ForMatCenter (Workshop items are for F1, F2, CENTRAL STORES...). Safe to re-run.
const { getPool, closePool } = require('./src/db');
const fs = require('fs');
const path = require('path');

async function run() {
  try {
    const pool = await getPool();
    const migrationSql = fs.readFileSync(path.join(__dirname, '..', 'add-requisition-item-for-matcenter.sql'), 'utf8');
    const cleaned = migrationSql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
    for (const batch of cleaned.split(/^\s*GO\s*$/im)) {
      const trimmed = batch.trim();
      if (trimmed) await pool.request().query(trimmed);
    }
    console.log('add-requisition-item-for-matcenter.sql applied successfully');
  } catch (err) {
    console.error('Migration failed:', err.message);
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
run();
