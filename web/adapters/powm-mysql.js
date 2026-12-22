'use strict';
// Data adapter for PowMachina (indexer/schema_powm.sql). The UTXO part of the schema is the shared one, so
// everything about transactions, addresses and the rich list comes from the base adapter. What differs:
//   - two mining lanes (lane C on CPUs, lane G on GPUs) with their own difficulty; the lane is a column of
//     the block, and both lanes mine at the same time, so a lane's hashrate is its work over the whole window
//   - the Sharepool: a block does not pay its miner. Every block settles share units per payout key, credits
//     them from the pot, and the coinbase pays credits out later (tables settled and payouts)
const Base = require('./utxo-mysql');

const hex = b => (b == null ? null : Buffer.from(b).toString('hex'));
const RANGES = {
  '24h': { span: 86400, bucket: 900 },
  '7d': { span: 7 * 86400, bucket: 7200 },
  '30d': { span: 30 * 86400, bucket: 6 * 3600 },
  all: { span: null, bucket: null },
};
const LANES = 2;

class PowmMysqlAdapter extends Base {
  async genesis() {
    if (this.g) return this.g;
    const [b] = await this.q('SELECT bits, time FROM blocks WHERE height=0');
    if (!b) return null;
    // compact target as in Bitcoin: mantissa * 256^(exponent - 3); the genesis carries the easiest target
    const bits = Number(b.bits), exp = bits >>> 24, man = BigInt(bits & 0x7fffff);
    const target = exp <= 3 ? man >> BigInt(8 * (3 - exp)) : man << BigInt(8 * (exp - 3));
    this.w0 = Number((1n << 256n) / (target + 1n));
    this.g = { time: Number(b.time), carryover: 0n };
    return this.g;
  }

  // the window a figure covers: `seconds`, or less while the chain is younger than that
  async window(seconds) {
    await this.genesis();
    const t = await this.tip();
    const span = Math.max(60, Math.min(seconds || Infinity, t.time - this.g.time));
    return { t, since: t.time - span, span };
  }

  rangeOf(range, t, minBucket = 900, points = 150) {
    let { span, bucket } = RANGES[range] || RANGES['24h'];
    if (!span) {
      span = Math.max(3600, t.time - this.g.time);
      bucket = Math.max(minBucket, Math.ceil(span / points / minBucket) * minBucket);
    }
    return { span: Math.min(span, Math.max(3600, t.time - this.g.time)), bucket: Math.max(bucket, minBucket) };
  }

  // ---------------------------------------------------------------- lanes

  // per lane over a window: blocks, hashrate (work of the lane's blocks over the window), mean block time
  async modelStats(seconds = 86400) {
    const { since, span } = await this.window(seconds);
    const rows = await this.q('SELECT lane, COUNT(*) n, SUM(difficulty) sd, AVG(difficulty) ad, MAX(height) last, ' +
      'SUM(share_units) units FROM blocks WHERE time > ? AND height > 0 GROUP BY lane', [since]);
    const total = rows.reduce((s, r) => s + Number(r.n), 0) || 1;
    return Array.from({ length: LANES }, (_, i) => {
      const r = rows.find(x => Number(x.lane) === i);
      if (!r) return { slot: i, blocks: 0, seconds: span, timeShare: 0, blockTime: null, hashrate: 0, difficulty: 0, units: 0 };
      const n = Number(r.n);
      return { slot: i, blocks: n, seconds: span, timeShare: n / total, blockTime: span / n,
        hashrate: (Number(r.sd) * this.w0) / span, difficulty: Number(r.ad), units: Number(r.units) };
    });
  }

  // the difficulty each lane mines at now (its newest block)
  async laneTips() {
    const rows = await this.q('SELECT b.lane, b.height, b.time, b.difficulty, b.bits FROM blocks b JOIN ' +
      '(SELECT lane, MAX(height) h FROM blocks WHERE height > 0 GROUP BY lane) m ON m.h = b.height');
    return Array.from({ length: LANES }, (_, i) => {
      const r = rows.find(x => Number(x.lane) === i);
      return r ? { height: Number(r.height), time: Number(r.time), difficulty: Number(r.difficulty),
        bits: Number(r.bits).toString(16).padStart(8, '0') } : null;
    });
  }

