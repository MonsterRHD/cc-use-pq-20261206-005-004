import { DatabaseSync } from 'node:sqlite';
import { Problem } from '../wire/fields.js';
import { SCHEMA, SCHEMA_VERSION } from './schema.js';

function busy(error) {
  return error?.code === 'ERR_SQLITE_ERROR' && (error.errcode & 255) === 5;
}

export class Ledger {
  #db;
  #prepared = new Map();

  constructor(path, fingerprint) {
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout = 1000; PRAGMA foreign_keys = ON');
      this.write(() => this.#bindRegistry(fingerprint));
      this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL');
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #bindRegistry(fingerprint) {
    const { user_version: version } = this.#db.prepare('PRAGMA user_version').get();
    if (version === 0) {
      const existing = this.#db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get();
      if (existing) {
        throw new Error('database is not an empty or recognized gateway ledger');
      }
      this.#db.exec(SCHEMA);
      this.#db.prepare('INSERT INTO gateway_registry(slot, fingerprint) VALUES (1, ?)').run(fingerprint);
      this.#db.exec('PRAGMA user_version = ' + SCHEMA_VERSION);
      return;
    }
    if (version !== SCHEMA_VERSION) {
      throw new Error('gateway ledger version is unsupported: ' + version);
    }
    const stored = this.#db.prepare('SELECT fingerprint FROM gateway_registry WHERE slot = 1').get();
    if (stored?.fingerprint !== fingerprint) {
      throw new Error('registry differs from the configuration bound to this ledger');
    }
  }

  close() {
    this.#db.close();
    this.#prepared.clear();
  }

  #statement(sql) {
    let statement = this.#prepared.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#prepared.set(sql, statement);
    }
    return statement;
  }

  #transaction(begin, work) {
    let begun = false;
    try {
      this.#db.exec(begin);
      begun = true;
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (begun) {
        this.#db.exec('ROLLBACK');
      }
      if (busy(error)) {
        throw new Problem(503, 'ledger_busy', 'the ledger is busy; retry the same request');
      }
      throw error;
    }
  }

  write(work) {
    return this.#transaction('BEGIN IMMEDIATE', work);
  }

  read(work) {
    return this.#transaction('BEGIN', work);
  }

  evidenceByDigest(shipment, leg, digest) {
    return this.#statement(`
      SELECT digest, slot, category, received_at FROM evidence
      WHERE shipment = ? AND leg = ? AND digest = ?
    `).get(shipment, leg, digest);
  }

  canonicalAt(shipment, leg, slot) {
    return this.#statement(`
      SELECT digest, slot, received_at, wire FROM evidence
      WHERE shipment = ? AND leg = ? AND slot = ? AND category = 'canonical'
    `).get(shipment, leg, slot);
  }

  canonicalThrough(shipment, leg, fromSlot, throughSlot, limit = 4096) {
    return this.#statement(`
      SELECT digest, slot, received_at, wire FROM evidence
      WHERE shipment = ? AND leg = ? AND category = 'canonical' AND slot BETWEEN ? AND ?
      ORDER BY slot LIMIT ?
    `).all(shipment, leg, fromSlot, throughSlot, limit);
  }

  canonicalSummary(shipment, leg) {
    return this.#statement(`
      SELECT COUNT(*) AS count, MAX(slot) AS largest_slot FROM evidence
      WHERE shipment = ? AND leg = ? AND category = 'canonical' AND slot >= 0
    `).get(shipment, leg);
  }

  saveEvidence(envelope, slot, category, at) {
    const { statement, signature, digest } = envelope;
    this.#statement(`
      INSERT INTO evidence (shipment, leg, digest, slot, category, received_at, wire)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(statement.shipmentId, statement.legId, digest, slot, category, at, JSON.stringify({ statement, signature }));
  }

  quarantine(shipment, leg) {
    return this.#statement(`
      SELECT triggering_digest, code, recorded_at FROM quarantine WHERE shipment = ? AND leg = ?
    `).get(shipment, leg);
  }

  holdLeg(shipment, leg, digest, code, at) {
    this.#statement(`
      INSERT INTO quarantine(shipment, leg, triggering_digest, code, recorded_at) VALUES (?, ?, ?, ?, ?)
    `).run(shipment, leg, digest, code, at);
  }

  signedEvidence(shipment, leg, digest) {
    return this.#statement(`
      SELECT digest, slot, category, received_at, wire FROM evidence
      WHERE shipment = ? AND leg = ? AND digest = ?
    `).get(shipment, leg, digest);
  }

  review(shipment, leg) {
    return this.#statement('SELECT * FROM reviews WHERE shipment = ? AND leg = ?').get(shipment, leg);
  }

  saveReview(shipment, leg, review) {
    this.#statement(`
      INSERT INTO reviews(shipment, leg, request_id, operator, site, seal_digest, decision, note, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(shipment, leg, review.requestId, review.operator, review.site, review.sealDigest,
      review.decision, review.note, review.recordedAt);
    return this.review(shipment, leg);
  }

  activePermit(shipment) {
    return this.#statement("SELECT * FROM permits WHERE shipment = ? AND status = 'active'").get(shipment);
  }

  redeemedPermit(shipment) {
    return this.#statement("SELECT * FROM permits WHERE shipment = ? AND status = 'redeemed'").get(shipment);
  }

  permitByRequest(shipment, requestId) {
    return this.#statement('SELECT * FROM permits WHERE shipment = ? AND issue_request = ?').get(shipment, requestId);
  }

  permit(shipment, id) {
    return this.#statement('SELECT * FROM permits WHERE shipment = ? AND id = ?').get(shipment, id);
  }

  latestPermits(shipment, limit) {
    return this.#statement(`
      SELECT * FROM permits WHERE shipment = ? ORDER BY issued_at DESC, rowid DESC LIMIT ?
    `).all(shipment, limit);
  }

  savePermit(shipment, permit) {
    this.#statement(`
      INSERT INTO permits(id, shipment, issue_request, issued_by, destination, ttl_ms, issued_at, expires_at, proof, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
    `).run(permit.id, shipment, permit.requestId, permit.issuedBy, permit.destination, permit.ttlMs,
      permit.issuedAt, permit.expiresAt, JSON.stringify(permit.proof));
    return this.permit(shipment, permit.id);
  }

  finalizePermit(id, status, at) {
    const result = this.#statement(`
      UPDATE permits SET status = ?, finalized_at = ? WHERE id = ? AND status = 'active'
    `).run(status, at, id);
    if (result.changes !== 1) {
      throw new Error('cannot finalize a permit that no longer has an active state');
    }
  }

  redemption(id) {
    return this.#statement('SELECT * FROM redemptions WHERE permit = ?').get(id);
  }

  saveRedemption(id, requestId, operator, at) {
    this.#statement(`
      INSERT INTO redemptions(permit, request_id, operator, site, redeemed_at) VALUES (?, ?, ?, ?, ?)
    `).run(id, requestId, operator.id, operator.site, at);
    return this.redemption(id);
  }

  appendAudit(shipment, event, actor, at, facts) {
    this.#statement('INSERT INTO audit(shipment, event, actor, at, facts) VALUES (?, ?, ?, ?, ?)')
      .run(shipment, event, actor, at, JSON.stringify(facts));
  }

  auditAfter(shipment, cursor, limit) {
    return this.#statement(`
      SELECT id, event, actor, at, facts FROM audit WHERE shipment = ? AND id > ? ORDER BY id LIMIT ?
    `).all(shipment, cursor, limit);
  }

  saveSplitPlan(parent, plan) {
    this.#statement(`
      INSERT INTO split_plans(parent, id, request_id, operator, units, status, registered_at)
      VALUES (?, ?, ?, ?, ?, 'prepared', ?)
    `).run(parent, plan.id, plan.requestId, plan.operator, JSON.stringify(plan.units), plan.registeredAt);
  }

  splitPlan(parent, id) {
    return this.#statement('SELECT * FROM split_plans WHERE parent = ? AND id = ?').get(parent, id);
  }

  splitPlanByRequest(parent, requestId) {
    return this.#statement('SELECT * FROM split_plans WHERE parent = ? AND request_id = ?').get(parent, requestId);
  }

  splitPlans(parent) {
    return this.#statement('SELECT * FROM split_plans WHERE parent = ? ORDER BY registered_at, id').all(parent);
  }

  activeSplitPlan(parent) {
    return this.#statement(`
      SELECT * FROM split_plans WHERE parent = ? AND status IN ('prepared', 'effected')
      ORDER BY registered_at DESC LIMIT 1
    `).get(parent);
  }

  markSplitStatus(parent, id, status, at, requestId = null) {
    const column = status === 'effected' ? 'effected_at' : 'abandoned_at';
    const requestColumn = status === 'effected' ? 'effect_request' : 'abandon_request';
    const result = this.#statement(`
      UPDATE split_plans SET status = ?, ${column} = ?, ${requestColumn} = ?
      WHERE parent = ? AND id = ? AND status = 'prepared'
    `).run(status, at, requestId, parent, id);
    if (result.changes !== 1) {
      throw new Error('cannot change a split plan that is no longer prepared');
    }
  }

  saveSplitBox(parent, planId, box) {
    this.#statement(`
      INSERT INTO split_boxes(parent, plan, id, destination, units, sub_shipment, status)
      VALUES (?, ?, ?, ?, ?, ?, 'pending')
    `).run(parent, planId, box.id, box.destination, JSON.stringify(box.units), box.subShipment);
  }

  splitBoxes(parent, planId) {
    return this.#statement('SELECT * FROM split_boxes WHERE parent = ? AND plan = ? ORDER BY id').all(parent, planId);
  }

  splitBox(parent, planId, boxId) {
    return this.#statement('SELECT * FROM split_boxes WHERE parent = ? AND plan = ? AND id = ?')
      .get(parent, planId, boxId);
  }

  splitBoxBySubShipment(subShipment) {
    return this.#statement('SELECT * FROM split_boxes WHERE sub_shipment = ?').get(subShipment);
  }

  markSplitBoxWitnessed(parent, planId, boxId, at) {
    this.#statement(`
      UPDATE split_boxes SET status = 'witnessed', witnessed_at = ?
      WHERE parent = ? AND plan = ? AND id = ? AND status = 'pending'
    `).run(at, parent, planId, boxId);
  }

  markSplitBoxesEffected(parent, planId) {
    this.#statement(`
      UPDATE split_boxes SET status = 'effected' WHERE parent = ? AND plan = ? AND status = 'witnessed'
    `).run(parent, planId);
  }

  saveSplitLeg(parent, planId, boxId, leg, ordinal) {
    this.#statement(`
      INSERT INTO split_legs(parent, plan, box, id, device, from_site, to_site, starts_at, ends_at, ordinal)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(parent, planId, boxId, leg.id, leg.deviceId, leg.from, leg.to,
      leg.startsAt, leg.endsAt, ordinal);
  }

  splitLegs(parent, planId, boxId) {
    return this.#statement(`
      SELECT id, device, from_site, to_site, starts_at, ends_at, ordinal
      FROM split_legs WHERE parent = ? AND plan = ? AND box = ? ORDER BY ordinal
    `).all(parent, planId, boxId);
  }

  splitLeg(parent, planId, boxId, legId) {
    return this.#statement(`
      SELECT id, device, from_site, to_site, starts_at, ends_at, ordinal
      FROM split_legs WHERE parent = ? AND plan = ? AND box = ? AND id = ?
    `).get(parent, planId, boxId, legId);
  }

  splitWitness(parent, planId, boxId) {
    return this.#statement('SELECT * FROM split_witnesses WHERE parent = ? AND plan = ? AND box = ?')
      .get(parent, planId, boxId);
  }

  saveSplitWitness(parent, planId, boxId, witness) {
    this.#statement(`
      INSERT INTO split_witnesses(parent, plan, box, request_id, operator, site, seal_digest, decision, note, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(parent, planId, boxId, witness.requestId, witness.operator, witness.site,
      witness.sealDigest, witness.decision, witness.note, witness.recordedAt);
    return this.splitWitness(parent, planId, boxId);
  }

  saveSubPermit(permit) {
    this.#statement(`
      INSERT INTO sub_permits(id, sub_shipment, parent, plan, box, issue_request, issued_by, destination,
        ttl_ms, issued_at, expires_at, proof, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
    `).run(permit.id, permit.subShipment, permit.parent, permit.plan, permit.box, permit.requestId,
      permit.issuedBy, permit.destination, permit.ttlMs, permit.issuedAt, permit.expiresAt,
      JSON.stringify(permit.proof));
    return this.subPermit(permit.id);
  }

  subPermit(id) {
    return this.#statement('SELECT * FROM sub_permits WHERE id = ?').get(id);
  }

  subPermitByRequest(subShipment, requestId) {
    return this.#statement('SELECT * FROM sub_permits WHERE sub_shipment = ? AND issue_request = ?')
      .get(subShipment, requestId);
  }

  subPermitsForParent(parent) {
    return this.#statement('SELECT * FROM sub_permits WHERE parent = ?').all(parent);
  }

  subPermitsForBox(parent, planId, boxId) {
    return this.#statement('SELECT * FROM sub_permits WHERE parent = ? AND plan = ? AND box = ?')
      .all(parent, planId, boxId);
  }

  activeSubPermitsForParent(parent) {
    return this.#statement("SELECT * FROM sub_permits WHERE parent = ? AND status = 'active'").all(parent);
  }

  finalizeSubPermit(id, status, at) {
    const result = this.#statement(`
      UPDATE sub_permits SET status = ?, finalized_at = ? WHERE id = ? AND status = 'active'
    `).run(status, at, id);
    if (result.changes !== 1) {
      throw new Error('cannot finalize a sub-permit that no longer has an active state');
    }
  }

  subRedemption(id) {
    return this.#statement('SELECT * FROM sub_redemptions WHERE permit = ?').get(id);
  }

  saveSubRedemption(id, requestId, operator, at) {
    this.#statement(`
      INSERT INTO sub_redemptions(permit, request_id, operator, site, redeemed_at) VALUES (?, ?, ?, ?, ?)
    `).run(id, requestId, operator.id, operator.site, at);
    return this.subRedemption(id);
  }

  subShipmentKey(subShipment) {
    return this.#statement('SELECT parent, plan, id AS box FROM split_boxes WHERE sub_shipment = ?')
      .get(subShipment);
  }
}
