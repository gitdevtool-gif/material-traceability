-- ============================================================
-- Requisition item "for" Mat Centre (2026-12-01)
--
-- The Workshop raises requisitions under its own Mat Centre ("Workshop"),
-- but each item is usually for another section: F1, F2, CENTRAL STORES,
-- Admin... The Workshop clerk now names it per item, and Procurement, the
-- Director, the Workshop HOD and Central Stores see it next to the item.
-- NULL on every other requisition (the item is for the requisition's own
-- Mat Centre).
--
-- Safe to re-run.
-- ============================================================
SET NOCOUNT ON;

IF COL_LENGTH('dbo.RequisitionItems', 'ForMatCenter') IS NULL
  ALTER TABLE dbo.RequisitionItems ADD ForMatCenter NVARCHAR(60) NULL;
GO
