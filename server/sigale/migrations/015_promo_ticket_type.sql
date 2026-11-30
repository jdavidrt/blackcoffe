-- ============================================================
-- SÍGALE — MIGRATION 015: promo ticket type (ticket_stages.kind)
--
-- A promo is a ticket_stages row with kind = 'promo', sold in packs of
-- packSize seats, at most maxPacksPerOrder packs per order. It lives in
-- ticket_stages so tickets.stageId, the per-stage counters and every
-- confirm / reject / expire / delete path work unchanged. It sits OUTSIDE
-- the stage chain:
--   * activeFlag now ignores promo rows, so uqOneActiveStagePerEvent still
--     means "one active STAGE per event". A promo row stays status='active'
--     for good. "Agotado" is derived from its counters, never from status.
--   * code filters kind = 'stage' wherever it counts, demotes or promotes
--     the active stage (see DB_SCHEMA.md).
-- Counters are in seats: totalQuantity 40 = 20 packs of 2.
--
-- Seeds the "Promo 2x50k" for slug astromelias2 only (no-op elsewhere):
-- 25000 per seat, packs of 2, 20 packs total, max 5 packs per order.
--
-- IDEMPOTENT: every step is guarded. Each line below is a single
-- statement (no inline semicolons or double dashes inside a statement).
-- Scope guardrail: touches ONLY the Sígale-owned ticket_stages table.
-- ============================================================

SET @kind_exists := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ticket_stages' AND COLUMN_NAME = 'kind');
SET @ddl_kind := IF(@kind_exists = 0, 'ALTER TABLE ticket_stages ADD COLUMN kind ENUM(''stage'',''promo'') NOT NULL DEFAULT ''stage'', ADD COLUMN packSize TINYINT UNSIGNED NULL, ADD COLUMN maxPacksPerOrder TINYINT UNSIGNED NULL', 'DO 0');
PREPARE st_kind FROM @ddl_kind;
EXECUTE st_kind;
DEALLOCATE PREPARE st_kind;

SET @flag_needs_kind := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ticket_stages' AND COLUMN_NAME = 'activeFlag' AND GENERATION_EXPRESSION NOT LIKE '%kind%');
SET @idx_exists := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ticket_stages' AND INDEX_NAME = 'uqOneActiveStagePerEvent');
SET @ddl_drop_idx := IF(@flag_needs_kind > 0 AND @idx_exists > 0, 'ALTER TABLE ticket_stages DROP INDEX uqOneActiveStagePerEvent', 'DO 0');
PREPARE st_drop_idx FROM @ddl_drop_idx;
EXECUTE st_drop_idx;
DEALLOCATE PREPARE st_drop_idx;

SET @ddl_flag := IF(@flag_needs_kind > 0, 'ALTER TABLE ticket_stages MODIFY COLUMN activeFlag TINYINT GENERATED ALWAYS AS (IF(status = ''active'' AND kind = ''stage'', 1, NULL)) STORED', 'DO 0');
PREPARE st_flag FROM @ddl_flag;
EXECUTE st_flag;
DEALLOCATE PREPARE st_flag;

SET @idx_exists := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ticket_stages' AND INDEX_NAME = 'uqOneActiveStagePerEvent');
SET @ddl_add_idx := IF(@idx_exists = 0, 'ALTER TABLE ticket_stages ADD UNIQUE KEY uqOneActiveStagePerEvent (eventId, activeFlag)', 'DO 0');
PREPARE st_add_idx FROM @ddl_add_idx;
EXECUTE st_add_idx;
DEALLOCATE PREPARE st_add_idx;

INSERT INTO ticket_stages (eventId, name, price, totalQuantity, soldQuantity, reservedQuantity, sortOrder, status, kind, packSize, maxPacksPerOrder) SELECT e.id, 'Promo 2×50k', 25000.00, 40, 0, 0, 1000, 'active', 'promo', 2, 5 FROM events e WHERE e.slug = 'astromelias2' AND NOT EXISTS (SELECT 1 FROM ticket_stages p WHERE p.eventId = e.id AND p.kind = 'promo');
