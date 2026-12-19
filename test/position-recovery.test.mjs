import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { POOL } from '../src/config.mjs';
import { DLMM_PROGRAM_ID } from '../src/meteora.mjs';
import { Journal } from '../src/journal.mjs';
import { RpcRateLimitError } from '../src/rpc.mjs';
import { prepareClosedPositionRestart, MISSING_POSITION_PAUSE_REASON } from '../src/position-recovery.mjs';

const address = (value) => new PublicKey(new Uint8Array(32).fill(value)).toBase58();

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'meteora-restart-'));
  const owner = address(1);
  const position = address(2);
  const signature = bs58.encode(new Uint8Array(64).fill(3));
  const config = { ownerPublicKey: owner, positionAddress: position, manageExistingOnly: true,
    useWalletFunds: true, twoSided: true, executionMode: 'rebalance', width: 2,
    stateFile: path.join(directory, 'state.json'), envFile: path.join(directory, 'bot.env'),
    stopRequestFile: path.join(directory, 'state.json.stop'), walletFile: path.join(directory, 'no-signing-wallet.dpapi') };
  const state = { version: 1, poolAddress: POOL.address, owner, positionAddress: position,
    phase: 'ready', nextSide: null, newPositionAddress: null, pending: null,
    consecutiveFailures: 3, pausedReason: MISSING_POSITION_PAUSE_REASON, walletFundingActivated: false };
  const settings = `# Private profile\r\nRPC_HTTP_URL=https://rpc.invalid/?api-key=synthetic-secret\r\nBOT_OWNER_PUBLIC_KEY=${owner}\r\nBOT_BINS=2\r\nBOT_POSITION_ADDRESS=${position}\r\nBOT_BOOTSTRAP_NEW_POSITION=false\r\nBOT_COMPOUND_THRESHOLD_USD=10\r\nBOT_MIN_SOL=0.5\r\n`;
  fs.writeFileSync(config.stateFile, JSON.stringify(state, null, 2));
  fs.writeFileSync(config.envFile, settings);
  fs.writeFileSync(path.join(directory, 'runtime.json'), JSON.stringify({ processId: 123, owner, positionAddress: position }));
  const h = {
    directory, config, state, settings, owner, position, signature,
    initial: { context: { slot: 99 }, value: null }, final: { context: { slot: 101 }, value: null },
    signatures: [{ signature, slot: 100, err: null, confirmationStatus: 'finalized' }],
    transaction: { slot: 100, transaction: { signatures: [signature], message: { accountKeys: [
      { pubkey: owner, signer: true }, { pubkey: position, signer: false }, { pubkey: DLMM_PROGRAM_ID, signer: false },
    ] } }, meta: { err: null, logMessages: [`Program ${DLMM_PROGRAM_ID} invoke [1]`,
      'Program log: Instruction: ClosePositionIfEmpty', `Program ${DLMM_PROGRAM_ID} success`] } },
    snapshot: { poolAddress: POOL.address, positions: [] }, calls: { account: [], history: 0, transaction: 0, discover: 0 },
  };
  h.connection = {
    async getAccountInfoAndContext(key, options) {
      assert.equal(key.toBase58(), position);
      h.calls.account.push(options);
      if (options.minContextSlot !== undefined) { await h.onFinal?.(); return h.final; }
      return h.initial;
    },
    async getSignaturesForAddress(key, options, commitment) {
      assert.equal(key.toBase58(), position); assert.equal(commitment, 'confirmed');
      assert.equal(options.limit, 20); h.calls.history++; return h.signatures;
    },
    async getParsedTransaction(value) { assert.equal(value, signature); h.calls.transaction++; return h.transaction; },
    async sendRawTransaction() { assert.fail('Recovery must never send a transaction.'); },
  };
  h.adapter = { async refresh(query) {
    assert.deepEqual(query, { positionAddress: null, discover: true });
    h.calls.discover++; await h.onDiscover?.(); return h.snapshot;
  } };
  h.run = (extra = {}) => prepareClosedPositionRestart({ config, connection: h.connection, adapter: h.adapter, ...extra });
  h.original = () => ({ state: fs.readFileSync(config.stateFile, 'utf8'), settings: fs.readFileSync(config.envFile, 'utf8') });
  h.assertUntouched = (before) => {
    assert.deepEqual(h.original(), before);
    assert.equal(fs.existsSync(path.join(directory, 'closed-position-restarts')), false);
    assert.equal(fs.existsSync(config.walletFile), false);
  };
  h.cleanup = () => {
    const target = path.resolve(directory);
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
    assert.ok(path.basename(target).startsWith('meteora-restart-'));
    fs.rmSync(target, { recursive: true, force: true });
  };
  return h;
}

