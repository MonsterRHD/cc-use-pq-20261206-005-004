import { conflict, identifier, list, malformed, record, timestamp, Problem } from '../wire/fields.js';
import { requireCapability } from '../wire/registry.js';
import { assessShipment } from '../chain/observations.js';

const maxLegDurationMs = 31 * 24 * 60 * 60 * 1000;
export const SPLIT_PROOF_VERSION = 'coldchain.split-release-proof.v1';

export function subShipmentId(planId, boxId) {
  return planId + '--' + boxId;
}

function unitFields(value, label) {
  return identifier(value, label + ' unit.id');
}

function legFields(value, registry, label) {
  record(value, ['id', 'deviceId', 'from', 'to', 'startsAt', 'endsAt'], label);
  const leg = {
    id: identifier(value.id, label + '.id'),
    deviceId: identifier(value.deviceId, label + '.deviceId'),
    from: identifier(value.from, label + '.from'),
    to: identifier(value.to, label + '.to'),
    startsAt: timestamp(value.startsAt, label + '.startsAt'),
    endsAt: timestamp(value.endsAt, label + '.endsAt'),
  };
  if (!registry.devices.has(leg.deviceId)) {
    malformed(label + ' refers to an unregistered device: ' + leg.deviceId);
  }
  const sites = registry.sites;
  if (!sites.has(leg.from) || !sites.has(leg.to) || leg.from === leg.to) {
    malformed(label + ' must connect two distinct registered sites');
  }
  if (leg.endsAt <= leg.startsAt || leg.endsAt - leg.startsAt > maxLegDurationMs) {
    malformed(label + ' observation window must be positive and at most 31 days');
  }
  return leg;
}

function planFields(payload, registry, shipment) {
  record(payload, ['requestId', 'planId', 'units', 'boxes'], 'split registration');
  const requestId = identifier(payload.requestId, 'split.requestId');
  const planId = identifier(payload.planId, 'split.planId');
  const parentUnits = list(payload.units, 1, 4096, 'split.units')
    .map((unit) => unitFields(unit, 'split.units'));
  const unitSet = new Set(parentUnits);
  if (unitSet.size !== parentUnits.length) {
    malformed('split.units contains a duplicate physical unit');
  }
  const boxes = list(payload.boxes, 1, 64, 'split.boxes').map((entry, boxIndex) => {
    const label = 'split.boxes[' + boxIndex + ']';
    record(entry, ['id', 'destination', 'units', 'legs'], label);
    const id = identifier(entry.id, label + '.id');
    const destination = identifier(entry.destination, label + '.destination');
    const sites = registry.sites;
    if (!sites.has(destination)) {
      malformed(label + '.destination is not a registered site');
    }
    const units = list(entry.units, 1, 4096, label + '.units')
      .map((unit) => unitFields(unit, label));
    const seen = new Set(units);
    if (seen.size !== units.length) {
      malformed(label + '.units contains a duplicate physical unit');
    }
    const legs = list(entry.legs, 1, 32, label + '.legs').map((leg, legIndex) =>
      legFields(leg, registry, label + '.legs[' + legIndex + ']'));
    const legIds = new Set();
    for (let index = 0; index < legs.length; index++) {
      if (legIds.has(legs[index].id)) {
        malformed(label + ' has duplicate leg id: ' + legs[index].id);
      }
      legIds.add(legs[index].id);
      if (index > 0) {
        const previous = legs[index - 1];
        if (legs[index].from !== previous.to || legs[index].startsAt !== previous.endsAt) {
          malformed(label + ' legs must form a continuous route and observation window');
        }
      }
    }
    if (legs.at(-1).to !== destination) {
      malformed(label + '.destination must be the arrival site of the box final leg');
    }
    return { id, destination, units, legs };
  });
  const boxIds = new Set();
  const claimed = new Map();
  for (const box of boxes) {
    if (boxIds.has(box.id)) {
      malformed('split.boxes contains a duplicate box id: ' + box.id);
    }
    boxIds.add(box.id);
    for (const unit of box.units) {
      if (!unitSet.has(unit)) {
        malformed('box ' + box.id + ' claims unit ' + unit + ' that is not part of the parent shipment');
      }
      if (claimed.has(unit)) {
        malformed('physical unit ' + unit + ' is claimed by both ' + claimed.get(unit) + ' and ' + box.id);
      }
      claimed.set(unit, box.id);
    }
  }
  if (claimed.size !== unitSet.size) {
    malformed('the split boxes must cover every physical unit of the parent shipment exactly once');
  }
  const subShipments = new Set();
  for (const box of boxes) {
    const subShipment = subShipmentId(planId, box.id);
    if (subShipments.has(subShipment) || registry.shipments.has(subShipment)) {
      malformed('generated sub-shipment identifier collides with an existing shipment: ' + subShipment);
    }
    subShipments.add(subShipment);
  }
  const lastParentLeg = shipment.legs.at(-1);
  for (const box of boxes) {
    if (box.legs[0].startsAt < lastParentLeg.endsAt) {
      malformed('split box ' + box.id + ' begins monitoring before the parent shipment arrived at the hub');
    }
    if (box.legs[0].from !== lastParentLeg.to) {
      malformed('split box ' + box.id + ' must depart from the parent destination hub');
    }
  }
  return { requestId, planId, units: parentUnits, boxes };
}

