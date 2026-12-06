import assert from 'node:assert/strict';
import test from 'node:test';
import { statementDigest } from '../src/wire/envelope.js';
import { hasProblem } from './support.js';
import { BOXES, PARENT_SHIPMENT, SPLIT_PLAN, readySplit, splitSetup } from './split-support.js';

test('split registration validates a disjoint partition covering the whole parent consignment', (t) => {
  const ctx = splitSetup(t);
  const seal = ctx.completeParent();
  ctx.witnessParent(seal);

  const overlapRequest = ctx.splitRequest({
    boxes: [
      { ...ctx.splitRequest().boxes[0] },
      {
        id: 'box-south', destination: 'south-hub', units: ['pallet-2', 'pallet-3', 'pallet-4'],
        legs: [ctx.subLegs['box-south']],
      },
    ],
  });
  assert.throws(() => ctx.registerSplit(overlapRequest), hasProblem('invalid_input', 400));

  assert.throws(() => ctx.registerSplit(ctx.splitRequest({ units: ['pallet-1', 'pallet-2', 'pallet-3'] })),
    hasProblem('invalid_input', 400));

  const unknownUnit = ctx.splitRequest({
    boxes: [
      {
        id: 'box-north', destination: 'north-hub', units: ['pallet-1', 'pallet-2'],
        legs: [ctx.subLegs['box-north']],
      },
      {
        id: 'box-south', destination: 'south-hub', units: ['pallet-3', 'pallet-9'],
        legs: [ctx.subLegs['box-south']],
      },
    ],
  });
  assert.throws(() => ctx.registerSplit(unknownUnit), hasProblem('invalid_input', 400));

  const registered = ctx.registerSplit();
  assert.equal(registered.replayed, false);
  assert.equal(registered.plan.status, 'prepared');
  assert.deepEqual(registered.plan.boxes.map(({ units }) => units).sort(),
    [['pallet-1', 'pallet-2'], ['pallet-3', 'pallet-4']]);

  const replay = ctx.registerSplit();
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.plan, registered.plan);

  assert.throws(() => ctx.registerSplit({ requestId: 'split-request-2', planId: 'other-plan' }),
    hasProblem('split_already_registered', 409));
});

test('only the hub with split capability can register, and a second plan is refused', (t) => {
  const ctx = splitSetup(t);
  ctx.completeParent();
  assert.throws(() => ctx.registerSplit({}, ctx.origin), hasProblem('operator_scope_denied', 403));
  assert.throws(() => ctx.registerSplit({}, ctx.north), hasProblem('operator_scope_denied', 403));
  assert.doesNotThrow(() => ctx.registerSplit());
});

test('each box has its own hub witness citing the shared parent final-leg seal', (t) => {
  const ctx = splitSetup(t);
  const seal = ctx.completeParent();
  ctx.witnessParent(seal);
  ctx.registerSplit();

  assert.throws(() => ctx.splitWitness(BOXES[0].id, seal, { sealDigest: '0'.repeat(64) }),
    hasProblem('review_wrong_seal', 409));
  const north = ctx.splitWitness(BOXES[0].id, seal, { requestId: 'w-north' }, ctx.auth['hub-relief']);
  assert.equal(north.witness.site, 'hub');
  assert.deepEqual(north.units, ['pallet-1', 'pallet-2']);
  const south = ctx.splitWitness(BOXES[1].id, seal, { requestId: 'w-south' }, ctx.hub);
  assert.deepEqual(south.units, ['pallet-3', 'pallet-4']);
  assert.notEqual(north.witness.operator, south.witness.operator);

  assert.throws(() => ctx.splitWitness(BOXES[0].id, seal, { requestId: 'w-north-2' }),
    hasProblem('split_witness_already_recorded', 409));
  const replay = ctx.splitWitness(BOXES[0].id, seal, { requestId: 'w-north' }, ctx.auth['hub-relief']);
  assert.equal(replay.replayed, true);

  const status = ctx.gateway.splitStatus(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN);
  assert.deepEqual(status.boxes.map(({ status }) => status), ['witnessed', 'witnessed']);
});

test('effectuation requires every box witness and blocks when a box witness is on hold', (t) => {
  const ctx = splitSetup(t);
  const seal = ctx.completeParent();
  ctx.witnessParent(seal);
  ctx.registerSplit();
  ctx.splitWitness(BOXES[0].id, seal);
  ctx.splitWitness(BOXES[1].id, seal, { decision: 'hold', note: 'Physical range mismatch' });
  assert.throws(() => ctx.effectSplit(), hasProblem('split_witness_incomplete', 409, {
    boxes: [BOXES[1].id],
  }));
});