test('verified owner closure archives the private profile and prepares only a fresh bootstrap journal', async () => {
  const h = fixture();
  try {
    const before = h.original();
    const runtime = fs.readFileSync(path.join(h.directory, 'runtime.json'), 'utf8');
    const result = await h.run();
    assert.equal(result.restarted, true);
    assert.equal(result.closedPositionAddress, h.position);
    assert.equal(result.closureSignature, h.signature);
    assert.equal(result.closureSlot, 100);
    assert.equal(path.dirname(result.archiveDirectory), path.join(h.directory, 'closed-position-restarts'));
    assert.equal(fs.readFileSync(path.join(result.archiveDirectory, 'state.json'), 'utf8'), before.state);
    assert.equal(fs.readFileSync(path.join(result.archiveDirectory, 'bot.env'), 'utf8'), before.settings);
    assert.equal(fs.readFileSync(path.join(result.archiveDirectory, 'runtime.json'), 'utf8'), runtime);
    assert.equal(fs.readFileSync(path.join(h.directory, 'runtime.json'), 'utf8'), runtime);
    const env = parseEnv(fs.readFileSync(h.config.envFile, 'utf8'));
    assert.equal(env.BOT_POSITION_ADDRESS, ''); assert.equal(env.BOT_BOOTSTRAP_NEW_POSITION, 'true');
    assert.equal(env.BOT_BINS, '2'); assert.equal(env.BOT_COMPOUND_THRESHOLD_USD, '10');
    assert.equal(env.RPC_HTTP_URL, 'https://rpc.invalid/?api-key=synthetic-secret');
    const state = new Journal(h.config.stateFile, h.owner).load();
    assert.equal(state.positionAddress, null); assert.equal(state.pending, null); assert.equal(state.newPositionAddress, null);
    assert.equal(state.phase, 'ready'); assert.equal(state.consecutiveFailures, 0); assert.equal(state.pausedReason, null);
    assert.equal(state.walletFundingActivated, false);
    assert.equal(state.closedPositionRestart.signature, h.signature);
    assert.equal(h.calls.account.at(-1).minContextSlot, 100);
    assert.equal(fs.existsSync(h.config.walletFile), false);
    assert.ok(!JSON.stringify(result).includes('synthetic-secret'));
  } finally { h.cleanup(); }
});

test('a Stop written during proof remains present and is never archived or removed', async () => {
  const h = fixture();
  try {
    const stop = JSON.stringify({ owner: h.owner, requestedAt: 'fresh-stop' });
    h.onDiscover = () => fs.writeFileSync(h.config.stopRequestFile, stop);
    const result = await h.run();
    assert.equal(fs.readFileSync(h.config.stopRequestFile, 'utf8'), stop);
    assert.deepEqual(fs.readdirSync(result.archiveDirectory).sort(), ['bot.env', 'closure.json', 'runtime.json', 'state.json']);
  } finally { h.cleanup(); }
});

