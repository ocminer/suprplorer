#!/usr/bin/env python3
"""PowMachina (POWM) -> MySQL indexer.

Follows the best chain of the local powmachinad over JSON-RPC and maintains in MySQL: blocks (with their
lane), transactions, inputs, outputs (the UTXO index), addresses (balances = richlist), a per-address ledger
with running balances, and the Sharepool: the share units every block settles per payout key and lane with
the credit they earned, and the credit payouts of every coinbase. One MySQL transaction per block; reorgs are
rolled back block by block by height. After every commit the tip is published to Redis and the cache
generation is bumped so the web layer can invalidate.

The block is decoded from its raw bytes (powmcodec); what a block credits (price per share unit, the pot)
is the node's own arithmetic and is read from its getblock answer, so no second copy of it lives here.

Config comes from the environment:
  MYSQL_HOST MYSQL_USER MYSQL_PASSWORD  POWM_DB (default explorer_powm)
  POWM_RPC (default http://127.0.0.1:7697)  POWM_RPC_TOKEN (optional)  REDIS_URL  POWM_REDIS_PREFIX (default powm)
"""
import json
import logging
import os
import signal
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import pymysql
import redis

import powmcodec as nc

log = logging.getLogger("powm-indexer")

# forensic flags on txs.flags
FLAG_SELF_CHANGE = 1      # an output pays back to one of the input addresses
FLAG_ROUND_PAYMENT = 2    # exactly one of >=2 outputs is a round amount (change heuristic applies)
FLAG_CONSOLIDATION = 4    # >=3 inputs into 1 output
FLAG_FANOUT = 8           # >=10 outputs (batch payout / pool)
FLAG_MULTISIG_SPEND = 16  # unused on this chain (kept so flag values match the other coins)
FLAG_COINBASE_SPEND = 32  # spends a coinbase output
FLAG_SINGLE_ADDR_IN = 64  # all inputs from one address
FLAG_MULTI_ADDR_IN = 128  # inputs from >=2 addresses (common-input-ownership applies)

ROUND_UNIT = nc.COIN // 100  # 0.01 POWM

DEV_FEE_LABEL = "dev fee (5% of the subsidy)"


class Reorg(Exception):
    pass


class Rpc:
    def __init__(self, url, token=None):
        self.url = url
        self.headers = {"Content-Type": "application/json"}
        if token:
            self.headers["Authorization"] = "Bearer " + token

    def call(self, method, **params):
        body = json.dumps({"method": method, "params": params}).encode()
        req = urllib.request.Request(self.url, body, self.headers)
        with urllib.request.urlopen(req, timeout=120) as r:
            res = json.load(r)
        if res.get("error"):
            raise RuntimeError(f"rpc {method}: {res['error']}")
        return res["result"]


def in_clause(n):
    return ",".join(["%s"] * n)


