import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../src/gateway.js';
import { statementDigest } from '../src/wire/envelope.js';
import {
  BOXES, PARENT_SHIPMENT, SPLIT_EPOCH, SPLIT_PLAN, syntheticSplitRoute,
} from '../samples/split-route.js';
import { subShipmentId } from '../src/split/plans.js';

export { BOXES, PARENT_SHIPMENT, SPLIT_PLAN };

export function splitSetup(t, options = {}) {
  const scenario = syntheticSplitRoute();
  options.adjust?.(scenario.config);
  const folder = mkdtempSync(join(tmpdir(), 'split-gateway-'));
  let now = SPLIT_EPOCH + 400_000;
  const clock = () => now;
  const database = join(folder, 'ledger.sqlite');
  let gateway = createGateway({ config: scenario.config, database, clock });
  t.after(() => {
    gateway?.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const parentPath = '/v1/shipments/' + PARENT_SHIPMENT;
  const splitPath = parentPath + '/splits/' + SPLIT_PLAN;
  const boxPath = (boxId) => splitPath + '/boxes/' + boxId;
  return {
    ...scenario,
    get gateway() { return gateway; },
    database,
    clock,
    advance: (ms) => { now += ms; },
    restart(config = scenario.config) {
      gateway?.close();
      gateway = undefined;
      gateway = createGateway({ config, database, clock });
    },
    parentPath,
    splitPath,
    boxPath,
    subShipment: (boxId) => subShipmentId(SPLIT_PLAN, boxId),
    hub: scenario.auth['hub-desk'],
    north: scenario.auth['north-desk'],
    south: scenario.auth['south-desk'],
    origin: scenario.auth['origin-desk'],

    completeParent() {
      const { samples, seal } = scenario.parentMessages();
      for (const envelope of [seal, ...samples.toReversed()]) {
        assert.equal(gateway.ingest(envelope).disposition, 'accepted');
      }
      return seal;
    },

    witnessParent(seal, fields = {}) {
      return gateway.review(scenario.auth['hub-desk'], PARENT_SHIPMENT, scenario.parentLeg.id, {
        requestId: 'parent-review',
        sealDigest: statementDigest(seal.statement),
        decision: 'approve',
        note: '',
        ...fields,
      });
    },

    registerSplit(overrides = {}, auth = scenario.auth['hub-desk']) {
      return gateway.registerSplit(auth, PARENT_SHIPMENT, scenario.splitRequest(overrides));
    },

    splitWitness(boxId, seal, fields = {}, auth = scenario.auth['hub-desk']) {
      return gateway.splitWitness(auth, PARENT_SHIPMENT, SPLIT_PLAN, boxId, {
        requestId: 'split-witness-' + boxId,
        sealDigest: statementDigest(seal.statement),
        decision: 'approve',
        note: '',
        ...fields,
      });
    },

    effectSplit(requestId = 'effect-1', auth = scenario.auth['hub-desk']) {
      return gateway.effectSplit(auth, PARENT_SHIPMENT, SPLIT_PLAN, { requestId });
    },

    completeSubLeg(boxId) {
      const { samples, seal } = scenario.subMessages(boxId);
      for (const envelope of [seal, ...samples.toReversed()]) {
        assert.equal(gateway.ingest(envelope).disposition, 'accepted');
      }
      return seal;
    },

    witnessSubLeg(boxId, seal, fields = {}) {
      const leg = scenario.subLegs[boxId];
      const desk = boxId === BOXES[0].id ? scenario.auth['north-desk'] : scenario.auth['south-desk'];
      return gateway.subReview(desk, PARENT_SHIPMENT, SPLIT_PLAN, boxId, leg.id, {
        requestId: 'sub-review-' + boxId,
        sealDigest: statementDigest(seal.statement),
        decision: 'approve',
        note: '',
        ...fields,
      });
    },

    issueSub(boxId, requestId = 'sub-issue-' + boxId, auth = scenario.auth['hub-desk']) {
      return gateway.subIssue(auth, PARENT_SHIPMENT, SPLIT_PLAN, boxId, { requestId, ttlMs: 60_000 });
    },

    redeemSub(boxId, permitId, requestId = 'sub-redeem-' + boxId) {
      const desk = boxId === BOXES[0].id ? scenario.auth['north-desk'] : scenario.auth['south-desk'];
      return gateway.subRedeem(desk, PARENT_SHIPMENT, SPLIT_PLAN, boxId, permitId, { requestId });
    },
  };
}

export function readySplit(ctx) {
  const seal = ctx.completeParent();
  ctx.witnessParent(seal);
  ctx.registerSplit();
  ctx.splitWitness(BOXES[0].id, seal);
  ctx.splitWitness(BOXES[1].id, seal);
  ctx.effectSplit();
  const subSeals = {};
  for (const { id } of BOXES) {
    subSeals[id] = ctx.completeSubLeg(id);
    ctx.witnessSubLeg(id, subSeals[id]);
  }
  return { parentSeal: seal, subSeals };
}