test('all active duplicate settings are atomically replaced while other bytes and BOM survive', async () => {
  const h = fixture();
  try {
    fs.writeFileSync(h.config.envFile, '\uFEFF' + h.settings + `export BOT_POSITION_ADDRESS="${h.position}"\r\nBOT_BOOTSTRAP_NEW_POSITION=false`);
    await h.run();
    const text = fs.readFileSync(h.config.envFile, 'utf8');
    assert.ok(text.startsWith('\uFEFF'));
    assert.equal(parseEnv(text).BOT_POSITION_ADDRESS, '');
    assert.equal(parseEnv(text).BOT_BOOTSTRAP_NEW_POSITION, 'true');
    assert.ok(text.includes('RPC_HTTP_URL=https://rpc.invalid/?api-key=synthetic-secret\r\n'));
  } finally { h.cleanup(); }
});

test('raw versioned transaction headers can prove the owner signer without a parsed RPC response', async () => {
  const h = fixture();
  try {
    delete h.connection.getParsedTransaction;
    h.connection.getTransaction = async () => ({ ...h.transaction, transaction: { signatures: [h.signature], message: {
      header: { numRequiredSignatures: 1 }, staticAccountKeys: [h.owner, h.position, DLMM_PROGRAM_ID].map(value => new PublicKey(value)),
    } } });
    assert.equal((await h.run()).closureSignature, h.signature);
  } finally { h.cleanup(); }
});

test('unresolved, staged, unrelated pause and mismatched selection states never reach RPC or archives', async () => {
  for (const change of [{ pausedReason: 'An unrelated error' }, { newPositionAddress: address(4) },
    { phase: 'creating' }, { positionAddress: null }, { pending: {
      kind: 'rebalance', signature: bs58.encode(new Uint8Array(64).fill(11)), blockhash: address(12),
      positionAddress: address(2), lastValidBlockHeight: 100, stepIndex: 0, totalSteps: 1,
      side: 'SOL', minBinId: 101, maxBinId: 102, previousMinBinId: 101, previousMaxBinId: 102,
    } }]) {
    const h = fixture();
    try {
      fs.writeFileSync(h.config.stateFile, JSON.stringify({ ...h.state, ...change }));
      const before = h.original();
      await assert.rejects(h.run()); h.assertUntouched(before); assert.equal(h.calls.account.length, 0);
    } finally { h.cleanup(); }
  }
  const h = fixture();
  try {
    h.config.positionAddress = address(5);
    const before = h.original(); await assert.rejects(h.run(), /do not match/); h.assertUntouched(before);
  } finally { h.cleanup(); }
});

test('missing or inconsistent public-chain closure proof never writes settings, state or archives', async () => {
  const mutations = [
    h => { h.initial.value = { lamports: 1 }; },
    h => { h.initial = { value: null }; },
    h => { h.signatures = []; },
    h => { h.signatures[0].confirmationStatus = 'processed'; },
    h => { h.transaction = null; },
    h => { h.transaction.meta.err = { InstructionError: [0, 'failure'] }; },
    h => { h.transaction.transaction.message.accountKeys[0].signer = false; },
    h => { h.transaction.transaction.message.accountKeys[1].pubkey = address(6); },
    h => { h.transaction.transaction.message.accountKeys[2].pubkey = address(7); },
    h => { h.transaction.meta.logMessages = ['Program log: Instruction: ClosePositionIfEmpty']; },
    h => { h.transaction.meta.logMessages = [`Program ${address(7)} invoke [1]`, 'Program log: Instruction: ClosePositionIfEmpty']; },
    h => { h.transaction.meta.logMessages = [`Program ${DLMM_PROGRAM_ID} invoke [1]`, 'Program log: Instruction: RemoveLiquidityByRange2']; },
    h => { h.transaction.slot = 99; },
    h => { h.snapshot.positions = [{ address: address(8) }]; },
    h => { h.snapshot.poolAddress = address(9); },
    h => { h.final = { context: { slot: 99 }, value: null }; },
    h => { h.final.value = { lamports: 1 }; },
  ];
  for (const mutate of mutations) {
    const h = fixture();
    try { mutate(h); const before = h.original(); await assert.rejects(h.run()); h.assertUntouched(before); }
    finally { h.cleanup(); }
  }
});