test('a redeemed parent can never be split, and an effected split voids the unused parent permit', (t) => {
  const ctx = splitSetup(t);
  const seal = ctx.completeParent();
  ctx.witnessParent(seal);

  const parentPermit = ctx.gateway.issue(ctx.origin, PARENT_SHIPMENT, { requestId: 'p-issue', ttlMs: 60_000 });
  ctx.registerSplit();
  const statusAfterRegister = ctx.gateway.status(ctx.hub, PARENT_SHIPMENT);
  assert.equal(statusAfterRegister.split.status, 'prepared');

  ctx.splitWitness(BOXES[0].id, seal);
  ctx.splitWitness(BOXES[1].id, seal);
  const effected = ctx.effectSplit();
  assert.equal(effected.revokedPermitId, parentPermit.permit.id);
  const latest = ctx.gateway.status(ctx.hub, PARENT_SHIPMENT).latestPermit;
  assert.equal(latest.status, 'revoked');

  assert.throws(() => ctx.gateway.issue(ctx.origin, PARENT_SHIPMENT, { requestId: 'p-issue-2', ttlMs: 60_000 }),
    hasProblem('split_in_progress', 409));
  assert.throws(() => ctx.gateway.redeem(ctx.auth['hub-desk'], PARENT_SHIPMENT, parentPermit.permit.id,
    { requestId: 'p-redeem' }), hasProblem('permit_unavailable', 409, { status: 'revoked' }));
});

test('parent redemption racing split registration prevents the double spend in both orders', (t) => {
  const ctx = splitSetup(t);
  const seal = ctx.completeParent();
  ctx.witnessParent(seal);
  const { permit } = ctx.gateway.issue(ctx.origin, PARENT_SHIPMENT, { requestId: 'race-issue', ttlMs: 60_000 });

  ctx.gateway.redeem(ctx.auth['hub-desk'], PARENT_SHIPMENT, permit.id, { requestId: 'race-redeem' });
  assert.throws(() => ctx.registerSplit(), hasProblem('shipment_released', 409));

  ctx.restart();
  assert.throws(() => ctx.gateway.splitStatus(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN),
    hasProblem('split_not_found', 404));
});

test('the reverse order: an effected split means the parent permit cannot be redeemed afterwards', (t) => {
  const ctx = splitSetup(t);
  const seal = ctx.completeParent();
  ctx.witnessParent(seal);
  const { permit } = ctx.gateway.issue(ctx.origin, PARENT_SHIPMENT, { requestId: 'issue-before', ttlMs: 60_000 });
  ctx.registerSplit();
  ctx.splitWitness(BOXES[0].id, seal);
  ctx.splitWitness(BOXES[1].id, seal);
  ctx.effectSplit();
  assert.throws(() => ctx.gateway.redeem(ctx.auth['hub-desk'], PARENT_SHIPMENT, permit.id,
    { requestId: 'late-redeem' }), hasProblem('permit_unavailable', 409, { status: 'revoked' }));
});

test('abandoning a prepared plan allows a corrected replacement plan', (t) => {
  const ctx = splitSetup(t);
  const seal = ctx.completeParent();
  ctx.witnessParent(seal);
  ctx.registerSplit({ requestId: 'wrong-plan' });
  const abandoned = ctx.gateway.abandonSplit(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN, { requestId: 'abandon-1' });
  assert.equal(abandoned.plan.status, 'abandoned');
  const replay = ctx.gateway.abandonSplit(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN, { requestId: 'abandon-1' });
  assert.equal(replay.replayed, true);
  const replacement = ctx.registerSplit({ requestId: 'corrected-plan', planId: 'hub-split-02' });
  assert.equal(replacement.plan.planId, 'hub-split-02');
  assert.equal(replacement.plan.status, 'prepared');
  ctx.gateway.abandonSplit(ctx.hub, PARENT_SHIPMENT, 'hub-split-02', { requestId: 'abandon-2' });
  assert.throws(() => ctx.gateway.abandonSplit(ctx.hub, PARENT_SHIPMENT, 'hub-split-02',
    { requestId: 'abandon-3' }), hasProblem('split_not_prepared', 409));
});

