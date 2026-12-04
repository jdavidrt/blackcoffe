-- ============================================================
-- SÍGALE — MIGRATION 018: Libido Sonoro guest passes for astromelias2 (event id 5)
-- Data only. Same pattern as 017: band string taken from the event's
-- lineup (case-insensitive), rows already on the list (same name or
-- same ID) are skipped.
--
-- Touches ONLY guest_passes (Sígale-owned).
-- ============================================================

INSERT INTO guest_passes (eventId, band, holderName, holderIdNumber, type)
SELECT 5,
       COALESCE(
         (SELECT jt.name
            FROM events e,
                 JSON_TABLE(e.artists, '$[*]' COLUMNS (name VARCHAR(160) PATH '$')) jt
           WHERE e.id = 5 AND UPPER(TRIM(jt.name)) = UPPER(v.band)
           LIMIT 1),
         v.band),
       v.holderName, v.holderIdNumber, v.type
  FROM (
              SELECT 'Libido Sonoro' AS band, 'Cristian David Suarez' AS holderName, '1031168854' AS holderIdNumber, 'artist' AS type
    UNION ALL SELECT 'Libido Sonoro', 'Julian Villalobos',           '1073716112', 'artist'
    UNION ALL SELECT 'Libido Sonoro', 'Juan Sebastian Ballen',       '1032506863', 'artist'
    UNION ALL SELECT 'Libido Sonoro', 'Cristian Michell Linares',    '1073716583', 'artist'
    UNION ALL SELECT 'Libido Sonoro', 'Stephania Ortega',            '1003689976', 'courtesy'
    UNION ALL SELECT 'Libido Sonoro', 'Sabina Sabatini',             '1126810884', 'courtesy'
    UNION ALL SELECT 'Libido Sonoro', 'Maria Fernanda Caicedo Diaz', '1019137820', 'courtesy'
  ) v
 WHERE NOT EXISTS (
   SELECT 1 FROM guest_passes g
    WHERE g.eventId = 5
      AND (g.holderName = v.holderName OR g.holderIdNumber = v.holderIdNumber)
 );