test('RPC failures are sanitized and typed throttling remains retryable with no local writes', async () => {
  for (const error of [new Error('failed https://rpc.invalid/?api-key=synthetic-secret'), new RpcRateLimitError(12000),
    new Error('429 Too Many Requests https://rpc.invalid/?api-key=synthetic-secret')]) {
    const h = fixture();
    try {
      h.connection.getSignaturesForAddress = async () => { throw error; };
      const before = h.original();
      await assert.rejects(h.run(), received => {
        assert.ok(!received.message.includes('synthetic-secret'));
        if (error instanceof RpcRateLimitError) assert.equal(received, error);
        if (error.message.includes('429')) assert.ok(received instanceof RpcRateLimitError);
        return true;
      });
      h.assertUntouched(before);
    } finally { h.cleanup(); }
  }
});

test('journal locks and profile changes during proof prevent committing a replacement profile', async () => {
  const active = fixture();
  const journal = new Journal(active.config.stateFile, active.owner);
  try {
    journal.lock(); const before = active.original();
    await assert.rejects(active.run(), /Another bot process/); active.assertUntouched(before);
  } finally { journal.unlock(); active.cleanup(); }
  for (const file of ['state', 'settings']) {
    const h = fixture();
    try {
      h.onFinal = () => fs.writeFileSync(file === 'state' ? h.config.stateFile : h.config.envFile,
        file === 'state' ? JSON.stringify({ ...h.state, consecutiveFailures: 4 }) : h.settings + '# User changed preferences\r\n');
      await assert.rejects(h.run(), /profile changed/);
      assert.equal(fs.existsSync(path.join(h.directory, 'closed-position-restarts')), false);
      if (file === 'state') assert.equal(JSON.parse(fs.readFileSync(h.config.stateFile, 'utf8')).consecutiveFailures, 4);
      else assert.ok(fs.readFileSync(h.config.envFile, 'utf8').includes('# User changed preferences'));
    } finally { h.cleanup(); }
  }
});

test('a failed journal commit rolls both profile files back while retaining the complete archive', async () => {
  const h = fixture();
  const journal = new Journal(h.config.stateFile, h.owner);
  const save = journal.save.bind(journal);
  journal.save = state => { save(state); throw new Error('synthetic commit failure'); };
  try {
    const before = h.original();
    await assert.rejects(h.run({ journal }), /Original settings and state were restored/);
    assert.deepEqual(h.original(), before);
    const archives = fs.readdirSync(path.join(h.directory, 'closed-position-restarts'));
    assert.equal(archives.length, 1);
    const archive = path.join(h.directory, 'closed-position-restarts', archives[0]);
    assert.equal(fs.readFileSync(path.join(archive, 'state.json'), 'utf8'), before.state);
    assert.equal(fs.readFileSync(path.join(archive, 'bot.env'), 'utf8'), before.settings);
    assert.equal(fs.existsSync(h.config.stateFile + '.lock'), false);
  } finally { h.cleanup(); }
});

test('a profile under a OneDrive-named directory is refused before public RPC or archival', async () => {
  const h = fixture();
  try {
    const synced = path.join(h.directory, 'OneDrive');
    fs.mkdirSync(synced);
    const stateFile = path.join(synced, 'state.json');
    const envFile = path.join(synced, 'bot.env');
    fs.copyFileSync(h.config.stateFile, stateFile); fs.copyFileSync(h.config.envFile, envFile);
    h.config.stateFile = stateFile; h.config.envFile = envFile;
    const before = h.original();
    await assert.rejects(h.run(), /outside OneDrive/);
    assert.deepEqual(h.original(), before);
    assert.equal(h.calls.account.length, 0);
    assert.equal(fs.existsSync(path.join(synced, 'closed-position-restarts')), false);
  } finally { h.cleanup(); }
});
