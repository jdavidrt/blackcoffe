/*
 * ============================================================
 * SÍGALE — EVENTS CONTROLLER
 * Public reads (published list, by slug, by id) and organizer writes
 * (create, edit, archive).
 *
 * Conventions:
 *   - Money as DECIMAL; timestamps persisted UTC, read back as -05:00
 *     with CONVERT_TZ; eventDate/openingTime/activatesAt are Bogotá
 *     wall-clock from the organizer, converted to UTC on write.
 *   - Inventory-touching writes use getConnection() transactions
 *     (events + ticket_stages must commit together).
 *   - Explicit column lists on every INSERT (no `SET ?` mass-assignment).
 *   - Aforo invariant (Σ stage.totalQuantity ≤ venueCapacity) validated
 *     in the app; 409 on violation.
 *
 * Organizer-only writes sit behind requireOrganizer (per-request bcrypt
 * check) at the route layer; the read routes stay public.
 * ============================================================
 */

import pool from '../db.js';
import { sendErrorEmail } from '../utils/emailNotifier.js';
import { BOGOTA, UTC } from '../utils/time.js';
import { assertNotDemo, assertOwnsEvent } from '../utils/authz.js';

// Columns we expose to the public, with datetimes converted to Bogotá time.
// isArchived IS exposed here (unlike scanKeyword, which never appears in any
// public payload): getEventById/getEventBySlug deliberately stay reachable
// for an archived event (still resolvable by direct slug), so
// LandingPage/PurchaseFlow need isArchived to gate the CTA and wizard
// ((salesOpen && !isArchived) || isDemo).
const EVENT_SELECT = `
  SELECT id, slug, name, description, artists, venue, address, venueCapacity,
         flyerImageUrl, bankQrImageUrl, whatsappNumber,
         isPublished, isDemo, salesOpen, isArchived,
         CONVERT_TZ(eventDate,   '${UTC}', '${BOGOTA}') AS eventDate,
         CONVERT_TZ(openingTime, '${UTC}', '${BOGOTA}') AS openingTime,
         CONVERT_TZ(createdAt,   '${UTC}', '${BOGOTA}') AS createdAt
  FROM events`;

// Lightweight row shape for the root landing grid — no stages, no address.
const EVENT_LIST_SELECT = `
  SELECT id, slug, name, venue, flyerImageUrl, isDemo,
         CONVERT_TZ(eventDate, '${UTC}', '${BOGOTA}') AS eventDate
  FROM events`;

const STAGE_SELECT = `
  SELECT id, eventId, name, price, totalQuantity, soldQuantity, reservedQuantity,
         sortOrder, status, kind, packSize, maxPacksPerOrder, walkInEnabled,
         CONVERT_TZ(activatesAt, '${UTC}', '${BOGOTA}') AS activatesAt
  FROM ticket_stages
  WHERE eventId = ?
  ORDER BY sortOrder ASC`;

/**
 * Shape a full event response: the event, its stages (each with
 * `cuposRestantes` = total - sold - reserved), the single active stage, and
 * the promo row (kind = 'promo', migration 015) or null. The promo is kept
 * out of `stages` so the /edit form never sees or resubmits it.
 */
async function buildEventPayload(conn, eventRow) {
  const [stages] = await conn.query(STAGE_SELECT, [eventRow.id]);

  const decorated = stages.map((s) => ({
    ...s,
    cuposRestantes: Number(s.totalQuantity) - Number(s.soldQuantity) - Number(s.reservedQuantity),
  }));

  // artists is JSON in the DB; mysql2 may hand it back as a string.
  let artists = eventRow.artists;
  if (typeof artists === 'string') {
    try {
      artists = JSON.parse(artists);
    } catch {
      artists = [];
    }
  }

  return {
    ...eventRow,
    artists,
    stages: decorated.filter((s) => s.kind !== 'promo'),
    activeStage: decorated.find((s) => s.kind !== 'promo' && s.status === 'active') || null,
    promo: decorated.find((s) => s.kind === 'promo') || null,
  };
}