  async modelSeries(range = '24h') {
    await this.genesis();
    const t = await this.tip();
    const { span, bucket } = this.rangeOf(range, t);
    const rows = await this.q('SELECT FLOOR(time / ?) * ? AS bk, lane, COUNT(*) n, SUM(difficulty) sd, AVG(difficulty) ad ' +
      'FROM blocks WHERE time > ? AND height > 0 GROUP BY bk, lane ORDER BY bk', [bucket, bucket, t.time - span]);
    const by = new Map();
    for (const r of rows) {
      const b = Number(r.bk);
      if (!by.has(b)) by.set(b, Array.from({ length: LANES }, () => ({ hashrate: null, blockTime: null, blocks: 0, difficulty: null })));
      const width = Math.max(60, Math.min(bucket, t.time - b));   // the last bucket is still filling
      by.get(b)[Number(r.lane)] = { hashrate: (Number(r.sd) * this.w0) / width, blockTime: width / Number(r.n),
        blocks: Number(r.n), difficulty: Number(r.ad) };
    }
    const x = [...by.keys()].sort((a, b) => a - b);
    return { bucket, x, slots: Array.from({ length: LANES }, (_, i) => ({
      hashrate: x.map(b => by.get(b)[i].hashrate), blockTime: x.map(b => by.get(b)[i].blockTime),
      blocks: x.map(b => by.get(b)[i].blocks), difficulty: x.map(b => by.get(b)[i].difficulty) })) };
  }

  async activity(seconds = 86400) {
    const a = await super.activity(seconds);
    a.lanes = await this.modelStats(seconds);
    const { since } = await this.window(seconds);
    const [s] = await this.q('SELECT COUNT(DISTINCT s.address_id) miners, COALESCE(SUM(s.units), 0) units, COALESCE(SUM(s.credit), 0) credit ' +
      'FROM settled s JOIN blocks b ON b.height = s.height WHERE b.time > ?', [since]);
    a.closers = a.miners;                // payout keys that closed a block
    a.miners = Number(s.miners);         // payout keys with a settled share
    a.units = Number(s.units);
    a.credited = BigInt(s.credit);
    a.hashrate = null;                   // the lanes run different algorithms: one sum would mean nothing
    return a;
  }

  // ---------------------------------------------------------------- blocks

  async blocks(limit = 20, offset = 0) {
    const tip = await this.tip();
    const rows = await this.q('SELECT b.height, b.hash, b.time, b.tx_count, b.size, b.reward, b.fees, b.difficulty, b.lane, ' +
      'b.share_count, b.share_units, b.share_miners, b.credited, b.payout_count, a.address miner FROM blocks b ' +
      'LEFT JOIN addresses a ON a.id=b.miner_address_id ORDER BY b.height DESC LIMIT ? OFFSET ?', [limit, offset]);
    return rows.map(r => this.blockRow(r, tip, r.miner));
  }

  blockRow(r, tip, miner) {
    return { height: Number(r.height), hash: hex(r.hash), time: Number(r.time), txs: Number(r.tx_count), size: Number(r.size),
      reward: BigInt(r.reward) + BigInt(r.fees), difficulty: Number(r.difficulty), lane: Number(r.lane),
      shares: Number(r.share_count), units: Number(r.share_units), shareMiners: Number(r.share_miners),
      credited: BigInt(r.credited), payouts: Number(r.payout_count), miner, confirmations: tip.height - Number(r.height) + 1 };
  }

