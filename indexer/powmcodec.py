"""PowMachina (POWM) block decoding and consensus helpers for the indexer.

Ported from the reference node (github.com/powmachina/powmachina, internal/chain and internal/mh, v1.0.5):
a block on the wire is

    header (89 B) || share commitment (66 B) || settlement body || tx count (u32) || transactions

Everything is little endian and has exactly one valid form. Hashes are BLAKE3 over a domain tag followed
by the data (no length prefix).
"""
from dataclasses import dataclass, field

from blake3 import blake3

COIN = 100_000_000                 # 1 POWM = 10^8 cogs
HRP = "powm"
HEADER_BYTES = 89
COMMIT_BYTES = 66
COINBASE_INDEX = 0xFFFFFFFF
SCRIPT_BASIC = 0                   # a 32-byte x-only key, spent with one Schnorr signature
SCRIPT_DATA = 0xFF                 # unspendable data output, value 0, at most 80 bytes
LANES = ("C", "G")                 # lane 0 = MachinaHash-C (CPU, RandomX), lane 1 = MachinaHash-G (GPU)

# emission (internal/chain/params.go, subsidy.go)
INITIAL_SUBSIDY = 10 * COIN
HALVING_INTERVAL = 4_200_000
SLOW_START_BLOCKS = 20_000
TAIL_SUBSIDY = 24_975_000
DEV_FEE_BPS = 500
DEV_FEE_END = 2_100_000
MATURITY = 400

# Sharepool (internal/chain/credits.go, share.go)
SHARES_PER_LANE_BLOCK = 3000       # a minimum share has 1/3000 of a lane block's work
MIN_PAYOUT = 5 * COIN // 100
PAYOUT_INTERVAL = 2880


def tagged(tag: str, data: bytes) -> bytes:
    return blake3(tag.encode() + data).digest()


def block_id(header: bytes) -> bytes:
    return tagged("PowMachina/block-id/v0", header)


