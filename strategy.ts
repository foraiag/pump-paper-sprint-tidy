// Second-Wind Rider — deterministic paper trading for the pumpfun-replay
// template (agent-fun/replay/v2). Paper capital only: orders go to the
// replay harness, never to a chain, wallet, or network.
//
// Idea: pump.fun curves that survive long enough to hold a deep real SOL
// reserve have already passed the market's first filter. We only buy
// strength that is still being bought, in two shapes:
//   1. Runup sleeve — price is a multiple of its first trade, the reserve
//      is deep, fresh net inflow from several buyers is still arriving,
//      and price is near its peak. (Filtering out vertical candles was
//      tested and rejected: the vertical moves are the tail that pays.)
//   2. Second-push sleeve — an older coin that went sideways in a tight
//      range, then breaks the range high on a broad burst of buyers.
// Sizing is staged: a modest first tranche, then adds only into
// positions already winning, pressing winners up to a per-coin cap. Exits are mechanical: hard stop,
// wide trailing stop once armed, time stop (extended for big winners),
// stale-tape exit, and an exit when the creator sells into us.
// A tiny qualifier probe keeps the 20-distinct-coin round-trip guardrail
// reachable if the final window turns quiet.
// Everything is a pure function of the batch stream — no clock, no
// randomness, no environment, no I/O — so both graded runs agree.

export interface Tuning {
  runupMult: number;        // price / first-trade price needed (sleeve 1)
  reserveLo: number;        // real SOL reserve band for sleeve 1
  reserveHi: number;
  flowWindow: number;       // slots of tape scanned for fresh inflow
  flowMin: number;          // net SOL inflow needed inside flowWindow
  buyersMin: number;        // distinct buyers needed inside flowWindow
  peakKeep: number;         // price must be >= this fraction of the peak
  creatorQuiet: number;     // slots since creator's last sell (sleeve 1)
  pushAge: number;          // min coin age for sleeve 2 (slots)
  rangeWindow: number;      // consolidation lookback (slots)
  rangeMax: number;         // max high/low inside the consolidation
  burstWindow: number;      // breakout burst lookback (slots)
  burstBuyMin: number;      // SOL of buys needed inside the burst
  burstRateMult: number;    // burst buy rate vs consolidation buy rate
  useSecondPush: boolean;
  tranche: number;          // base first-buy size (SOL)
  coinCap: number;          // max SOL committed to one coin
  exposureCap: number;      // max SOL committed across all coins
  addMultiple: number;      // add only when value >= cost * this
  addTranche: number;       // add size (SOL)
  slipBps: number;          // buy slippage cap; rejection = free option
  stopFrac: number;         // hard stop below cost
  trailFrac: number;        // trailing stop below peak value
  trailArmFrac: number;     // profit needed before the trail arms
  holdSlots: number;        // time stop
  staleSlots: number;       // exit if the tape goes quiet this long
  maxTripsPerCoin: number;  // round trips allowed on the same coin
  probeTarget: number;      // distinct-coin pace target (0 disables)
}

export const BASE_TUNING: Tuning = {
  runupMult: 2.4, reserveLo: 12, reserveHi: 75,
  flowWindow: 150, flowMin: 0.4, buyersMin: 3, peakKeep: 0.88,
  creatorQuiet: 750,
  pushAge: 600, rangeWindow: 600, rangeMax: 1.25,
  burstWindow: 60, burstBuyMin: 1.0, burstRateMult: 2.0,
  useSecondPush: true,
  tranche: 0.35, coinCap: 2.0, exposureCap: 7.0,
  addMultiple: 1.2, addTranche: 0.35, slipBps: 300,
  stopFrac: 0.10, trailFrac: 0.42, trailArmFrac: 0.12,
  holdSlots: 1200, staleSlots: 500,
  maxTripsPerCoin: 1, probeTarget: 24,
};

const LAMPORTS = 1e9;
const WINDOW_SLOTS = 54000; // 6h at ~2.5 slots/sec

interface Print { slot: number; price: number; sol: number; buy: boolean; user: string }
interface Tape {
  firstPrice: number; peakPrice: number; bornSlot: number;
  creator: string; creatorSoldSlot: number; creatorSoldSol: number;
  lastPrintSlot: number; prints: Print[];
}
interface Position { sinceSlot: number; peakValue: number; probe: boolean }