/**
 * GET /api/events/:id  (public)
 * Event + active stage + cupos restantes.
 */
export const getEventById = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const [[event]] = await conn.query(`${EVENT_SELECT} WHERE id = ? LIMIT 1`, [req.params.id]);
    if (!event) {
      return res.status(404).json({ message: 'Evento no encontrado' });
    }
    res.json(await buildEventPayload(conn, event));
  } catch (error) {
    sendErrorEmail(req, error, 'getEventById');
    return res.status(500).json({ message: error.message });
  } finally {
    conn.release();
  }
};

/**
 * GET /api/events  (public)
 * Root landing grid: every published event, newest first. Lightweight rows
 * (no stages/address) — the landing card only needs flyer/name/date/venue.
 */
export const listPublishedEvents = async (req, res) => {
  try {
    // Archived events are excluded regardless of isPublished — an
    // archived event is "put away", not merely unlisted.
    const [rows] = await pool.query(
      `${EVENT_LIST_SELECT} WHERE isPublished = 1 AND isArchived = 0 ORDER BY eventDate DESC`,
    );
    res.json(rows);
  } catch (error) {
    sendErrorEmail(req, error, 'listPublishedEvents');
    return res.status(500).json({ message: error.message });
  }
};

/**
 * GET /api/events/all?includeArchived=1  (organizer — requireOrganizer at the route)
 * Every event the caller can manage, for the organizer's event selector and
 * the events-admin page.
 *
 * Role scoping: a `super_admin` sees every event (archived excluded
 * unless includeArchived=1, for the events-admin "show archived" toggle); an
 * `event_admin` sees only events it is assigned to via `organizer_events`
 * (archived always excluded — an event_admin has no archive UI). This is the
 * ONLY response that carries `scanKeyword` — never the public list/by-slug/
 * by-id payloads.
 */
export const listAllEvents = async (req, res) => {
  try {
    const includeArchived = req.query.includeArchived === '1' && req.organizer?.role === 'super_admin';
    const cols = `e.id, e.slug, e.name, e.venue, e.flyerImageUrl, e.isDemo, e.isPublished, e.salesOpen,
         e.isArchived, e.scanKeyword,
         CONVERT_TZ(e.eventDate, '${UTC}', '${BOGOTA}') AS eventDate`;

    let sql;
    const params = [];
    if (req.organizer?.role === 'super_admin') {
      sql = `SELECT ${cols} FROM events e`;
      if (!includeArchived) sql += ' WHERE e.isArchived = 0';
    } else {
      sql = `SELECT ${cols} FROM events e
             JOIN organizer_events oe ON oe.eventId = e.id AND oe.organizerId = ?
             WHERE e.isArchived = 0`;
      params.push(req.organizer?.id);
    }
    sql += ' ORDER BY e.eventDate DESC';
    const [rows] = await pool.query(sql, params);
    res.json(rows);
  } catch (error) {
    sendErrorEmail(req, error, 'listAllEvents');
    return res.status(500).json({ message: error.message });
  }
};

/**
 * GET /api/events/by-slug/:slug  (public)
 * Event + active stage + cupos restantes, resolved by URL slug. Deliberately
 * does NOT filter isPublished — an organizer can share an unpublished event's
 * link privately before flipping "visible en la página principal" (soft
 * launch). isPublished only gates the root landing list above.
 */
export const getEventBySlug = async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const [[event]] = await conn.query(`${EVENT_SELECT} WHERE slug = ? LIMIT 1`, [req.params.slug]);
    if (!event) {
      return res.status(404).json({ message: 'Evento no encontrado' });
    }
    res.json(await buildEventPayload(conn, event));
  } catch (error) {
    sendErrorEmail(req, error, 'getEventBySlug');
    return res.status(500).json({ message: error.message });
  } finally {
    conn.release();
  }
};

