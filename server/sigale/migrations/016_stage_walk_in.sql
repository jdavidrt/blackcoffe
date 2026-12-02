-- ============================================================
-- SÍGALE — MIGRATION 016: ticket_stages.walkInEnabled
--
-- Per-stage "Vender en taquilla" switch, set in /edit. createWalkInSale
-- accepts a stage when it is `active` OR walkInEnabled = 1, so the door can
-- sell e.g. "Taquilla" while an earlier etapa is still the active one.
-- A walk-in on a non-active stage only bumps soldQuantity (capped by the
-- availability check); it never changes that stage's status.
--
-- IDEMPOTENT: guarded via information_schema + PREPARE/EXECUTE, matching
-- 012's pattern. Touches ONLY the Sígale-owned `ticket_stages` table.
-- ============================================================

SET @walkin_col_exists := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ticket_stages' AND COLUMN_NAME = 'walkInEnabled');
SET @ddl_walkin := IF(@walkin_col_exists = 0, 'ALTER TABLE ticket_stages ADD COLUMN walkInEnabled TINYINT(1) NOT NULL DEFAULT 0 AFTER maxPacksPerOrder', 'DO 0');
PREPARE st_walkin FROM @ddl_walkin;
EXECUTE st_walkin;
DEALLOCATE PREPARE st_walkin;
