import { evaluateEvidence } from '../chain/observations.js';
import { SEAL_SLOT } from '../chain/intake.js';
import { parseEnvelope } from '../wire/envelope.js';
import { verify } from 'node:crypto';
import {
  Problem, hexDigest, identifier, list, malformed, record, sha256, timestamp,
} from '../wire/fields.js';
import { readRegistry } from '../wire/registry.js';
import { SPLIT_PROOF_VERSION } from './plans.js';
import { subLegFromRow } from './subroute.js';

function requireDeviceSignature(registry, envelope, label) {
  const device = registry.devices.get(envelope.statement.deviceId);
  if (!device || !verify(null, envelope.bytes, device.key, envelope.signatureBytes)) {
    throw new Problem(401, 'unverified_device', label + ' carries a signature that fails verification');
  }
}

function splitIssuer(registry, parent, planRow, box, permit, issuedAt) {
  const issuer = identifier(permit.issuedBy, 'sub-permit.issuedBy');
  const operator = [...registry.operators.values()].find((candidate) => candidate.id === issuer);
  if (!operator || operator.site !== parent.destination || !operator.capabilities.includes('split')) {
    malformed('sub-permit does not identify a split-authorized operator at the hub');
  }
  if (permit.destination !== box.destination) {
    malformed('sub-permit destination differs from the split box destination');
  }
  const expiresAt = timestamp(permit.expiresAt, 'sub-permit.expiresAt');
  const ttl = expiresAt - issuedAt;
  if (ttl < 1_000 || ttl > registry.maxPermitTtlMs) {
    malformed('sub-permit interval exceeds its registered bounds');
  }
}

function splitWitnessClaim(registry, hub, claim, parentSealDigest) {
  record(claim, ['requestId', 'operator', 'site', 'sealDigest', 'decision', 'note', 'recordedAt'],
    'split proof hub witness');
  const operator = [...registry.operators.values()]
    .find((candidate) => candidate.id === identifier(claim.operator, 'hub witness.operator'));
  if (!operator || operator.site !== hub || !operator.capabilities.includes('witness') || claim.site !== hub) {
    malformed('split proof lacks an authorized hub witness');
  }
  if (claim.decision !== 'approve') malformed('split proof hub witness is not an approval');
  if (hexDigest(claim.sealDigest, 'hub witness.sealDigest') !== parentSealDigest) {
    malformed('hub witness does not cite the shared parent final-leg seal');
  }
  return claim;
}

function normalizeSubPage(registry, subShipment, leg, items, issuedAt) {
  const slots = new Map();
  for (const value of list(items, 2, 4097, 'sub-leg evidence')) {
    record(value, ['digest', 'slot', 'receivedAt', 'statement', 'signature'], 'sub evidence record');
    const envelope = parseEnvelope({ statement: value.statement, signature: value.signature });
    const receivedAt = timestamp(value.receivedAt, 'sub evidence.receivedAt');
    if (receivedAt > issuedAt) malformed('sub evidence was received after the permit was issued');
    const { statement, signature, digest } = envelope;
    if (statement.shipmentId !== subShipment || statement.legId !== leg.id) {
      malformed('sub evidence belongs to another split box or leg');
    }
    const device = registry.devices.get(statement.deviceId);
    if (!device) malformed('sub evidence uses an unregistered device');
    if (statement.deviceId !== leg.deviceId) {
      malformed('sub evidence device is not assigned to sub-leg ' + leg.id);
    }
    requireDeviceSignature(registry, envelope, 'sub evidence');
    const slot = statement.kind === 'seal' ? SEAL_SLOT : statement.payload.seq;
    if (slot !== value.slot || digest !== value.digest || slots.has(slot)) {
      malformed('sub evidence has a duplicate slot or incorrect index or digest');
    }
    slots.set(slot, { slot, digest, receivedAt, wire: JSON.stringify({ statement, signature }) });
  }
  const seal = slots.get(SEAL_SLOT);
  if (!seal) malformed('sub evidence bundle omits the signed seal for ' + leg.id);
  slots.delete(SEAL_SLOT);
  return { seal, samples: [...slots.values()].sort((left, right) => left.slot - right.slot) };
}