// ── Validation helpers ─────────────────────────────────────────────────────────

const REQUIRED_EVENT_FIELDS = ['name', 'eventDate', 'openingTime', 'venue', 'venueCapacity'];

// Words that would shadow a real static route or asset if used as an event
// slug (every event lives at /:slug at the app root). Deliberately does NOT
// include 'demo' — that slug is protected by the DB's uqEventSlug uniqueness
// instead (it's ordinary event data, not a literal app route), so attempting
// to claim it surfaces the ER_DUP_ENTRY 409 below, not this one.
const RESERVED_SLUGS = new Set([
  'admin', 'scan', 'tickets', 'dashboard', 'edit', 'create-event',
  'sell-tickets', 'guest-passes', 'lista-puerta', 'events-admin',
  'organizers', 'api', 'assets', 'sw.js', 'manifest.json', 'robots.txt',
  'favicon.ico', 'eventos', 'microkorg1',
]);
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * Validate a submitted slug. A missing/empty slug is valid at the API (the
 * column is nullable; the create/edit form requires one client-side).
 * Returns an error message string, or null.
 */
function validateSlug(slug) {
  if (slug === undefined || slug === null || slug === '') {
    return null;
  }
  if (typeof slug !== 'string' || slug.length > 80 || !SLUG_PATTERN.test(slug)) {
    return 'La URL del evento solo puede tener letras minúsculas, números y guiones, sin espacios';
  }
  if (RESERVED_SLUGS.has(slug)) {
    return 'Esa URL está reservada, elige otra';
  }
  return null;
}

/**
 * Normalize a submitted `scanKeyword`:
 *   - undefined (field omitted)             -> { value: undefined } — "no change" sentinel
 *   - null / '' (explicitly cleared)         -> { value: null }      — disables public scanning
 *   - a string                               -> trimmed, 6–80 chars, else an error message
 * Callers resolve the `undefined` case themselves (create: defaults to null;
 * update: keeps the currently stored value) — see createEvent/updateEvent.
 */
function normalizeScanKeyword(raw) {
  if (raw === undefined) return { value: undefined, error: null };
  if (raw === null || raw === '') return { value: null, error: null };
  const trimmed = String(raw).trim();
  if (trimmed.length < 6 || trimmed.length > 80) {
    return { value: null, error: 'La palabra clave de escaneo debe tener entre 6 y 80 caracteres' };
  }
  return { value: trimmed, error: null };
}

/**
 * Validate the create/edit payload. Returns an error message string, or null.
 * Enforces the aforo invariant: Σ stage.totalQuantity + extraSeats ≤
 * venueCapacity, where extraSeats is the event's promo seats (not in the form).
 */
function validateEventPayload(body, extraSeats = 0) {
  for (const f of REQUIRED_EVENT_FIELDS) {
    if (body[f] === undefined || body[f] === null || body[f] === '') {
      return `Falta el campo obligatorio: ${f}`;
    }
  }
  if (!Array.isArray(body.stages) || body.stages.length === 0) {
    return 'El evento necesita al menos una etapa de boletas';
  }
  const capacity = Number(body.venueCapacity);
  if (!Number.isFinite(capacity) || capacity <= 0) {
    return 'venueCapacity debe ser un número positivo';
  }
  let sum = extraSeats;
  for (const s of body.stages) {
    if (!s.name || s.price == null || s.totalQuantity == null) {
      return 'Cada etapa requiere name, price y totalQuantity';
    }
    sum += Number(s.totalQuantity);
  }
  if (sum > capacity) {
    return extraSeats > 0
      ? `La suma de cupos de las etapas y la promo (${sum}) supera el aforo (${capacity})`
      : `La suma de cupos de las etapas (${sum}) supera el aforo (${capacity})`;
  }
  return null;
}

/**
 * Validate a submitted promo ("combo", ticket_stages.kind = 'promo'). undefined
 * (untouched) and null (remove) are valid. Counters are in seats and price is
 * per seat, so totalQuantity must be whole packs. Returns an error or null.
 */
