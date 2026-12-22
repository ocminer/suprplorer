-- PowMachina explorer index (database explorer_powm). Amounts are base units (cogs, 1 POWM = 10^8).
-- Same shape as schema.sql (the web adapter is shared); the differences are the lane of a block, the
-- Sharepool columns and tables, and scripts instead of fixed locks.
-- Every table that depends on a block carries its height, so a reorg deletes by height.

CREATE TABLE IF NOT EXISTS meta (
  k VARCHAR(64) PRIMARY KEY,
  v VARCHAR(255) NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS blocks (
  height        INT UNSIGNED PRIMARY KEY,
  hash          BINARY(32) NOT NULL,
  parent        BINARY(32) NOT NULL,
  version       INT UNSIGNED NOT NULL,
  time          INT UNSIGNED NOT NULL,
  bits          INT UNSIGNED NOT NULL,
  nonce         BIGINT UNSIGNED NOT NULL,
  lane          TINYINT UNSIGNED NOT NULL,    -- 0 = lane C (CPU, MachinaHash-C), 1 = lane G (GPU, MachinaHash-G)
  body_root     BINARY(32) NOT NULL,          -- the header's merkle root
  size          INT UNSIGNED NOT NULL,
  tx_count      INT UNSIGNED NOT NULL,
  share_count   INT UNSIGNED NOT NULL,        -- shares in the settlement body (the block's own share not counted)
  share_units   BIGINT UNSIGNED NOT NULL,     -- share units the block settles, its own share included
  share_miners  INT UNSIGNED NOT NULL,        -- payout keys paid by this block
  own_weight    TINYINT UNSIGNED NOT NULL,    -- the block's own share counts 2^weight units
  threshold     TINYINT UNSIGNED NOT NULL,    -- payout threshold the block's miner asks for
  finality_key  BINARY(32) NOT NULL,
  difficulty    DOUBLE NOT NULL,              -- work of the block / work at the genesis target
  chainwork     VARCHAR(80) NOT NULL,
  reward        BIGINT UNSIGNED NOT NULL,     -- subsidy of the height (dev fee included); it goes into the pot
  dev_fee       BIGINT UNSIGNED NOT NULL,
  fees          BIGINT UNSIGNED NOT NULL,
  coinbase_out  BIGINT UNSIGNED NOT NULL,     -- dev fee + credit payouts
  payout_out    BIGINT UNSIGNED NOT NULL,     -- credit payouts of this coinbase
  payout_count  INT UNSIGNED NOT NULL,
  credited      BIGINT UNSIGNED NOT NULL,     -- credits this block gave for the shares it settles
  price         BIGINT UNSIGNED NOT NULL,     -- credit per share unit
  pot           BIGINT UNSIGNED NOT NULL,     -- the pot after this block
  returned      BIGINT UNSIGNED NOT NULL,     -- dust credits of inactive keys returned to the pot
  pending       BIGINT NOT NULL,              -- issued but not paid out yet (pot + credits owed) after this block
  destroyed     BIGINT UNSIGNED NOT NULL DEFAULT 0,
  volume        BIGINT UNSIGNED NOT NULL,
  miner_address_id BIGINT UNSIGNED NULL,      -- the payout key of the block's own share (who closed the block)
  coinbase_witness VARBINARY(512) NOT NULL,   -- the coinbase input's free field: LE64(height) || 24 bytes of the miner
  supply        BIGINT UNSIGNED NOT NULL,     -- sum of unspent outputs after this block
  utxo_count    BIGINT UNSIGNED NOT NULL,
  address_count BIGINT UNSIGNED NOT NULL,
  UNIQUE KEY uk_hash (hash),
  KEY k_time (time),
  KEY k_lane (lane, height),
  KEY k_miner (miner_address_id, height)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS txs (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  txid          BINARY(32) NOT NULL,
  height        INT UNSIGNED NOT NULL,
  idx           INT UNSIGNED NOT NULL,        -- position in block
  time          INT UNSIGNED NOT NULL,
  version       INT UNSIGNED NOT NULL,
  locktime      INT UNSIGNED NOT NULL DEFAULT 0,
  data          VARBINARY(80) NULL,           -- the transaction's data output (script version 0xff), if any
  size          INT UNSIGNED NOT NULL,
  is_coinbase   BOOLEAN NOT NULL,
  n_in          SMALLINT UNSIGNED NOT NULL,
  n_out         INT UNSIGNED NOT NULL,
  total_in      BIGINT UNSIGNED NOT NULL,
  total_out     BIGINT UNSIGNED NOT NULL,
  fee           BIGINT UNSIGNED NOT NULL,
  flags         INT UNSIGNED NOT NULL DEFAULT 0, -- forensic flags, see indexer.FLAG_*
  UNIQUE KEY uk_txid (txid),
  UNIQUE KEY uk_pos (height, idx),
  KEY k_total_out (total_out)
) ENGINE=InnoDB;

-- Every output ever created; spent_* NULL means unspent: this table is the UTXO index.
CREATE TABLE IF NOT EXISTS outputs (
  tx_id         BIGINT UNSIGNED NOT NULL,
  n             INT UNSIGNED NOT NULL,
  height        INT UNSIGNED NOT NULL,
  amount        BIGINT UNSIGNED NOT NULL,
  lock_type     TINYINT UNSIGNED NOT NULL,
  address_id    BIGINT UNSIGNED NOT NULL,
  is_coinbase   BOOLEAN NOT NULL,
  spent_tx_id   BIGINT UNSIGNED NULL,
  spent_n       SMALLINT UNSIGNED NULL,
  spent_height  INT UNSIGNED NULL,
  PRIMARY KEY (tx_id, n),
  KEY k_addr_unspent (address_id, spent_height, height),
  KEY k_spent_height (spent_height),
  KEY k_height (height)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS inputs (
  tx_id         BIGINT UNSIGNED NOT NULL,
  n             SMALLINT UNSIGNED NOT NULL,
  height        INT UNSIGNED NOT NULL,
  prev_tx_id    BIGINT UNSIGNED NULL,         -- NULL for the coinbase input
  prev_n        INT UNSIGNED NULL,
  address_id    BIGINT UNSIGNED NULL,
  amount        BIGINT UNSIGNED NOT NULL,
  sequence      INT UNSIGNED NOT NULL DEFAULT 0,
  witness       MEDIUMBLOB NOT NULL,          -- item count, then every item with a 2-byte length
  PRIMARY KEY (tx_id, n),
  KEY k_prev (prev_tx_id, prev_n),
  KEY k_addr (address_id, height),
  KEY k_height (height)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS addresses (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  lock_type     TINYINT UNSIGNED NOT NULL,
  lock_data     BINARY(32) NOT NULL,
  address       VARCHAR(80) NOT NULL,
  balance       BIGINT NOT NULL DEFAULT 0,
  received      BIGINT UNSIGNED NOT NULL DEFAULT 0,
  sent          BIGINT UNSIGNED NOT NULL DEFAULT 0,
  tx_count      INT UNSIGNED NOT NULL DEFAULT 0,
  utxo_count    INT NOT NULL DEFAULT 0,
  first_height  INT UNSIGNED NOT NULL,
  last_height   INT UNSIGNED NOT NULL,
  pubkey        BINARY(32) NULL,              -- the key itself for a version 0 address
  script        VARBINARY(10240) NULL,        -- the script when it is not a 32-byte key
  multisig_m    TINYINT UNSIGNED NULL,
  multisig_n    TINYINT UNSIGNED NULL,
  label         VARCHAR(128) NULL,
  cluster_id    BIGINT UNSIGNED NULL,
  UNIQUE KEY uk_lock (lock_type, lock_data),
  UNIQUE KEY uk_address (address),
  KEY k_balance (balance),
  KEY k_received (received),
  KEY k_cluster (cluster_id)
) ENGINE=InnoDB;

-- Per address per transaction: the ledger. balance_after allows statements and balance-at-height queries.
CREATE TABLE IF NOT EXISTS ledger (
  address_id    BIGINT UNSIGNED NOT NULL,
  tx_id         BIGINT UNSIGNED NOT NULL,
  height        INT UNSIGNED NOT NULL,
  received      BIGINT UNSIGNED NOT NULL,
  sent          BIGINT UNSIGNED NOT NULL,
  outs          INT UNSIGNED NOT NULL,        -- outputs to the address
  ins           INT UNSIGNED NOT NULL,        -- inputs from the address
  balance_after BIGINT NOT NULL,
  PRIMARY KEY (address_id, height, tx_id),
  KEY k_tx (tx_id),
  KEY k_height (height)
) ENGINE=InnoDB;

-- Sharepool: the share units every block settles per payout key and lane, and the credit they earned.
-- A block does not pay its miner: its reward goes into the pot and every settled share unit is credited
-- pot / 48000. The coinbase pays credits out as ordinary outputs (payouts).
CREATE TABLE IF NOT EXISTS settled (
  height        INT UNSIGNED NOT NULL,
  address_id    BIGINT UNSIGNED NOT NULL,
  node_id       INT UNSIGNED NOT NULL,        -- the node that built the shares (nodes.id, by its finality key)
  lane          TINYINT UNSIGNED NOT NULL,
  units         BIGINT UNSIGNED NOT NULL,
  shares        INT UNSIGNED NOT NULL,
  credit        BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (height, address_id, node_id, lane),
  KEY k_addr (address_id, height),
  KEY k_node (node_id, height)
) ENGINE=InnoDB;

-- A node as the shares name it: every share carries the finality key of the node that built it. A pool's
-- node uses one key for every address it pays, so the key groups the miners of a pool that pays them directly.
CREATE TABLE IF NOT EXISTS nodes (
  id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  finality_key  BINARY(32) NOT NULL,
  first_height  INT UNSIGNED NOT NULL,
  UNIQUE KEY uk_key (finality_key)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS payouts (
  height        INT UNSIGNED NOT NULL,
  n             INT UNSIGNED NOT NULL,        -- output index in the coinbase
  address_id    BIGINT UNSIGNED NOT NULL,
  amount        BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (height, n),
  KEY k_addr (address_id, height)
) ENGINE=InnoDB;

-- Forensics: common-input-ownership clusters, rebuilt by clusters.py.
CREATE TABLE IF NOT EXISTS clusters (
  id            BIGINT UNSIGNED PRIMARY KEY,  -- smallest address id of the cluster
  size          INT UNSIGNED NOT NULL,
  balance       BIGINT NOT NULL,
  received      BIGINT UNSIGNED NOT NULL,
  tx_count      INT UNSIGNED NOT NULL,
  first_height  INT UNSIGNED NOT NULL,
  last_height   INT UNSIGNED NOT NULL,
  label         VARCHAR(128) NULL,
  KEY k_balance (balance)
) ENGINE=InnoDB;

-- Ledger calculations per UTC day, rebuilt for the touched days by stats.py.
CREATE TABLE IF NOT EXISTS daily_stats (
  day             DATE PRIMARY KEY,
  blocks          INT UNSIGNED NOT NULL,
  txs             INT UNSIGNED NOT NULL,
  volume          BIGINT UNSIGNED NOT NULL,
  fees            BIGINT UNSIGNED NOT NULL,
  minted          BIGINT UNSIGNED NOT NULL,
  destroyed       BIGINT UNSIGNED NOT NULL,
  new_addresses   INT UNSIGNED NOT NULL,
  active_addresses INT UNSIGNED NOT NULL,
  supply_end      BIGINT UNSIGNED NOT NULL,
  avg_difficulty  DOUBLE NOT NULL,
  avg_block_time  DOUBLE NULL
) ENGINE=InnoDB;

-- Address labels (pools, exchanges, known holders): labels/<coin>.json synced on deploy, plus local CLI labels.
-- Kept apart from addresses so a reorg never removes them; they win over automatic labels.
CREATE TABLE IF NOT EXISTS labels (
  address       VARCHAR(80) PRIMARY KEY,
  label         VARCHAR(128) NOT NULL,
  category      VARCHAR(32) NOT NULL DEFAULT 'other', -- pool, exchange, project, holder, burn, other
  url           VARCHAR(255) NULL,
  fee           DECIMAL(5,2) NULL,                    -- pool fee in percent (labels file)
  miner_fee     DECIMAL(5,2) NULL,                    -- fee of the pool's own miner, percent
  fee_source    VARCHAR(255) NULL,                    -- where the fee is published; NULL = reported, not verified
  note          VARCHAR(255) NULL,
  source        VARCHAR(8) NOT NULL DEFAULT 'local',  -- 'repo' = labels/<coin>.json (suprplorer-label sync), 'local' = CLI
  updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;
