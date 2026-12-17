// Second-Wind Rider entrypoint. Hands the deterministic strategy to the
// kit's paper-trading runner: no real funds, keys, wallets, or network —
// orders exist only inside the make.fun replay harness.
import { runBot } from "./vendor/makefun-bot.ts";
import { createStrategy } from "./strategy.ts";

await runBot(createStrategy());
