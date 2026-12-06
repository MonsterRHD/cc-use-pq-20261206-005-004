import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { verifySplitEvidence } from '../src/split/verify.js';
import { Ledger } from '../src/local/store.js';
import { readRegistry } from '../src/wire/registry.js';
import { hasProblem } from './support.js';
import { BOXES, PARENT_SHIPMENT, SPLIT_PLAN, readySplit, splitSetup } from './split-support.js';

function withOfflineLedger(ctx, fn) {
  const registry = readRegistry(ctx.config);
  const ledger = new Ledger(ctx.database, registry.fingerprint);
  try {
    return fn(ledger);
  } finally {
    ledger.close();
  }
}

function splitBundle(ctx, boxId, permit) {
  const header = ctx.hub;
  const proofPackage = ctx.gateway.subProof(header, PARENT_SHIPMENT, SPLIT_PLAN, boxId, permit.id);
  const prefixEvidence = Object.fromEntries([ctx.parentLeg].map((leg) =>
    [leg.id, ctx.gateway.canonical(header, PARENT_SHIPMENT, leg.id, -2, 100).evidence]));
  const subLeg = ctx.subLegs[boxId];
  const subEvidence = {
    [subLeg.id]: ctx.gateway.subCanonical(header, PARENT_SHIPMENT, SPLIT_PLAN, boxId, subLeg.id, -2, 100).evidence,
  };
  return { permit, proof: proofPackage.proof, prefixEvidence, subEvidence };
}

function reopenLedger(ctx) {
  ctx.restart();
  const folder = dirname(ctx.database);
  const configPath = join(folder, 'registry.json');
  writeFileSync(configPath, JSON.stringify(ctx.config));
  return configPath;
}

test('offline split verification recomputes the shared prefix and the box tail without the live service', (t) => {
  const ctx = splitSetup(t);
  readySplit(ctx);
  const { north } = {
    north: ctx.issueSub(BOXES[0].id).permit,
    south: ctx.issueSub(BOXES[1].id).permit,
  };
  const bundle = splitBundle(ctx, BOXES[0].id, north);
  const configPath = reopenLedger(ctx);

  writeFileSync(join(dirname(ctx.database), 'split-bundle.json'), JSON.stringify(bundle));
  const rerun = spawnSync(process.execPath, [
    'src/main.js', '--config', configPath, '--database', ctx.database,
    '--verify-split', join(dirname(ctx.database), 'split-bundle.json'),
  ], { encoding: 'utf8' });
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.deepEqual(JSON.parse(rerun.stdout), {
    parentShipmentId: PARENT_SHIPMENT,
    subShipmentId: ctx.subShipment(BOXES[0].id),
    planId: SPLIT_PLAN,
    boxId: BOXES[0].id,
    proofDigest: north.proofDigest,
    verifiedPrefixLegs: 1,
    verifiedTailLegs: 1,
  });
});

test('offline split verification rejects a tampered tail sample and a mismatched physical range', (t) => {
  const ctx = splitSetup(t);
  readySplit(ctx);
  const north = ctx.issueSub(BOXES[0].id).permit;
  const original = splitBundle(ctx, BOXES[0].id, north);

  const altered = structuredClone(original);
  const tailLeg = ctx.subLegs[BOXES[0].id];
  const item = altered.subEvidence[tailLeg.id][1];
  item.statement.payload.temperatureMilliC -= 1;
  item.digest = createHash('sha256').update(
    'coldchain-gateway:signed-envelope:v1\n' + JSON.stringify(item.statement)).digest('hex');
  assert.throws(() => withOfflineLedger(ctx, (ledger) => verifySplitEvidence(ctx.config, ledger, altered)),
    hasProblem('unverified_device', 401));

  const wrongUnits = structuredClone(original);
  wrongUnits.proof.body.units = ['pallet-9'];
  wrongUnits.proof.digest = createHash('sha256').update(JSON.stringify(wrongUnits.proof.body)).digest('hex');
  wrongUnits.permit.proofDigest = wrongUnits.proof.digest;
  assert.throws(() => withOfflineLedger(ctx, (ledger) => verifySplitEvidence(ctx.config, ledger, wrongUnits)),
    /physical range/);
});

test('offline split verification requires the effected plan and matching hub witness recorded in the ledger', (t) => {
  const ctx = splitSetup(t);
  const seal = ctx.completeParent();
  ctx.witnessParent(seal);
  ctx.registerSplit();
  ctx.splitWitness(BOXES[0].id, seal);
  ctx.splitWitness(BOXES[1].id, seal);
  ctx.effectSplit();
  ctx.completeSubLeg(BOXES[0].id);
  ctx.witnessSubLeg(BOXES[0].id, ctx.subMessages(BOXES[0].id).seal);
  const north = ctx.issueSub(BOXES[0].id).permit;
  const bundle = splitBundle(ctx, BOXES[0].id, north);

  const forgedHub = structuredClone(bundle);
  forgedHub.proof.body.hubWitness.operator = 'north-desk';
  forgedHub.proof.digest = createHash('sha256').update(JSON.stringify(forgedHub.proof.body)).digest('hex');
  forgedHub.permit.proofDigest = forgedHub.proof.digest;
  assert.throws(() => withOfflineLedger(ctx, (ledger) =>
    verifySplitEvidence(ctx.config, ledger, forgedHub)), /authorized hub witness/);

  assert.doesNotThrow(() => withOfflineLedger(ctx, (ledger) =>
    verifySplitEvidence(ctx.config, ledger, bundle)));
});
