// Entrypoint for the Pullback Rebound pump.fun paper-trading bot.
// Connects our deterministic bonding-curve strategy to the agent-fun/replay/v2 protocol loop.

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, createStrategy } from './strategy.ts';

async function startPaperBot(): Promise<void> {
  const strategy = createStrategy(DEFAULT_PARAMS);
  await runBot(strategy);
}

await startPaperBot();
