import { recordReview, reviewView } from './chain/attestation.js';
import { assessShipment } from './chain/observations.js';
import { ingestEvidence } from './chain/intake.js';
import { Ledger } from './local/store.js';
import { auditPage, canonicalEvidence, readEvidence } from './release/proof.js';
import {
  issuePermit, permitProof, permitView, redeemPermit,
  respondToQuarantine,
} from './release/permits.js';
import {
  abandonSplit, effectSplit, loadActiveSplit, registerSplit, splitPlanView,
} from './split/plans.js';
import { recordSplitWitness } from './split/witness.js';
import { recordSubReview } from './split/subroute.js';
import {
  issueSubPermit, parentLastSealDigest, redeemSubPermit, respondToParentQuarantine,
  respondToSubQuarantine, splitBoxStatus, subPermitProof,
} from './split/subpermits.js';
import { Problem } from './wire/fields.js';
import { authenticateOperator, readRegistry, requireCapability } from './wire/registry.js';

function registeredShipment(registry, id) {
  const shipment = registry.shipments.get(id);
  if (!shipment) {
    throw new Problem(404, 'shipment_not_found', 'the shipment was not found');
  }
  return shipment;
}

export function createGateway({ config, database, clock = Date.now }) {
  const registry = readRegistry(config);
  const ledger = new Ledger(database, registry.fingerprint);

  function authorized(header, shipmentId, capability) {
    const operator = authenticateOperator(registry, header);
    const shipment = registeredShipment(registry, shipmentId);
    requireCapability(operator, capability, shipment.sites);
    return { operator, shipment };
  }

  function splitAuthorized(header, shipmentId) {
    const operator = authenticateOperator(registry, header);
    const shipment = registeredShipment(registry, shipmentId);
    return { operator, shipment };
  }

  function routeMember(operator, shipment, extraSites = []) {
    requireCapability(operator, 'inspect', new Set([...shipment.sites, ...extraSites]));
  }

  function handleQuarantine(target, code) {
    const now = clock();
    if (target.sub) {
      const { key, legId } = target;
      respondToSubQuarantine(ledger, key.parent, key.plan, key.box, legId, code, now);
      return;
    }
    const { shipmentId, legId } = target;
    respondToQuarantine(ledger, shipmentId, legId, code, now);
    respondToParentQuarantine(ledger, shipmentId, legId, code, now);
  }

  return {
    close() {
      ledger.close();
    },

    ingest(wire) {
      const now = clock();
      return ingestEvidence(registry, ledger, wire, now, handleQuarantine);
    },

    review(header, shipmentId, legId, body) {
      const { shipment, operator } = authorized(header, shipmentId, 'witness');
      return recordReview(ledger, shipment, legId, operator, body, clock());
    },

    issue(header, shipmentId, body) {
      const { shipment, operator } = authorized(header, shipmentId, 'issue');
      return issuePermit(ledger, shipment, operator, body, registry.maxPermitTtlMs, clock());
    },

    redeem(header, shipmentId, permitId, body) {
      const { shipment, operator } = authorized(header, shipmentId, 'redeem');
      return redeemPermit(ledger, shipment, operator, permitId, body, clock());
    },

    status(header, shipmentId) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      const now = clock();
      return ledger.read(() => {
        const assessment = assessShipment(ledger, shipment);
        const released = ledger.redeemedPermit(shipment.id);
        const latest = ledger.latestPermits(shipment.id, 1)[0];
        const activeSplit = loadActiveSplit(ledger, shipment.id);
        return {
          shipmentId,
          origin: shipment.origin,
          destination: shipment.destination,
          evidenceEligible: assessment.eligible,
          operationalState: released ? 'released' : assessment.eligible ? 'eligible' : 'held',
          releaseDisputed: Boolean(released) && !assessment.eligible,
          releasedPermitId: released?.id ?? null,
          latestPermit: latest ? permitView(latest, now) : null,
          split: activeSplit ? {
            planId: activeSplit.planId,
            status: activeSplit.status,
            registeredAt: activeSplit.registeredAt,
            effectedAt: activeSplit.effectedAt,
            boxes: activeSplit.boxes.map((box) => ({
              boxId: box.boxId,
              subShipmentId: box.subShipmentId,
              destination: box.destination,
              units: box.units,
              status: box.status,
            })),
          } : null,
          legs: assessment.evaluations.map((evaluation) => ({
            ...evaluation,
            review: reviewView(evaluation.review),
          })),
        };
      });
    },

    proof(header, shipmentId, permitId) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      const now = clock();
      return ledger.read(() => permitProof(ledger, shipment, permitId, now));
    },

    evidence(header, shipmentId, legId, digest) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      return readEvidence(ledger, shipment, legId, digest);
    },

    canonical(header, shipmentId, legId, cursor, limit) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      return canonicalEvidence(ledger, shipment, legId, cursor, limit);
    },

    audit(header, shipmentId, cursor, limit) {
      const { shipment } = authorized(header, shipmentId, 'inspect');
      return auditPage(ledger, shipment, cursor, limit);
    },

    registerSplit(header, shipmentId, body) {
      const { shipment, operator } = splitAuthorized(header, shipmentId);
      return registerSplit(ledger, registry, shipment, operator, body, clock());
    },

    splitStatus(header, shipmentId, planId) {
      const { shipment, operator } = splitAuthorized(header, shipmentId);
      const now = clock();
      return ledger.read(() => {
        const planRow = ledger.splitPlan(shipment.id, planId);
        if (!planRow) {
          throw new Problem(404, 'split_not_found', 'the split plan was not found');
        }
        const destinations = ledger.splitBoxes(shipment.id, planId).map((box) => box.destination);
        routeMember(operator, shipment, destinations);
        const plan = splitPlanView(ledger, shipment.id, planRow);
        const boxes = planRow.status === 'effected'
          ? ledger.splitBoxes(shipment.id, planId).map((box) =>
              splitBoxStatus(ledger, shipment, planRow, box, now))
          : plan.boxes;
        const parentDisputed = assessShipment(ledger, shipment).evaluations
          .some((evaluation) => Boolean(evaluation.quarantine));
        return {
          ...plan,
          parentEligible: assessShipment(ledger, shipment).eligible,
          parentDisputed,
          parentLastSealDigest: parentLastSealDigest(ledger, shipment),
          boxes,
        };
      });
    },

    splitWitness(header, shipmentId, planId, boxId, body) {
      const { shipment, operator } = splitAuthorized(header, shipmentId);
      const result = recordSplitWitness(ledger, shipment, planId, boxId, operator, body, clock());
      if (result.missing === 'plan') {
        throw new Problem(404, 'split_not_found', 'the split plan was not found');
      }
      if (result.missing === 'box') {
        throw new Problem(404, 'split_box_not_found', 'the split box was not found');
      }
      return result;
    },

    effectSplit(header, shipmentId, planId, body) {
      const { shipment, operator } = splitAuthorized(header, shipmentId);
      return effectSplit(ledger, shipment, operator, planId, body, clock());
    },

    abandonSplit(header, shipmentId, planId, body) {
      const { shipment, operator } = splitAuthorized(header, shipmentId);
      return abandonSplit(ledger, shipment, operator, planId, body, clock());
    },

    subReview(header, shipmentId, planId, boxId, legId, body) {
      const { shipment, operator } = splitAuthorized(header, shipmentId);
      return recordSubReview(ledger, registry, shipment, planId, boxId, legId, operator, body, clock());
    },

    subIssue(header, shipmentId, planId, boxId, body) {
      const { shipment, operator } = splitAuthorized(header, shipmentId);
      return issueSubPermit(ledger, shipment, operator, planId, boxId, body,
        registry.maxPermitTtlMs, clock());
    },

    subRedeem(header, shipmentId, planId, boxId, permitId, body) {
      const { shipment, operator } = splitAuthorized(header, shipmentId);
      return redeemSubPermit(ledger, shipment, operator, planId, boxId, permitId, body, clock());
    },

    subProof(header, shipmentId, planId, boxId, permitId) {
      const { shipment, operator } = splitAuthorized(header, shipmentId);
      const now = clock();
      return ledger.read(() => {
        const box = ledger.splitBox(shipment.id, planId, boxId);
        if (!box) {
          throw new Problem(404, 'split_box_not_found', 'the split box was not found');
        }
        routeMember(operator, shipment, [box.destination]);
        return subPermitProof(ledger, shipment, planId, boxId, permitId, now);
      });
    },

    subEvidence(header, shipmentId, planId, boxId, legId, digest) {
      const { shipment, operator } = splitAuthorized(header, shipmentId);
      return ledger.read(() => {
        const box = ledger.splitBox(shipment.id, planId, boxId);
        if (!box) {
          throw new Problem(404, 'split_box_not_found', 'the split box was not found');
        }
        routeMember(operator, shipment, [box.destination]);
        return readEvidence(ledger, { id: box.sub_shipment, legsById: new Map([[legId, { id: legId }]]) },
          legId, digest);
      });
    },

    subCanonical(header, shipmentId, planId, boxId, legId, cursor, limit) {
      const { shipment, operator } = splitAuthorized(header, shipmentId);
      return ledger.read(() => {
        const box = ledger.splitBox(shipment.id, planId, boxId);
        if (!box) {
          throw new Problem(404, 'split_box_not_found', 'the split box was not found');
        }
        routeMember(operator, shipment, [box.destination]);
        const legRow = ledger.splitLeg(shipment.id, planId, boxId, legId);
        if (!legRow) {
          throw new Problem(404, 'leg_not_found', 'split box leg was not found');
        }
        const page = canonicalEvidence(
          ledger,
          { id: box.sub_shipment, legsById: new Map([[legId, { id: legId }]]) },
          legId, cursor, limit,
        );
        return { ...page, device: legRow.device };
      });
    },
  };
}