  async blocksByMiner(addr, limit = 50, offset = 0) {
    const tip = await this.tip();
    const [a] = await this.q('SELECT id FROM addresses WHERE address=?', [addr]);
    if (!a) return { total: 0, rows: [] };
    const [c] = await this.q('SELECT COUNT(*) n FROM blocks WHERE miner_address_id=? AND height > 0', [a.id]);
    const rows = await this.q('SELECT height, hash, time, tx_count, size, reward, fees, difficulty, lane, share_count, share_units, ' +
      'share_miners, credited, payout_count FROM blocks WHERE miner_address_id=? AND height > 0 ORDER BY height DESC LIMIT ? OFFSET ?',
      [a.id, limit, offset]);
    return { total: Number(c.n), rows: rows.map(r => this.blockRow(r, tip, addr)) };
  }

  async block(id) {
    const b = await super.block(id);
    if (!b) return null;
    const [x] = await this.q('SELECT lane, share_units, share_miners, own_weight, threshold, finality_key, dev_fee, payout_out, ' +
      'payout_count, credited, price, pot, returned, pending FROM blocks WHERE height=?', [b.height]);
    return { ...b, lane: Number(x.lane), units: Number(x.share_units), shareMiners: Number(x.share_miners),
      ownUnits: 2 ** Number(x.own_weight), threshold: Number(x.threshold), finalityKey: hex(x.finality_key), devFee: x.dev_fee,
      payoutOut: x.payout_out, payouts: Number(x.payout_count), credited: x.credited, price: x.price, pot: x.pot,
      returned: x.returned, pending: BigInt(x.pending), nodeOwner: await this.ownerOfKey(x.finality_key) };
  }

  async ownerOfKey(key) {
    const [n] = await this.q('SELECT id FROM nodes WHERE finality_key=?', [key]);
    return n ? (await this.nodeOwners()).get(Number(n.id)) || null : null;
  }

  // what a block settles: per payout key the share units of each lane, the shares and the credit
  async blockSettled(height, limit = 100) {
    const rows = await this.q('SELECT a.address, SUM(IF(s.lane=0, s.units, 0)) uc, SUM(IF(s.lane=1, s.units, 0)) ug, SUM(s.units) units, ' +
      'SUM(s.shares) shares, SUM(s.credit) credit FROM settled s JOIN addresses a ON a.id=s.address_id WHERE s.height=? ' +
      'GROUP BY s.address_id ORDER BY units DESC, a.address LIMIT ?', [height, limit]);
    return rows.map(r => ({ address: r.address, units: [Number(r.uc), Number(r.ug)], total: Number(r.units),
      shares: Number(r.shares), credit: BigInt(r.credit) }));
  }

  async blockPayouts(height, limit = 400) {
    const rows = await this.q('SELECT p.n, p.amount, a.address FROM payouts p JOIN addresses a ON a.id=p.address_id ' +
      'WHERE p.height=? ORDER BY p.amount DESC LIMIT ?', [height, limit]);
    return rows.map(r => ({ n: Number(r.n), address: r.address, amount: r.amount }));
  }

  // ---------------------------------------------------------------- miners and the Sharepool

  // who closed blocks (the payout key of the block's own share); earned = credits for all its settled shares
  async miners(seconds) {
    const { since } = await this.window(seconds);
    const [rows, credit] = await Promise.all([
      this.q('SELECT a.address, COUNT(*) n, MAX(b.height) last, MAX(b.time) last_time, MIN(b.height) first FROM blocks b ' +
        'JOIN addresses a ON a.id=b.miner_address_id WHERE b.time > ? AND b.height > 0 GROUP BY a.address ORDER BY n DESC, last DESC', [since]),
      this.q('SELECT a.address, SUM(s.credit) c FROM settled s JOIN blocks b ON b.height=s.height JOIN addresses a ON a.id=s.address_id ' +
        'WHERE b.time > ? GROUP BY s.address_id', [since]),
    ]);
    const earned = new Map(credit.map(r => [r.address, BigInt(r.c)]));
    const total = rows.reduce((s, r) => s + Number(r.n), 0);
    return { total, rows: rows.map(r => ({ address: r.address, blocks: Number(r.n), earned: earned.get(r.address) || 0n,
      last: Number(r.last), lastTime: Number(r.last_time), first: Number(r.first) })) };
  }