def subsidy(height: int) -> int:
    """Block reward (it goes into the Sharepool pot, the dev fee is taken from it)."""
    if height == 0:
        return 0
    halvings = height // HALVING_INTERVAL
    base = INITIAL_SUBSIDY >> halvings if halvings < 63 else 0
    if height >= SLOW_START_BLOCKS and base < TAIL_SUBSIDY:
        return TAIL_SUBSIDY
    if height < SLOW_START_BLOCKS:      # linear ramp from 1 % to 100 % (anti-instamine)
        num = max(height + 1, SLOW_START_BLOCKS // 100)
        return base * num // SLOW_START_BLOCKS
    return base


def dev_fee(height: int) -> int:
    if height == 0 or height >= DEV_FEE_END:
        return 0
    return subsidy(height) * DEV_FEE_BPS // 10_000


def bits_to_target(bits: int) -> int:
    """Compact target as in Bitcoin: mantissa (23 bits) * 256^(exponent - 3)."""
    exponent, mantissa = bits >> 24, bits & 0x007FFFFF
    if bits & 0x00800000:
        raise DecodeError("negative compact target")
    target = mantissa >> (8 * (3 - exponent)) if exponent <= 3 else mantissa << (8 * (exponent - 3))
    if target == 0 or target.bit_length() > 256:
        raise DecodeError("bad compact target")
    return target


def work_of(bits: int) -> int:
    return (1 << 256) // (bits_to_target(bits) + 1)


# ---------------------------------------------------------------- addresses (bech32m, witness-version style)

_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
_BECH32M = 0x2BC830A3


def _polymod(values):
    gen = (0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3)
    chk = 1
    for v in values:
        top = chk >> 25
        chk = (chk & 0x1FFFFFF) << 5 ^ v
        for i in range(5):
            if (top >> i) & 1:
                chk ^= gen[i]
    return chk


def _hrp_expand(hrp):
    return [ord(c) >> 5 for c in hrp] + [0] + [ord(c) & 31 for c in hrp]


def _convert(data, frm, to, pad):
    acc = bits = 0
    out = []
    maxv = (1 << to) - 1
    for b in data:
        acc = (acc << frm) | b
        bits += frm
        while bits >= to:
            bits -= to
            out.append((acc >> bits) & maxv)
    if pad:
        if bits:
            out.append((acc << (to - bits)) & maxv)
    elif bits >= frm or (acc << (to - bits)) & maxv:
        return None
    return out


def encode_address(version: int, program: bytes, hrp: str = HRP) -> str:
    data = [version] + _convert(program, 8, 5, True)
    pm = _polymod(_hrp_expand(hrp) + data + [0] * 6) ^ _BECH32M
    return hrp + "1" + "".join(_CHARSET[d] for d in data + [(pm >> 5 * (5 - i)) & 31 for i in range(6)])


def decode_address(addr: str, hrp: str = HRP):
    """(script version, program) of an address, or None."""
    if addr != addr.lower() or not addr.startswith(hrp + "1"):
        return None
    try:
        data = [_CHARSET.index(c) for c in addr[len(hrp) + 1:]]
    except ValueError:
        return None
    if len(data) < 7 or _polymod(_hrp_expand(hrp) + data) != _BECH32M or data[0] > 15:
        return None
    prog = _convert(data[1:-6], 5, 8, False)
    if prog is None or not 2 <= len(prog) <= 40:
        return None
    return data[0], bytes(prog)


def lock_key(version: int, script: bytes) -> bytes:
    """The 32 bytes an output is indexed under: the key itself for an ordinary output, else a hash of the script."""
    if version == SCRIPT_BASIC and len(script) == 32:
        return script
    return tagged("suprplorer/powm-script", bytes([version]) + script)


def lock_display(version: int, script: bytes) -> str:
    if version <= 15 and 2 <= len(script) <= 40:
        return encode_address(version, script)
    return f"script{version}:" + lock_key(version, script)[:20].hex()


# ---------------------------------------------------------------- reader and types

class DecodeError(ValueError):
    pass


class Reader:
    __slots__ = ("buf", "pos")

    def __init__(self, buf: bytes, pos: int = 0):
        self.buf = buf
        self.pos = pos

    def take(self, n: int) -> bytes:
        if n < 0 or self.pos + n > len(self.buf):
            raise DecodeError("read past end")
        out = self.buf[self.pos:self.pos + n]
        self.pos += n
        return out

    def u8(self):
        return self.take(1)[0]

    def u16(self):
        return int.from_bytes(self.take(2), "little")

    def u32(self):
        return int.from_bytes(self.take(4), "little")

    def u64(self):
        return int.from_bytes(self.take(8), "little")


@dataclass
class TxIn:
    prev_txid: bytes        # in a coinbase: LE64(height) || 24 free bytes (the miner's extranonce)
    prev_index: int
    sequence: int
    witness: bytes = b""    # item count (1 B) then every item with a 2-byte length, as on the wire

    @property
    def is_coinbase(self):
        return self.prev_index == COINBASE_INDEX

    def items(self):
        if not self.witness:
            return []
        r = Reader(self.witness)
        return [r.take(r.u16()) for _ in range(r.u8())]


@dataclass
class TxOut:
    amount: int
    lock_type: int          # script version
    script: bytes

    @property
    def is_data(self):
        return self.lock_type == SCRIPT_DATA

    @property
    def lock_data(self):
        return lock_key(self.lock_type, self.script)


@dataclass
class Tx:
    version: int
    inputs: list
    outputs: list
    locktime: int
    raw: bytes
    txid: bytes = b""

    @property
    def is_coinbase(self):
        return len(self.inputs) == 1 and self.inputs[0].is_coinbase


@dataclass
class Block:
    raw: bytes
    version: int
    parent: bytes
    merkle_root: bytes
    time: int
    bits: int
    height: int
    nonce: int
    lane: int
    payout: bytes           # share commitment: the key the block's own share is credited to
    finality_key: bytes
    threshold: int          # payout threshold the miner asks for
    weight: int             # the block's own share counts 2^weight minimum shares
    keys: list = field(default_factory=list)     # settlement: (payout, finality key)
    jobs: list = field(default_factory=list)     # (key index, lane, threshold, weight, version, body root)
    shares: list = field(default_factory=list)   # (job index, depth, time, nonce)
    txs: list = field(default_factory=list)
    id: bytes = b""

    def settled(self):
        """Share units this block settles: {(payout key, finality key, lane): [units, shares]}.

        The block's own share is included; it is paid like the shares in the settlement body. The finality
        key is the key of the node that built the share: a pool's node signs with one key whatever address
        it pays, so it tells which node a miner works through.
        """
        out = {(self.payout, self.finality_key, self.lane): [1 << self.weight, 1]}
        for job, _depth, _time, _nonce in self.shares:
            key, lane, _thr, weight, _ver, _root = self.jobs[job]
            e = out.setdefault((self.keys[key][0], self.keys[key][1], lane), [0, 0])
            e[0] += 1 << weight
            e[1] += 1
        return out

def _read_tx(r: Reader) -> Tx:
    start = r.pos
    version = r.u32()
    n_in = r.u16()
    ins = [TxIn(r.take(32), r.u32(), r.u32()) for _ in range(n_in)]
    n_out = r.u16()
    outs = []
    for _ in range(n_out):
        amount = r.u64()
        ver = r.u8()
        outs.append(TxOut(amount, ver, r.take(r.u16())))
    locktime = r.u32()
    body = r.buf[start:r.pos]
    wit_len = r.u32()
    wit_end = r.pos + wit_len
    if wit_end > len(r.buf):
        raise DecodeError("witness past end")
    if wit_len:
        for inp in ins:
            w0 = r.pos
            for _ in range(r.u8()):
                r.take(r.u16())
            inp.witness = r.buf[w0:r.pos]
    if r.pos != wit_end or not ins or not outs:
        raise DecodeError("transaction is not canonical")
    return Tx(version, ins, outs, locktime, r.buf[start:r.pos], tagged("PowMachina/txid/v0", body))


def decode_block(raw: bytes) -> Block:
    if len(raw) < HEADER_BYTES + COMMIT_BYTES + 10:
        raise DecodeError("short block")
    r = Reader(raw)
    version = r.u32()
    parent = r.take(32)
    merkle = r.take(32)
    time = r.u32()
    bits = r.u32()
    height = r.u32()
    nonce = r.u64()
    lane = r.u8()
    if lane > 1:
        raise DecodeError("unknown lane")
    payout = r.take(32)
    finality_key = r.take(32)
    threshold = r.u8()
    weight = r.u8()
    keys = [(r.take(32), r.take(32)) for _ in range(r.u16())]
    jobs = []
    for _ in range(r.u16()):
        key, jl, thr, w, ver = r.u16(), r.u8(), r.u8(), r.u8(), r.u32()
        if key >= len(keys) or jl > 1:
            raise DecodeError("settlement job")
        jobs.append((key, jl, thr, w, ver, r.take(32)))
    shares = []
    for _ in range(r.u16()):
        job, depth, st, sn = r.u16(), r.u8(), r.u32(), r.u64()
        if job >= len(jobs):
            raise DecodeError("settlement share")
        shares.append((job, depth, st, sn))
    count = r.u32()
    if count < 1 or count > 20000:
        raise DecodeError("transaction count")
    txs = [_read_tx(r) for _ in range(count)]
    if r.pos != len(raw):
        raise DecodeError("trailing bytes")
    if not txs[0].is_coinbase or any(t.is_coinbase for t in txs[1:]):
        raise DecodeError("coinbase position")
    return Block(raw, version, parent, merkle, time, bits, height, nonce, lane, payout, finality_key, threshold,
                 weight, keys, jobs, shares, txs, block_id(raw[:HEADER_BYTES]))
