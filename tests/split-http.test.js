import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { closeServer, listenLocally, requestGateway } from '../samples/client.js';
import { statementDigest } from '../src/wire/envelope.js';
import { gatewayServer } from '../src/local/http.js';
import { BOXES, PARENT_SHIPMENT, SPLIT_PLAN, readySplit, splitSetup } from './split-support.js';

async function serverFor(t, ctx) {
  const warnings = [];
  const server = gatewayServer(ctx.gateway, (error) => warnings.push(error));
  const baseUrl = await listenLocally(server);
  t.after(async () => {
    await closeServer(server);
    assert.deepEqual(warnings, []);
  });
  return { request: requestGateway(baseUrl), baseUrl };
}

const parentPath = '/v1/shipments/' + PARENT_SHIPMENT;
const splitPath = parentPath + '/splits/' + SPLIT_PLAN;
const boxPath = (boxId) => splitPath + '/boxes/' + boxId;

test('the split workflow is reachable over HTTP with station-scoped authorization', async (t) => {
  const ctx = splitSetup(t);
  const { request: client } = await serverFor(t, ctx);
  const seal = ctx.completeParent();
  await client(parentPath + '/legs/' + ctx.parentLeg.id + '/review', {
    method: 'POST',
    auth: ctx.hub,
    data: {
      requestId: 'parent-review', sealDigest: statementDigest(seal.statement),
      decision: 'approve', note: '',
    },
  });

  const register = await client(parentPath + '/splits', {
    method: 'POST', auth: ctx.hub, data: ctx.splitRequest(),
  });
  assert.equal(register.status, 201);
  assert.equal(register.body.plan.status, 'prepared');

  const denied = await client(parentPath + '/splits', {
    method: 'POST', auth: ctx.north, data: ctx.splitRequest(),
  });
  assert.equal(denied.status, 403);

  for (const { id } of BOXES) {
    const witness = await client(boxPath(id) + '/witness', {
      method: 'POST', auth: ctx.hub,
      data: {
        requestId: 'w-' + id, sealDigest: statementDigest(seal.statement),
        decision: 'approve', note: '',
      },
    });
    assert.equal(witness.status, 201);
    assert.deepEqual(witness.body.units.sort(),
      (id === BOXES[0].id ? ['pallet-1', 'pallet-2'] : ['pallet-3', 'pallet-4']).sort());
  }

  const effect = await client(splitPath + '/effect', {
    method: 'POST', auth: ctx.hub, data: { requestId: 'effect-http' },
  });
  assert.equal(effect.status, 201);
  assert.equal(effect.body.plan.status, 'effected');

  const replay = await client(splitPath + '/effect', {
    method: 'POST', auth: ctx.hub, data: { requestId: 'effect-http' },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);

  for (const { id } of BOXES) {
    const { samples, seal: subSeal } = ctx.subMessages(id);
    for (const message of [subSeal, ...samples]) {
      const ingest = await client('/v1/messages', { method: 'POST', data: message });
      assert.equal(ingest.status, 201);
    }
    const legId = ctx.subLegs[id].id;
    const review = await client(boxPath(id) + '/legs/' + legId + '/review', {
      method: 'POST',
      auth: id === BOXES[0].id ? ctx.north : ctx.south,
      data: {
        requestId: 'sub-review-' + id, sealDigest: statementDigest(subSeal.statement),
        decision: 'approve', note: '',
      },
    });
    assert.equal(review.status, 201);

    const permit = await client(boxPath(id) + '/permits', {
      method: 'POST', auth: ctx.hub, data: { requestId: 'sub-issue-' + id, ttlMs: 60_000 },
    });
    assert.equal(permit.status, 201);
    const redeem = await client(boxPath(id) + '/permits/' + permit.body.permit.id + '/redeem', {
      method: 'POST',
      auth: id === BOXES[0].id ? ctx.north : ctx.south,
      data: { requestId: 'sub-redeem-' + id },
    });
    assert.equal(redeem.status, 201);
    assert.equal(redeem.body.permit.status, 'redeemed');
  }
});

test('two hubs racing to redeem one sub-box permit cannot both succeed', async (t) => {
  const ctx = splitSetup(t);
  const { request: client } = await serverFor(t, ctx);
  readySplit(ctx);
  const issued = await client(boxPath(BOXES[0].id) + '/permits', {
    method: 'POST', auth: ctx.hub, data: { requestId: 'race-sub-issue', ttlMs: 60_000 },
  });
  assert.equal(issued.status, 201);
  const permitPath = boxPath(BOXES[0].id) + '/permits/' + issued.body.permit.id + '/redeem';
  const attempts = await Promise.all([
    client(permitPath, { method: 'POST', auth: ctx.north, data: { requestId: 'desk-a' } }),
    client(permitPath, { method: 'POST', auth: ctx.north, data: { requestId: 'desk-b' } }),
  ]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [201, 409]);
  const winner = attempts.find(({ status }) => status === 201);
  const retry = await client(permitPath, {
    method: 'POST', auth: ctx.north,
    data: { requestId: winner.body.redemption.requestId },
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.replayed, true);
});

test('parent and sub evidence endpoints are isolated to their own shipment scopes', async (t) => {
  const ctx = splitSetup(t);
  const { request: client } = await serverFor(t, ctx);
  readySplit(ctx);
  const northLeg = ctx.subLegs[BOXES[0].id];
  const subPage = await client(
    boxPath(BOXES[0].id) + '/legs/' + northLeg.id + '/evidence',
    { auth: ctx.north },
  );
  assert.equal(subPage.status, 200);
  assert.equal(subPage.body.device, 'probe-north');
  assert.ok(subPage.body.evidence.length >= 4);

  const outsider = await client(
    boxPath(BOXES[0].id) + '/legs/' + northLeg.id + '/evidence',
    { auth: ctx.auth['other-desk'] },
  );
  assert.equal(outsider.status, 403);

  const unknownBox = await client(
    splitPath + '/boxes/box-ghost/legs/' + northLeg.id + '/evidence',
    { auth: ctx.hub },
  );
  assert.equal(unknownBox.status, 404);
});

test('a whole-box permit is refused over HTTP once a split plan is registered', async (t) => {
  const ctx = splitSetup(t);
  const { request: client } = await serverFor(t, ctx);
  const seal = ctx.completeParent();
  ctx.witnessParent(seal);
  ctx.registerSplit();
  const response = await client(parentPath + '/permits', {
    method: 'POST', auth: ctx.origin, data: { requestId: 'late-whole', ttlMs: 60_000 },
  });
  assert.equal(response.status, 409);
  assert.equal(response.body.error, 'split_in_progress');
});

function startProcess(configPath, database) {
  const child = spawn(process.execPath, ['src/main.js', '--config', configPath, '--database', database, '--port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let errors = '';
  child.stderr.on('data', (chunk) => { errors += chunk; });
  const output = createInterface({ input: child.stdout });
  let timer;
  return Promise.race([
    once(output, 'line').then(([line]) => {
      clearTimeout(timer);
      output.close();
      return {
        child,
        exited,
        client: requestGateway('http://127.0.0.1:' + JSON.parse(line).port),
      };
    }),
    exited.then(([code]) => Promise.reject(new Error('gateway exited (' + code + '): ' + errors))),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('gateway startup timed out: ' + errors)), 5_000);
    }),
  ]).catch((error) => {
    child.kill('SIGKILL');
    throw error;
  });
}

