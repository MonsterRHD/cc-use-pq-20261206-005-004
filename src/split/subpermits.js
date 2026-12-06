import { randomUUID } from 'node:crypto';
import { assessShipment } from '../chain/observations.js';
import { reviewView } from '../chain/attestation.js';
import { SEAL_SLOT } from '../chain/intake.js';
import { conflict, identifier, integer, Problem, record, sha256 } from '../wire/fields.js';
import { requireCapability } from '../wire/registry.js';
import { SPLIT_PROOF_VERSION, splitWitnessView } from './plans.js';
import { evaluateSubLeg, subLegFromRow } from './subroute.js';

function effectiveStatus(row, now) {
  return row.status === 'active' && now >= row.expires_at ? 'expired' : row.status;
}

export function subPermitView(row, now) {
  return {
    id: row.id,
    subShipmentId: row.sub_shipment,
    parentShipmentId: row.parent,
    planId: row.plan,
    boxId: row.box,
    destination: row.destination,
    issuedBy: row.issued_by,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    status: effectiveStatus(row, now),
    finalizedAt: row.finalized_at ?? (now >= row.expires_at ? row.expires_at : null),
    proofDigest: JSON.parse(row.proof).digest,
  };
}

function subRedemptionView(row) {
  return row && {
    requestId: row.request_id,
    operator: row.operator,
    site: row.site,
    redeemedAt: row.redeemed_at,
  };
}

function expireSubIfDue(ledger, row, now) {
  if (!row || row.status !== 'active' || effectiveStatus(row, now) !== 'expired') {
    return false;
  }
  ledger.finalizeSubPermit(row.id, 'expired', row.expires_at);
  ledger.appendAudit(row.parent, 'sub_permit_expired', 'gateway', now, {
    permitId: row.id, boxId: row.box, expiresAt: row.expires_at,
  });
  return true;
}

export function captureSubProof({ shipment, planRow, box, splitWitness, subEvaluations, parentAssessment }) {
  const body = {
    version: SPLIT_PROOF_VERSION,
    parentShipmentId: shipment.id,
    planId: planRow.id,
    boxId: box.id,
    subShipmentId: box.sub_shipment,
    destination: box.destination,
    units: JSON.parse(box.units),
    policy: shipment.policy,
    sharedPrefix: parentAssessment.evaluations.map((evaluation) => ({
      legId: evaluation.legId,
      sealDigest: evaluation.evidence.sealDigest,
      manifest: evaluation.evidence.actualManifest,
      sampleCount: evaluation.evidence.sampleCount,
      conditions: evaluation.conditions,
      review: reviewView(evaluation.review),
    })),
    hubWitness: splitWitnessView(splitWitness),
    legs: subEvaluations.map(({ leg, evaluation }) => ({
      legId: leg.id,
      deviceId: leg.deviceId,
      sealDigest: evaluation.evidence.sealDigest,
      manifest: evaluation.evidence.actualManifest,
      sampleCount: evaluation.evidence.sampleCount,
      conditions: evaluation.conditions,
      review: reviewView(evaluation.review),
    })),
  };
  return { digest: sha256(JSON.stringify(body)), body };
}

function requireEffected(ledger, shipment, planId, boxId) {
  const planRow = ledger.splitPlan(shipment.id, planId);
  if (!planRow) {
    throw new Problem(404, 'split_not_found', 'the split plan was not found');
  }
  if (planRow.status !== 'effected') {
    conflict('split_not_effected', 'sub-box permits require an effected split plan', { status: planRow.status });
  }
  const box = ledger.splitBox(shipment.id, planId, boxId);
  if (!box) {
    throw new Problem(404, 'split_box_not_found', 'the split box was not found');
  }
  return { planRow, box };
}

function boxEligibility(ledger, shipment, planRow, box) {
  const legRows = ledger.splitLegs(shipment.id, planRow.id, box.id);
  const legs = legRows.map(subLegFromRow);
  const evaluations = legs.map((leg) => ({
    leg,
    evaluation: evaluateSubLeg(ledger, shipment.policy, shipment.id, planRow.id, box, leg),
  }));
  const subEligible = evaluations.every(({ evaluation }) => evaluation.eligible);
  const splitWitness = ledger.splitWitness(shipment.id, planRow.id, box.id);
  const parentAssessment = assessShipment(ledger, shipment);
  const eligible = subEligible && parentAssessment.eligible &&
    Boolean(splitWitness) && splitWitness.decision === 'approve';
  const blockers = [];
  if (!parentAssessment.eligible) {
    blockers.push({ scope: 'shared_prefix', legs: parentAssessment.blockers });
  }
  if (!splitWitness) {
    blockers.push({ scope: 'hub_witness', reasons: ['awaiting_split_witness'] });
  } else if (splitWitness.decision === 'hold') {
    blockers.push({ scope: 'hub_witness', reasons: ['split_witness_hold'] });
  }
  for (const { leg, evaluation } of evaluations) {
    if (!evaluation.eligible) blockers.push({ scope: 'sub_leg', legId: leg.id, reasons: evaluation.reasons });
  }
  return { legs, evaluations, splitWitness, parentAssessment, eligible, blockers };
}

