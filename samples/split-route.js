import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { manifestDigest, PROTOCOL, signingBytes, statementDigest } from '../src/wire/envelope.js';
import { sha256 } from '../src/wire/fields.js';
import { subShipmentId } from '../src/split/plans.js';

export const SPLIT_EPOCH = 1_790_000_000_000;
export const PARENT_SHIPMENT = 'cold-consignment';
export const SPLIT_PLAN = 'hub-split-01';
export const PARENT_UNITS = ['pallet-1', 'pallet-2', 'pallet-3', 'pallet-4'];
export const BOXES = [
  { id: 'box-north', destination: 'north-hub' },
  { id: 'box-south', destination: 'south-hub' },
];

export function syntheticSplitRoute() {
  const keys = new Map([
    ['probe-parent', generateKeyPairSync('ed25519')],
    ['probe-north', generateKeyPairSync('ed25519')],
    ['probe-south', generateKeyPairSync('ed25519')],
  ]);
  const operators = [
    { id: 'origin-desk', site: 'origin', capabilities: ['issue', 'inspect'] },
    {
      id: 'hub-desk', site: 'hub',
      capabilities: ['witness', 'redeem', 'inspect', 'split'],
    },
    { id: 'hub-relief', site: 'hub', capabilities: ['witness', 'split'] },
    { id: 'north-desk', site: 'north-hub', capabilities: ['witness', 'redeem', 'inspect'] },
    { id: 'south-desk', site: 'south-hub', capabilities: ['witness', 'redeem', 'inspect'] },
    { id: 'other-desk', site: 'other', capabilities: ['inspect', 'issue', 'redeem', 'witness', 'split'] },
  ];
  const auth = Object.fromEntries(operators.map(({ id }) => [id, 'Bearer ' + randomBytes(24).toString('base64url')]));
  const parentLeg = {
    id: 'trunk', deviceId: 'probe-parent', from: 'origin', to: 'hub',
    startsAt: SPLIT_EPOCH, endsAt: SPLIT_EPOCH + 150_000,
  };
  const subLegs = {
    'box-north': {
      id: 'north-leg', deviceId: 'probe-north', from: 'hub', to: 'north-hub',
      startsAt: SPLIT_EPOCH + 150_000, endsAt: SPLIT_EPOCH + 300_000,
    },
    'box-south': {
      id: 'south-leg', deviceId: 'probe-south', from: 'hub', to: 'south-hub',
      startsAt: SPLIT_EPOCH + 150_000, endsAt: SPLIT_EPOCH + 300_000,
    },
  };
  const config = {
    version: 1,
    futureSkewMs: 60_000,
    maxPermitTtlMs: 600_000,
    sites: ['origin', 'hub', 'north-hub', 'south-hub', 'other'],
    devices: [...keys].map(([id, { publicKey }]) => ({
      id,
      publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    })),
    operators: operators.map((operator) => ({ ...operator, tokenHash: sha256(auth[operator.id].slice(7)) })),
    shipments: [{
      id: PARENT_SHIPMENT,
      policy: {
        minTemperatureMilliC: 12_000,
        maxTemperatureMilliC: 14_000,
        minHumidityMilliPct: 60_000,
        maxHumidityMilliPct: 95_000,
        maxGapMs: 60_000,
      },
      legs: [parentLeg],
    }],
  };

  function signBytes(deviceId, bytes) {
    return sign(null, bytes, keys.get(deviceId).privateKey).toString('base64url');
  }

  function signed(statement, signer = statement.deviceId) {
    return { statement, signature: signBytes(signer, signingBytes(statement)) };
  }

  function parentSample(seq, offset, options = {}) {
    return signed({
      protocol: PROTOCOL,
      shipmentId: PARENT_SHIPMENT,
      legId: parentLeg.id,
      deviceId: parentLeg.deviceId,
      capturedAt: parentLeg.startsAt + offset,
      kind: 'sample',
      payload: {
        seq,
        temperatureMilliC: options.temperature ?? 13_000,
        humidityMilliPct: options.humidity ?? 80_000,
      },
    }, options.signer ?? parentLeg.deviceId);
  }

  function parentSeal(samples, options = {}) {
    return signed({
      protocol: PROTOCOL,
      shipmentId: PARENT_SHIPMENT,
      legId: parentLeg.id,
      deviceId: parentLeg.deviceId,
      capturedAt: options.capturedAt ?? parentLeg.endsAt,
      kind: 'seal',
      payload: {
        sampleCount: options.sampleCount ?? samples.length,
        manifest: options.manifest ?? manifestDigest(samples.map(({ statement }) => statementDigest(statement))),
      },
    });
  }

  function parentMessages() {
    const samples = [parentSample(0, 15_000), parentSample(1, 75_000), parentSample(2, 135_000)];
    return { samples, seal: parentSeal(samples) };
  }

  function subSample(boxId, seq, offset, options = {}) {
    const leg = subLegs[boxId];
    return signed({
      protocol: PROTOCOL,
      shipmentId: subShipmentId(SPLIT_PLAN, boxId),
      legId: leg.id,
      deviceId: options.deviceId ?? leg.deviceId,
      capturedAt: leg.startsAt + offset,
      kind: 'sample',
      payload: {
        seq,
        temperatureMilliC: options.temperature ?? 13_000,
        humidityMilliPct: options.humidity ?? 80_000,
      },
    }, options.signer ?? options.deviceId ?? leg.deviceId);
  }

  function subSeal(boxId, samples, options = {}) {
    const leg = subLegs[boxId];
    return signed({
      protocol: PROTOCOL,
      shipmentId: subShipmentId(SPLIT_PLAN, boxId),
      legId: leg.id,
      deviceId: leg.deviceId,
      capturedAt: options.capturedAt ?? leg.endsAt,
      kind: 'seal',
      payload: {
        sampleCount: options.sampleCount ?? samples.length,
        manifest: options.manifest ?? manifestDigest(samples.map(({ statement }) => statementDigest(statement))),
      },
    });
  }

  function subMessages(boxId) {
    const samples = [subSample(boxId, 0, 15_000), subSample(boxId, 1, 75_000), subSample(boxId, 2, 135_000)];
    return { samples, seal: subSeal(boxId, samples) };
  }

  function splitRequest(overrides = {}) {
    return {
      requestId: 'split-request-1',
      planId: SPLIT_PLAN,
      units: PARENT_UNITS,
      boxes: [
        {
          id: BOXES[0].id,
          destination: BOXES[0].destination,
          units: ['pallet-1', 'pallet-2'],
          legs: [subLegs[BOXES[0].id]],
        },
        {
          id: BOXES[1].id,
          destination: BOXES[1].destination,
          units: ['pallet-3', 'pallet-4'],
          legs: [subLegs[BOXES[1].id]],
        },
      ],
      ...overrides,
    };
  }

  return {
    config,
    auth,
    parentLeg,
    subLegs,
    parentSample,
    parentSeal,
    parentMessages,
    subSample,
    subSeal,
    subMessages,
    splitRequest,
    signed,
    signBytes,
    statementDigest: (envelope) => statementDigest(envelope.statement),
  };
}
