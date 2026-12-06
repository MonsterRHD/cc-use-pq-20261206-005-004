import assert from 'node:assert/strict';
import test from 'node:test';
import { hasProblem } from './support.js';
import { BOXES, PARENT_SHIPMENT, SPLIT_PLAN, readySplit, splitSetup } from './split-support.js';

function issueBoth(ctx) {
  const north = ctx.issueSub(BOXES[0].id);
  const south = ctx.issueSub(BOXES[1].id);
  return { north: north.permit, south: south.permit };
}

test('a dispute on the shared parent prefix revokes every unredeemed sub-box permit', (t) => {
  const ctx = splitSetup(t);
  readySplit(ctx);
  const { north, south } = issueBoth(ctx);
  const status = ctx.gateway.splitStatus(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN);
  assert.equal(status.parentDisputed, false);

  const dispute = ctx.parentSample(1, 75_000, { temperature: 13_900 });
  const receipt = ctx.gateway.ingest(dispute);
  assert.equal(receipt.disposition, 'quarantined');

  const after = ctx.gateway.splitStatus(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN);
  assert.equal(after.parentDisputed, true);
  assert.equal(after.boxes.find(({ boxId }) => boxId === BOXES[0].id).latestPermit.status, 'revoked');
  assert.equal(after.boxes.find(({ boxId }) => boxId === BOXES[1].id).latestPermit.status, 'revoked');
  assert.throws(() => ctx.redeemSub(BOXES[0].id, north.id),
    hasProblem('permit_unavailable', 409, { status: 'revoked' }));
  assert.throws(() => ctx.redeemSub(BOXES[1].id, south.id),
    hasProblem('permit_unavailable', 409, { status: 'revoked' }));

  const events = ctx.gateway.audit(ctx.hub, PARENT_SHIPMENT, 0, 100).entries;
  const revocations = events.filter(({ event }) => event === 'sub_permit_revoked');
  assert.equal(revocations.length, 2);
  assert.ok(revocations.every(({ facts }) => facts.reason === 'shared_prefix_dispute'));
});

test('a parent prefix dispute after redemption records a dispute but keeps the completed handover', (t) => {
  const ctx = splitSetup(t);
  readySplit(ctx);
  const { north } = issueBoth(ctx);
  ctx.redeemSub(BOXES[0].id, north.id);

  ctx.gateway.ingest(ctx.parentSample(1, 75_000, { temperature: 13_900 }));
  const status = ctx.gateway.splitStatus(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN);
  const northBox = status.boxes.find(({ boxId }) => boxId === BOXES[0].id);
  assert.equal(northBox.redeemedPermitId, north.id);
  assert.equal(northBox.latestPermit.status, 'redeemed');
  const events = ctx.gateway.audit(ctx.hub, PARENT_SHIPMENT, 0, 100).entries;
  assert.ok(events.some(({ event, facts }) =>
    event === 'sub_evidence_disputed_after_redemption' &&
    facts.reason === 'shared_prefix_dispute'));
  const stillActive = status.boxes.find(({ boxId }) => boxId === BOXES[1].id);
  assert.equal(stillActive.latestPermit.status, 'revoked');
});

test('a problem confined to one box tail route only holds that box, not the parallel route', (t) => {
  const ctx = splitSetup(t);
  readySplit(ctx);
  const { north, south } = issueBoth(ctx);

  const quarrel = ctx.subSample(BOXES[1].id, 1, 75_000, { temperature: 10_500 });
  assert.equal(ctx.gateway.ingest(quarrel).disposition, 'quarantined');

  const status = ctx.gateway.splitStatus(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN);
  assert.equal(status.parentDisputed, false);
  const northBox = status.boxes.find(({ boxId }) => boxId === BOXES[0].id);
  const southBox = status.boxes.find(({ boxId }) => boxId === BOXES[1].id);
  assert.equal(northBox.latestPermit.status, 'active');
  assert.equal(southBox.latestPermit.status, 'revoked');

  const northReceipt = ctx.redeemSub(BOXES[0].id, north.id);
  assert.equal(northReceipt.permit.status, 'redeemed');
  assert.throws(() => ctx.redeemSub(BOXES[1].id, south.id),
    hasProblem('permit_unavailable', 409, { status: 'revoked' }));

  const events = ctx.gateway.audit(ctx.hub, PARENT_SHIPMENT, 0, 100).entries;
  const tailRevocations = events.filter(({ event }) => event === 'sub_permit_revoked');
  assert.equal(tailRevocations.length, 1);
  assert.equal(tailRevocations[0].facts.boxId, BOXES[1].id);
});