  async minersByModel(seconds) {
    const { since } = await this.window(seconds);
    const rows = await this.q('SELECT a.address, b.lane slot, COUNT(*) n FROM blocks b JOIN addresses a ON a.id=b.miner_address_id ' +
      'WHERE b.time > ? AND b.height > 0 GROUP BY a.address, b.lane', [since]);
    return rows.map(r => ({ address: r.address, slot: Number(r.slot), n: Number(r.n) }));
  }

  // every payout key with settled shares in the window: units per lane, shares, credit, blocks closed
  async sharepoolMiners(seconds) {
    const { since, span } = await this.window(seconds);
    const [rows, closed, lanes] = await Promise.all([
      this.q('SELECT a.address, SUM(IF(s.lane=0, s.units, 0)) uc, SUM(IF(s.lane=1, s.units, 0)) ug, SUM(s.shares) shares, ' +
        'SUM(s.credit) credit, MAX(s.height) last, COUNT(DISTINCT s.height) blocks FROM settled s JOIN blocks b ON b.height=s.height ' +
        'JOIN addresses a ON a.id=s.address_id WHERE b.time > ? GROUP BY s.address_id', [since]),
      this.q('SELECT a.address, COUNT(*) n FROM blocks b JOIN addresses a ON a.id=b.miner_address_id WHERE b.time > ? AND b.height > 0 ' +
        'GROUP BY a.address', [since]),
      this.modelStats(seconds),
    ]);
    const c = new Map(closed.map(r => [r.address, Number(r.n)]));
    const total = [0, 0];
    const out = rows.map(r => {
      const units = [Number(r.uc), Number(r.ug)];
      total[0] += units[0]; total[1] += units[1];
      return { address: r.address, units, shares: Number(r.shares), credit: BigInt(r.credit), last: Number(r.last),
        inBlocks: Number(r.blocks), closed: c.get(r.address) || 0 };
    });
    // a key's hashrate on a lane: its part of the lane's settled share units times the lane's hashrate
    for (const m of out) m.hashrate = units2(m.units, total, lanes);
    return { span, total, lanes, rows: out };
  }

  // share units per bucket and payout key (for the stacked chart), and the credit they earned
  async minerSeries(range = '24h') {
    await this.genesis();
    const t = await this.tip();
    const { span, bucket: b0 } = this.rangeOf(range, t);
    const bucket = Math.max(b0, Math.ceil(span / 60 / 900) * 900);   // at most ~60 bars
    const rows = await this.q('SELECT FLOOR(b.time / ?) * ? AS bk, a.address, SUM(s.units) n, SUM(s.credit) earned FROM settled s ' +
      'JOIN blocks b ON b.height=s.height JOIN addresses a ON a.id=s.address_id WHERE b.time > ? GROUP BY bk, s.address_id ORDER BY bk',
      [bucket, bucket, t.time - span]);
    return { bucket, rows: rows.map(r => ({ t: Number(r.bk), address: r.address, n: Number(r.n), earned: Number(r.earned) })) };
  }

  // the Sharepool per bucket: share units per lane, payout keys, credit per unit, the pot, payouts
  async sharepoolSeries(range = '24h') {
    await this.genesis();
    const t = await this.tip();
    const { span, bucket } = this.rangeOf(range, t);
    const [rows, miners] = await Promise.all([
      this.q('SELECT FLOOR(time / ?) * ? AS bk, SUM(IF(lane=0, share_units, 0)) uc, SUM(IF(lane=1, share_units, 0)) ug, ' +
        'AVG(price) price, MAX(pot) pot, SUM(credited) credited, SUM(payout_out) paid, SUM(payout_count) payouts, COUNT(*) n, ' +
        'MAX(pending) pending FROM blocks WHERE time > ? AND height > 0 GROUP BY bk ORDER BY bk', [bucket, bucket, t.time - span]),
      this.q('SELECT FLOOR(b.time / ?) * ? AS bk, COUNT(DISTINCT s.address_id) m FROM settled s JOIN blocks b ON b.height=s.height ' +
        'WHERE b.time > ? GROUP BY bk', [bucket, bucket, t.time - span]),
    ]);
    const m = new Map(miners.map(r => [Number(r.bk), Number(r.m)]));
    const dec = 10 ** this.coin.decimals;
    return { bucket, x: rows.map(r => Number(r.bk)), units: [rows.map(r => Number(r.uc)), rows.map(r => Number(r.ug))],
      price: rows.map(r => Number(r.price) / dec), pot: rows.map(r => Number(r.pot) / dec),
      credited: rows.map(r => Number(r.credited) / dec), paid: rows.map(r => Number(r.paid) / dec),
      payouts: rows.map(r => Number(r.payouts)), miners: rows.map(r => m.get(Number(r.bk)) || 0),
      pending: rows.map(r => Number(r.pending) / dec) };
  }