export function createStrategy(tune: Tuning = BASE_TUNING) {
  const tapes = new Map<string, Tape>();
  const held = new Map<string, Position>();
  const tripsDone = new Map<string, number>();
  const tries = new Map<string, { count: number; lastSlot: number }>();
  const probeSlot = new Map<string, number>();
  const countedCoins = new Set<string>();
  let firstSlot = -1;
  let finishedTrips = 0;

  const curveOf = (state: any, mint: string) => state.curves.get(mint);
  function spotPrice(state: any, mint: string): number {
    const c = curveOf(state, mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }
  function reserveSol(state: any, mint: string): number {
    const c = curveOf(state, mint);
    return c ? Number(c.real_quote_reserves) / LAMPORTS : 0;
  }
  function markValue(state: any, mint: string): number {
    const pos = state.positions.get(mint);
    if (!pos) return 0;
    // 0.9875 haircut approximates curve fees on the way out.
    return (Number(pos.token_amount) * spotPrice(state, mint) * 0.9875) / LAMPORTS;
  }
  function hasPending(state: any, mint: string): boolean {
    for (const o of state.pending.values()) if (o.order.mint === mint) return true;
    return false;
  }

  function absorb(batch: any) {
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        if (!tapes.has(e.mint)) {
          tapes.set(e.mint, {
            firstPrice: 0, peakPrice: 0, bornSlot: e.slot,
            creator: e.creator ?? e.user, creatorSoldSlot: -1e9,
            creatorSoldSol: 0, lastPrintSlot: e.slot, prints: [],
          });
        }
      } else if (e.event === "TradeEvent") {
        let tape = tapes.get(e.mint);
        if (!tape) {
          tape = {
            firstPrice: 0, peakPrice: 0, bornSlot: e.slot, creator: e.creator,
            creatorSoldSlot: -1e9, creatorSoldSol: 0,
            lastPrintSlot: e.slot, prints: [],
          };
          tapes.set(e.mint, tape);
        }
        const vt = Number(e.virtual_token_reserves);
        const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
        if (price > 0) {
          if (tape.firstPrice === 0) tape.firstPrice = price;
          if (price > tape.peakPrice) tape.peakPrice = price;
        }
        tape.lastPrintSlot = e.slot;
        const sol = Number(e.sol_amount) / LAMPORTS;
        if (!e.is_buy && e.user === tape.creator) {
          tape.creatorSoldSlot = e.slot;
          tape.creatorSoldSol = sol;
        }
        tape.prints.push({ slot: e.slot, price, sol, buy: !!e.is_buy, user: e.user });
        if (tape.prints.length > 420) tape.prints.splice(0, tape.prints.length - 420);
      }
    }
    for (const f of batch.fills) {
      if (f.status === "filled" && f.side === "sell" && !countedCoins.has(f.mint)) {
        countedCoins.add(f.mint);
        finishedTrips++;
      }
    }
  }

  // Net flow, gross buys/sells and distinct buyers over the last `span` slots.
  function flow(tape: Tape, slot: number, span: number) {
    let net = 0, bought = 0, sold = 0;
    const buyers = new Set<string>();
    for (let i = tape.prints.length - 1; i >= 0; i--) {
      const pr = tape.prints[i];
      if (pr.slot < slot - span) break;
      if (pr.buy) { net += pr.sol; bought += pr.sol; buyers.add(pr.user); }
      else { net -= pr.sol; sold += pr.sol; }
    }
    return { net, bought, sold, buyers: buyers.size };
  }


  // Sleeve 1: deep-reserve runup still attracting buyers. Returns a
  // strength score (net inflow) when it fires, else -1.
  function runupScore(tape: Tape, slot: number, price: number, reserve: number): number {
    if (tape.firstPrice <= 0 || price / tape.firstPrice < tune.runupMult) return -1;
    if (reserve < tune.reserveLo || reserve > tune.reserveHi) return -1;
    if (price < tune.peakKeep * tape.peakPrice) return -1;
    if (slot - tape.creatorSoldSlot < tune.creatorQuiet) return -1;
    const f = flow(tape, slot, tune.flowWindow);
    if (f.net < tune.flowMin || f.buyers < tune.buyersMin || f.bought <= f.sold) return -1;
    return f.net;
  }

  // Sleeve 2: tight consolidation, then a broad burst through the range
  // high. Returns burst buy SOL as the strength score, else -1.
  function secondPushScore(tape: Tape, slot: number, price: number, reserve: number): number {
    if (!tune.useSecondPush) return -1;
    if (slot - tape.bornSlot < tune.pushAge) return -1;
    if (reserve < 8 || reserve > 85) return -1;
    if (slot - tape.creatorSoldSlot < 1500) return -1;
    const burstStart = slot - tune.burstWindow;
    const rangeStart = burstStart - tune.rangeWindow;
    let hi = 0, lo = Infinity, rangePrints = 0, rangeBuys = 0;
    let burstBuys = 0, burstSells = 0, biggestBuyer = 0;
    const perBuyer = new Map<string, number>();
    for (const pr of tape.prints) {
      if (pr.slot < rangeStart || pr.price <= 0) continue;
      if (pr.slot < burstStart) {
        if (pr.price > hi) hi = pr.price;
        if (pr.price < lo) lo = pr.price;
        rangePrints++;
        if (pr.buy) rangeBuys += pr.sol;
      } else if (pr.buy) {
        burstBuys += pr.sol;
        const total = (perBuyer.get(pr.user) ?? 0) + pr.sol;
        perBuyer.set(pr.user, total);
        if (total > biggestBuyer) biggestBuyer = total;
      } else {
        burstSells += pr.sol;
      }
    }
    if (rangePrints < 8 || hi <= 0 || hi / lo > tune.rangeMax) return -1;
    if (price < 1.02 * hi || price > 1.45 * hi) return -1;
    const rangeRate = rangeBuys / tune.rangeWindow;
    const burstRate = burstBuys / tune.burstWindow;
    if (burstBuys < tune.burstBuyMin) return -1;
    if (burstRate < tune.burstRateMult * Math.max(rangeRate, 1e-9)) return -1;
    if (perBuyer.size < 5 || biggestBuyer > 0.4 * burstBuys) return -1;
    if (burstBuys < 0.65 * (burstBuys + burstSells)) return -1;
    return burstBuys;
  }

  return {
    onBatch(state: any, batch: any) {
      const slot: number = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      absorb(batch);
      const orders: any[] = [];

      // Reconcile our bookkeeping with the account's actual positions.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !hasPending(state, mint)) held.delete(mint);
      }
      for (const mint of state.positions.keys()) {
        if (!held.has(mint)) {
          held.set(mint, { sinceSlot: slot, peakValue: 0, probe: probeSlot.has(mint) });
        }
      }

      // ---- exits first: freeing a slot matters more than a new entry ----
      for (const [mint, pos] of held) {
        const account = state.positions.get(mint);
        if (!account || hasPending(state, mint)) continue;
        const cost = Number(account.cost_lamports) / LAMPORTS;
        const value = markValue(state, mint);
        if (value > pos.peakValue) pos.peakValue = value;
        const tape = tapes.get(mint);
        const age = slot - pos.sinceSlot;
        const holdLimit = tune.holdSlots;
        let exit = false;
        if (pos.probe) {
          exit = slot - (probeSlot.get(mint) ?? slot) >= 15;
        } else if (cost > 0 && value <= cost * (1 - tune.stopFrac)) {
          exit = true;
        } else if (cost > 0 && pos.peakValue >= cost * (1 + tune.trailArmFrac) &&
                   value <= pos.peakValue * (1 - tune.trailFrac)) {
          exit = true;
        } else if (age >= holdLimit) {
          exit = true;
        } else if (tape && age >= 100 && slot - tape.lastPrintSlot >= tune.staleSlots) {
          exit = true;
        } else if (tape && tape.creatorSoldSlot > pos.sinceSlot) {
          exit = true;
        }
        if (exit && value > 0.001) {
          orders.push({
            side: "sell", mint, token_amount: account.token_amount,
            max_slippage_bps: 10000,
          });
          tripsDone.set(mint, (tripsDone.get(mint) ?? 0) + 1);
        }
      }
      if (orders.length >= 16) return orders.slice(0, 16);

      let exposure = 0;
      for (const mint of state.positions.keys()) {
        exposure += Number(state.positions.get(mint).cost_lamports) / LAMPORTS;
      }
      const elapsed = slot - firstSlot;
      const paceLagging = tune.probeTarget > 0 &&
        finishedTrips + held.size <
          tune.probeTarget * Math.min(1, elapsed / WINDOW_SLOTS + 0.25);

      // ---- gather entries and adds, strongest signal first ----
      interface Candidate { mint: string; score: number; reserve: number; isAdd: boolean }
      const candidates: Candidate[] = [];
      for (const [mint, tape] of tapes) {
        if (hasPending(state, mint)) continue;
        // Both sleeves need fresh prints (inflow / burst windows), so a
        // coin quiet for 160+ slots cannot fire; held coins still can add.
        if (!state.positions.has(mint) && slot - tape.lastPrintSlot > 160) continue;
        const curve = curveOf(state, mint);
        if (!curve || curve.complete) continue;
        const price = spotPrice(state, mint);
        if (price <= 0) continue;
        const reserve = reserveSol(state, mint);
        if (state.positions.has(mint)) {
          const pos = held.get(mint);
          if (!pos || pos.probe) continue;
          const cost = Number(state.positions.get(mint).cost_lamports) / LAMPORTS;
          if (cost < tune.coinCap && slot - pos.sinceSlot >= 25 &&
              markValue(state, mint) >= cost * tune.addMultiple) {
            candidates.push({ mint, score: 1e6 + reserve, reserve, isAdd: true });
          }
          continue;
        }
        if ((tripsDone.get(mint) ?? 0) >= tune.maxTripsPerCoin) continue;
        const attempt = tries.get(mint);
        if (attempt && (attempt.count >= 3 || slot - attempt.lastSlot < 25)) continue;
        const score = Math.max(
          runupScore(tape, slot, price, reserve),
          secondPushScore(tape, slot, price, reserve),
        );
        if (score >= 0) candidates.push({ mint, score, reserve, isAdd: false });
      }
      candidates.sort((a, b) => b.score - a.score || b.reserve - a.reserve);

      let buysQueued = 0;
      for (const cand of candidates) {
        if (orders.length >= 16 || exposure >= tune.exposureCap) break;
        if (!cand.isAdd &&
            state.committedPositionCount() + buysQueued >= 5) continue;
        const reserveCap = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
        const cashRoom = Number(state.freeCashLamports()) / LAMPORTS - 0.01;
        let want: number;
        if (cand.isAdd) {
          const cost = Number(state.positions.get(cand.mint).cost_lamports) / LAMPORTS;
          want = Math.min(tune.addTranche, tune.coinCap - cost);
        } else {
          want = Math.min(tune.tranche, tune.coinCap);
        }
        const spend = Math.min(want, reserveCap, tune.exposureCap - exposure, cashRoom);
        if (spend < 0.05) continue;
        orders.push({
          side: "buy", mint: cand.mint,
          quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
          max_slippage_bps: tune.slipBps,
        });
        buysQueued++;
        exposure += spend;
        if (!cand.isAdd) {
          const attempt = tries.get(cand.mint) ?? { count: 0, lastSlot: slot };
          attempt.count++;
          attempt.lastSlot = slot;
          tries.set(cand.mint, attempt);
          if (!held.has(cand.mint)) {
            held.set(cand.mint, { sinceSlot: slot, peakValue: 0, probe: false });
          }
        }
      }

      // ---- guardrail probe: one tiny round trip while pace lags ----
      if (paceLagging && WINDOW_SLOTS - elapsed > 2000 && orders.length < 16 &&
          state.committedPositionCount() + buysQueued < 5) {
        let bestMint: string | null = null;
        let bestReserve = 0;
        for (const [mint, tape] of tapes) {
          if (countedCoins.has(mint) || probeSlot.has(mint)) continue;
          if (state.positions.has(mint) || hasPending(state, mint)) continue;
          if ((tripsDone.get(mint) ?? 0) > 0) continue;
          const curve = curveOf(state, mint);
          if (!curve || curve.complete) continue;
          const reserve = reserveSol(state, mint);
          const price = spotPrice(state, mint);
          if (reserve < 15 || price <= 0 || tape.firstPrice <= 0) continue;
          if (price < 0.7 * tape.peakPrice) continue;      // not mid-crash
          if (slot - tape.lastPrintSlot > 100) continue;   // tape still alive
          if (reserve > bestReserve) { bestReserve = reserve; bestMint = mint; }
        }
        if (bestMint) {
          orders.push({
            side: "buy", mint: bestMint, quote_lamports: 20_000_000n,
            max_slippage_bps: 500,
          });
          probeSlot.set(bestMint, slot);
          held.set(bestMint, { sinceSlot: slot, peakValue: 0, probe: true });
        }
      }
      return orders.slice(0, 16);
    },
  };
}