export function splitWitnessView(row) {
  if (!row) return null;
  return {
    requestId: row.request_id,
    operator: row.operator,
    site: row.site,
    sealDigest: row.seal_digest,
    decision: row.decision,
    note: row.note,
    recordedAt: row.recorded_at,
  };
}

function boxView(row, witness, legs) {
  return {
    boxId: row.id,
    subShipmentId: row.sub_shipment,
    destination: row.destination,
    units: JSON.parse(row.units),
    status: row.status,
    witnessedAt: row.witnessed_at,
    witness: splitWitnessView(witness),
    legs: legs.map((leg) => ({
      legId: leg.id,
      deviceId: leg.device,
      from: leg.from_site,
      to: leg.to_site,
      startsAt: leg.starts_at,
      endsAt: leg.ends_at,
    })),
  };
}

export function splitPlanView(ledger, parent, planRow) {
  if (!planRow) return null;
  const boxes = ledger.splitBoxes(parent, planRow.id).map((row) =>
    boxView(row, ledger.splitWitness(parent, planRow.id, row.id),
      ledger.splitLegs(parent, planRow.id, row.id)));
  return {
    parentShipmentId: parent,
    planId: planRow.id,
    requestId: planRow.request_id,
    registeredBy: planRow.operator,
    units: JSON.parse(planRow.units),
    status: planRow.status,
    registeredAt: planRow.registered_at,
    effectedAt: planRow.effected_at,
    abandonedAt: planRow.abandoned_at,
    boxes,
  };
}

export function registerSplit(ledger, registry, shipment, operator, payload, now) {
  requireCapability(operator, 'split', new Set([shipment.destination]));
  const proposed = planFields(payload, registry, shipment);
  return ledger.write(() => {
    const replay = ledger.splitPlanByRequest(shipment.id, proposed.requestId);
    if (replay) {
      if (replay.id !== proposed.planId || replay.operator !== operator.id) {
        conflict('split_request_conflict', 'the request ID is already bound to different split details');
      }
      return { replayed: true, plan: splitPlanView(ledger, shipment.id, replay) };
    }
    if (ledger.redeemedPermit(shipment.id)) {
      conflict('shipment_released', 'the parent shipment already has a completed redemption');
    }
    const existing = ledger.activeSplitPlan(shipment.id);
    if (existing) {
      conflict('split_already_registered', 'the parent shipment already has a prepared or effected split plan');
    }
    const superseded = ledger.splitPlan(shipment.id, proposed.planId);
    if (superseded && superseded.status !== 'abandoned') {
      conflict('split_already_registered', 'the split plan identifier is already in use');
    }
    ledger.saveSplitPlan(shipment.id, {
      id: proposed.planId,
      requestId: proposed.requestId,
      operator: operator.id,
      units: proposed.units,
      registeredAt: now,
    });
    for (const box of proposed.boxes) {
      ledger.saveSplitBox(shipment.id, proposed.planId, {
        id: box.id,
        destination: box.destination,
        units: box.units,
        subShipment: subShipmentId(proposed.planId, box.id),
      });
      box.legs.forEach((leg, ordinal) =>
        ledger.saveSplitLeg(shipment.id, proposed.planId, box.id, leg, ordinal));
    }
    ledger.appendAudit(shipment.id, 'split_registered', operator.id, now, {
      planId: proposed.planId,
      requestId: proposed.requestId,
      boxes: proposed.boxes.map(({ id, units }) => ({ id, units })),
    });
    return {
      replayed: false,
      plan: splitPlanView(ledger, shipment.id, ledger.splitPlan(shipment.id, proposed.planId)),
    };
  });
}