  // totals of the Sharepool over a window
  async sharepoolTotals(seconds) {
    const { since, span } = await this.window(seconds);
    const [r] = await this.q('SELECT COUNT(*) n, COALESCE(SUM(share_units), 0) units, COALESCE(SUM(share_count), 0) shares, ' +
      'COALESCE(SUM(credited), 0) credited, COALESCE(SUM(payout_out), 0) paid, COALESCE(SUM(payout_count), 0) payouts, ' +
      'COALESCE(AVG(price), 0) price, COALESCE(SUM(returned), 0) returned FROM blocks WHERE time > ? AND height > 0', [since]);
    const [tipRow] = await this.q('SELECT pot, pending, price FROM blocks ORDER BY height DESC LIMIT 1');
    return { span, blocks: Number(r.n), units: Number(r.units), shares: Number(r.shares), credited: BigInt(r.credited),
      paid: BigInt(r.paid), payouts: Number(r.payouts), price: Number(r.price), returned: BigInt(r.returned),
      pot: BigInt(tipRow.pot), pending: BigInt(tipRow.pending), priceNow: BigInt(tipRow.price) };
  }

  // Which labelled pool a node belongs to: the pool whose own address is paid by shares of that node. A pool's
  // node signs every share with its finality key, also the shares it pays straight to a miner's address.
  async nodeOwners() {
    // nodes that pay a labelled pool address at all, then the largest payee of each of them: a node is the
    // pool's only when the pool's own address is that largest payee (a sliver paid to it proves nothing)
    const cand = await this.q('SELECT DISTINCT s.node_id FROM settled s JOIN addresses a ON a.id=s.address_id ' +
      "JOIN labels l ON l.address=a.address AND l.category='pool'");
    const owners = new Map();
    if (!cand.length) return owners;
    const rows = await this.q('SELECT s.node_id, a.address, SUM(s.units) u, (SELECT 1 FROM labels l WHERE l.address=a.address ' +
      "AND l.category='pool' LIMIT 1) pool FROM settled s JOIN addresses a ON a.id=s.address_id WHERE s.node_id IN (?) " +
      'GROUP BY s.node_id, s.address_id ORDER BY u DESC', [cand.map(r => Number(r.node_id))]);
    const seen = new Set();
    for (const r of rows) {
      const id = Number(r.node_id);
      if (seen.has(id)) continue;
      seen.add(id);                       // the first row of a node is its largest payee
      if (r.pool) owners.set(id, r.address);
    }
    return owners;
  }

