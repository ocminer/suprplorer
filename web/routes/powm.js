'use strict';
// Pages of the PowMachina explorer that differ from the shared ones: the two mining lanes, and the Sharepool
// (a block does not pay its miner; every settled share is credited from the pot and paid out by a later coinbase).
// Registered before the shared routes of server.js, so these win; everything else (transactions, addresses,
// activity, rich list, search) is the shared code.

module.exports = function powmRoutes(r, ctx) {
  const { coin, redis, D, dec, cached, wrap, render, notFound, entity, rangeOf, flagsOf, rpc, RANGES, SITE, F } = ctx;
  const E = coin.emission, COIN = 10 ** dec;
  const big = v => BigInt(v);

  // ---------------------------------------------------------- emission schedule (internal/chain/subsidy.go)
  const subsidy = h => {
    if (h <= 0) return 0n;
    const halvings = Math.floor(h / E.halving);
    const base = halvings < 63 ? big(E.initialSubsidy) >> BigInt(halvings) : 0n;
    if (h >= E.slowStart && base < big(E.tailSubsidy)) return big(E.tailSubsidy);
    if (h < E.slowStart) return base * BigInt(Math.max(h + 1, E.slowStart / 100)) / BigInt(E.slowStart);
    return base;
  };
  const devFee = h => (h <= 0 || h >= E.devFeeEnd ? 0n : subsidy(h) * BigInt(E.devFeeBps) / 10000n);
  // sum of the subsidy of blocks 1..h: the ramp block by block (once), the rest era by era
  let ramp = null;
  const scheduledUpTo = h => {
    if (h <= 0) return 0n;
    if (!ramp) { ramp = [0n]; for (let i = 1; i < E.slowStart; i++) ramp.push(ramp[i - 1] + subsidy(i)); }
    if (h < E.slowStart) return ramp[h];
    let total = ramp[E.slowStart - 1], x = E.slowStart;
    while (x <= h) {
      const end = Math.min(h, (Math.floor(x / E.halving) + 1) * E.halving - 1);
      total += BigInt(end - x + 1) * subsidy(x);
      x = end + 1;
    }
    return total;
  };

  // labelled owner of a payout key, else the key itself
  const groupMiners = (rows, valueOf) => {
    const groups = new Map();
    for (const m of rows) {
      const e = entity(m.address);
      const key = e ? 'L:' + e.name : 'A:' + m.address;
      const g = groups.get(key) || { key, name: e ? e.name : null, category: e ? e.category : null, color: e ? e.color : null,
        address: m.address, addresses: 0, units: [0, 0], hashrate: [0, 0], shares: 0, credit: 0n, closed: 0, last: 0, top: -1 };
      g.addresses += 1;
      g.units[0] += m.units[0]; g.units[1] += m.units[1];
      g.hashrate[0] += m.hashrate[0]; g.hashrate[1] += m.hashrate[1];
      g.shares += m.shares; g.credit += m.credit; g.closed += m.closed;
      if (m.last > g.last) g.last = m.last;
      if (valueOf(m) > g.top) { g.top = valueOf(m); g.address = m.address; }
      groups.set(key, g);
    }
    // an unlabelled miner gets a colour of its own from its address, so charts and tables agree
    return [...groups.values()].map(g => ({ ...g, color: g.color || F.colorFor(g.address) }));
  };
  // a miner's part of the work: the mean of its parts of the two lanes (each lane is half of the blocks)
  const workShare = (g, total) => 50 * ((total[0] ? g.units[0] / total[0] : 0) + (total[1] ? g.units[1] / total[1] : 0)) *
    (total[0] && total[1] ? 1 : 2);
  const sharepool = async secs => {
    const sp = await D.sharepoolMiners(secs);
    const groups = groupMiners(sp.rows, m => m.units[0] + m.units[1]).map(g => ({ ...g, share: workShare(g, sp.total) }))
      .sort((a, b) => b.share - a.share || b.last - a.last);
    return { ...sp, groups };
  };
  // nodes by their part of the work; a node is named after the labelled pool it belongs to
  const nodesOf = async secs => {
    const sn = await D.sharepoolNodes(secs);
    // a pool may run several nodes: one row per labelled pool, one per unnamed node
    const groups = new Map();
    for (const n of sn.rows) {
      const e = n.owner ? entity(n.owner) : null;
      const key = e ? 'L:' + e.name : 'N:' + n.id;
      const g = groups.get(key) || { key: n.key, name: e ? e.name : null, color: e ? e.color : F.colorFor(n.key), url: e ? e.url : null,
        owner: e ? n.owner : null, units: [0, 0], hashrate: [0, 0], shares: 0, credit: 0n, miners: 0, nodes: 0, last: 0,
        top: n.top, ownerUnits: 0 };
      g.units[0] += n.units[0]; g.units[1] += n.units[1];
      g.hashrate[0] += n.hashrate[0]; g.hashrate[1] += n.hashrate[1];
      g.shares += n.shares; g.credit += n.credit; g.miners += n.miners; g.nodes += 1; g.ownerUnits += n.ownerUnits;
      if (n.last > g.last) g.last = n.last;
      groups.set(key, g);
    }
    const rows = [...groups.values()].map(g => {
      const units = g.units[0] + g.units[1];
      return { ...g, share: workShare(g, sn.total), direct: g.owner && units ? 100 * (1 - g.ownerUnits / units) : null };
    }).sort((a, b) => b.share - a.share);
    return { total: sn.total, rows, count: sn.rows.length };
  };
  const donutOf = (groups, n = 6) => {
    const top = groups.slice(0, n).map(g => ({ label: g.name || F.short(g.address, 8, 4), value: g.share, color: g.color || null,
      href: coin.base + '/address/' + g.address }));
    const rest = groups.slice(n).reduce((s, g) => s + g.share, 0);
    if (rest > 0.05) top.push({ label: 'Other miners', value: rest, color: null });
    return top;
  };
  const nodeInfo = async () => {
    try { return await rpc(coin.rpc, 'getinfo', {}); } catch { return null; }
  };
  const finality = async () => {
    try { return await rpc(coin.rpc, 'getfinality', {}); } catch { return null; }
  };

  // ---------------------------------------------------------- overview
  const overviewData = async () => {
    const [tip, act, act3h, mseries, strip, sp, transfers, tot, laneTips, payouts] = await Promise.all([
      D.tip(), D.activity(86400), D.activity(3 * 3600), D.modelSeries('24h'), D.blocks(60), sharepool(86400), D.transfers(8),
      D.sharepoolTotals(86400), D.laneTips(), D.latestPayouts(6)]);
    return { tip, act, act3h, mseries, strip, blocks: strip.slice(0, 12), sp, miners: sp.groups.slice(0, 8), donut: donutOf(sp.groups),
      transfers, tot, laneTips, payouts, rewardNow: subsidy(tip.height + 1), devNow: devFee(tip.height + 1) };
  };
  r.get('/', cached(), wrap(async (req, res) => {
    const d = await overviewData();
    if (req.query.live === '1') return res.render('powm/overview-live', { coin, entity, ...d });
    render(res, 'powm/overview', `${coin.fullName} Block Explorer – blocks, lanes, Sharepool and rich list`, { page: 'overview', ...d,
      desc: `Live ${coin.fullName} (${coin.symbol}) block explorer: latest blocks of the CPU and GPU lanes, the Sharepool's miners and ` +
        `payouts, hashrate per lane, rich list and full address history. Height ${d.tip.height}.` });
  }));

  r.get('/blocks', cached(), wrap(async (req, res) => {
    const tip = await D.tip();
    const per = 50;
    const pages = Math.max(1, Math.ceil((tip.height + 1) / per));
    const pageNo = Math.min(Math.max(1, Number(req.query.page) || 1), pages);
    render(res, 'powm/blocks', `${coin.name} Blocks`, { page: 'blocks', tip, blocks: await D.blocks(per, (pageNo - 1) * per), pageNo, pages,
      desc: `All ${coin.fullName} blocks, newest first: the lane each was mined on, who closed it and how many miners its shares paid.` });
  }));

  r.get('/block/:id', cached(), wrap(async (req, res) => {
    const b = await D.block(req.params.id);
    if (!b) return notFound(res, 'Block');
    res.locals.canonical = `${SITE.origin}${coin.base}/block/${b.height}`;
    const e = entity(b.miner);
    const [txs, settled, payouts] = await Promise.all([D.blockTxs(b.height), D.blockSettled(b.height, 100),
      b.payouts ? D.blockPayouts(b.height, 400) : []]);
    render(res, 'powm/block', `${coin.name} Block #${F.num(b.height)}`, { page: 'block', b, txs, settled, payouts, flagsOf,
      desc: `${coin.fullName} block ${b.height} on lane ${coin.lanes[b.lane].name.slice(-1)}, mined ${F.utc(b.time)}${e ? ' by ' + e.name : ''}: ` +
        `${F.num(b.units)} share units of ${b.shareMiners} miners settled, ${b.payouts} payouts, ${b.txs} transactions. Hash ${b.hash}.` });
  }));

  // an address that closed blocks: the shared page, with the lane column
  r.get('/address/:addr/blocks', cached(), wrap(async (req, res) => {
    const a = await D.address(req.params.addr);
    if (!a) return notFound(res, 'Address');
    const per = 50;
    const pages = Math.max(1, Math.ceil(a.blocksMined / per));
    const pageNo = Math.min(Math.max(1, Number(req.query.page) || 1), pages);
    const { rows } = await D.blocksByMiner(a.address, per, (pageNo - 1) * per);
    render(res, 'powm/miner-blocks', `Blocks closed by ${entity(a.address) ? entity(a.address).name : F.short(a.address, 10, 6)}`,
      { page: 'miner-blocks', a, label: entity(a.address), blocks: rows, pageNo, pages });
  }));

  // ---------------------------------------------------------- mining: the two lanes
  r.get('/mining', cached(), wrap(async (req, res) => {
    const range = rangeOf(req);
    const secs = RANGES[range];
    const [tip, act, lanes, mseries, laneTips, miners, blocks, info, fin] = await Promise.all([D.tip(), D.activity(secs), D.modelStats(secs),
      D.modelSeries(range), D.laneTips(), D.miners(secs), D.blocks(15), nodeInfo(), finality()]);
    const closers = ctx.minerGroups(miners);
    render(res, 'powm/mining', `${coin.fullName} Mining – hashrate and difficulty of the CPU and GPU lanes`, { page: 'mining',
      desc: `${coin.fullName} mining statistics: hashrate, difficulty and block time of lane C (CPU) and lane G (GPU), how the two lanes share the blocks, and who closes them.`,
      range, tip, act, lanes, mseries, laneTips, closers, closersTotal: miners.total, blocks, info, fin });
  }));

  // ---------------------------------------------------------- Sharepool
  r.get('/pools', (req, res) => res.redirect(301, `${coin.base}/sharepool`));
  r.get('/sharepool', cached(), wrap(async (req, res) => {
    const range = rangeOf(req);
    const secs = RANGES[range];
    const [tip, sp, tot, series, ms, payouts, fin, nodes] = await Promise.all([D.tip(), sharepool(secs), D.sharepoolTotals(secs),
      D.sharepoolSeries(range), D.minerSeries(range), D.latestPayouts(20), finality(), nodesOf(secs)]);
    // share units per bucket for the largest miners (labelled owners first), the rest as one series
    const names = sp.groups.slice(0, 7);
    const keyOf = a => { const e = entity(a); return e ? 'L:' + e.name : 'A:' + a; };
    const top = new Map(names.map(g => [g.key, g]));
    const buckets = new Map();
    for (const row of ms.rows) {
      const k = top.has(keyOf(row.address)) ? keyOf(row.address) : '~other';
      const b = buckets.get(row.t) || {};
      b[k] = (b[k] || 0) + row.n;
      buckets.set(row.t, b);
    }
    const ts = [...buckets.keys()].sort((a, b) => a - b);
    const x = [];
    if (ts.length) for (let t = ts[0]; t <= ts[ts.length - 1]; t += ms.bucket) x.push(t);
    const stack = x.length ? { x, bucket: ms.bucket, series: names.map((g, i) => ({ label: g.name || F.short(g.address, 8, 4),
      color: g.color || F.colorFor(g.address), y: x.map(t => (buckets.get(t) || {})[g.key] || 0) }))
      .concat([{ label: 'Other miners', color: '#334061', y: x.map(t => (buckets.get(t) || {})['~other'] || 0) }]) } : null;
    const S = coin.sharepool;
    render(res, 'powm/sharepool', `${coin.fullName} Sharepool – miners, credits and payouts`, { page: 'sharepool',
      desc: `The ${coin.fullName} Sharepool: every miner's part of the work on the CPU and GPU lanes from the shares the blocks settle, what each was credited, the pot, the price of a share and the payouts.`,
      range, tip, sp, tot, series, stack, payouts, fin, donut: donutOf(sp.groups, 7), S, nodes,
      pools: nodes.rows.filter(n => n.name),
      rewardNow: subsidy(tip.height + 1), devNow: devFee(tip.height + 1) });
  }));

  // ---------------------------------------------------------- emission
  r.get('/emission', cached(), wrap(async (req, res) => {
    const range = rangeOf(req);
    const [tip, series, d1, tot, g] = await Promise.all([D.tip(), D.emissionSeries(range), D.issuance(86400), D.emissionTotals(), D.genesis()]);
    const h = tip.height;
    const rNow = subsidy(h + 1);
    const age = Math.max(1, tip.time - g.time);
    // the schedule by time: what would be issued if every block since the launch took exactly the target time
    const byTime = t => scheduledUpTo(Math.max(0, Math.floor((t - g.time) / coin.blockTime)));
    const sched = series.points.map(p => Number(byTime(Math.min(tip.time, p.t + series.bucket))) / COIN);
    // per hour the schedule pays at the height of each bucket
    const expected = series.points.map(p => Number(subsidy(p.height)) * 3600 / coin.blockTime / COIN);
    const since = tip.time - (RANGES[range] || age);
    if (series.points.length > 2 && series.points[0].t < since && range !== 'all') { series.points.shift(); sched.shift(); expected.shift(); }
    const sched24 = byTime(tip.time) - byTime(tip.time - Math.min(86400, age));
    const milestones = [
      { name: 'Full block reward', height: E.slowStart, note: 'The reward ramps up over the first ' + F.num(E.slowStart) + ' blocks, from 1% to 100%' },
      { name: 'Dev fee ends', height: E.devFeeEnd, note: (E.devFeeBps / 100) + '% of the subsidy until then, nothing after' },
      { name: 'First halving', height: E.halving, note: 'The reward halves every ' + F.num(E.halving) + ' blocks, down to a permanent ' + F.num(Number(E.tailSubsidy) / COIN, 5) + ' ' + coin.symbol },
    ].map(m => ({ ...m, left: m.height - h, eta: tip.time + (m.height - h) * coin.blockTime }));
    render(res, 'powm/emission', `${coin.fullName} Emission – coins issued against the reward schedule`, { page: 'emission',
      desc: `How many ${coin.symbol} are issued per hour, the slow start of the block reward, what the Sharepool has paid out and still holds, the dev fee and the next halving.`,
      range, tip, series, d1, tot, rNow, devNow: devFee(h + 1), sched, expected, sched24, age, milestones,
      scheduled: scheduledUpTo(h), halvingSupply: big(E.halvingSupply) * big(COIN), E });
  }));
};