test('sub-leg observations may arrive before effectuation but no permit is issued until effected', (t) => {
  const ctx = splitSetup(t);
  const seal = ctx.completeParent();
  ctx.witnessParent(seal);
  ctx.registerSplit();
  const early = ctx.subMessages(BOXES[0].id);
  for (const message of [early.seal, ...early.samples.toReversed()]) {
    assert.equal(ctx.gateway.ingest(message).disposition, 'accepted');
  }
  assert.throws(() => ctx.issueSub(BOXES[0].id), hasProblem('split_not_effected', 409));
  ctx.splitWitness(BOXES[0].id, seal);
  ctx.splitWitness(BOXES[1].id, seal);
  ctx.effectSplit();
  ctx.witnessSubLeg(BOXES[0].id, early.seal);
  assert.equal(ctx.issueSub(BOXES[0].id).permit.status, 'active');
});

test('sub-leg device messages are authorized only for their registered probe', (t) => {
  const ctx = splitSetup(t);
  readySplit(ctx);
  const forged = ctx.subSample(BOXES[0].id, 0, 15_000, { deviceId: 'probe-south' });
  assert.throws(() => ctx.gateway.ingest(forged), hasProblem('outside_device_scope', 403));
  const valid = ctx.subSample(BOXES[0].id, 1, 75_000);
  const badSignature = { ...valid, signature: ctx.subMessages(BOXES[1].id).samples[1].signature };
  assert.throws(() => ctx.gateway.ingest(badSignature), hasProblem('unverified_device', 401));
});

test('split status reports what each receiving station can claim at every stage', (t) => {
  const ctx = splitSetup(t);
  const seal = ctx.completeParent();
  ctx.witnessParent(seal);
  ctx.registerSplit();
  const prepared = ctx.gateway.splitStatus(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN);
  assert.equal(prepared.status, 'prepared');
  assert.equal(prepared.parentLastSealDigest, statementDigest(seal.statement));
  assert.deepEqual(prepared.boxes.map(({ status }) => status), ['pending', 'pending']);

  ctx.splitWitness(BOXES[0].id, seal);
  ctx.splitWitness(BOXES[1].id, seal);
  ctx.effectSplit();
  ctx.completeSubLeg(BOXES[0].id);
  const partial = ctx.gateway.splitStatus(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN);
  const north = partial.boxes.find(({ boxId }) => boxId === BOXES[0].id);
  const south = partial.boxes.find(({ boxId }) => boxId === BOXES[1].id);
  assert.equal(north.eligible, false);
  assert.ok(north.blockers.some(({ scope }) => scope === 'sub_leg'));
  assert.equal(south.eligible, false);
  assert.ok(south.blockers.some(({ scope, reasons }) => scope === 'sub_leg' &&
    reasons.includes('awaiting_seal')));

  const northSeal = ctx.subMessages(BOXES[0].id).seal;
  ctx.witnessSubLeg(BOXES[0].id, northSeal);
  const issued = ctx.issueSub(BOXES[0].id);
  const ready = ctx.gateway.splitStatus(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN);
  const northReady = ready.boxes.find(({ boxId }) => boxId === BOXES[0].id);
  assert.equal(northReady.eligible, true);
  assert.equal(northReady.latestPermit.id, issued.permit.id);
  assert.equal(northReady.redeemedPermitId, null);

  const redeemed = ctx.redeemSub(BOXES[0].id, issued.permit.id);
  assert.equal(redeemed.permit.status, 'redeemed');
  const after = ctx.gateway.splitStatus(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN);
  assert.equal(after.boxes.find(({ boxId }) => boxId === BOXES[0].id).redeemedPermitId, issued.permit.id);
  assert.equal(after.boxes.find(({ boxId }) => boxId === BOXES[1].id).redeemedPermitId, null);
});

test('the completed split workflow survives a restart with durable state and audits', (t) => {
  const ctx = splitSetup(t);
  readySplit(ctx);
  const first = ctx.issueSub(BOXES[0].id);
  ctx.redeemSub(BOXES[0].id, first.permit.id);
  ctx.restart();
  const status = ctx.gateway.splitStatus(ctx.hub, PARENT_SHIPMENT, SPLIT_PLAN);
  assert.equal(status.status, 'effected');
  assert.equal(status.boxes[0].redeemedPermitId, first.permit.id);
  const events = ctx.gateway.audit(ctx.hub, PARENT_SHIPMENT, 0, 100).entries.map(({ event }) => event);
  for (const expected of [
    'split_registered', 'split_witness_recorded', 'split_effected',
    'sub_permit_issued', 'sub_permit_redeemed',
  ]) {
    assert.ok(events.includes(expected), 'missing audit event ' + expected);
  }
});
