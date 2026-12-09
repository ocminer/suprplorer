'use strict';
// Mining calculator: benchmarks (repository file + daily miner imports) against the network per model.
const fs = require('fs');
const path = require('path');

// repository file first, then automatic imports; for the same miner and card the newer version wins, and on
// the same version the repository file wins (it is reviewed). A card is matched by its family, so a newer
// measurement named "H100 (80 GB)" replaces an older "H100 80GB HBM3" at another power allowance.
const DIRS = (process.env.SUPRPLORER_BENCHMARK_DIRS || '/opt/suprplorer/benchmarks:/var/lib/suprplorer/benchmarks')
  .split(':').filter(Boolean);
const cache = new Map();

function readJson(file) {
  try {
    const st = fs.statSync(file);
    const c = cache.get(file);
    if (c && c.mtime === st.mtimeMs) return c.doc;
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    cache.set(file, { mtime: st.mtimeMs, doc });
    return doc;
  } catch {
    return null;
  }
}

const NOISE = /^(\d+\s?gb|hbm\d*e?|sxm\d*|pcie|blackwell|server|workstation|edition)$/i;
const family = gpu => String(gpu).replace(/\([^)]*\)/g, ' ').split(/\s+/).filter(w => w && !NOISE.test(w)).join(' ').toLowerCase();

const vkey = v => String(v).split(/[.+_-]/).map(x => (/^\d+$/.test(x) ? x.padStart(6, '0') : x)).join('.');

function loadBenchmarks(coinId, models) {
  const best = new Map();
  DIRS.forEach((dir, rank) => {
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => f === `${coinId}.json` || (f.startsWith(`${coinId}-`) && f.endsWith('.json'))); } catch {}
    for (const f of files.sort()) {
      const doc = readJson(path.join(dir, f));
      if (!doc || doc.coin !== coinId || !Array.isArray(doc.benchmarks)) continue;
      for (const b of doc.benchmarks) {
        if (!b || !b.rates || !models.every(m => Number(b.rates[m]) > 0)) continue;
        const key = `${b.miner}|${family(b.gpu)}`;
        const cur = best.get(key);
        const better = !cur || vkey(b.version) > vkey(cur.version) || (vkey(b.version) === vkey(cur.version) && rank < cur.rank);
        // a source that is no release page (a measurement of a build not released yet)
        if (better) best.set(key, { ...b, rank, auto: rank > 0, upcoming: !/\/releases\/tag\//.test(b.source || '') && /\/releases\/?$/.test(b.source || '') });
      }
    }
  });
  return [...best.values()];
}

// network per model over a window: blocks per day on that model and its attempts per second
function network(models, stats, windowSecs) {
  return models.map((m, i) => {
    const s = stats[i] || {};
    return { id: m.id, name: m.name, color: m.color, hashrate: s.hashrate || 0, blockTime: s.blockTime || null,
      blocksPerDay: (s.blocks || 0) * 86400 / windowSecs };
  });
}

// expected blocks per day of one card: per model, its share of that model's attempts times that model's blocks
function blocksPerDay(rates, net) {
  return net.reduce((sum, n) => sum + (n.hashrate > 0 ? n.blocksPerDay * (rates[n.id] || 0) / n.hashrate : 0), 0);
}

// per model, the card's expected blocks a day (the parts blocksPerDay sums)
function parts(rates, net) {
  return net.map(n => (n.hashrate > 0 ? n.blocksPerDay * (rates[n.id] || 0) / n.hashrate : 0));
}

// network trend: the hashrate of a model grows linearly by `growth` (fraction of today's per day); the yield
// of a card falls as 1 / (1 + growth * t). Average over the next `days`: ln(1 + g d) / (g d). A shrinking
// network is not assumed (factor 1), so the trend figure never shows more than today's estimate.
function trendFactor(growth, days) {
  const x = Math.max(0, growth || 0) * days;
  return x > 1e-9 ? Math.log1p(x) / x : 1;
}

// combined ticket (NEB 1.1.0, spec/combined-ticket.md): from its height every attempt is evaluated on every model,
// and its cost is the sum of the costs on each model, so a card's rate is 1 / (1 / r_1 + ... + 1 / r_K). Every
// block then needs that one attempt, whichever model it trains, so the card's rate counts on every block.
function combinedRate(rates, models) {
  const inv = models.reduce((s, m) => s + 1 / Number(rates[m]), 0);
  return inv > 0 ? 1 / inv : 0;
}
const calcRates = (rates, models, combined) => {
  if (!combined) return rates;
  const c = combinedRate(rates, models);
  return Object.fromEntries(models.map(m => [m, c]));
};

// seconds a window covers: all of it, or only the part after the combined-ticket height
const span = (stats, secs, combined) => (combined ? Math.max(60, Math.min(secs, stats.reduce((s, x) => s + (x.seconds || 0), 0))) : secs);

module.exports = { family, loadBenchmarks, parts, trendFactor, network, blocksPerDay, combinedRate, calcRates, span };