class Indexer:
    def __init__(self):
        self.rpc = Rpc(os.environ.get("POWM_RPC", "http://127.0.0.1:7697"), os.environ.get("POWM_RPC_TOKEN"))
        self.db = pymysql.connect(
            host=os.environ.get("MYSQL_HOST", "127.0.0.1"),
            user=os.environ["MYSQL_USER"],
            password=os.environ["MYSQL_PASSWORD"],
            database=os.environ.get("POWM_DB", "explorer_powm"),
            autocommit=False,
            charset="utf8mb4",
            init_command="SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED",
        )
        self.redis = redis.Redis.from_url(os.environ.get("REDIS_URL", "redis://127.0.0.1:6379/0"))
        self.rp = os.environ.get("POWM_REDIS_PREFIX", "powm")
        self.addr_cache = {}
        self.node_cache = {}
        self.genesis_target = None
        self.dev_ids = set()
        self.pool = ThreadPoolExecutor(8)
        self.stop = False

    # ------------------------------------------------------------ helpers

    def ensure_schema(self):
        here = os.path.dirname(os.path.abspath(__file__))
        with open(os.path.join(here, "schema_powm.sql")) as f:
            sql = "\n".join(l.split("--", 1)[0] for l in f.read().splitlines())
        with self.db.cursor() as cur:
            for stmt in [s.strip() for s in sql.split(";")]:
                if stmt:
                    cur.execute(stmt)
            cur.execute("INSERT IGNORE INTO meta VALUES ('schema_version','1')")
        self.db.commit()

    def our_tip(self, cur):
        cur.execute("SELECT height, hash FROM blocks ORDER BY height DESC LIMIT 1")
        row = cur.fetchone()
        return (row[0], row[1]) if row else (-1, None)

    def connect_genesis(self, cur):
        """The genesis is a header written into the node: it has no proof of work, no body and no coinbase."""
        g = self.rpc.call("getblocks", **{"from": 0, "count": 1})["blocks"][0]
        if g["height"] != 0 or g.get("body"):
            raise RuntimeError("unexpected genesis answer from the node")
        bits = int(g["bits"], 16)
        self.genesis_target = nc.bits_to_target(bits)
        zero = b"\x00" * 32
        cur.execute(
            "INSERT INTO blocks (height, hash, parent, version, time, bits, nonce, lane, body_root, size, tx_count, "
            "share_count, share_units, share_miners, own_weight, threshold, finality_key, difficulty, chainwork, reward, "
            "dev_fee, fees, coinbase_out, payout_out, payout_count, credited, price, pot, returned, pending, volume, "
            "miner_address_id, coinbase_witness, supply, utxo_count, address_count) "
            "VALUES (" + in_clause(36) + ")",
            (0, bytes.fromhex(g["id"]), zero, 1, g["time"], bits, 0, nc.LANES.index(g["lane"]), zero, nc.HEADER_BYTES,
             0, 0, 0, 0, 0, 0, zero, 1.0, "0", 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, None, b"", 0, 0, 0))

    def fetch(self, height):
        """The decoded block of a height with the node's own account of what it credits."""
        if height == 0:
            return None
        raw = self.rpc.call("getrawblocks", **{"from": height, "count": 1})
        if not raw or raw[0]["height"] != height:
            raise RuntimeError(f"the node has no body for block {height} yet")
        blk = nc.decode_block(bytes.fromhex(raw[0]["hex"]))
        if blk.id.hex() != raw[0]["id"] or blk.height != height:
            raise nc.DecodeError(f"block id mismatch at {height}")
        info = self.rpc.call("getblock", id=raw[0]["id"])
        if [t.txid.hex() for t in blk.txs] != info["txs"]:
            raise nc.DecodeError(f"transaction ids of block {height} differ from the node's")
        blk.info = info
        return blk

    def address_id(self, cur, lock_type, script, height, new_ids):
        lock_data = nc.lock_key(lock_type, script)
        key = (lock_type, lock_data)
        aid = self.addr_cache.get(key)
        if aid is not None:
            return aid
        cur.execute("SELECT id FROM addresses WHERE lock_type=%s AND lock_data=%s", key)
        row = cur.fetchone()
        if row:
            aid = row[0]
        else:
            plain = lock_type == nc.SCRIPT_BASIC and len(script) == 32
            cur.execute(
                "INSERT INTO addresses (lock_type, lock_data, address, first_height, last_height, pubkey, script) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s)",
                (lock_type, lock_data, nc.lock_display(lock_type, script), height, height,
                 script if plain else None, None if plain else script))
            aid = cur.lastrowid
            new_ids.add(aid)
        if len(self.addr_cache) > 500_000:
            self.addr_cache.clear()
        self.addr_cache[key] = aid
        return aid

    def node_id(self, cur, finality_key, height):
        nid = self.node_cache.get(finality_key)
        if nid is None:
            cur.execute("SELECT id FROM nodes WHERE finality_key=%s", (finality_key,))
            row = cur.fetchone()
            if row:
                nid = row[0]
            else:
                cur.execute("INSERT INTO nodes (finality_key, first_height) VALUES (%s,%s)", (finality_key, height))
                nid = cur.lastrowid
            self.node_cache[finality_key] = nid
        return nid

    # ------------------------------------------------------------ connect

    def connect(self, cur, blk, height):
        if height == 0:
            prev = None
            self.genesis_target = nc.bits_to_target(blk.bits)
        else:
            cur.execute("SELECT hash, supply, utxo_count, address_count, chainwork, pending FROM blocks WHERE height=%s",
                        (height - 1,))
            prev = cur.fetchone()
            if prev is None or prev[0] != blk.parent:
                raise Reorg(f"parent of {height} is not our block {height - 1}")
        new_ids = set()

        # resolve every spent outpoint in one go (a block cannot spend its own outputs)
        spends = [(ti, ii, inp) for ti, tx in enumerate(blk.txs) if not tx.is_coinbase
                  for ii, inp in enumerate(tx.inputs)]
        prev_txids = list({inp.prev_txid for _, _, inp in spends})
        txid_to_id = {}
        for i in range(0, len(prev_txids), 1000):
            chunk = prev_txids[i:i + 1000]
            cur.execute(f"SELECT txid, id FROM txs WHERE txid IN ({in_clause(len(chunk))})", chunk)
            txid_to_id.update(dict(cur.fetchall()))
        prevouts = {}
        keys = []
        for _, _, inp in spends:
            tid = txid_to_id.get(inp.prev_txid)
            if tid is None:
                raise RuntimeError(f"block {height}: input spends unknown tx {inp.prev_txid.hex()}")
            keys.append((tid, inp.prev_index))
        for i in range(0, len(keys), 500):
            chunk = keys[i:i + 500]
            cur.execute(
                "SELECT tx_id, n, amount, address_id, lock_type, is_coinbase, spent_tx_id FROM outputs "
                f"WHERE (tx_id, n) IN ({','.join(['(%s,%s)'] * len(chunk))})",
                [v for k in chunk for v in k])
            for tid, n, amount, aid, lt, cb, spent in cur.fetchall():
                if spent is not None:
                    raise RuntimeError(f"block {height}: double spend of {tid}:{n}")
                prevouts[(tid, n)] = (amount, aid, lt, cb)

        # transactions
        rows_in, rows_out, rows_spend = [], [], []
        ledger = []          # (tx_id, {aid: [recv, sent, outs, ins]})
        fees_total = volume = spent_total = created_total = 0
        coinbase_out = 0
        miner_aid = None
        k = 0
        for ti, tx in enumerate(blk.txs):
            per = {}
            in_addrs = set()
            flags = 0
            total_in = 0
            ins_resolved = []
            if not tx.is_coinbase:
                for ii, inp in enumerate(tx.inputs):
                    amount, aid, lt, cb = prevouts[keys[k]]
                    k += 1
                    total_in += amount
                    ins_resolved.append((inp, keys[k - 1], amount, aid))
                    in_addrs.add(aid)
                    e = per.setdefault(aid, [0, 0, 0, 0])
                    e[1] += amount
                    e[3] += 1
                    if cb:
                        flags |= FLAG_COINBASE_SPEND
            out_aids = []          # None for the data output: it is no coin and belongs to no address
            total_out = 0
            data = None
            for o in tx.outputs:
                if o.is_data:
                    if o.amount:
                        raise RuntimeError(f"block {height}: data output with a value in {tx.txid.hex()}")
                    data = o.script
                    out_aids.append(None)
                    continue
                aid = self.address_id(cur, o.lock_type, o.script, height, new_ids)
                out_aids.append(aid)
                total_out += o.amount
                e = per.setdefault(aid, [0, 0, 0, 0])
                e[0] += o.amount
                e[2] += 1
            spendable = [o for o in tx.outputs if not o.is_data]
            if tx.is_coinbase:
                fee = 0
                coinbase_out = total_out
                coinbase_tx = (tx, out_aids)
            else:
                if total_out > total_in:
                    raise RuntimeError(f"block {height}: tx {tx.txid.hex()} creates value")
                fee = total_in - total_out
                fees_total += fee
                volume += total_out
                spent_total += total_in
                if in_addrs & {a for a in out_aids if a is not None}:
                    flags |= FLAG_SELF_CHANGE
                if len(spendable) >= 2 and sum(1 for o in spendable if o.amount % ROUND_UNIT == 0) == 1:
                    flags |= FLAG_ROUND_PAYMENT
                if len(tx.inputs) >= 3 and len(spendable) == 1:
                    flags |= FLAG_CONSOLIDATION
                flags |= FLAG_SINGLE_ADDR_IN if len(in_addrs) == 1 else FLAG_MULTI_ADDR_IN
            if len(spendable) >= 10:
                flags |= FLAG_FANOUT
            created_total += total_out

            cur.execute(
                "INSERT INTO txs (txid, height, idx, time, version, locktime, data, size, is_coinbase, n_in, n_out, "
                "total_in, total_out, fee, flags) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                (tx.txid, height, ti, blk.time, tx.version, tx.locktime, data, len(tx.raw), tx.is_coinbase,
                 len(tx.inputs), len(spendable), total_in, total_out, fee, flags))
            tx_id = cur.lastrowid
            if tx.is_coinbase:
                rows_in.append((tx_id, 0, height, None, None, None, 0, tx.inputs[0].sequence, tx.inputs[0].witness))
            for ii, (inp, (ptid, pn), amount, aid) in enumerate(ins_resolved):
                rows_in.append((tx_id, ii, height, ptid, pn, aid, amount, inp.sequence, inp.witness))
                rows_spend.append((tx_id, ii, height, ptid, pn))
            for n, (o, aid) in enumerate(zip(tx.outputs, out_aids)):
                if aid is not None:   # the output index stays the one of the transaction
                    rows_out.append((tx_id, n, height, o.amount, o.lock_type, aid, tx.is_coinbase))
            ledger.append((tx_id, per))

        if rows_in:
            cur.executemany("INSERT INTO inputs (tx_id, n, height, prev_tx_id, prev_n, address_id, amount, sequence, witness) "
                            "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)", rows_in)
        if rows_out:
            cur.executemany("INSERT INTO outputs (tx_id, n, height, amount, lock_type, address_id, is_coinbase) "
                            "VALUES (%s,%s,%s,%s,%s,%s,%s)", rows_out)
        if rows_spend:
            changed = cur.executemany(
                "UPDATE outputs SET spent_tx_id=%s, spent_n=%s, spent_height=%s "
                "WHERE tx_id=%s AND n=%s AND spent_tx_id IS NULL", rows_spend)
            if changed != len(rows_spend):
                raise RuntimeError(f"block {height}: marked {changed} of {len(rows_spend)} outputs spent")

        # ledger with running balances
        touched = sorted({aid for _, per in ledger for aid in per})
        balances = {}
        for i in range(0, len(touched), 1000):
            chunk = touched[i:i + 1000]
            cur.execute(f"SELECT id, balance FROM addresses WHERE id IN ({in_clause(len(chunk))}) FOR UPDATE", chunk)
            balances.update(dict(cur.fetchall()))
        agg = {}
        rows_ledger = []
        for tx_id, per in ledger:
            for aid, (recv, sent, outs, ins) in per.items():
                balances[aid] += recv - sent
                if balances[aid] < 0:
                    raise RuntimeError(f"block {height}: negative balance for address {aid}")
                rows_ledger.append((aid, tx_id, height, recv, sent, outs, ins, balances[aid]))
                a = agg.setdefault(aid, [0, 0, 0, 0])
                a[0] += recv
                a[1] += sent
                a[2] += 1
                a[3] += outs - ins
        if rows_ledger:
            cur.executemany("INSERT INTO ledger (address_id, tx_id, height, received, sent, outs, ins, balance_after) "
                            "VALUES (%s,%s,%s,%s,%s,%s,%s,%s)", rows_ledger)
            cur.executemany(
                "UPDATE addresses SET balance=%s, received=received+%s, sent=sent+%s, tx_count=tx_count+%s, "
                "utxo_count=utxo_count+%s, last_height=%s WHERE id=%s",
                [(balances[aid], r, s, c, u, height, aid) for aid, (r, s, c, u) in agg.items()])

        # Sharepool: what the block settles per payout key and lane, the credit of every key (the node's figure,
        # split over the key's lanes by units), and the credit payouts of the coinbase
        info = blk.info
        rw = info.get("reward") or {}
        # per payout key; `closer` is the closer's whole part (its shares in the body and the block itself)
        price = int(rw.get("price_cogs", 0))
        credit_of = {m["address"]: m.get("credit_cogs") for m in (info.get("settlement") or {}).get("miners", [])}
        own_addr = nc.encode_address(nc.SCRIPT_BASIC, blk.payout)
        credit_of[own_addr] = (rw.get("closer") or {}).get("credit_cogs")
        per_key = {}
        for (key, node, lane), (units, n) in ([] if height == 0 else blk.settled().items()):
            per_key.setdefault(key, []).append((node, lane, units, n))
        rows_settled, credited, units_total = [], 0, 0
        miner_aid = None
        for key, parts in per_key.items():
            aid = self.address_id(cur, nc.SCRIPT_BASIC, key, height, new_ids)
            if key == blk.payout:
                miner_aid = aid
            ku = sum(u for _, _, u, _ in parts)
            total = credit_of.pop(nc.encode_address(nc.SCRIPT_BASIC, key), None)
            total = price * ku if total is None else int(total)   # the node leaves a credit out when it is price x units
            left = total
            for i, (node, lane, units, n) in enumerate(sorted(parts)):
                part = left if i == len(parts) - 1 else total * units // ku
                left -= part
                rows_settled.append((height, aid, self.node_id(cur, node, height), lane, units, n, part))
            credited += total
            units_total += ku
        if height > 0 and (credit_of or units_total != int(rw.get("units", units_total))
                           or credited != int(rw.get("paid_cogs", credited))):
            raise RuntimeError(f"block {height}: settlement differs from the node's "
                               f"({units_total} units, node {rw.get('units')}, unmatched {len(credit_of)})")
        if height > 0:
            cur.executemany("INSERT INTO settled (height, address_id, node_id, lane, units, shares, credit) "
                            "VALUES (%s,%s,%s,%s,%s,%s,%s)", rows_settled)
        cb, cb_aids = coinbase_tx
        dev = nc.dev_fee(height)
        rows_pay = []
        for n, (o, aid) in enumerate(zip(cb.outputs, cb_aids)):
            if aid is None:
                continue
            if dev and n == 0:
                if o.amount != dev:
                    raise RuntimeError(f"block {height}: first coinbase output is not the dev fee")
                if aid not in self.dev_ids:
                    self.dev_ids.add(aid)
                    cur.execute("UPDATE addresses SET label=%s WHERE id=%s AND label IS NULL", (DEV_FEE_LABEL, aid))
                continue
            rows_pay.append((height, n, aid, o.amount))
        if rows_pay:
            cur.executemany("INSERT INTO payouts (height, n, address_id, amount) VALUES (%s,%s,%s,%s)", rows_pay)
        payout_out = sum(r[3] for r in rows_pay)

        # block row and running chain statistics
        subsidy = nc.subsidy(height)
        if height == 0:
            supply_prev = utxo_prev = addr_prev = 0
            chainwork_prev = pending_prev = 0
        else:
            _, supply_prev, utxo_prev, addr_prev, cw, pending_prev = prev
            chainwork_prev = int(cw)
        # issued but not paid out yet: the pot and the credits the Sharepool owes
        pending = int(pending_prev) + subsidy + fees_total - coinbase_out
        if pending < 0:
            raise RuntimeError(f"block {height}: the coinbase pays more than was ever issued")
        supply = supply_prev + created_total - spent_total
        utxo_count = utxo_prev + len(rows_out) - len(rows_spend)
        if self.genesis_target is None:
            cur.execute("SELECT bits FROM blocks WHERE height=0")
            self.genesis_target = nc.bits_to_target(cur.fetchone()[0])
        cur.execute(
            "INSERT INTO blocks (height, hash, parent, version, time, bits, nonce, lane, body_root, size, tx_count, "
            "share_count, share_units, share_miners, own_weight, threshold, finality_key, difficulty, chainwork, reward, "
            "dev_fee, fees, coinbase_out, payout_out, payout_count, credited, price, pot, returned, pending, volume, "
            "miner_address_id, coinbase_witness, supply, utxo_count, address_count) "
            "VALUES (" + in_clause(36) + ")",
            (height, blk.id, blk.parent, blk.version, blk.time, blk.bits, blk.nonce, blk.lane, blk.merkle_root,
             len(blk.raw), len(blk.txs), len(blk.shares), units_total, len(per_key), blk.weight, blk.threshold,
             blk.finality_key, self.genesis_target / nc.bits_to_target(blk.bits),
             str(chainwork_prev + nc.work_of(blk.bits)), subsidy, dev, fees_total, coinbase_out, payout_out,
             len(rows_pay), credited, price,
             max(0, int(rw.get("pot_cogs", 0)) - credited),   # the node reports the pot before the block's credits
             int(rw.get("returned_cogs", 0)), pending, volume, miner_aid, cb.inputs[0].prev_txid, supply, utxo_count,
             addr_prev + len(new_ids)))
        return len(blk.txs)

    # ------------------------------------------------------------ disconnect

    def disconnect(self, cur, height):
        cur.execute("SELECT address_id, SUM(received), SUM(sent), COUNT(*), SUM(outs) - SUM(ins) "
                    "FROM ledger WHERE height=%s GROUP BY address_id", (height,))
        agg = cur.fetchall()
        cur.executemany("UPDATE addresses SET balance=balance-(%s-%s), received=received-%s, sent=sent-%s, "
                        "tx_count=tx_count-%s, utxo_count=utxo_count-%s WHERE id=%s",
                        [(r, s, r, s, c, u, aid) for aid, r, s, c, u in agg])
        cur.execute("UPDATE outputs SET spent_tx_id=NULL, spent_n=NULL, spent_height=NULL WHERE spent_height=%s",
                    (height,))
        # addresses that only appear as a payout key of this block's shares (no coin moved yet)
        cur.execute("SELECT DISTINCT address_id FROM settled WHERE height=%s", (height,))
        share_only = [r[0] for r in cur.fetchall()]
        for t in ("inputs", "outputs", "ledger", "settled", "payouts", "txs", "blocks"):
            cur.execute(f"DELETE FROM {t} WHERE height=%s", (height,))
        for aid in {a[0] for a in agg} | set(share_only):
            cur.execute("SELECT tx_count, (SELECT COUNT(*) FROM settled s WHERE s.address_id=a.id) FROM addresses a "
                        "WHERE a.id=%s", (aid,))
            row = cur.fetchone()
            if row and row[0] == 0 and row[1] == 0:
                cur.execute("DELETE FROM addresses WHERE id=%s", (aid,))
            elif row and row[0]:
                cur.execute("UPDATE addresses SET last_height=COALESCE((SELECT MAX(height) FROM ledger WHERE "
                            "address_id=%s), first_height) WHERE id=%s", (aid, aid))
        self.addr_cache.clear()
        self.node_cache.clear()
        log.warning("disconnected block %d (reorg)", height)

    # ------------------------------------------------------------ loop

    def publish(self, cur, event):
        cur.execute("SELECT height, HEX(hash), time, supply, utxo_count, address_count, difficulty FROM blocks "
                    "ORDER BY height DESC LIMIT 1")
        row = cur.fetchone()
        if not row:
            return
        tip = {"height": row[0], "hash": row[1].lower(), "time": row[2], "supply": row[3], "utxo_count": row[4],
               "address_count": row[5], "difficulty": row[6], "event": event}
        try:
            p = self.redis.pipeline()
            p.set(f"{self.rp}:tip", json.dumps(tip))
            p.incr(f"{self.rp}:gen")
            p.publish(f"{self.rp}:events", json.dumps(tip))
            p.execute()
        except redis.RedisError as e:
            log.warning("redis publish failed: %s", e)

    def sync_mempool(self):
        try:
            ids = self.rpc.call("getrawmempool")
            p = self.redis.pipeline()
            p.delete(f"{self.rp}:mempool")
            if ids:
                p.sadd(f"{self.rp}:mempool", *ids)
            p.execute()
        except Exception as e:  # mempool is best effort
            log.debug("mempool sync: %s", e)

    def step(self):
        """Advance as far as possible; return the number of blocks connected."""
        with self.db.cursor() as cur:
            our_h, our_hash = self.our_tip(cur)
        self.db.commit()
        # the node knows headers before it has applied their blocks: follow the applied chain only
        node_h = int(self.rpc.call("getinfo")["applied_height"])

        # roll back while our tip is not on the node's best chain
        while our_h >= 0:
            node_hash = bytes.fromhex(self.rpc.call("getblockhash", height=our_h)) if our_h <= node_h else None
            if node_hash == our_hash:
                break
            with self.db.cursor() as cur:
                self.disconnect(cur, our_h)
                self.db.commit()
                our_h, our_hash = self.our_tip(cur)
                self.publish(cur, "disconnect")
            self.db.commit()

        connected = 0
        h = our_h + 1
        while h <= node_h and not self.stop:
            batch = list(range(h, min(node_h, h + 63) + 1))
            blocks = list(self.pool.map(self.fetch, batch)) if len(batch) > 1 else [self.fetch(h)]
            for height, blk in zip(batch, blocks):
                t0 = time.time()
                try:
                    with self.db.cursor() as cur:
                        if height == 0:
                            self.connect_genesis(cur)
                            ntx, blk = 0, type("G", (), {"id": b""})
                        else:
                            ntx = self.connect(cur, blk, height)
                    self.db.commit()
                except Reorg as e:
                    self.db.rollback()
                    self.addr_cache.clear()
                    self.node_cache.clear()
                    log.info("%s; rechecking", e)
                    return connected
                except Exception:
                    self.db.rollback()
                    self.addr_cache.clear()
                    self.node_cache.clear()
                    raise
                connected += 1
                if node_h - height < 5 or height % 1000 == 0:
                    log.info("block %d %s txs=%d %.0fms", height, blk.id.hex()[:16], ntx, (time.time() - t0) * 1000)
                if self.stop:
                    break
            h = batch[-1] + 1
            with self.db.cursor() as cur:
                self.publish(cur, "connect")
            self.db.commit()
        return connected

    def run(self):
        self.ensure_schema()
        with self.db.cursor() as cur:
            cur.execute("SELECT bits FROM blocks WHERE height=0")
            row = cur.fetchone()
            if row:
                self.genesis_target = nc.bits_to_target(row[0])
            cur.execute("SELECT id FROM addresses WHERE label=%s", (DEV_FEE_LABEL,))
            self.dev_ids = {r[0] for r in cur.fetchall()}
        self.db.commit()
        backoff = 1
        while not self.stop:
            try:
                n = self.step()
                self.sync_mempool()
                backoff = 1
                if n == 0:
                    time.sleep(2)
            except (OSError, RuntimeError, pymysql.err.OperationalError) as e:
                log.error("%s; retrying in %ds", e, backoff)
                time.sleep(backoff)
                backoff = min(backoff * 2, 60)
                try:
                    self.db.ping(reconnect=True)
                except Exception:
                    pass


def main():
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), stream=sys.stdout,
                        format="%(levelname)s %(message)s")
    ix = Indexer()

    def _stop(*_):
        ix.stop = True
    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    ix.run()


if __name__ == "__main__":
    main()
