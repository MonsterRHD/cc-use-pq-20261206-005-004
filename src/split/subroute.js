import { verify } from 'node:crypto';
import { Problem } from '../wire/fields.js';
import { MAX_SAMPLES } from '../wire/envelope.js';
import { SEAL_SLOT } from '../chain/intake.js';
import { evaluateEvidence } from '../chain/observations.js';
import { reviewView } from '../chain/attestation.js';
import { conflict, hexDigest, identifier, malformed, record } from '../wire/fields.js';
import { requireCapability } from '../wire/registry.js';
import { subShipmentId } from './plans.js';

export function subLegFromRow(row) {
  return {
    id: row.id,
    deviceId: row.device,
    from: row.from_site,
    to: row.to_site,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    ordinal: row.ordinal,
  };
}

export function resolveSubRoute(ledger, envelope) {
  const { statement } = envelope;
  const key = ledger.subShipmentKey(statement.shipmentId);
  if (!key) return null;
  const legRow = ledger.splitLeg(key.parent, key.plan, key.box, statement.legId);
  if (!legRow) {
    throw new Problem(403, 'outside_device_scope', 'the sub-leg is not part of this split box');
  }
  return { key, leg: subLegFromRow(legRow) };
}

export function authorizeSubEnvelope(registry, ledger, envelope, now) {
  const { statement, bytes, signatureBytes } = envelope;
  const device = registry.devices.get(statement.deviceId);
  if (!device || !verify(null, bytes, device.key, signatureBytes)) {
    throw new Problem(401, 'unverified_device', 'the device signature could not be verified');
  }
  const route = resolveSubRoute(ledger, envelope);
  if (!route) return null;
  const { key, leg } = route;
  if (leg.deviceId !== device.id) {
    throw new Problem(403, 'outside_device_scope', 'the device is not assigned to this split box leg');
  }
  if (statement.capturedAt > now + registry.futureSkewMs) {
    throw new Problem(422, 'future_statement', 'capturedAt exceeds the allowed future clock skew');
  }
  if (statement.kind === 'sample') {
    if (statement.capturedAt < leg.startsAt || statement.capturedAt > leg.endsAt) {
      throw new Problem(422, 'outside_observation_window', 'the sample is outside the sub-leg observation window');
    }
  } else if (statement.capturedAt < leg.endsAt) {
    throw new Problem(422, 'premature_seal', 'the seal was signed before the sub-leg ended');
  }
  return { sub: true, key, leg, subShipment: subShipmentId(key.plan, key.box) };
}

export function evaluateSubLeg(ledger, policy, parentId, planId, box, leg) {
  const shipment = box.sub_shipment;
  const seal = ledger.canonicalAt(shipment, leg.id, SEAL_SLOT);
  const samples = ledger.canonicalThrough(shipment, leg.id, 0, MAX_SAMPLES - 1);
  const review = ledger.review(shipment, leg.id);
  const quarantined = ledger.quarantine(shipment, leg.id);
  return evaluateEvidence(policy, leg, { seal, samples, review, quarantined });
}

function subReviewFields(value) {
  record(value, ['requestId', 'sealDigest', 'decision', 'note'], 'sub-leg review');
  if (typeof value.note !== 'string' || value.note.length > 240 || /[\p{Cc}\p{Cs}]/u.test(value.note)) {
    malformed('review note must be at most 240 characters without control characters');
  }
  const decision = value.decision === 'approve' || value.decision === 'hold'
    ? value.decision
    : malformed('review.decision must be one of approve, hold');
  if (decision === 'hold' && !value.note.trim()) {
    malformed('a hold requires a reason');
  }
  return {
    requestId: identifier(value.requestId, 'review.requestId'),
    sealDigest: hexDigest(value.sealDigest, 'review.sealDigest'),
    decision,
    note: value.note,
  };
}

export function recordSubReview(ledger, registry, shipment, planId, boxId, legId, operator, payload, now) {
  const planRow = ledger.splitPlan(shipment.id, planId);
  if (!planRow || planRow.status === 'abandoned') {
    throw new Problem(404, 'split_not_found', 'the split plan was not found');
  }
  const box = ledger.splitBox(shipment.id, planId, boxId);
  if (!box) {
    throw new Problem(404, 'split_box_not_found', 'the split box was not found');
  }
  const legRow = ledger.splitLeg(shipment.id, planId, boxId, legId);
  if (!legRow) {
    throw new Problem(404, 'leg_not_found', 'split box leg was not found');
  }
  const leg = subLegFromRow(legRow);
  requireCapability(operator, 'witness', new Set([leg.to]));
  const proposed = subReviewFields(payload);
  return ledger.write(() => {
    const existing = reviewView(ledger.review(box.sub_shipment, leg.id));
    if (existing) {
      if (existing.requestId === proposed.requestId && existing.operator === operator.id &&
          existing.sealDigest === proposed.sealDigest && existing.decision === proposed.decision &&
          existing.note === proposed.note) {
        return { replayed: true, review: existing };
      }
      conflict('review_already_recorded', 'the witness decision for this sub-leg is immutable');
    }
    if (now < leg.endsAt) {
      conflict('review_before_arrival', 'the sub-leg observation window must end before the arrival witness');
    }
    const assessment = evaluateSubLeg(ledger, shipment.policy, shipment.id, planId, box, leg);
    if (assessment.evidence.sealDigest !== proposed.sealDigest) {
      conflict('review_wrong_seal', 'the witness must cite the canonical seal of this sub-leg');
    }
    if (!assessment.verifiable) {
      conflict('review_evidence_unverified', 'the witness requires a complete verified manifest', {
        reasons: assessment.reasons,
      });
    }
    const review = ledger.saveReview(box.sub_shipment, leg.id, {
      ...proposed,
      operator: operator.id,
      site: operator.site,
      recordedAt: now,
    });
    ledger.appendAudit(shipment.id, 'sub_review_recorded', operator.id, now, {
      planId,
      boxId,
      legId,
      subShipment: box.sub_shipment,
      decision: proposed.decision,
      sealDigest: proposed.sealDigest,
      requestId: proposed.requestId,
    });
    return { replayed: false, review: reviewView(review) };
  });
}
