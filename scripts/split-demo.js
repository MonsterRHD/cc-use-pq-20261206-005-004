import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestGateway, listenLocally, closeServer } from '../samples/client.js';
import {
  BOXES, PARENT_SHIPMENT, SPLIT_EPOCH, SPLIT_PLAN, syntheticSplitRoute,
} from '../samples/split-route.js';
import { createGateway } from '../src/gateway.js';
import { gatewayServer } from '../src/local/http.js';
import { statementDigest } from '../src/wire/envelope.js';

const fixtures = syntheticSplitRoute();
const folder = await mkdtemp(join(tmpdir(), 'coldchain-split-demo-'));
let gateway;
let server;
const parentPath = '/v1/shipments/' + PARENT_SHIPMENT;
const splitPath = parentPath + '/splits/' + SPLIT_PLAN;

try {
  gateway = createGateway({
    config: fixtures.config,
    database: join(folder, 'ledger.sqlite'),
    clock: () => SPLIT_EPOCH + 400_000,
  });
  server = gatewayServer(gateway);
  const api = requestGateway(await listenLocally(server));
  async function post(path, data, expected, auth) {
    const response = await api(path, { method: 'POST', data, auth });
    assert.equal(response.status, expected, JSON.stringify(response.body));
    return response.body;
  }

  const hub = fixtures.auth['hub-desk'];

  const { samples: parentSamples, seal: parentSeal } = fixtures.parentMessages();
  for (const message of [parentSeal, ...parentSamples.toReversed()]) {
    await post('/v1/messages', message, 201);
  }
  await post(parentPath + '/legs/' + fixtures.parentLeg.id + '/review', {
    requestId: 'parent-witness',
    sealDigest: statementDigest(parentSeal.statement),
    decision: 'approve',
    note: '',
  }, 201, hub);

  const registered = await post(parentPath + '/splits', fixtures.splitRequest(), 201, hub);
  assert.equal(registered.plan.status, 'prepared');

  for (const { id } of BOXES) {
    await post(splitPath + '/boxes/' + id + '/witness', {
      requestId: 'hub-witness-' + id,
      sealDigest: statementDigest(parentSeal.statement),
      decision: 'approve',
      note: '',
    }, 201, hub);
  }
  const effected = await post(splitPath + '/effect', { requestId: 'effect-demo' }, 201, hub);
  assert.equal(effected.plan.status, 'effected');

  const permits = {};
  for (const { id } of BOXES) {
    const { samples, seal } = fixtures.subMessages(id);
    for (const message of [seal, ...samples.toReversed()]) {
      await post('/v1/messages', message, 201);
    }
    const legId = fixtures.subLegs[id].id;
    const desk = fixtures.auth[(id === BOXES[0].id ? 'north' : 'south') + '-desk'];
    await post(splitPath + '/boxes/' + id + '/legs/' + legId + '/review', {
      requestId: 'tail-witness-' + id,
      sealDigest: statementDigest(seal.statement),
      decision: 'approve',
      note: '',
    }, 201, desk);
    const issued = await post(splitPath + '/boxes/' + id + '/permits', {
      requestId: 'sub-issue-' + id,
      ttlMs: 60_000,
    }, 201, hub);
    permits[id] = issued.permit;
    const redeemed = await post(
      splitPath + '/boxes/' + id + '/permits/' + issued.permit.id + '/redeem',
      { requestId: 'sub-redeem-' + id },
      201, desk,
    );
    assert.equal(redeemed.permit.status, 'redeemed');
  }

  const status = await api(splitPath, { auth: hub });
  assert.equal(status.status, 200);
  const report = status.body.boxes.map((box) => ({
    boxId: box.boxId,
    units: box.units,
    destination: box.destination,
    redeemedPermitId: box.redeemedPermitId,
  }));

  const quarrel = fixtures.parentSample(1, 75_000, { temperature: 13_900 });
  const dispute = await post('/v1/messages', quarrel, 202);

  const bundlePath = join(folder, 'split-bundle.json');
  const registryPath = join(folder, 'registry.json');
  await writeFile(registryPath, JSON.stringify(fixtures.config));
  const proof = await api(
    splitPath + '/boxes/' + BOXES[0].id + '/permits/' + permits[BOXES[0].id].id,
    { auth: fixtures.auth['north-desk'] },
  );
  const prefixEvidence = {
    [fixtures.parentLeg.id]: (await api(
      parentPath + '/legs/' + fixtures.parentLeg.id + '/evidence', { auth: hub })).body.evidence,
  };
  const northLeg = fixtures.subLegs[BOXES[0].id];
  const subEvidence = {
    [northLeg.id]: (await api(
      splitPath + '/boxes/' + BOXES[0].id + '/legs/' + northLeg.id + '/evidence',
      { auth: fixtures.auth['north-desk'] })).body.evidence,
  };
  await writeFile(bundlePath, JSON.stringify({
    permit: permits[BOXES[0].id],
    proof: proof.body.proof,
    prefixEvidence,
    subEvidence,
  }));

  console.log(JSON.stringify({
    splitStatus: effected.plan.status,
    boxes: report,
    latePrefixDispute: dispute.code,
    offlineBundle: bundlePath,
    registry: registryPath,
  }, null, 2));
} finally {
  if (server?.listening) await closeServer(server);
  gateway?.close();
  await rm(folder, { recursive: true, force: true });
}