function validatePromo(p) {
  if (p === undefined || p === null) return null;
  if (typeof p !== 'object') return 'Combo inválido';
  const name = String(p.name || '').trim();
  if (!name || name.length > 80) return 'El combo necesita un nombre (máx. 80 caracteres)';
  const packSize = Number(p.packSize);
  const maxPacks = Number(p.maxPacksPerOrder);
  const total = Number(p.totalQuantity);
  const price = Number(p.price);
  if (!Number.isInteger(packSize) || packSize < 1 || packSize > 20) return 'Personas por combo debe estar entre 1 y 20';
  if (!Number.isInteger(maxPacks) || maxPacks < 1 || maxPacks > 20) return 'Máximo de combos por compra debe estar entre 1 y 20';
  if (!Number.isInteger(total) || total < 0 || total % packSize !== 0) return 'Los cupos del combo deben ser combos completos';
  if (!Number.isFinite(price) || price < 0) return 'El combo necesita un precio válido';
  return null;
}

/** Seats a submitted promo adds to aforo (null/undefined → 0). */
const promoSeatsOf = (p) => (p ? Number(p.totalQuantity) || 0 : 0);

/**
 * Create/update/remove the event's single promo row to match the submitted
 * `promo` (undefined = leave it alone). Mirrors the stage guards: never drop
 * totalQuantity below sold + reserved, never delete a row tickets reference.
 * The row stays status 'active' and sortOrder 1000 (outside the stage chain,
 * migration 015). Returns an error message (→ 409) or null.
 */
async function reconcilePromo(conn, eventId, promo) {
  if (promo === undefined) return null;
  const [[existing]] = await conn.query(
    "SELECT id, soldQuantity, reservedQuantity FROM ticket_stages WHERE eventId = ? AND kind = 'promo' LIMIT 1 FOR UPDATE",
    [eventId],
  );

  if (promo === null) {
    if (!existing) return null;
    const [[{ cnt }]] = await conn.query('SELECT COUNT(*) AS cnt FROM tickets WHERE stageId = ?', [existing.id]);
    if (Number(cnt) > 0) {
      return 'El combo ya tiene boletas vendidas o reservadas; no se puede eliminar.';
    }
    await conn.query('DELETE FROM ticket_stages WHERE id = ?', [existing.id]);
    return null;
  }

  const values = [
    String(promo.name).trim(),
    Number(promo.price),
    Number(promo.totalQuantity),
    Number(promo.packSize),
    Number(promo.maxPacksPerOrder),
  ];
  if (existing) {
    const floor = Number(existing.soldQuantity) + Number(existing.reservedQuantity);
    if (Number(promo.totalQuantity) < floor) {
      return `El combo tiene ${floor} cupos vendidos/reservados; no se puede bajar a ${promo.totalQuantity}.`;
    }
    await conn.query(
      'UPDATE ticket_stages SET name = ?, price = ?, totalQuantity = ?, packSize = ?, maxPacksPerOrder = ? WHERE id = ?',
      [...values, existing.id],
    );
  } else {
    await conn.query(
      `INSERT INTO ticket_stages
         (eventId, name, price, totalQuantity, packSize, maxPacksPerOrder, soldQuantity, reservedQuantity, sortOrder, status, kind)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1000, 'active', 'promo')`,
      [eventId, ...values],
    );
  }
  return null;
}

/**
 * Insert the event's stages. Explicit columns; eventDate-relative datetimes
 * (activatesAt) are Bogotá wall-clock converted to UTC on write.
 */