export function issueSubPermit(ledger, shipment, operator, planId, boxId, payload, maxTtlMs, now) {
  requireCapability(operator, 'split', new Set([shipment.destination]));
  record(payload, ['requestId', 'ttlMs'], 'sub-permit issue request');
  const requestId = identifier(payload.requestId, 'sub-permit.requestId');
  const ttlMs = integer(payload.ttlMs, 1_000, maxTtlMs, 'sub-permit.ttlMs');
  return ledger.write(() => {
    const { planRow, box } = requireEffected(ledger, shipment, planId, boxId);
    const existing = ledger.subPermitByRequest(box.sub_shipment, requestId);
    if (existing) {
      if (existing.issued_by !== operator.id || existing.ttl_ms !== ttlMs) {
        conflict('issue_request_conflict', 'the request ID is already bound to different issuance details');
      }
      return { replayed: true, permit: subPermitView(existing, now) };
    }
    if (ledger.subPermitsForBox(shipment.id, planId, boxId).some((row) => row.status === 'redeemed')) {
      conflict('sub_box_released', 'the split box already has a completed redemption');
    }
    const current = ledger.subPermitsForBox(shipment.id, planId, boxId)
      .find((row) => row.status === 'active');
    if (current && !expireSubIfDue(ledger, current, now)) {
      conflict('active_permit_exists', 'the split box already has an active permit');
    }
    const state = boxEligibility(ledger, shipment, planRow, box);
    if (!state.eligible) {
      conflict('sub_box_on_hold', 'the split box cannot be released on the current evidence', {
        blockers: state.blockers,
      });
    }
    const proof = captureSubProof({
      shipment,
      planRow,
      box,
      splitWitness: state.splitWitness,
      subEvaluations: state.evaluations,
      parentAssessment: state.parentAssessment,
    });
    const permit = ledger.saveSubPermit({
      id: randomUUID(),
      subShipment: box.sub_shipment,
      parent: shipment.id,
      plan: planId,
      box: boxId,
      requestId,
      issuedBy: operator.id,
      destination: box.destination,
      ttlMs,
      issuedAt: now,
      expiresAt: now + ttlMs,
      proof,
    });
    ledger.appendAudit(shipment.id, 'sub_permit_issued', operator.id, now, {
      permitId: permit.id,
      planId,
      boxId,
      subShipment: box.sub_shipment,
      requestId,
      destination: box.destination,
      proofDigest: proof.digest,
    });
    return { replayed: false, permit: subPermitView(permit, now) };
  });
}

export function redeemSubPermit(ledger, shipment, operator, planId, boxId, permitId, payload, now) {
  record(payload, ['requestId'], 'sub-box redemption request');
  const requestId = identifier(payload.requestId, 'sub-redemption.requestId');
  const result = ledger.write(() => {
    const { box } = requireEffected(ledger, shipment, planId, boxId);
    requireCapability(operator, 'redeem', new Set([box.destination]));
    const row = ledger.subPermitsForBox(shipment.id, planId, boxId).find((candidate) => candidate.id === permitId);
    if (!row) {
      throw new Problem(404, 'permit_not_found', 'the split box permit was not found');
    }
    const existing = ledger.subRedemption(row.id);
    if (existing) {
      if (existing.request_id !== requestId || existing.operator !== operator.id) {
        conflict('permit_already_redeemed', 'a different request redeemed the permit');
      }
      return { replayed: true, permit: subPermitView(row, now), redemption: subRedemptionView(existing) };
    }
    expireSubIfDue(ledger, row, now);
    const status = effectiveStatus(row, now);
    if (status !== 'active') {
      return { rejectedStatus: status };
    }
    if (now < row.issued_at) {
      throw new Problem(503, 'clock_before_issue', 'the ledger clock precedes the issue time');
    }
    const planRow = ledger.splitPlan(shipment.id, planId);
    const state = boxEligibility(ledger, shipment, planRow, box);
    const recomputed = captureSubProof({
      shipment,
      planRow,
      box,
      splitWitness: state.splitWitness,
      subEvaluations: state.evaluations,
      parentAssessment: state.parentAssessment,
    });
    if (!state.eligible || recomputed.digest !== JSON.parse(row.proof).digest) {
      conflict('permit_evidence_changed', 'the split box no longer qualifies on the issued evidence');
    }
    const redemption = ledger.saveSubRedemption(row.id, requestId, operator, now);
    ledger.finalizeSubPermit(row.id, 'redeemed', now);
    ledger.appendAudit(shipment.id, 'sub_permit_redeemed', operator.id, now, {
      permitId: row.id,
      planId,
      boxId,
      subShipment: box.sub_shipment,
      requestId,
      site: operator.site,
    });
    return {
      replayed: false,
      permit: subPermitView(ledger.subPermit(row.id), now),
      redemption: subRedemptionView(redemption),
    };
  });
  if (result.rejectedStatus) {
    conflict('permit_unavailable', 'the permit can no longer be redeemed', { status: result.rejectedStatus });
  }
  return result;
}

