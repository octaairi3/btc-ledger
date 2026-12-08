// BTC Ledger entry: trend-gated short-horizon mean reversion with per-asset
// sizing, total-exposure cap, soft drawdown guard, and a one-trade fallback.
//
// Strategy (parameters chosen from robustness sweeps over the practice window, its
// halves and quarters, a time-reversed and a trend-flipped proxy, and 18 joint
// block-bootstrap synthetic regimes; see STRATEGY.md):
//   - Per asset, EMA(8) vs EMA(64) trend on 15-minute closes quoted in BTC,
//     plus an EMA(16) mean-reversion reference on the same closes.
//   - Enter long (buy 35% of total holdings) only inside an uptrend
//     (EMA8 > EMA64 * 1.004) when the close dips at least 0.6% below its
//     EMA(16), after a 64-step warmup, only while total exposure is under
//     70% of equity and the equity drawdown from its peak is under 3%.
//     Buying dips inside a confirmed uptrend instead of chasing the trend
//     cross keeps the worst-window profile far above the plain trend bot
//     (reversed 0.995 vs 0.972, min-half 0.999 vs 0.981, synthetic-regime
//     mean 0.974 vs 0.895 on the same protocol).
//   - Exit (sell 100%) when the dip has reverted (close back at or above
//     EMA(16)) or the trend turns down (EMA8 < EMA64 * 0.996), once the
//     position is at least 4 steps old, or immediately when equity
//     drawdown reaches 5%.
//   - If no trade has filled by step 200, buy 20% once (the rules require at
//     least one filled trade to take a prize) and sell it again after 2 steps
//     unless the trend is up. The fallback counts as done only once its buy
//     actually fills, so a buy rejected over a candle gap is retried on the
//     next line instead of leaving the entry with zero trades; and the
//     2-step fallback exit applies only to that fallback position, never to
//     a later trend position (which keeps its 8-step minimum hold).
//
// The bot keeps an exact integer ledger (pBTC / 10^-12 units, BigInt) mirroring
// the replay: an order decided on an asset's line fills at that asset's next
// candle open only when the next line closes exactly one step later; otherwise
// it is rejected and nothing changes. Buy spend is floor(E * pct / 100) with E
// the total holdings at decision time; the 0.3% fee is taken from the spend
// before conversion on a buy and from the proceeds on a sell. Deterministic:
// no clock, no randomness, no network.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per stdin line, exactly
// one JSON decision per line on stdout, written before the next line is read.
// Any line it cannot read is answered hold, so it stays in lockstep.

const STEP_MS = 15 * 60_000;
const QTY_SCALE = 1_000_000_000_000n; // quantities counted in 10^-12 units
const START_BTC = 1_000_000_000_000n; // 1 BTC in pBTC

const FAST = 8;
const SLOW = 64;
const BAND = 0.004;
const MR_N = 16; // mean-reversion reference EMA
const MR_ENTRY = 0.006; // buy when close <= EMA(MR_N) * (1 - MR_ENTRY) in an uptrend
const BUY_PCT = 35;
const MIN_HOLD = 4;
const EXP_CAP = 0.7;
const DD_PAUSE = 0.03;
const DD_EXIT = 0.05;
const FALLBACK_STEP = 200;
const FALLBACK_PCT = 20;

const HOLD = { action: 'hold' } as const;

interface Pending {
  side: 'buy' | 'sell';
  t: number; // close time of the line the order was decided on
  amt: bigint; // buy: pBTC spend; sell: quantity in 10^-12 units
  fallback: boolean; // this order is the one-trade fallback buy
}

interface AssetState {
  emaFast: number | null;
  emaSlow: number | null;
  emaMr: number | null;
  qty: bigint; // held quantity, 10^-12 units
  latest: bigint; // latest close, pBTC per whole unit
  held: boolean; // a position is open (set/cleared by fills)
  since: number; // step index of the buy decision that opened the position
  pending: Pending | null;
}

const assets = new Map<string, AssetState>();
let btc = START_BTC;
let peak = START_BTC;
let trades = 0; // filled trades
let fallbackDone = false; // the fallback buy has filled
let fallbackAsset: string | null = null; // asset holding the fallback position
let step = -1; // global step index (distinct close times seen)
let lastT: number | null = null;

function value(q: bigint, p: bigint): bigint {
  return (q * p) / QTY_SCALE;
}

function afterFee(x: bigint): bigint {
  return (x * 9970n) / 10000n;
}

/** Total holdings E: BTC balance plus positions valued at latest closes. */
function equity(): bigint {
  let e = btc;
  for (const a of assets.values()) {
    if (a.qty > 0n) e += value(a.qty, a.latest);
  }
  return e;
}

