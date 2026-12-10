// Pump.fun 6h Paper Sprint: dual-window flow bot (agent-fun/replay/v2).
//
// The grader runs `node main.ts`. The strategy lives in strategy.ts and the wire
// shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte in vendor/.
//
// Run contract: the harness speaks the replay protocol on stdin — one `hello`
// message (capital, caps, fees, latency), then one `batch` per slot (that slot's
// events, reserve marks, fills, account), then `done`. The bot answers every
// batch with exactly one `reply` of orders on stdout; diagnostics go to stderr
// only. The bot is fully deterministic (no clock, no randomness, no environment
// reads), so the grader's two executions produce byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
