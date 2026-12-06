export const SCHEMA_VERSION = 2;

export const SCHEMA = `
CREATE TABLE gateway_registry (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  fingerprint TEXT NOT NULL
) STRICT;

CREATE TABLE evidence (
  shipment TEXT NOT NULL,
  leg TEXT NOT NULL,
  digest TEXT NOT NULL,
  slot INTEGER NOT NULL CHECK (slot >= -1),
  category TEXT NOT NULL CHECK (category IN ('canonical', 'contradiction')),
  received_at INTEGER NOT NULL,
  wire TEXT NOT NULL CHECK (json_valid(wire)),
  PRIMARY KEY (shipment, leg, digest)
) STRICT, WITHOUT ROWID;

CREATE UNIQUE INDEX evidence_canonical_slot ON evidence (shipment, leg, slot)
WHERE category = 'canonical';

CREATE TABLE quarantine (
  shipment TEXT NOT NULL,
  leg TEXT NOT NULL,
  triggering_digest TEXT NOT NULL,
  code TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (shipment, leg),
  FOREIGN KEY (shipment, leg, triggering_digest) REFERENCES evidence (shipment, leg, digest)
) STRICT, WITHOUT ROWID;

CREATE TABLE reviews (
  shipment TEXT NOT NULL,
  leg TEXT NOT NULL,
  request_id TEXT NOT NULL,
  operator TEXT NOT NULL,
  site TEXT NOT NULL,
  seal_digest TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'hold')),
  note TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (shipment, leg),
  FOREIGN KEY (shipment, leg, seal_digest) REFERENCES evidence (shipment, leg, digest)
) STRICT, WITHOUT ROWID;

CREATE TABLE permits (
  id TEXT PRIMARY KEY,
  shipment TEXT NOT NULL,
  issue_request TEXT NOT NULL,
  issued_by TEXT NOT NULL,
  destination TEXT NOT NULL,
  ttl_ms INTEGER NOT NULL CHECK (ttl_ms > 0),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
  proof TEXT NOT NULL CHECK (json_valid(proof)),
  status TEXT NOT NULL CHECK (status IN ('active', 'redeemed', 'expired', 'revoked')),
  finalized_at INTEGER,
  CONSTRAINT complete_state CHECK ((status = 'active') = (finalized_at IS NULL)),
  UNIQUE (shipment, issue_request)
) STRICT;

CREATE UNIQUE INDEX shipment_single_active_permit ON permits (shipment) WHERE status = 'active';
CREATE UNIQUE INDEX shipment_single_redemption ON permits (shipment) WHERE status = 'redeemed';
CREATE INDEX shipment_permit_history ON permits (shipment, issued_at, id);

CREATE TABLE redemptions (
  permit TEXT PRIMARY KEY REFERENCES permits(id),
  request_id TEXT NOT NULL,
  operator TEXT NOT NULL,
  site TEXT NOT NULL,
  redeemed_at INTEGER NOT NULL
) STRICT;

CREATE TABLE audit (
  id INTEGER PRIMARY KEY,
  shipment TEXT NOT NULL,
  event TEXT NOT NULL,
  actor TEXT NOT NULL,
  at INTEGER NOT NULL,
  facts TEXT NOT NULL CHECK (json_valid(facts))
) STRICT;

CREATE INDEX shipment_audit_order ON audit (shipment, id);

CREATE TABLE split_plans (
  parent TEXT NOT NULL,
  id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  operator TEXT NOT NULL,
  units TEXT NOT NULL CHECK (json_valid(units)),
  status TEXT NOT NULL CHECK (status IN ('prepared', 'effected', 'abandoned')),
  registered_at INTEGER NOT NULL,
  effected_at INTEGER,
  effect_request TEXT,
  abandoned_at INTEGER,
  abandon_request TEXT,
  PRIMARY KEY (parent, id),
  UNIQUE (parent, request_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE split_boxes (
  parent TEXT NOT NULL,
  plan TEXT NOT NULL,
  id TEXT NOT NULL,
  destination TEXT NOT NULL,
  units TEXT NOT NULL CHECK (json_valid(units)),
  sub_shipment TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'witnessed', 'effected')),
  witnessed_at INTEGER,
  PRIMARY KEY (parent, plan, id),
  UNIQUE (sub_shipment),
  FOREIGN KEY (parent, plan) REFERENCES split_plans (parent, id)
) STRICT, WITHOUT ROWID;

CREATE TABLE split_legs (
  parent TEXT NOT NULL,
  plan TEXT NOT NULL,
  box TEXT NOT NULL,
  id TEXT NOT NULL,
  device TEXT NOT NULL,
  from_site TEXT NOT NULL,
  to_site TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  PRIMARY KEY (parent, plan, box, id),
  UNIQUE (parent, plan, box, ordinal),
  FOREIGN KEY (parent, plan, box) REFERENCES split_boxes (parent, plan, id)
) STRICT, WITHOUT ROWID;

CREATE TABLE split_witnesses (
  parent TEXT NOT NULL,
  plan TEXT NOT NULL,
  box TEXT NOT NULL,
  request_id TEXT NOT NULL,
  operator TEXT NOT NULL,
  site TEXT NOT NULL,
  seal_digest TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'hold')),
  note TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (parent, plan, box),
  FOREIGN KEY (parent, plan, box) REFERENCES split_boxes (parent, plan, id)
) STRICT, WITHOUT ROWID;

CREATE TABLE sub_permits (
  id TEXT PRIMARY KEY,
  sub_shipment TEXT NOT NULL,
  parent TEXT NOT NULL,
  plan TEXT NOT NULL,
  box TEXT NOT NULL,
  issue_request TEXT NOT NULL,
  issued_by TEXT NOT NULL,
  destination TEXT NOT NULL,
  ttl_ms INTEGER NOT NULL CHECK (ttl_ms > 0),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
  proof TEXT NOT NULL CHECK (json_valid(proof)),
  status TEXT NOT NULL CHECK (status IN ('active', 'redeemed', 'expired', 'revoked')),
  finalized_at INTEGER,
  CONSTRAINT sub_complete_state CHECK ((status = 'active') = (finalized_at IS NULL)),
  UNIQUE (sub_shipment, issue_request)
) STRICT;

CREATE UNIQUE INDEX sub_box_single_active_permit ON sub_permits (sub_shipment) WHERE status = 'active';
CREATE UNIQUE INDEX sub_box_single_redemption ON sub_permits (sub_shipment) WHERE status = 'redeemed';
CREATE INDEX sub_box_permit_history ON sub_permits (sub_shipment, issued_at, id);

CREATE TABLE sub_redemptions (
  permit TEXT PRIMARY KEY REFERENCES sub_permits(id),
  request_id TEXT NOT NULL,
  operator TEXT NOT NULL,
  site TEXT NOT NULL,
  redeemed_at INTEGER NOT NULL
) STRICT;
`;
