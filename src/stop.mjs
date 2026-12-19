import fs from 'node:fs';
import { readBotConfig } from './bot-config.mjs';

try {
  const config = readBotConfig();
  if (!config.ownerPublicKey) throw new Error('No expected wallet identity is configured.');
  if (!fs.existsSync(`${config.stateFile}.lock`)) {
    console.log('No bot process owns the journal lock. No stop request was needed.');
  } else {
    fs.writeFileSync(config.stopRequestFile, JSON.stringify({
      owner: config.ownerPublicKey, requestedAt: new Date().toISOString(),
    }), { mode: 0o600 });
    console.log('Graceful stop requested. The bot will finish reconciling any submitted transaction and leave the position open.');
  }
} catch {
  console.error('Could not request a graceful stop. Check the private bot configuration.');
  process.exitCode = 1;
}