test('a box cannot be issued while the shared parent evidence is incomplete', (t) => {
  const ctx = splitSetup(t);
  const seal = ctx.completeParent();
  ctx.witnessParent(seal);
  ctx.registerSplit();
  ctx.splitWitness(BOXES[0].id, seal);
  ctx.splitWitness(BOXES[1].id, seal);
  ctx.effectSplit();
  ctx.completeSubLeg(BOXES[0].id);
  ctx.witnessSubLeg(BOXES[0].id, ctx.subMessages(BOXES[0].id).seal);
  ctx.gateway.ingest(ctx.parentSample(1, 75_000, { temperature: 13_900 }));
  assert.throws(() => ctx.issueSub(BOXES[0].id), hasProblem('sub_box_on_hold', 409));
});

test('sub-permit proof embeds the shared prefix and the box-specific tail separately', (t) => {
  const ctx = splitSetup(t);
  readySplit(ctx);
  const { north, south } = issueBoth(ctx);
  const proofPackage = ctx.gateway.subProof(ctx.north, PARENT_SHIPMENT, SPLIT_PLAN, BOXES[0].id, north.id);
  const { proof } = proofPackage;
  assert.equal(proof.body.version, 'coldchain.split-release-proof.v1');
  assert.equal(proof.digest, north.proofDigest);
  assert.deepEqual(proof.body.units, ['pallet-1', 'pallet-2']);
  assert.equal(proof.body.sharedPrefix[0].legId, ctx.parentLeg.id);
  assert.equal(proof.body.hubWitness.decision, 'approve');
  assert.equal(proof.body.hubWitness.site, 'hub');
  assert.equal(proof.body.legs[0].deviceId, 'probe-north');
  assert.equal(proof.body.legs[0].review.site, 'north-hub');
  assert.equal(proofPackage.redemption, null);

  const southProof = ctx.gateway.subProof(ctx.south, PARENT_SHIPMENT, SPLIT_PLAN, BOXES[1].id, south.id);
  assert.deepEqual(southProof.proof.body.units, ['pallet-3', 'pallet-4']);
  assert.equal(southProof.proof.body.legs[0].deviceId, 'probe-south');
  assert.equal(southProof.proof.body.sharedPrefix[0].legId, proof.body.sharedPrefix[0].legId);
  assert.equal(southProof.proof.body.sharedPrefix[0].sealDigest, proof.body.sharedPrefix[0].sealDigest);
});

test('sub-permit redemption is replayed idempotently and a second request conflicts', (t) => {
  const ctx = splitSetup(t);
  readySplit(ctx);
  const { north } = issueBoth(ctx);
  const receipt = ctx.redeemSub(BOXES[0].id, north.id);
  const replay = ctx.redeemSub(BOXES[0].id, north.id);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.redemption, receipt.redemption);
  assert.throws(() => ctx.redeemSub(BOXES[0].id, north.id, 'different-request'),
    hasProblem('permit_already_redeemed', 409));
});

test('sub-permit expiration is exclusive and a fresh issue keeps the same evidence digest', (t) => {
  const ctx = splitSetup(t);
  readySplit(ctx);
  const first = ctx.issueSub(BOXES[0].id, 'ttl-1').permit;
  ctx.advance(60_000);
  const expired = ctx.gateway.splitStatus(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN)
    .boxes.find(({ boxId }) => boxId === BOXES[0].id);
  assert.equal(expired.latestPermit.status, 'expired');
  assert.throws(() => ctx.redeemSub(BOXES[0].id, first.id),
    hasProblem('permit_unavailable', 409, { status: 'expired' }));
  const second = ctx.issueSub(BOXES[0].id, 'ttl-2').permit;
  assert.equal(second.proofDigest, first.proofDigest);
  assert.notEqual(second.id, first.id);
  assert.equal(ctx.redeemSub(BOXES[0].id, second.id).permit.status, 'redeemed');
});