  // per node (finality key) over a window: share units per lane, shares, credit, how many addresses it pays
  // and how much of its work is paid to its largest address (a pool's own address, or a solo miner's)
  async sharepoolNodes(seconds) {
    const { since } = await this.window(seconds);
    const [rows, lanes, owners] = await Promise.all([
      this.q('SELECT s.node_id, n.finality_key, a.address, SUM(IF(s.lane=0, s.units, 0)) uc, SUM(IF(s.lane=1, s.units, 0)) ug, ' +
        'SUM(s.shares) shares, SUM(s.credit) credit, MAX(s.height) last FROM settled s JOIN blocks b ON b.height=s.height ' +
        'JOIN nodes n ON n.id=s.node_id JOIN addresses a ON a.id=s.address_id WHERE b.time > ? GROUP BY s.node_id, s.address_id', [since]),
      this.modelStats(seconds), this.nodeOwners()]);
    const nodes = new Map(), total = [0, 0];
    for (const r of rows) {
      const id = Number(r.node_id), u = [Number(r.uc), Number(r.ug)];
      const n = nodes.get(id) || { id, key: hex(r.finality_key), owner: owners.get(id) || null, units: [0, 0], shares: 0, credit: 0n,
        miners: 0, last: 0, top: null, topUnits: -1, ownerUnits: 0 };
      n.units[0] += u[0]; n.units[1] += u[1]; total[0] += u[0]; total[1] += u[1];
      n.shares += Number(r.shares); n.credit += BigInt(r.credit); n.miners += 1;
      if (Number(r.last) > n.last) n.last = Number(r.last);
      if (u[0] + u[1] > n.topUnits) { n.topUnits = u[0] + u[1]; n.top = r.address; }
      if (n.owner === r.address) n.ownerUnits += u[0] + u[1];
      nodes.set(id, n);
    }
    const out = [...nodes.values()];
    for (const n of out) n.hashrate = units2(n.units, total, lanes);
    return { total, rows: out };
  }

  async nodeByKey(keyHex) {
    const [n] = await this.q('SELECT id FROM nodes WHERE finality_key=?', [Buffer.from(keyHex, 'hex')]);
    return n ? Number(n.id) : null;
  }

  async latestPayouts(limit = 15) {
    const rows = await this.q('SELECT p.height, p.amount, a.address, b.time, b.hash FROM payouts p JOIN addresses a ON a.id=p.address_id ' +
      'JOIN blocks b ON b.height=p.height ORDER BY p.height DESC, p.amount DESC LIMIT ?', [limit]);
    return rows.map(r => ({ height: Number(r.height), amount: r.amount, address: r.address, time: Number(r.time), hash: hex(r.hash) }));
  }

  // ---------------------------------------------------------------- objects

  async tx(txid) {
    const tx = await super.tx(txid);
    if (!tx) return null;
    const [x] = await this.q('SELECT data, locktime, version FROM txs WHERE txid=?', [Buffer.from(tx.txid, 'hex')]);
    return { ...tx, data: hex(x.data), locktime: Number(x.locktime), version: Number(x.version) };
  }

  async address(addr) {
    const a = await super.address(addr);
    if (!a) return null;
    const [row] = await this.q('SELECT id FROM addresses WHERE address=?', [addr]);
    const [[s], [p]] = await Promise.all([
      this.q('SELECT COALESCE(SUM(IF(lane=0, units, 0)), 0) uc, COALESCE(SUM(IF(lane=1, units, 0)), 0) ug, COALESCE(SUM(shares), 0) shares, ' +
        'COALESCE(SUM(credit), 0) credit, MAX(height) last, MIN(height) first, COUNT(DISTINCT height) blocks FROM settled WHERE address_id=?', [row.id]),
      this.q('SELECT COUNT(*) n, COALESCE(SUM(amount), 0) paid, MAX(height) last FROM payouts WHERE address_id=?', [row.id]),
    ]);
    // the nodes its shares were built by, largest first (a pool's node, or its own)
    const [via, owners] = await Promise.all([
      this.q('SELECT s.node_id, n.finality_key, SUM(s.units) u, MAX(s.height) last FROM settled s JOIN nodes n ON n.id=s.node_id ' +
        'WHERE s.address_id=? GROUP BY s.node_id ORDER BY u DESC LIMIT 6', [row.id]),
      this.nodeOwners()]);
    const [vc] = await this.q('SELECT COUNT(DISTINCT node_id) n FROM settled WHERE address_id=?', [row.id]);
    const nodes = via.map(v => ({ key: hex(v.finality_key), units: Number(v.u), last: Number(v.last), owner: owners.get(Number(v.node_id)) || null }));
    a.sharepool = Number(s.blocks) || Number(p.n) ? { units: [Number(s.uc), Number(s.ug)], shares: Number(s.shares),
      credit: BigInt(s.credit), first: s.first == null ? null : Number(s.first), last: s.last == null ? null : Number(s.last),
      inBlocks: Number(s.blocks), nodes, nodeCount: Number(vc.n), payouts: Number(p.n), paid: BigInt(p.paid), lastPayout: p.last == null ? null : Number(p.last) } : null;
    return a;
  }