export function subPermitProof(ledger, shipment, planId, boxId, permitId, now) {
  const row = ledger.subPermitsForBox(shipment.id, planId, boxId).find((candidate) => candidate.id === permitId);
  if (!row) {
    throw new Problem(404, 'permit_not_found', 'the split box permit was not found');
  }
  return {
    permit: subPermitView(row, now),
    proof: JSON.parse(row.proof),
    redemption: subRedemptionView(ledger.subRedemption(permitId)) ?? null,
  };
}

export function respondToSubQuarantine(ledger, parentId, planId, boxId, legId, code, now) {
  const active = ledger.subPermitsForBox(parentId, planId, boxId)
    .find((row) => row.status === 'active');
  if (active && !expireSubIfDue(ledger, active, now)) {
    ledger.finalizeSubPermit(active.id, 'revoked', now);
    ledger.appendAudit(parentId, 'sub_permit_revoked', 'gateway', now, {
      permitId: active.id,
      planId,
      boxId,
      legId,
      code,
    });
  }
  const redeemed = ledger.subPermitsForBox(parentId, planId, boxId)
    .find((row) => row.status === 'redeemed');
  if (redeemed) {
    ledger.appendAudit(parentId, 'sub_evidence_disputed_after_redemption', 'gateway', now, {
      permitId: redeemed.id,
      planId,
      boxId,
      legId,
      code,
    });
  }
}

export function respondToParentQuarantine(ledger, parentId, legId, code, now) {
  for (const row of ledger.activeSubPermitsForParent(parentId)) {
    if (expireSubIfDue(ledger, row, now)) continue;
    ledger.finalizeSubPermit(row.id, 'revoked', now);
    ledger.appendAudit(parentId, 'sub_permit_revoked', 'gateway', now, {
      permitId: row.id,
      planId: row.plan,
      boxId: row.box,
      parentLegId: legId,
      reason: 'shared_prefix_dispute',
      code,
    });
  }
  for (const row of ledger.subPermitsForParent(parentId).filter((candidate) => candidate.status === 'redeemed')) {
    ledger.appendAudit(parentId, 'sub_evidence_disputed_after_redemption', 'gateway', now, {
      permitId: row.id,
      planId: row.plan,
      boxId: row.box,
      parentLegId: legId,
      reason: 'shared_prefix_dispute',
      code,
    });
  }
}

export function parentLastSealDigest(ledger, shipment) {
  const lastLeg = shipment.legs.at(-1);
  return ledger.canonicalAt(shipment.id, lastLeg.id, SEAL_SLOT)?.digest ?? null;
}

export function splitBoxStatus(ledger, shipment, planRow, box, now) {
  const state = boxEligibility(ledger, shipment, planRow, box);
  const permits = ledger.subPermitsForBox(shipment.id, planRow.id, box.id)
    .map((row) => subPermitView(row, now));
  const redeemed = permits.find((permit) => permit.status === 'redeemed') ?? null;
  const latest = permits.at(-1) ?? null;
  return {
    boxId: box.id,
    subShipmentId: box.sub_shipment,
    destination: box.destination,
    units: JSON.parse(box.units),
    status: box.status,
    witness: splitWitnessView(ledger.splitWitness(shipment.id, planRow.id, box.id)),
    legs: state.evaluations.map(({ leg, evaluation }) => ({
      ...evaluation,
      legId: leg.id,
      deviceId: leg.deviceId,
      review: reviewView(evaluation.review),
    })),
    eligible: state.eligible,
    blockers: state.blockers,
    latestPermit: latest,
    redeemedPermitId: redeemed?.id ?? null,
  };
}
