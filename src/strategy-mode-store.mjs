import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readPortfolio } from './portfolio-store.mjs';
import { getActiveMode, setActiveMode } from './active-mode-store.mjs';
import { assertEdgeModeStopped, getEdgeMode, setEdgeMode } from './edge-mode-store.mjs';

export const strategyModeLockFile = config => path.join(path.dirname(path.resolve(config.envFile)), 'strategy-mode.lock');

// Both endpoints share one cross-process lock. An interrupted switch fails closed:
// its lock is retained for inspection rather than racing to delete another writer.
function withStrategyModeLock(config, action) {
  const directory = fs.realpathSync(path.dirname(strategyModeLockFile(config)));
  if (directory.split(/[\\/]/).some(part => /^onedrive(?:\s|-|$)/i.test(part))) throw Error('Strategy settings must stay in the private profile outside OneDrive.');
  const file = strategyModeLockFile(config), id = randomUUID();
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw Error('A strategy switch is busy or was interrupted. Refresh its status; inspect a persistent settings lock before retrying.');
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, owner: config.ownerPublicKey, id }));
    fs.fsyncSync(fd);
    return action();
  } finally {
    fs.closeSync(fd);
    const held = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (held.pid === process.pid && held.owner === config.ownerPublicKey && held.id === id) fs.unlinkSync(file);
  }
}

/** One position, one strategy. Metadata only; never starts or signs a trade. */
export function setExclusiveActiveMode(options) {
  const { config, positionAddress, enabled, isAlive } = options;
  return withStrategyModeLock(config, () => setActiveMode({ ...options,
    beforeEnable: enabled ? () => {
      if (!getEdgeMode(config, positionAddress)?.enabled) return;
      // Switching away from Edge must not expose a live worker to an intermediate
      // both-OFF state. Existing pending signatures still require reconciliation.
      assertEdgeModeStopped(config, readPortfolio(config), isAlive);
      setEdgeMode({ config, positionAddress, enabled: false });
    } : undefined }));
}

/** Disable the opposite mode before committing ON; a failed commit stays OFF. */
export function setExclusiveEdgeMode(options) {
  const { config, positionAddress, enabled } = options;
  return withStrategyModeLock(config, () => setEdgeMode({ ...options,
    beforeEnable: enabled ? () => {
      if (getActiveMode(config, positionAddress)?.enabled) setActiveMode({ config, positionAddress, enabled: false });
    } : undefined,
    beforeCommit: enabled === false ? () => {
      // Older versions allowed both ON but actually executed Edge. Cancelling
      // that effective strategy must not resurrect its hidden Active setting.
      if (getEdgeMode(config, positionAddress)?.enabled && getActiveMode(config, positionAddress)?.enabled) {
        setActiveMode({ config, positionAddress, enabled: false });
      }
    } : undefined }));
}