export function abandonSplit(ledger, shipment, operator, planId, payload, now) {
  requireCapability(operator, 'split', new Set([shipment.destination]));
  record(payload, ['requestId'], 'split abandonment');
  const requestId = identifier(payload.requestId, 'split.abandon.requestId');
  return ledger.write(() => {
    const planRow = ledger.splitPlan(shipment.id, planId);
    if (!planRow) {
      throw new Problem(404, 'split_not_found', 'the split plan was not found');
    }
    if (planRow.status === 'abandoned') {
      if (planRow.abandon_request === requestId) {
        return { replayed: true, plan: splitPlanView(ledger, shipment.id, planRow) };
      }
      conflict('split_not_prepared', 'the split plan has already been abandoned', { status: planRow.status });
    }
    if (planRow.status !== 'prepared') {
      conflict('split_not_prepared', 'only a prepared split plan can be abandoned', { status: planRow.status });
    }
    ledger.markSplitStatus(shipment.id, planId, 'abandoned', now, requestId);
    ledger.appendAudit(shipment.id, 'split_abandoned', operator.id, now, { planId, requestId });
    return { replayed: false, plan: splitPlanView(ledger, shipment.id, ledger.splitPlan(shipment.id, planId)) };
  });
}

export function effectSplit(ledger, shipment, operator, planId, payload, now) {
  requireCapability(operator, 'split', new Set([shipment.destination]));
  record(payload, ['requestId'], 'split effectuation');
  const requestId = identifier(payload.requestId, 'split.effect.requestId');
  return ledger.write(() => {
    const planRow = ledger.splitPlan(shipment.id, planId);
    if (!planRow) {
      throw new Problem(404, 'split_not_found', 'the split plan was not found');
    }
    if (planRow.status === 'effected') {
      if (planRow.effect_request === requestId) {
        return { replayed: true, plan: splitPlanView(ledger, shipment.id, planRow) };
      }
      conflict('split_already_effected', 'the split plan has already taken effect');
    }
    if (planRow.status !== 'prepared') {
      conflict('split_not_prepared', 'an abandoned split plan cannot take effect', { status: planRow.status });
    }
    if (ledger.redeemedPermit(shipment.id)) {
      conflict('shipment_released', 'the parent shipment already has a completed redemption');
    }
    const parentAssessment = assessShipment(ledger, shipment);
    if (!parentAssessment.eligible) {
      conflict('split_parent_not_verified', 'the parent shipment cannot be split on the current evidence', {
        blockers: parentAssessment.blockers,
      });
    }
    const boxes = ledger.splitBoxes(shipment.id, planId);
    const missing = [];
    for (const box of boxes) {
      const witness = ledger.splitWitness(shipment.id, planId, box.id);
      if (!witness || witness.decision !== 'approve') {
        missing.push(box.id);
      }
    }
    if (missing.length) {
      conflict('split_witness_incomplete', 'every box needs an approved hub witness before effectuation', {
        boxes: missing,
      });
    }
    ledger.markSplitStatus(shipment.id, planId, 'effected', now, requestId);
    ledger.markSplitBoxesEffected(shipment.id, planId);
    const active = ledger.activePermit(shipment.id);
    let revokedPermitId = null;
    if (active) {
      ledger.finalizePermit(active.id, 'revoked', now);
      revokedPermitId = active.id;
      ledger.appendAudit(shipment.id, 'permit_revoked', 'gateway', now, {
        permitId: active.id,
        reason: 'split_effected',
        planId,
      });
    }
    ledger.appendAudit(shipment.id, 'split_effected', operator.id, now, {
      planId,
      requestId,
      revokedPermitId,
    });
    return {
      replayed: false,
      revokedPermitId,
      plan: splitPlanView(ledger, shipment.id, ledger.splitPlan(shipment.id, planId)),
    };
  });
}

export function loadActiveSplit(ledger, parentId) {
  const planRow = ledger.activeSplitPlan(parentId);
  if (!planRow) return null;
  return splitPlanView(ledger, parentId, planRow);
}
