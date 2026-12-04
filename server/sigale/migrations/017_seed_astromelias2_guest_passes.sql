-- ============================================================
-- SÍGALE — MIGRATION 017: guest passes for astromelias2 (event id 5)
-- Data only. Door list for 2026-12-04: CASET (placeholder ID 00000000)
-- and Platanosis (real IDs).
--
-- The band string is taken from the event's own lineup (events.artists,
-- case-insensitive match) so passes group under the exact lineup name;
-- it falls back to the literal if the lineup has no match.
-- Rows whose name (or real ID) is already on event 5's list are skipped,
-- so Tomás Quiroga / re-runs never duplicate.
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
              SELECT 'CASET' AS band, 'Julio César Mejía' AS holderName, '00000000' AS holderIdNumber, 'artist' AS type
    UNION ALL SELECT 'CASET', 'Diego Castro',                    '00000000',   'artist'
    UNION ALL SELECT 'CASET', 'Emilio Silva',                    '00000000',   'artist'
    UNION ALL SELECT 'CASET', 'Felipe Lizarralde',               '00000000',   'artist'
    UNION ALL SELECT 'CASET', 'Santiago Cortés',                 '00000000',   'artist'
    UNION ALL SELECT 'CASET', 'Lucia Ladino',                    '00000000',   'artist'
    UNION ALL SELECT 'CASET', 'María Paula Ramos',               '00000000',   'crew'
    UNION ALL SELECT 'CASET', 'Roger Rodríguez',                 '00000000',   'crew'
    UNION ALL SELECT 'CASET', 'Santiago Mayorga',                '00000000',   'crew'
    UNION ALL SELECT 'CASET', 'Sofía Beltrán',                   '00000000',   'courtesy'
    UNION ALL SELECT 'CASET', 'Irene Valero',                    '00000000',   'courtesy'
    UNION ALL SELECT 'Platanosis', 'Laia Alba',                       '1032491600', 'courtesy'
    UNION ALL SELECT 'Platanosis', 'Sandra Liliana Tobar Osorio',     '63362932',   'courtesy'
    UNION ALL SELECT 'Platanosis', 'Natalia Artunduaga',              '1004083508', 'courtesy'
    UNION ALL SELECT 'Platanosis', 'Ana Artunduaga',                  '1083925947', 'courtesy'
    UNION ALL SELECT 'Platanosis', 'Daniel Mateus',                   '1067590412', 'courtesy'
    UNION ALL SELECT 'Platanosis', 'Juan Felipe Urrego Tobar',        '1070923739', 'artist'
    UNION ALL SELECT 'Platanosis', 'Sergio Eduardo Angel Becerra',    '1030631118', 'artist'
    UNION ALL SELECT 'Platanosis', 'Juan Sebastián Quiñones Murillo', '1110544100', 'artist'
    UNION ALL SELECT 'Platanosis', 'Diego Alejandro Martínez Téllez', '1014269227', 'artist'
    UNION ALL SELECT 'Platanosis', 'Diana María Mateus Urrea',        '1026303383', 'artist'
  ) v
 WHERE NOT EXISTS (
   SELECT 1 FROM guest_passes g
    WHERE g.eventId = 5
      AND (g.holderName = v.holderName
           OR (v.holderIdNumber <> '00000000' AND g.holderIdNumber = v.holderIdNumber))
 );
