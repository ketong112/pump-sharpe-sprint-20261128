// Steady-Flow Scalper — entrypoint. The strategy lives in strategy.ts; this
// file only wires it to the replay wire (hello / batch / orders per slot)
// through the vendored house shim. Run with `node main.ts` on Node 22.

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, createStrategy } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