test('an effected split and issued sub-permits survive an abrupt process restart', async (t) => {
  const ctx = splitSetup(t);
  readySplit(ctx);
  const configPath = join(dirname(ctx.database), 'registry.json');
  writeFileSync(configPath, JSON.stringify(ctx.config));
  let running = await startProcess(configPath, ctx.database);
  t.after(async () => {
    running.child.kill('SIGKILL');
    await running.exited;
  });

  const issued = await running.client(
    '/v1/shipments/' + PARENT_SHIPMENT + '/splits/' + SPLIT_PLAN + '/boxes/' + BOXES[0].id + '/permits',
    { method: 'POST', auth: ctx.hub, data: { requestId: 'durable-issue', ttlMs: 60_000 } },
  );
  assert.equal(issued.status, 201);

  running.child.kill('SIGKILL');
  await running.exited;
  running = await startProcess(configPath, ctx.database);

  const status = await running.client(
    '/v1/shipments/' + PARENT_SHIPMENT + '/splits/' + SPLIT_PLAN,
    { auth: ctx.hub },
  );
  assert.equal(status.status, 200);
  assert.equal(status.body.status, 'effected');
  const north = status.body.boxes.find(({ boxId }) => boxId === BOXES[0].id);
  assert.equal(north.latestPermit.id, issued.body.permit.id);
  assert.equal(north.latestPermit.status, 'active');

  const replay = await running.client(
    '/v1/shipments/' + PARENT_SHIPMENT + '/splits/' + SPLIT_PLAN + '/boxes/' + BOXES[0].id + '/permits',
    { method: 'POST', auth: ctx.hub, data: { requestId: 'durable-issue', ttlMs: 60_000 } },
  );
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.permit.id, issued.body.permit.id);
});