export function verifySplitEvidence(config, ledger, bundle) {
  record(bundle, ['permit', 'proof', 'prefixEvidence', 'subEvidence'], 'split audit bundle');
  const { permit, proof, prefixEvidence, subEvidence } = bundle;
  const registry = readRegistry(config);
  record(permit, [
    'id', 'subShipmentId', 'parentShipmentId', 'planId', 'boxId', 'destination',
    'issuedBy', 'issuedAt', 'expiresAt', 'status', 'finalizedAt', 'proofDigest',
  ], 'sub-permit');
  const parent = registry.shipments.get(identifier(permit.parentShipmentId, 'sub-permit.parentShipmentId'));
  if (!parent) malformed('sub-permit parent shipment is outside the registry');
  const planRow = ledger.splitPlan(parent.id, identifier(permit.planId, 'sub-permit.planId'));
  if (!planRow || planRow.status !== 'effected') {
    malformed('sub-permit refers to a split plan that is not effected in the ledger');
  }
  const box = ledger.splitBox(parent.id, planRow.id, identifier(permit.boxId, 'sub-permit.boxId'));
  if (!box || box.sub_shipment !== permit.subShipmentId) {
    malformed('sub-permit box is not registered to the split plan');
  }
  const issuedAt = timestamp(permit.issuedAt, 'sub-permit.issuedAt');
  splitIssuer(registry, parent, planRow, box, permit, issuedAt);

  record(proof, ['digest', 'body'], 'split proof');
  record(proof.body, [
    'version', 'parentShipmentId', 'planId', 'boxId', 'subShipmentId', 'destination',
    'units', 'policy', 'sharedPrefix', 'hubWitness', 'legs',
  ], 'split proof body');
  if (proof.body.version !== SPLIT_PROOF_VERSION) malformed('unexpected split proof version');
  const digest = hexDigest(proof.digest, 'split proof.digest');
  if (digest !== permit.proofDigest || digest !== sha256(JSON.stringify(proof.body))) {
    malformed('sub-permit and split proof hashes disagree');
  }

  const storedUnits = JSON.parse(box.units);
  if (JSON.stringify(proof.body.units) !== JSON.stringify(storedUnits)) {
    malformed('split proof units do not match the registered physical range of the box');
  }

  const prefixClaims = list(proof.body.sharedPrefix, parent.legs.length, parent.legs.length, 'shared prefix');
  record(prefixEvidence, parent.legs.map(({ id }) => id), 'prefix evidence by leg');
  const parentEvaluations = parent.legs.map((leg, index) => {
    const claim = prefixClaims[index];
    record(claim, ['legId', 'sealDigest', 'manifest', 'sampleCount', 'conditions', 'review'], 'prefix leg proof');
    if (claim.legId !== leg.id) malformed('shared prefix legs differ from the registered parent route');
    const { seal, samples } = normalizeLedgerPage(registry, ledger, parent.id, leg,
      prefixEvidence[leg.id], issuedAt);
    const evaluation = evaluateEvidence(parent.policy, leg, {
      seal, samples, review: ledger.review(parent.id, leg.id),
    });
    if (!evaluation.eligible) {
      malformed('shared prefix does not qualify for ' + leg.id + ': ' + evaluation.reasons.join(', '));
    }
    if (evaluation.evidence.sealDigest !== claim.sealDigest) {
      malformed('shared prefix seal digest disagrees with the issued proof for ' + leg.id);
    }
    return evaluation;
  });
  const parentSealDigest = parentEvaluations.at(-1).evidence.sealDigest;
  splitWitnessClaim(registry, parent.destination, proof.body.hubWitness, parentSealDigest);
  const storedWitness = ledger.splitWitness(parent.id, planRow.id, box.id);
  if (!storedWitness || storedWitness.seal_digest !== parentSealDigest || storedWitness.decision !== 'approve') {
    malformed('the recorded hub witness does not match the split proof');
  }

  const legRows = ledger.splitLegs(parent.id, planRow.id, box.id).map(subLegFromRow);
  const tailClaims = list(proof.body.legs, legRows.length, legRows.length, 'split proof tail legs');
  record(subEvidence, legRows.map(({ id }) => id), 'sub evidence by leg');
  const subEvaluations = legRows.map((leg, index) => {
    const claim = tailClaims[index];
    record(claim, ['legId', 'deviceId', 'sealDigest', 'manifest', 'sampleCount', 'conditions', 'review'],
      'tail leg proof');
    if (claim.legId !== leg.id || claim.deviceId !== leg.deviceId) {
      malformed('split proof tail leg does not match the registered sub-leg');
    }
    const { seal, samples } = normalizeSubPage(registry, box.sub_shipment, leg,
      subEvidence[leg.id], issuedAt);
    const evaluation = evaluateEvidence(parent.policy, leg, {
      seal, samples, review: ledger.review(box.sub_shipment, leg.id),
    });
    if (!evaluation.eligible) {
      malformed('split tail does not qualify for ' + leg.id + ': ' + evaluation.reasons.join(', '));
    }
    if (evaluation.evidence.sealDigest !== claim.sealDigest) {
      malformed('tail seal digest disagrees with the issued proof for ' + leg.id);
    }
    return { leg, evaluation };
  });

  return {
    parentShipmentId: parent.id,
    subShipmentId: box.sub_shipment,
    planId: planRow.id,
    boxId: box.id,
    proofDigest: digest,
    verifiedPrefixLegs: parentEvaluations.length,
    verifiedTailLegs: subEvaluations.length,
  };
}

function normalizeLedgerPage(registry, ledger, shipmentId, leg, items, issuedAt) {
  const slots = new Map();
  for (const value of list(items, 2, 4097, 'prefix evidence')) {
    record(value, ['digest', 'slot', 'receivedAt', 'statement', 'signature'], 'prefix evidence record');
    const envelope = parseEnvelope({ statement: value.statement, signature: value.signature });
    const receivedAt = timestamp(value.receivedAt, 'prefix evidence.receivedAt');
    if (receivedAt > issuedAt) malformed('prefix evidence was received after the permit was issued');
    const { statement, digest } = envelope;
    if (statement.shipmentId !== shipmentId || statement.legId !== leg.id) {
      malformed('prefix evidence belongs to another leg or shipment');
    }
    if (statement.deviceId !== leg.deviceId) {
      malformed('prefix evidence device is not assigned to parent leg ' + leg.id);
    }
    requireDeviceSignature(registry, envelope, 'prefix evidence');
    const slot = statement.kind === 'seal' ? SEAL_SLOT : statement.payload.seq;
    if (slot !== value.slot || digest !== value.digest || slots.has(slot)) {
      malformed('prefix evidence has a duplicate slot or incorrect index or digest');
    }
    slots.set(slot, { slot, digest, receivedAt, wire: JSON.stringify({ statement, signature: value.signature }) });
  }
  const seal = slots.get(SEAL_SLOT);
  if (!seal) malformed('prefix bundle omits the signed seal for ' + leg.id);
  slots.delete(SEAL_SLOT);
  return { seal, samples: [...slots.values()].sort((left, right) => left.slot - right.slot) };
}