  // ---------------------------------------------------------------- emission

  // coins issued per bucket (the subsidy of the blocks: it goes into the pot), the supply in outputs and what the
  // Sharepool still holds (pot + credits owed) at the end of each bucket
  async emissionSeries(range = '24h') {
    await this.genesis();
    const t = await this.tip();
    const { span, bucket } = this.rangeOf(range, t, 3600, 120);
    const rows = await this.q('SELECT FLOOR(time / ?) * ? AS bk, COUNT(*) n, SUM(reward) issued, MAX(supply) supply, MAX(height) h ' +
      'FROM blocks WHERE time > ? AND height > 0 GROUP BY bk ORDER BY bk', [bucket, bucket, t.time - span]);
    const pend = await this.q('SELECT height, pending FROM blocks WHERE height IN (?)', [rows.length ? rows.map(r => Number(r.h)) : [0]]);
    const pm = new Map(pend.map(r => [Number(r.height), BigInt(r.pending)]));
    return { bucket, points: rows.map(r => {
      const start = Number(r.bk);
      const width = Math.max(60, Math.min(bucket, t.time - start + 30));
      return { t: start, blocks: Number(r.n), issued: BigInt(r.issued), perHour: Number(BigInt(r.issued)) / width * 3600,
        supply: BigInt(r.supply), pending: pm.get(Number(r.h)) || 0n, height: Number(r.h) };
    }) };
  }

  async issuance(seconds) {
    const { since } = await this.window(seconds);
    const [r] = await this.q('SELECT COUNT(*) n, COALESCE(SUM(reward), 0) issued, COALESCE(SUM(fees), 0) fees, COALESCE(SUM(dev_fee), 0) dev ' +
      'FROM blocks WHERE time > ? AND height > 0', [since]);
    return { blocks: Number(r.n), issued: BigInt(r.issued), fees: BigInt(r.fees), dev: BigInt(r.dev) };
  }

  async emissionTotals() {
    const [r] = await this.q('SELECT SUM(reward) issued, SUM(dev_fee) dev, SUM(payout_out) paid, SUM(fees) fees, SUM(payout_count) payouts FROM blocks');
    const [t] = await this.q('SELECT height, supply, pending, pot FROM blocks ORDER BY height DESC LIMIT 1');
    return { issued: BigInt(r.issued || 0), dev: BigInt(r.dev || 0), paid: BigInt(r.paid || 0), fees: BigInt(r.fees || 0),
      payouts: Number(r.payouts || 0), supply: BigInt(t.supply), pending: BigInt(t.pending), pot: BigInt(t.pot), height: Number(t.height) };
  }

  // unspent value by age; the bands are 1 hour, 1 day, 1 week and 30 days of 30-second blocks
  async coinAge() {
    const t = await this.tip();
    const rows = await this.q('SELECT CASE WHEN ? - height < 120 THEN 0 WHEN ? - height < 2880 THEN 1 WHEN ? - height < 20160 THEN 2 ' +
      'WHEN ? - height < 86400 THEN 3 ELSE 4 END band, SUM(amount) v, COUNT(*) n FROM outputs WHERE spent_height IS NULL GROUP BY band',
      [t.height, t.height, t.height, t.height]);
    return [0, 1, 2, 3, 4].map(b => { const r = rows.find(x => Number(x.band) === b); return { band: b, value: r ? BigInt(r.v) : 0n, count: r ? Number(r.n) : 0 }; });
  }

  async blockShares() { return []; }
  async trainingSteps() { return [0, 0]; }
}

function units2(units, total, lanes) {
  return units.map((u, i) => (total[i] ? (u / total[i]) * lanes[i].hashrate : 0));
}

module.exports = PowmMysqlAdapter;