function exposure(e: bigint): number {
  if (e <= 0n) return 0;
  let heldVal = 0n;
  for (const a of assets.values()) {
    if (a.qty > 0n) heldVal += value(a.qty, a.latest);
  }
  return Number(heldVal) / Number(e);
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tt = t as number;
  const o = BigInt(open);
  const kClose = BigInt(close);

  if (tt !== lastT) {
    step += 1;
    lastT = tt;
  }

  let a = assets.get(asset);
  if (a === undefined) {
    assets.set(
      asset,
      (a = {
        emaFast: null,
        emaSlow: null,
        emaMr: null,
        qty: 0n,
        latest: 0n,
        held: false,
        since: -999,
        pending: null,
      }),
    );
  }

  // Settle the order decided on this asset's previous line: it fills at this
  // candle's open only when this is the very next step; otherwise it was
  // rejected and nothing changed.
  if (a.pending !== null) {
    if (tt === a.pending.t + STEP_MS) {
      if (a.pending.side === 'buy') {
        const q = (afterFee(a.pending.amt) * QTY_SCALE) / o;
        if (q > 0n) {
          btc -= a.pending.amt;
          a.qty += q;
          a.held = true;
          trades += 1;
          if (a.pending.fallback) {
            fallbackDone = true;
            fallbackAsset = asset;
          }
        }
      } else {
        btc += afterFee(value(a.pending.amt, o));
        a.qty -= a.pending.amt;
        a.held = false;
        trades += 1;
        if (fallbackAsset === asset) fallbackAsset = null;
      }
    }
    a.pending = null;
  }

  a.latest = kClose;

  const cf = Number(kClose);
  const alphaF = 2 / (FAST + 1);
  const alphaS = 2 / (SLOW + 1);
  const alphaM = 2 / (MR_N + 1);
  a.emaFast = a.emaFast === null ? cf : a.emaFast + alphaF * (cf - a.emaFast);
  a.emaSlow = a.emaSlow === null ? cf : a.emaSlow + alphaS * (cf - a.emaSlow);
  a.emaMr = a.emaMr === null ? cf : a.emaMr + alphaM * (cf - a.emaMr);

  const e = equity();
  if (e > peak) peak = e;
  const dd = peak > 0n ? 1 - Number(e) / Number(peak) : 0;

  const up = a.emaFast > a.emaSlow * (1 + BAND);
  const dn = a.emaFast < a.emaSlow * (1 - BAND);
  const dev = cf / a.emaMr - 1; // deviation of the close from its EMA(16)

  const placeSell = (): object => {
    const want = e; // sell 100%
    let q = (want * QTY_SCALE) / kClose;
    if (q > a.qty) q = a.qty;
    if (q <= 0n) return HOLD;
    a.pending = { side: 'sell', t: tt, amt: q, fallback: false };
    return { action: 'sell', pct: 100 };
  };

  const placeBuy = (pct: number, fallback = false): object => {
    const want = (e * BigInt(pct)) / 100n;
    let waiting = 0n;
    for (const other of assets.values()) {
      if (other.pending !== null && other.pending.side === 'buy') waiting += other.pending.amt;
    }
    if (want > btc - waiting || want <= 0n) return HOLD;
    a.pending = { side: 'buy', t: tt, amt: want, fallback };
    a.since = step;
    return { action: 'buy', pct };
  };

  // Hard drawdown exit first: protect the score's drawdown term.
  if (a.held && dd >= DD_EXIT) return placeSell();
  // Exit once the dip has reverted to the mean or the trend turns down,
  // respecting the minimum hold so chop cannot churn fees.
  if (a.held && (dn || dev >= 0) && step - a.since >= MIN_HOLD) return placeSell();
  // Dip entry inside a confirmed uptrend after warmup, gated by the
  // drawdown pause and exposure cap.
  if (!a.held && up && dev <= -MR_ENTRY && step >= SLOW) {
    if (dd >= DD_PAUSE) return HOLD;
    if (exposure(e) >= EXP_CAP) return HOLD;
    return placeBuy(BUY_PCT);
  }
  // One-trade fallback: a prize requires at least one filled trade. It is
  // done only when the buy fills; a buy rejected over a gap leaves
  // fallbackDone false, so the next line retries it.
  if (!fallbackDone && trades === 0 && step >= FALLBACK_STEP && !a.held) {
    return placeBuy(FALLBACK_PCT, true);
  }
  // The 2-step exit belongs to the fallback position alone; a trend
  // position opened later keeps its minimum hold above.
  if (fallbackAsset === asset && a.held && step - a.since >= 2 && !up) {
    return placeSell();
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
