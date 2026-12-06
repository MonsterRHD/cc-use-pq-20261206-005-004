import { conflict, hexDigest, identifier, malformed, record } from '../wire/fields.js';
import { requireCapability } from '../wire/registry.js';
import { evaluateLeg } from '../chain/observations.js';
import { splitWitnessView } from './plans.js';

function witnessFields(payload) {
  record(payload, ['requestId', 'sealDigest', 'decision', 'note'], 'split witness');
  if (typeof payload.note !== 'string' || payload.note.length > 240 ||
      /[\p{Cc}\p{Cs}]/u.test(payload.note)) {
    malformed('split witness note must be at most 240 characters without control characters');
  }
  const decision = payload.decision === 'approve' || payload.decision === 'hold'
    ? payload.decision
    : malformed('split witness.decision must be one of approve, hold');
  if (decision === 'hold' && !payload.note.trim()) {
    malformed('a hold requires a reason');
  }
  return {
    requestId: identifier(payload.requestId, 'split.witness.requestId'),
    sealDigest: hexDigest(payload.sealDigest, 'split.witness.sealDigest'),
    decision,
    note: payload.note,
  };
}

export function recordSplitWitness(ledger, shipment, planId, boxId, operator, payload, now) {
  const planRow = ledger.splitPlan(shipment.id, planId);
  if (!planRow) {
    return { missing: 'plan' };
  }
  const box = ledger.splitBox(shipment.id, planId, boxId);
  if (!box) {
    return { missing: 'box' };
  }
  requireCapability(operator, 'witness', new Set([shipment.destination]));
  const proposed = witnessFields(payload);
  return ledger.write(() => {
    if (planRow.status !== 'prepared') {
      conflict('split_not_prepared', 'hub witnesses can only be recorded on a prepared split plan', {
        status: planRow.status,
      });
    }
    const existing = ledger.splitWitness(shipment.id, planId, boxId);
    if (existing) {
      if (existing.request_id === proposed.requestId && existing.operator === operator.id &&
          existing.seal_digest === proposed.sealDigest && existing.decision === proposed.decision &&
          existing.note === proposed.note) {
        return { replayed: true, witness: splitWitnessView(existing) };
      }
      conflict('split_witness_already_recorded', 'the hub witness decision for this box is immutable');
    }
    const lastLeg = shipment.legs.at(-1);
    const assessment = evaluateLeg(ledger, shipment, lastLeg);
    if (assessment.evidence.sealDigest !== proposed.sealDigest) {
      conflict('review_wrong_seal',
        'the split witness must cite the canonical seal of the parent final leg shared by every box');
    }
    if (!assessment.verifiable) {
      conflict('review_evidence_unverified', 'the shared parent segment requires a complete verified manifest', {
        reasons: assessment.reasons,
      });
    }
    if (now < lastLeg.endsAt) {
      conflict('review_before_arrival', 'the parent observation window must end before the split witness');
    }
    const witness = ledger.saveSplitWitness(shipment.id, planId, boxId, {
      ...proposed,
      operator: operator.id,
      site: operator.site,
      recordedAt: now,
    });
    if (proposed.decision === 'approve') {
      ledger.markSplitBoxWitnessed(shipment.id, planId, boxId, now);
    }
    ledger.appendAudit(shipment.id, 'split_witness_recorded', operator.id, now, {
      planId,
      boxId,
      units: JSON.parse(box.units),
      decision: proposed.decision,
      sealDigest: proposed.sealDigest,
      requestId: proposed.requestId,
    });
    return {
      replayed: false,
      witness: splitWitnessView(witness),
      units: JSON.parse(box.units),
    };
  });
}
