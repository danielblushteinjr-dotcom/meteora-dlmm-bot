export const POOL = Object.freeze({
  address: '5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6',
  tokenX: 'So11111111111111111111111111111111111111112',
  tokenY: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  label: 'SOL-USDC',
  apiUrl: 'https://dlmm.datapi.meteora.ag/pools/5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6',
});

export const REQUEST_TIMEOUT_MS = 10_000;

export function parseArgs(args) {
  const options = { watch: false, json: false, intervalSeconds: 60 };
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--watch': options.watch = true; break;
      case '--json': options.json = true; break;
      case '--help': return { ...options, help: true };
      case '--interval': {
        const value = args[++i];
        if (!value || !/^\d+$/.test(value)) {
          throw new Error('--interval requires whole seconds between 5 and 3600.');
        }
        options.intervalSeconds = Number(value);
        if (options.intervalSeconds < 5 || options.intervalSeconds > 3600) {
          throw new Error('--interval requires whole seconds between 5 and 3600.');
        }
        break;
      }
      default: throw new Error(`Unknown argument: ${args[i]}. Use --help.`);
    }
  }
  return options;
}