async function insertStages(conn, eventId, stages) {
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i];
    await conn.query(
      `INSERT INTO ticket_stages
         (eventId, name, price, totalQuantity, soldQuantity, reservedQuantity, sortOrder, activatesAt, status, walkInEnabled)
       VALUES (?, ?, ?, ?, 0, 0, ?, CONVERT_TZ(?, '${BOGOTA}', '${UTC}'), ?, ?)`,
      [
        eventId,
        s.name,
        s.price,
        s.totalQuantity,
        s.sortOrder ?? i,
        s.activatesAt || null,
        s.status || 'upcoming',
        s.walkInEnabled ? 1 : 0,
      ],
    );
  }
}

/**
 * POST /api/events  (organizer — requireOrganizer at the route)
 * Creates the event + its stages in one transaction (super_admin only).
 */
export const createEvent = async (req, res) => {
  const validationError = validatePromo(req.body.promo)
    || validateEventPayload(req.body, promoSeatsOf(req.body.promo));
  if (validationError) {
    return res.status(409).json({ message: validationError });
  }
  const slugError = validateSlug(req.body.slug);
  if (slugError) {
    return res.status(409).json({ message: slugError });
  }
  const { value: scanKeyword, error: scanKeywordError } = normalizeScanKeyword(req.body.scanKeyword);
  if (scanKeywordError) {
    return res.status(409).json({ message: scanKeywordError });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const b = req.body;
    // isDemo is never settable through the API.
    const [result] = await conn.query(
      `INSERT INTO events
         (slug, name, description, artists, eventDate, openingTime, venue, address, venueCapacity,
          flyerImageUrl, bankQrImageUrl, whatsappNumber, isPublished, salesOpen, scanKeyword)
       VALUES (?, ?, ?, CAST(? AS JSON),
               CONVERT_TZ(?, '${BOGOTA}', '${UTC}'),
               CONVERT_TZ(?, '${BOGOTA}', '${UTC}'),
               ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        b.slug || null,
        b.name,
        b.description || null,
        JSON.stringify(b.artists || []),
        b.eventDate,
        b.openingTime,
        b.venue,
        b.address || null,
        b.venueCapacity,
        b.flyerImageUrl || null,
        b.bankQrImageUrl || null,
        b.whatsappNumber || null,
        b.isPublished ? 1 : 0,
        b.salesOpen ? 1 : 0,
        scanKeyword ?? null,
      ],
    );

    const eventId = result.insertId;
    await insertStages(conn, eventId, b.stages);
    // A brand-new event has no promo row, so this can't hit a 409 guard.
    await reconcilePromo(conn, eventId, b.promo || undefined);

    // Attribution: the creating account is recorded as assigned to the
    // event it just made. Idempotent no-op if the row already exists.
    if (req.organizer?.id) {
      await conn.query(
        'INSERT IGNORE INTO organizer_events (organizerId, eventId) VALUES (?, ?)',
        [req.organizer.id, eventId],
      );
    }

    await conn.commit();

    const [[event]] = await conn.query(`${EVENT_SELECT} WHERE id = ? LIMIT 1`, [eventId]);
    res.status(201).json(await buildEventPayload(conn, event));
  } catch (error) {
    await conn.rollback();
    if (error.code === 'ER_DUP_ENTRY' && /uqEventSlug/.test(error.sqlMessage || '')) {
      return res.status(409).json({ message: 'Esa URL ya está en uso' });
    }
    sendErrorEmail(req, error, 'createEvent');
    return res.status(500).json({ message: error.message, sqlMessage: error.sqlMessage });
  } finally {
    conn.release();
  }
};

/**
 * PUT /api/events/:id  (organizer — requireOrganizer at the route)
 * Edits the event's fields and reconciles its stages in one transaction.
 *
 * Stage reconciliation (safe when tickets exist):
 *   - Submitted stage has an id that matches an existing stage → UPDATE in-place
 *     (soldQuantity / reservedQuantity / status are preserved).
 *   - Submitted stage has no id (or id not found) → INSERT new stage.
 *   - Existing stage not present in the submitted list:
 *       • No tickets reference it → DELETE.
 *       • Tickets exist → leave it (organizer must handle manually).
 */
export const updateEvent = async (req, res) => {
  const validationError = validatePromo(req.body.promo) || validateEventPayload(req.body);
  if (validationError) {
    return res.status(409).json({ message: validationError });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const b = req.body;
    const eventId = req.params.id;

    const [[current]] = await conn.query(
      'SELECT isDemo, isPublished, salesOpen, scanKeyword FROM events WHERE id = ? FOR UPDATE',
      [eventId],
    );
    if (!current) {
      await conn.rollback();
      return res.status(404).json({ message: 'Evento no encontrado' });
    }
    const ownError = await assertOwnsEvent(conn, req.organizer, eventId);
    if (ownError) {
      await conn.rollback();
      return res.status(403).json({ message: ownError });
    }
    // Promo seats (migration 015) count toward aforo: the submitted promo when
    // the body carries one (or null = removed), else whatever is stored.
    let promoSeats = promoSeatsOf(b.promo);
    if (b.promo === undefined) {
      const [[row]] = await conn.query(
        "SELECT COALESCE(SUM(totalQuantity), 0) AS promoSeats FROM ticket_stages WHERE eventId = ? AND kind = 'promo'",
        [eventId],
      );
      promoSeats = Number(row.promoSeats);
    }
    const capacityError = validateEventPayload(b, promoSeats);
    if (capacityError) {
      await conn.rollback();
      return res.status(409).json({ message: capacityError });
    }
    const isDemo = Number(current.isDemo) === 1;
    // Slug and isPublished are super_admin-only edits. An event_admin's
    // request keeps whatever is already stored for both, exactly like the
    // demo carve-out below — same mechanism, two different reasons.
    const isSuperAdmin = req.organizer?.role === 'super_admin';

    // Demo row (or a non-super_admin caller): slug is permanently fixed —
    // skip slug validation and never write it, regardless of what the form
    // submits. The edit form re-submits the unchanged slug on every save;
    // without this carve-out a routine copy/flyer fix would risk tripping
    // slug validation for no reason. Every other field stays editable.
    const slugLocked = isDemo || !isSuperAdmin;
    if (!slugLocked) {
      const slugError = validateSlug(b.slug);
      if (slugError) {
        await conn.rollback();
        return res.status(409).json({ message: slugError });
      }
    }
    const { value: scanKeywordSubmitted, error: scanKeywordError } = normalizeScanKeyword(b.scanKeyword);
    if (scanKeywordError) {
      await conn.rollback();
      return res.status(409).json({ message: scanKeywordError });
    }

    // isPublished/salesOpen keep the stored value when the body omits them,
    // so a partial payload never silently unpublishes or closes sales.
    // isPublished ALSO keeps the stored value for a non-super_admin caller
    // even when submitted — toggling landing visibility is super_admin-only.
    const isPublished = (b.isPublished !== undefined && isSuperAdmin)
      ? (b.isPublished ? 1 : 0)
      : Number(current.isPublished);
    const salesOpen = b.salesOpen !== undefined ? (b.salesOpen ? 1 : 0) : Number(current.salesOpen);
    const scanKeyword = scanKeywordSubmitted === undefined ? current.scanKeyword : scanKeywordSubmitted;

    const updates = [
      'name = ?', 'description = ?', 'artists = CAST(? AS JSON)',
      `eventDate = CONVERT_TZ(?, '${BOGOTA}', '${UTC}')`,
      `openingTime = CONVERT_TZ(?, '${BOGOTA}', '${UTC}')`,
      'venue = ?', 'address = ?', 'venueCapacity = ?', 'flyerImageUrl = ?', 'bankQrImageUrl = ?',
      'whatsappNumber = ?', 'isPublished = ?', 'salesOpen = ?', 'scanKeyword = ?',
    ];
    const params = [
      b.name,
      b.description || null,
      JSON.stringify(b.artists || []),
      b.eventDate,
      b.openingTime,
      b.venue,
      b.address || null,
      b.venueCapacity,
      b.flyerImageUrl || null,
      b.bankQrImageUrl || null,
      b.whatsappNumber || null,
      isPublished,
      salesOpen,
      scanKeyword,
    ];
    if (!slugLocked) {
      updates.push('slug = ?');
      params.push(b.slug || null);
    }
    params.push(eventId);

    const [result] = await conn.query(
      `UPDATE events SET ${updates.join(', ')} WHERE id = ?`,
      params,
    );

    if (result.affectedRows === 0) {
      await conn.rollback();
      return res.status(404).json({ message: 'Evento no encontrado' });
    }

    // ── Reconcile stages ────────────────────────────────────────────────────────
    // kind = 'stage' throughout: the promo row is never in the form, so it
    // must never be shifted, deleted, closed or counted here.
    const [existingStages] = await conn.query(
      "SELECT id FROM ticket_stages WHERE eventId = ? AND kind = 'stage'",
      [eventId],
    );
    const existingIdSet = new Set(existingStages.map((s) => s.id));
    const submittedIdSet = new Set(b.stages.filter((s) => s.id).map((s) => Number(s.id)));

    // Shift all existing sortOrders out of the way so the update loop can write
    // real values without hitting the (eventId, sortOrder) unique constraint.
    if (existingStages.length > 0) {
      await conn.query(
        "UPDATE ticket_stages SET sortOrder = sortOrder + 10000 WHERE eventId = ? AND kind = 'stage'",
        [eventId],
      );
    }

    // Delete stages no longer in the form, only when no tickets reference them.
    for (const id of existingIdSet) {
      if (!submittedIdSet.has(id)) {
        const [[{ cnt }]] = await conn.query(
          'SELECT COUNT(*) AS cnt FROM tickets WHERE stageId = ?',
          [id],
        );
        if (Number(cnt) === 0) {
          await conn.query('DELETE FROM ticket_stages WHERE id = ?', [id]);
        } else {
          // Tickets exist — can't delete, but it must never stay sellable: a
          // stage left 'active' after being dropped from the form silently
          // forks inventory from any same-named replacement inserted below
          // (this is how a duplicate "active" stage reached production).
          // 'closed' (not 'sold_out') — this stage is permanently retired,
          // and 'sold_out' auto-reopens elsewhere once inventory frees up.
          await conn.query(
            "UPDATE ticket_stages SET status = 'closed' WHERE id = ? AND status != 'closed'",
            [id],
          );
        }
      }
    }

    // Update existing stages or insert new ones.
    for (let i = 0; i < b.stages.length; i++) {
      const s = b.stages[i];
      const stageId = s.id ? Number(s.id) : null;

      if (stageId && existingIdSet.has(stageId)) {
        // Guard: totalQuantity must not drop below already-sold + reserved inventory.
        const [[inv]] = await conn.query(
          'SELECT soldQuantity, reservedQuantity FROM ticket_stages WHERE id = ?',
          [stageId],
        );
        const floor = Number(inv?.soldQuantity || 0) + Number(inv?.reservedQuantity || 0);
        if (Number(s.totalQuantity) < floor) {
          await conn.rollback();
          return res.status(409).json({
            message: `La etapa "${s.name}" tiene ${floor} cupos vendidos/reservados; no se puede reducir el aforo a ${s.totalQuantity}.`,
          });
        }

        // UPDATE — preserve soldQuantity, reservedQuantity, and status.
        await conn.query(
          `UPDATE ticket_stages SET
             name = ?, price = ?, totalQuantity = ?, sortOrder = ?,
             activatesAt = CONVERT_TZ(?, '${BOGOTA}', '${UTC}'), walkInEnabled = ?
           WHERE id = ? AND eventId = ?`,
          [
            s.name,
            s.price,
            s.totalQuantity,
            s.sortOrder ?? i,
            s.activatesAt || null,
            s.walkInEnabled ? 1 : 0,
            stageId,
            eventId,
          ],
        );
        // If the organizer raised totalQuantity above the sold+reserved floor,
        // reopen a sold_out stage so buyers can reserve the new spots — but only
        // when no OTHER stage of this event is currently active. Promoting this
        // one while another is active would create a second active stage and
        // violate uqOneActiveStagePerEvent (ER_DUP_ENTRY). The count runs inside
        // this transaction, so it reflects demotions from earlier iterations.
        // See migration 007.
        const [[{ activeCount }]] = await conn.query(
          "SELECT COUNT(*) AS activeCount FROM ticket_stages WHERE eventId = ? AND status = 'active' AND kind = 'stage' AND id <> ?",
          [eventId, stageId],
        );
        if (Number(activeCount) === 0) {
          await conn.query(
            "UPDATE ticket_stages SET status = 'active' WHERE id = ? AND status = 'sold_out' AND soldQuantity + reservedQuantity < totalQuantity",
            [stageId],
          );
        }
      } else {
        // INSERT — brand new stage, starts with zero sold/reserved. Only one
        // stage per event may be 'active'; demote any other before this one
        // claims the slot. 'closed', not 'sold_out' — see migration 007.
        if (i === 0) {
          await conn.query(
            "UPDATE ticket_stages SET status = 'closed' WHERE eventId = ? AND status = 'active' AND kind = 'stage'",
            [eventId],
          );
        }
        await conn.query(
          `INSERT INTO ticket_stages
             (eventId, name, price, totalQuantity, soldQuantity, reservedQuantity, sortOrder, activatesAt, status, walkInEnabled)
           VALUES (?, ?, ?, ?, 0, 0, ?, CONVERT_TZ(?, '${BOGOTA}', '${UTC}'), ?, ?)`,
          [
            eventId,
            s.name,
            s.price,
            s.totalQuantity,
            s.sortOrder ?? i,
            s.activatesAt || null,
            i === 0 ? 'active' : 'upcoming',
            s.walkInEnabled ? 1 : 0,
          ],
        );
      }
    }

    const promoError = await reconcilePromo(conn, eventId, b.promo);
    if (promoError) {
      await conn.rollback();
      return res.status(409).json({ message: promoError });
    }

    await conn.commit();

    const [[event]] = await conn.query(`${EVENT_SELECT} WHERE id = ? LIMIT 1`, [eventId]);
    res.json(await buildEventPayload(conn, event));
  } catch (error) {
    await conn.rollback();
    sendErrorEmail(req, error, 'updateEvent');
    return res.status(500).json({ message: error.message, sqlMessage: error.sqlMessage });
  } finally {
    conn.release();
  }
};

/**
 * PATCH /api/events/:id/archive  (super_admin — requireSuperAdmin at the route)
 * body: { isArchived: 0 | 1 }. Reversible "put away" switch — the
 * replacement for event deletion. Archiving only blocks
 * NEW sales (enforced in purchases.controllers.js / admin.controllers.js);
 * confirming pending orders, ticket edits, guest passes, and scanning all
 * keep working, so an organizer can finish an archived event. The demo is
 * never archivable.
 */
export const archiveEvent = async (req, res) => {
  const isArchived = req.body?.isArchived ? 1 : 0;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const demoError = await assertNotDemo(conn, req.params.id);
    if (demoError) {
      await conn.rollback();
      return res.status(409).json({ message: demoError });
    }
    const [result] = await conn.query('UPDATE events SET isArchived = ? WHERE id = ?', [isArchived, req.params.id]);
    if (result.affectedRows === 0) {
      await conn.rollback();
      return res.status(404).json({ message: 'Evento no encontrado' });
    }
    await conn.commit();
    res.json({ ok: true, isArchived: !!isArchived });
  } catch (error) {
    await conn.rollback();
    sendErrorEmail(req, error, 'archiveEvent');
    return res.status(500).json({ message: error.message });
  } finally {
    conn.release();
  }
};
