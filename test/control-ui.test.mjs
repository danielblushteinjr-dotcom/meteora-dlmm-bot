import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { NORMAL_BIN_WIDTHS } from '../src/bin-widths.mjs';

const source = await readFile(new URL('../public/control.js', import.meta.url), 'utf8');

async function makeUI(initial = {}, { saveError = null, onStart = null, onStop = null, inspection = null, onPoolSelect = null, discovery = null, onPortfolioSelect = null,
  onManualAction = null, manualError = null, onActiveMode = null, onEdgeMode = null, onDiscovery = null, onPositionSettings = null } = {}) {
  const status = {
    running: false, stopping: false, paused: false, pending: false,
    owner: 'PUBLIC_WALLET_ADDRESS', positionAddress: 'PUBLIC_POSITION_ADDRESS',
    ...initial,
    config: {
      bins: 3, useWalletFunds: true, twoSided: true,
      strategyModeExclusivityVersion: 1,
      minReserveLamports: '500000000', compoundThresholdUsdcMicro: '10000000',
      ...initial.config,
    },
  };
  const elements = new Map();
  const requests = [];
  const polls = [];
  let uuidCounter = 0;
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      value: id === 'bins-select' ? '3' : '', textContent: '', disabled: true,
      hidden: false, dataset: {}, listeners: new Map(), children: [],
      addEventListener(event, callback) { this.listeners.set(event, callback); },
      setAttribute(name, value) { this[name] = value; },
      removeAttribute(name) { delete this[name]; },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; this.value = children[0]?.value || ''; },
    });
    return elements.get(id);
  };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  vm.runInNewContext(source, {
    document: { getElementById: element, createElement() { return {
      value: '', textContent: '', disabled: false, children: [], listeners: new Map(),
      append(...children) { this.children.push(...children); },
      addEventListener(event, callback) { this.listeners.set(event, callback); },
    }; }, addEventListener() {}, hidden: false },
    window: { addEventListener() {}, setInterval(callback) { polls.push(callback); } },
    AbortSignal: { timeout() {} },
    crypto: { randomUUID() { return `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}`; } },
    async fetch(path, options = {}) {
      requests.push({ path, ...options });
      let body;
      let ok = true;
      let responseStatus = 200;
      if (path === '/api/session') body = { token: 'test-session-token' };
      else if (path === '/api/pool/inspect') body = structuredClone(inspection);
      else if (path === '/api/positions/discover') {
        if (onDiscovery) await onDiscovery(status, options);
        body = structuredClone(discovery);
      }
      else if (path === '/api/positions/rebalance-active' && manualError) {
        body = { error: manualError }; ok = false; responseStatus = 409;
      }
      else if (path === '/api/settings' && saveError) {
        body = { error: saveError }; ok = false; responseStatus = 409;
      } else {
        if (path === '/api/start' && onStart) await onStart(status, options);
        if (path === '/api/stop' && onStop) await onStop(status, options);
        if (path === '/api/settings') status.config.bins = JSON.parse(options.body).bins;
        if (path === '/api/positions/settings') {
          if (onPositionSettings) await onPositionSettings(status, options);
          else { const body = JSON.parse(options.body), target = status.positionStatuses.find(item => item.positionAddress === body.positionAddress);
            target.bins = body.bins; target.binsRevision = (target.binsRevision || 0) + 1;
          }
        }
        if (path === '/api/pool/select' && onPoolSelect) await onPoolSelect(status, options);
        if (path === '/api/portfolio/select' && onPortfolioSelect) await onPortfolioSelect(status, options);
        if (path === '/api/positions/rebalance-active' && onManualAction) await onManualAction(status, options);
        if (path === '/api/positions/active-mode') {
          if (onActiveMode) await onActiveMode(status, options);
          else {
            const body = JSON.parse(options.body); const target = status.positionStatuses.find(item => item.positionAddress === body.positionAddress);
            target.activeMode = { id: target.activeMode?.id || '00000000-0000-4000-8000-000000000111',
              enabled: body.enabled, revision: (target.activeMode?.revision || 0) + 1 };
            if (body.enabled && target.edgeMode?.enabled) target.edgeMode = { ...target.edgeMode, enabled: false, revision: target.edgeMode.revision + 1 };
          }
        }
        if (path === '/api/positions/edge-mode') {
          if (onEdgeMode) await onEdgeMode(status, options);
          else {
            const body = JSON.parse(options.body), target = status.positionStatuses.find(item => item.positionAddress === body.positionAddress);
            target.edgeMode = { ...target.edgeMode, enabled: body.enabled, width: body.width ?? target.edgeMode?.width ?? 5,
              strategyVersion: 4, targetPolicy: 'post-swap-center', distribution: 'equal-value', movement: 'recenter',
              revision: (target.edgeMode?.revision || 0) + 1 };
            if (body.enabled && target.activeMode?.enabled) target.activeMode = { ...target.activeMode, enabled: false, revision: target.activeMode.revision + 1 };
          }
        }
        body = structuredClone(status);
      }
      return { ok, status: responseStatus, async json() { return body; } };
    },
  });
  await flush();
  return {
    status, requests, element, settle: flush,
    async select(bins) {
      element('bins-select').value = String(bins);
      await element('bins-select').listeners.get('change')();
    },
    async click(id) { await element(id).listeners.get('click')(); await flush(); },
    async poll() { await polls[0](); await flush(); },
    async enterPool(value) { element('pool-input').value = value; await element('pool-input').listeners.get('input')(); },
    async choosePosition(value) { element('position-select').value = value; await element('position-select').listeners.get('change')(); },
    async checkPosition(index, checked = true) {
      const checkbox = element('positions-list').children[index].children[0];
      checkbox.checked = checked; await checkbox.listeners.get('change')(); return checkbox;
    },
    async tab(index) { await element('position-tabs').children[index].listeners.get('click')(); await flush(); },
    tabSelector() { return element('position-tab-selectors').children[0].children.find(item => item.className === 'position-select tab-position-select'); },
    async chooseTabPosition(index, address) { await this.tab(index); const select = this.tabSelector(); select.value = address; await select.listeners.get('change')(); await flush(); return select; },
    positionBinControl(index = 0) { return element('portfolio-statuses').children[index].children.find(item => item.className === 'position-bin-control'); },
    async selectPositionBins(bins, index = 0) { const select = this.positionBinControl(index).children[1]; select.value = String(bins); await select.listeners.get('change')(); await flush(); },
    async savePositionBins(index = 0) { await this.positionBinControl(index).children[2].listeners.get('click')(); await flush(); },
    selectionRemove(index = 0) { return element('portfolio-statuses').children[index].children.find(item => item.className?.includes('selection-remove')); },
    selectionDetail(index = 0) { return element('portfolio-statuses').children[index].children.find(item => item.className === 'setting-detail selection-edit-detail').textContent; },
    async removeSelection(index = 0) { await this.selectionRemove(index).listeners.get('click')(); await flush(); },
    modeToggle(index = 0) { return element('portfolio-statuses').children[index].children.find(item => item.className === 'active-mode-control').children[0]; },
    modeFeedback(index = 0) { return element('portfolio-statuses').children[index].children.find(item => item.className?.includes('active-mode-feedback')).textContent; },
    edgeToggle(index = 0) { return element('portfolio-statuses').children[index].children.find(item => item.className === 'edge-mode-control').children[0]; },
    edgeSelect(index = 0) { return element('portfolio-statuses').children[index].children.find(item => item.className === 'edge-mode-control').children[2]; },
    edgeFeedback(index = 0) { return element('portfolio-statuses').children[index].children.find(item => item.className?.includes('edge-mode-feedback')).textContent; },
    async toggleEdge(enabled, index = 0) { const toggle = this.edgeToggle(index); toggle.checked = enabled; await toggle.listeners.get('change')(); await flush(); },
    async selectEdgeWidth(width, index = 0) { const select = this.edgeSelect(index); if (select.disabled) return; select.value = String(width); await select.listeners.get('change')(); await flush(); },
    async toggleMode(enabled, index = 0) { const toggle = this.modeToggle(index); toggle.checked = enabled; await toggle.listeners.get('change')(); await flush(); },
  };
}

test('a public-only profile displays its limits and keeps Start disabled', async () => {
  const ui = await makeUI({ signingWalletPresent: false, config: { bins: 5 } });
  assert.equal(ui.element('watch-only').hidden, false);
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('bin selector loads the saved width and never sends an action automatically', async () => {
  const ui = await makeUI({ config: { bins: 5 } });
  assert.equal(ui.element('bins-select').value, '5');
  assert.equal(ui.element('bins-value').textContent, '5 target bins');
  assert.equal(ui.element('start-button').disabled, false);
  assert.equal(ui.element('bins-save').disabled, true);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('the edge swap tolerance is read-only public status text and leaves running Stop/replan controls unchanged', async () => {
  const ui = await makeUI({ running: true, lastAction: { event: 'replan' }, config: { edgeSwapSlippageBps: 10 } });
  assert.equal(ui.element('edge-swap-tolerance').textContent, '0.1% max swap tolerance');
  assert.equal(ui.element('status-label').textContent, 'Refreshing quote');
  assert.equal(ui.element('start-button').disabled, true); assert.equal(ui.element('stop-button').disabled, false);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  ui.status.config.edgeSwapSlippageBps = 0; await ui.poll();
  assert.equal(ui.element('edge-swap-tolerance').textContent, 'Exact swap quotes');
  delete ui.status.config.edgeSwapSlippageBps; await ui.poll();
  assert.equal(ui.element('edge-swap-tolerance').textContent, 'Exact swap quotes');
  ui.status.config.edgeSwapSlippageBps = '10'; await ui.poll();
  assert.equal(ui.element('edge-swap-tolerance').textContent, 'Swap tolerance unavailable');
  const html = await readFile(new URL('../public/control.html', import.meta.url), 'utf8');
  assert.match(html, /<p id="edge-swap-tolerance" class="setting-detail">Exact swap quotes<\/p>/);
});

test('main bin selector lists exactly 1-5 and multiples of five from 10-100 with the default still two', async () => {
  const html = await readFile(new URL('../public/control.html', import.meta.url), 'utf8');
  const selector = /<select id="bins-select"[^>]*>([\s\S]*?)<\/select>/.exec(html)?.[1];
  assert.ok(selector);
  assert.deepEqual([...selector.matchAll(/<option value="(\d+)"/g)].map(match => Number(match[1])), NORMAL_BIN_WIDTHS);
  assert.match(selector, /<option value="2" selected>/);
});

test('every wide main setting loads, saves while stopped, and never starts automatically', async () => {
  for (const bins of NORMAL_BIN_WIDTHS.filter(width => width > 5)) {
    const ui = await makeUI({ config: { bins: 2 } });
    await ui.select(bins); assert.equal(ui.element('start-button').disabled, true);
    assert.equal(ui.element('bins-save').disabled, false);
    await ui.click('bins-save');
    assert.equal(ui.status.config.bins, bins); assert.equal(ui.element('bins-select').value, String(bins));
    assert.equal(ui.element('bins-value').textContent, `${bins} target bins`);
    assert.equal(ui.element('start-button').disabled, false);
    assert.equal(ui.requests.some(request => request.path === '/api/start'), false);
    await ui.poll(); assert.equal(ui.element('bins-select').value, String(bins));
  }
  const saved = await makeUI({ config: { bins: 100 } });
  assert.equal(saved.element('bins-select').value, '100'); assert.equal(saved.element('start-button').disabled, false);
});

test('unlisted main widths cannot be saved or started through a forced control event', async () => {
  for (const width of [0, 6, 7, 8, 9, 11, 14, 16, 99, 101, 20.5]) {
    const ui = await makeUI(); await ui.select(width);
    assert.equal(ui.element('bins-save').disabled, true); assert.equal(ui.element('start-button').disabled, true);
    await ui.click('bins-save'); await ui.click('start-button');
    assert.equal(ui.requests.some(request => ['/api/settings', '/api/start'].includes(request.path)), false);
  }
});

const demoPool = index => ({ address: String(index + 2).repeat(32), symbolX: `TOKEN${index}`, symbolY: 'SOL',
  tokenX: String(index + 4).repeat(32), tokenY: 'So11111111111111111111111111111111111111112',
  decimalsX: 6, decimalsY: 9, programX: 'TokenProgram', programY: 'TokenProgram' });
const demoPosition = index => ({ address: String(index + 2).repeat(33), poolAddress: demoPool(index).address,
  pool: demoPool(index), eligible: true, hasLiquidity: true, fundedBinCount: 3 });

test('wallet discovery loads once, supports three distinct pools and saves without starting', async () => {
  const positions = [demoPosition(0), demoPosition(1), demoPosition(2), demoPosition(3),
    { ...demoPosition(0), address: 'A'.repeat(33) }, { ...demoPosition(4), eligible: false, reason: 'Locked position' }];
  const ui = await makeUI({ canSelectPool: true, needsPoolSelection: true, paused: true, config: { walletFundingLimit: 'positions_only' } }, {
    discovery: { owner: 'PUBLIC_WALLET_ADDRESS', complete: true, positions, nativeLamports: '1000000000' },
    onPortfolioSelect(status, request) {
      const body = JSON.parse(request.body); assert.equal(body.fundingPolicy, 'positions_only');
      status.portfolio = { fundingPolicy: body.fundingPolicy, selections: body.selections.map(item => ({
        pool: positions.find(position => position.address === item.positionAddress).pool, positionAddress: item.positionAddress })) };
      status.paused = false; status.needsPoolSelection = false;
    },
  });
  await ui.settle();
  assert.equal(ui.requests.filter(item => item.path === '/api/positions/discover').length, 1);
  await ui.poll(); await ui.poll();
  assert.equal(ui.requests.filter(item => item.path === '/api/positions/discover').length, 1);
  assert.equal(ui.element('positions-list').children.length, 6);
  await ui.checkPosition(0); await ui.checkPosition(1); await ui.checkPosition(2);
  assert.equal((await ui.checkPosition(3)).checked, false);
  assert.equal((await ui.checkPosition(4)).checked, false);
  assert.equal(ui.element('positions-list').children[5].children[0].disabled, true);
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.element('portfolio-save').disabled, false);
  await ui.click('portfolio-save');
  const body = JSON.parse(ui.requests.find(item => item.path === '/api/portfolio/select').body);
  assert.equal(body.selections.length, 3);
  assert.equal(new Set(body.selections.map(item => item.poolAddress)).size, 3);
  assert.equal(ui.requests.some(item => item.path === '/api/start'), false);
  assert.equal(ui.element('start-button').disabled, false);
  assert.equal(ui.element('portfolio-statuses').children.length, 3);
  assert.match(ui.element('funding-value').textContent, /own principal/);
  assert.match(ui.element('funding-detail').textContent, /not deposited/);
  ui.status.running = true; await ui.poll();
  assert.equal(ui.element('positions-refresh').disabled, true);
  assert.equal(ui.element('portfolio-save').disabled, true);
});

test('unverified pool rows retain the specific validation reason without labeling every failure unsupported', async () => {
  const reason = 'Unsupported token extensions: TransferHook.';
  const unverified = { ...demoPosition(0), pool: null, eligible: false, reason };
  const ui = await makeUI({ canSelectPool: true, needsPoolSelection: true, config: { walletFundingLimit: 'positions_only' } }, {
    discovery: { owner: 'PUBLIC_WALLET_ADDRESS', complete: true, positions: [unverified], nativeLamports: '1000000000' },
  });
  await ui.settle();
  const row = ui.element('positions-list').children[0], label = row.children[1].children[0];
  assert.equal(label.children[0].textContent, 'Pool verification unavailable');
  assert.ok(label.children[1].textContent.includes(reason));
  assert.equal(row.children[0].disabled, true);
  assert.equal(ui.requests.some(request => request.path === '/api/start'), false);
});

test('a missing closed saved position can be visibly removed and replaced without starting or changing the saved draft on polls', async () => {
  const old = demoPosition(0), replacement = demoPosition(1);
  const initial = { paused: true, canSelectPool: true, config: { walletFundingLimit: 'positions_only' },
    portfolio: { fundingPolicy: 'positions_only', selections: [{ pool: old.pool, positionAddress: old.address }] },
    positionStatuses: [{ positionAddress: old.address, paused: true, pending: false, staged: false,
      error: 'The managed position disappeared outside a confirmed bot close.' }] };
  const ui = await makeUI(initial, {
    discovery: { owner: 'PUBLIC_WALLET_ADDRESS', complete: true, positions: [replacement], nativeLamports: '1000000000' },
    onPortfolioSelect(status, request) {
      assert.deepEqual(JSON.parse(request.body), { fundingPolicy: 'positions_only',
        selections: [{ poolAddress: replacement.poolAddress, positionAddress: replacement.address }] });
      status.portfolio.selections = [{ pool: replacement.pool, positionAddress: replacement.address }];
      status.positionStatuses = [{ positionAddress: replacement.address, paused: false, pending: false, staged: false }];
      status.positionAddress = replacement.address; status.paused = false;
    },
  });
  await ui.settle();
  assert.equal(ui.selectionRemove().disabled, false);
  assert.match(ui.selectionDetail(), /Not found in the latest wallet scan/);
  await ui.checkPosition(0);
  assert.equal(ui.element('portfolio-save').disabled, true, 'the missing saved LP cannot be saved alongside its replacement');
  await ui.click('portfolio-save');
  assert.equal(ui.requests.some(row => row.path === '/api/portfolio/select'), false);
  await ui.removeSelection();
  assert.equal(ui.selectionRemove().textContent, 'Removed from next selection');
  assert.match(ui.selectionDetail(), /Save your replacement selection/);
  assert.equal(ui.element('positions-count').textContent, '1 of 3 positions selected');
  assert.equal(ui.element('portfolio-save').disabled, false);
  assert.equal(ui.status.portfolio.selections[0].positionAddress, old.address, 'removal only edits the local draft before Save');
  await ui.poll(); await ui.poll();
  assert.equal(ui.selectionRemove().textContent, 'Removed from next selection');
  assert.equal(ui.element('positions-list').children[0].children[0].checked, true);
  assert.equal(ui.element('portfolio-save').disabled, false);
  assert.equal(ui.requests.filter(row => row.method === 'POST' && row.path !== '/api/positions/discover').length, 0);
  await ui.click('portfolio-save');
  assert.equal(ui.status.portfolio.selections[0].positionAddress, replacement.address);
  assert.equal(ui.element('positions-list').children[0].children[0].checked, true);
  assert.equal(ui.requests.some(row => ['/api/start', '/api/positions/rebalance-active'].includes(row.path)), false);
});

test('confirmed closed-position pruning empties the saved portfolio without a legacy fallback or stale draft', async () => {
  const old = demoPosition(0);
  const empty = { owner: 'PUBLIC_WALLET_ADDRESS', fundingPolicy: 'positions_only', selections: [] };
  const ui = await makeUI({ canSelectPool: true, paused: true,
    config: { walletFundingLimit: 'positions_only' },
    portfolio: { fundingPolicy: 'positions_only', selections: [{ pool: old.pool, positionAddress: old.address }] },
    positionStatuses: [{ positionAddress: old.address, paused: true, error: 'The managed position disappeared outside a confirmed bot close. Inspect it before resuming.' }],
  }, {
    discovery: { owner: 'PUBLIC_WALLET_ADDRESS', complete: true, positions: [], nativeLamports: '1000000000',
      portfolio: empty, removedClosedPositions: [{ poolAddress: old.poolAddress, positionAddress: old.address }] },
    onDiscovery(status) { status.portfolio = structuredClone(empty); status.positionStatuses = []; status.paused = false; },
  });
  await ui.settle(); await ui.settle();
  assert.equal(ui.element('positions-count').textContent, '0 of 3 positions selected');
  assert.equal(ui.element('pair-title').textContent, '0 selected positions · Meteora DLMM');
  assert.equal(ui.element('status-label').textContent, 'Choose positions');
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.element('portfolio-save').disabled, true);
  assert.equal(ui.element('single-position-setting').hidden, true);
  assert.equal(ui.element('portfolio-statuses').children.length, 0);
  assert.match(ui.element('positions-feedback').textContent, /automatically removed from the saved selection/);
  await ui.poll(); await ui.poll(); await ui.click('start-button'); await ui.click('portfolio-save');
  assert.equal(ui.element('positions-count').textContent, '0 of 3 positions selected');
  assert.equal(ui.requests.filter(row => row.path === '/api/positions/discover').length, 1);
  assert.equal(ui.requests.some(row => ['/api/start', '/api/portfolio/select'].includes(row.path)), false);
});

test('confirmed closed pruning preserves a verified replacement draft and never saves it automatically', async () => {
  const old = demoPosition(0), replacement = demoPosition(1);
  const empty = { fundingPolicy: 'positions_only', selections: [] };
  const discovery = { owner: 'PUBLIC_WALLET_ADDRESS', complete: true, positions: [old, replacement], nativeLamports: '1000000000' };
  const ui = await makeUI({ canSelectPool: true, config: { walletFundingLimit: 'positions_only' },
    portfolio: { fundingPolicy: 'positions_only', selections: [{ pool: old.pool, positionAddress: old.address }] },
    positionStatuses: [{ positionAddress: old.address, paused: false }],
  }, {
    discovery,
    onDiscovery(status) { if (discovery.removedClosedPositions) { status.portfolio = structuredClone(empty); status.positionStatuses = []; } },
    onPortfolioSelect(status, request) {
      assert.deepEqual(JSON.parse(request.body), { fundingPolicy: 'positions_only', selections: [{ poolAddress: replacement.poolAddress, positionAddress: replacement.address }] });
      status.portfolio = { fundingPolicy: 'positions_only', selections: [{ pool: replacement.pool, positionAddress: replacement.address }] };
      status.positionStatuses = [{ positionAddress: replacement.address, paused: false }];
      status.needsPoolSelection = false;
    },
  });
  await ui.settle(); await ui.checkPosition(1);
  const staleClosedCheckbox = ui.element('positions-list').children[0].children[0];
  Object.assign(discovery, { positions: [replacement], portfolio: empty,
    removedClosedPositions: [{ poolAddress: old.poolAddress, positionAddress: old.address }] });
  await ui.click('positions-refresh');
  assert.equal(ui.element('positions-count').textContent, '1 of 3 positions selected');
  assert.equal(ui.element('positions-list').children[0].children[0].checked, true);
  assert.equal(ui.element('portfolio-save').disabled, false);
  assert.equal(ui.element('start-button').disabled, true);
  staleClosedCheckbox.checked = true;
  await staleClosedCheckbox.listeners.get('change')();
  assert.equal(staleClosedCheckbox.checked, false, 'an old detached checkbox cannot restore the pruned position');
  await ui.poll();
  assert.equal(ui.element('positions-count').textContent, '1 of 3 positions selected');
  assert.equal(ui.requests.some(row => ['/api/start', '/api/portfolio/select'].includes(row.path)), false);
  await ui.click('portfolio-save');
  assert.equal(ui.element('start-button').disabled, false);
  assert.equal(ui.requests.some(row => row.path === '/api/start'), false);
});

test('a stopped closed-selection pause triggers only one additional verification scan for that saved identity', async () => {
  const old = demoPosition(0);
  const ui = await makeUI({ canSelectPool: true, config: { walletFundingLimit: 'positions_only' },
    portfolio: { fundingPolicy: 'positions_only', selections: [{ pool: old.pool, positionAddress: old.address }] },
    positionStatuses: [{ positionAddress: old.address, paused: false }],
  }, { discovery: { owner: 'PUBLIC_WALLET_ADDRESS', complete: true, positions: [old], nativeLamports: '1000000000' } });
  await ui.settle();
  assert.equal(ui.requests.filter(row => row.path === '/api/positions/discover').length, 1);
  ui.status.paused = true;
  Object.assign(ui.status.positionStatuses[0], { paused: true, error: 'RPC temporarily unavailable.' });
  await ui.poll(); await ui.settle();
  assert.equal(ui.requests.filter(row => row.path === '/api/positions/discover').length, 1);
  ui.status.positionStatuses[0].error = 'The selected position was closed by your wallet. Refresh positions, choose your replacement, and Save selected positions before starting.';
  ui.status.running = true; await ui.poll(); await ui.settle();
  assert.equal(ui.requests.filter(row => row.path === '/api/positions/discover').length, 1, 'a live worker cannot trigger selection cleanup');
  ui.status.running = false; await ui.poll(); await ui.settle();
  assert.equal(ui.requests.filter(row => row.path === '/api/positions/discover').length, 2);
  await ui.poll(); await ui.poll(); await ui.settle();
  assert.equal(ui.requests.filter(row => row.path === '/api/positions/discover').length, 2, 'a missing scan row is not retried continuously');
  assert.equal(ui.requests.some(row => ['/api/start', '/api/portfolio/select'].includes(row.path)), false);
});

test('an ineligible saved checkbox can be unchecked but cannot be selected again or saved until removed', async () => {
  const old = { ...demoPosition(0), eligible: false, reason: 'Position is closed or unavailable' };
  const replacement = { ...demoPosition(0), address: 'A'.repeat(33) };
  const ui = await makeUI({ paused: true, canSelectPool: true, config: { walletFundingLimit: 'positions_only' },
    portfolio: { fundingPolicy: 'positions_only', selections: [{ pool: old.pool, positionAddress: old.address }] },
    positionStatuses: [{ positionAddress: old.address, paused: true }] }, {
    discovery: { owner: 'PUBLIC_WALLET_ADDRESS', complete: true, positions: [old, replacement], nativeLamports: '1000000000' },
  });
  await ui.settle();
  const oldCheckbox = ui.element('positions-list').children[0].children[0];
  assert.equal(oldCheckbox.checked, true); assert.equal(oldCheckbox.disabled, false, 'unavailable saved LPs can still be deselected');
  assert.match(ui.selectionDetail(), /unavailable for management/);
  await ui.checkPosition(0, false);
  assert.equal(oldCheckbox.checked, false); assert.equal(oldCheckbox.disabled, true);
  assert.equal(ui.element('portfolio-save').disabled, true, 'empty selections remain unsavable');
  assert.equal(ui.selectionRemove().textContent, 'Removed from next selection');
  await ui.checkPosition(0, true); assert.equal(oldCheckbox.checked, false);
  await ui.checkPosition(1, true);
  assert.equal(ui.element('portfolio-save').disabled, false, 'replacement in the same pool can be selected after removal');
  await ui.poll();
  assert.equal(oldCheckbox.checked, false); assert.equal(ui.element('positions-list').children[1].children[0].checked, true);
  assert.equal(ui.requests.some(row => row.path === '/api/start'), false);
});

test('refreshing after an unsaved replacement closes removes its hidden draft and saves only the newly chosen replacement', async () => {
  const old = demoPosition(0), first = demoPosition(1), replacement = { ...demoPosition(1), address: 'B'.repeat(33) };
  const discovery = { owner: 'PUBLIC_WALLET_ADDRESS', complete: true, positions: [first], nativeLamports: '1000000000' };
  const ui = await makeUI({ paused: true, canSelectPool: true, config: { walletFundingLimit: 'positions_only' },
    portfolio: { fundingPolicy: 'positions_only', selections: [{ pool: old.pool, positionAddress: old.address }] },
    positionStatuses: [{ positionAddress: old.address, paused: true }] }, {
    discovery,
    onPortfolioSelect(status, request) {
      assert.deepEqual(JSON.parse(request.body), { fundingPolicy: 'positions_only', selections: [
        { poolAddress: replacement.poolAddress, positionAddress: replacement.address }] });
      status.portfolio.selections = [{ pool: replacement.pool, positionAddress: replacement.address }];
      status.positionStatuses = [{ positionAddress: replacement.address, paused: false }];
      status.paused = false;
    },
  });
  await ui.settle(); await ui.removeSelection(); await ui.checkPosition(0);
  assert.equal(ui.element('positions-count').textContent, '1 of 3 positions selected');
  assert.equal(ui.element('portfolio-save').disabled, false);
  discovery.positions = [replacement];
  await ui.click('positions-refresh');
  assert.equal(ui.element('positions-count').textContent, '0 of 3 positions selected', 'the disappeared unsaved LP cannot remain as an invisible draft');
  assert.equal(ui.element('positions-list').children[0].children[0].checked, false);
  assert.equal(ui.element('portfolio-save').disabled, true);
  assert.match(ui.element('positions-feedback').textContent, /unsaved position is no longer available/);
  assert.equal(ui.selectionRemove().textContent, 'Removed from next selection', 'the explicitly removed saved LP stays removed');
  await ui.poll();
  assert.equal(ui.element('positions-count').textContent, '0 of 3 positions selected');
  await ui.checkPosition(0);
  assert.equal(ui.element('portfolio-save').disabled, false);
  assert.equal(ui.requests.some(row => row.path === '/api/portfolio/select'), false);
  await ui.click('portfolio-save');
  assert.equal(ui.status.portfolio.selections[0].positionAddress, replacement.address);
  assert.equal(ui.requests.some(row => ['/api/start', '/api/positions/rebalance-active'].includes(row.path)), false);
});

test('removing the last saved position never saves an empty portfolio or starts trading', async () => {
  const old = demoPosition(0);
  const ui = await makeUI({ canSelectPool: true, config: { walletFundingLimit: 'positions_only' },
    portfolio: { fundingPolicy: 'positions_only', selections: [{ pool: old.pool, positionAddress: old.address }] } }, {
    discovery: { owner: 'PUBLIC_WALLET_ADDRESS', complete: true, positions: [old], nativeLamports: '1000000000' },
  });
  await ui.settle(); await ui.removeSelection();
  assert.equal(ui.element('positions-list').children[0].children[0].checked, false);
  assert.equal(ui.element('portfolio-save').disabled, true); assert.equal(ui.element('start-button').disabled, true);
  await ui.poll();
  assert.equal(ui.element('positions-list').children[0].children[0].checked, false, 'polling cannot restore an explicitly removed selection');
  await ui.click('portfolio-save'); await ui.click('start-button');
  assert.equal(ui.requests.some(row => ['/api/portfolio/select', '/api/start'].includes(row.path)), false);
});

test('saved-position removal and forced checkbox changes obey running, pending and staged selection barriers', async () => {
  const old = demoPosition(0);
  for (const change of [{ running: true }, { starting: true }, { stopping: true }, { pending: true },
    { canSelectPool: false, phase: 'needs_review' }, { poolSelectionBusy: true }, { manualSubmissionBusy: true }]) {
    const ui = await makeUI({ canSelectPool: true, config: { walletFundingLimit: 'positions_only' },
      portfolio: { fundingPolicy: 'positions_only', selections: [{ pool: old.pool, positionAddress: old.address }] } }, {
      discovery: { owner: 'PUBLIC_WALLET_ADDRESS', complete: true, positions: [old], nativeLamports: '1000000000' },
    });
    await ui.settle(); Object.assign(ui.status, change); await ui.poll();
    assert.equal(ui.selectionRemove().disabled, true);
    await ui.removeSelection(); await ui.checkPosition(0, false);
    assert.equal(ui.element('positions-list').children[0].children[0].checked, true);
    assert.equal(ui.element('positions-count').textContent, '1 of 3 positions selected');
    assert.equal(ui.requests.some(row => ['/api/portfolio/select', '/api/start'].includes(row.path)), false);
  }
});

test('matching portfolio pending recovery offers reconciliation without permitting selection edits', async () => {
  const ui = await makeUI({ pending: true, canReconcilePending: true, canSelectPool: false,
    portfolio: { fundingPolicy: 'positions_only', selections: [{ pool: demoPool(0), positionAddress: demoPosition(0).address }] } });
  assert.equal(ui.element('start-button').textContent, 'Reconcile pending');
  assert.equal(ui.element('start-button').disabled, false);
  assert.equal(ui.element('positions-refresh').disabled, true);
  assert.equal(ui.element('bins-save').disabled, true);
  ui.status.canReconcilePending = false; await ui.poll();
  assert.equal(ui.element('start-button').disabled, true);
});

test('native SOL below reserve blocks Start and explains manual funding without disabling read-only discovery', async () => {
  const ui = await makeUI({ nativeLamports: '345857509', canSelectPool: true,
    config: { walletFundingLimit: 'positions_only', maxTxFeeLamports: '100000' } }, {
    discovery: { owner: 'PUBLIC_WALLET_ADDRESS', complete: true, positions: [], nativeLamports: '345857509' },
  });
  await ui.settle();
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.element('reserve-warning').hidden, false);
  assert.match(ui.element('reserve-warning').textContent, /0\.345857509 SOL/);
  assert.equal(ui.element('positions-refresh').disabled, false);
  assert.equal(ui.requests.some(item => item.path === '/api/start'), false);
});

test('a configured 0.05 SOL reserve drives warnings, funding, compounding and Edge labels', async () => {
  const initial = edgeUIStatus();
  Object.assign(initial.config, { minReserveLamports: '50000000', maxTxFeeLamports: '100000', compoundTriggerAsset: 'SOL' });
  initial.nativeLamports = '50099999';
  initial.positionStatuses[0].edgeMode.enabled = true;
  const ui = await makeUI(initial);
  const edgeNotice = () => ui.element('portfolio-statuses').children[0].children.find(item => item.className?.includes('edge-mode-notice')).textContent;
  assert.equal(ui.element('reserve-value').textContent, '0.05 SOL minimum');
  assert.equal(ui.element('start-button').disabled, true, 'the next transaction fee must fit above the configured reserve');
  assert.match(ui.element('reserve-warning').textContent, /above the 0\.05 SOL reserve/);
  assert.match(ui.element('funding-detail').textContent, /above the 0\.05 SOL reserve/);
  assert.match(ui.element('compound-detail').textContent, /0\.05 SOL reserve stays protected/);
  assert.match(edgeNotice(), /protects the 0\.05 SOL reserve/);
  ui.status.nativeLamports = '50100000'; await ui.poll();
  assert.equal(ui.element('start-button').disabled, false);
  assert.equal(ui.element('reserve-warning').hidden, true);
  ui.status.config.minReserveLamports = '75000000'; await ui.poll();
  assert.equal(ui.element('reserve-value').textContent, '0.075 SOL minimum');
  assert.match(ui.element('reserve-warning').textContent, /0\.075 SOL reserve/);
  assert.match(ui.element('funding-detail').textContent, /0\.075 SOL reserve/);
  assert.match(ui.element('compound-detail').textContent, /0\.075 SOL reserve/);
  assert.match(edgeNotice(), /0\.075 SOL reserve/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('unknown reserve labels wait for configuration instead of displaying a fixed floor', async () => {
  const ui = await makeUI({ config: { minReserveLamports: null, walletFundingLimit: 'positions_only', compoundTriggerAsset: 'SOL' } });
  assert.equal(ui.element('reserve-value').textContent, 'Loading…');
  assert.match(ui.element('funding-detail').textContent, /configured native SOL reserve/);
  assert.match(ui.element('compound-detail').textContent, /configured native SOL reserve/);
  const html = await readFile(new URL('../public/control.html', import.meta.url), 'utf8');
  assert.match(html, /<dd id="reserve-value">Loading…<\/dd>/);
});

test('an actively trading positions-only bin shows monitoring while its initial resize waits', async () => {
  const ui = await makeUI({ running: true, walletFundingActivated: false,
    config: { walletFundingLimit: 'positions_only' },
    lastAction: { event: 'hold', reason: 'active_funded_bin' } });
  assert.equal(ui.element('status-label').textContent, 'Running');
  assert.match(ui.element('status-detail').textContent, /Range changes wait for price to leave; eligible fees are checked separately/);
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.element('stop-button').disabled, false);
  ui.status.lastAction = { event: 'execute' }; await ui.poll();
  assert.equal(ui.element('status-label').textContent, 'Preparing positions');
});

const DEMO_MODE_ID = '00000000-0000-4000-8000-000000000111';

function manualUIStatus(changes = {}) {
  const positionAddress = demoPosition(0).address;
  return { running: true, workerMode: 'LIVE', manualActiveCapable: true, activeModeCapable: true,
    config: { walletFundingLimit: 'positions_only', bins: 2, activeModeDefaultsVersion: 1 },
    portfolio: { fundingPolicy: 'positions_only', selections: [{ pool: demoPool(0), positionAddress }] },
    positionStatuses: [{ positionAddress, phase: 'ready', paused: false, pending: false, staged: false,
      activeMode: { id: DEMO_MODE_ID, enabled: false, revision: 1 } }], ...changes };
}

function edgeUIStatus(changes = {}) {
  const initial = manualUIStatus({ running: false, ...changes });
  initial.config.edgeModeDefaultsVersion = 4;
  initial.positionStatuses[0].edgeMode = { id: '00000000-0000-4000-8000-000000000211', enabled: false, width: 5, revision: 1,
    strategyVersion: 4, targetPolicy: 'post-swap-center', distribution: 'equal-value', movement: 'recenter' };
  return initial;
}

function tabFixture() {
  const first = { ...demoPosition(0), amountXRaw: '1250000', amountYRaw: '2000000000', liquidityUsdMicro: '123456789',
    liquidityValuationAvailable: true, liquidityValuedAt: '2026-11-19T19:00:00Z' };
  const second = { ...first, address: 'B'.repeat(33), amountXRaw: '3000000', amountYRaw: '4000000000', liquidityUsdMicro: '250000000' };
  const initial = { running: false, canSelectPool: true, activeModeCapable: true, edgeModeCapable: true,
    config: { walletFundingLimit: 'positions_only', bins: 5, positionSettingsVersion: 1, activeModeDefaultsVersion: 1, edgeModeDefaultsVersion: 4 },
    portfolio: { fundingPolicy: 'positions_only', selections: [first, second].map(item => ({ pool: item.pool, positionAddress: item.address })) },
    positionStatuses: [first, second].map((item, index) => ({ positionAddress: item.address, paused: false, pending: false, staged: false,
      bins: index ? 10 : 3, binsRevision: index ? 7 : 2,
      activeMode: { id: `00000000-0000-4000-8000-00000000010${index}`, enabled: index === 0, revision: 1 },
      edgeMode: { id: `00000000-0000-4000-8000-00000000020${index}`, enabled: index === 1, width: 20, revision: 1,
        strategyVersion: 4, targetPolicy: 'post-swap-center', distribution: 'equal-value', movement: 'recenter' } })) };
  const discovery = { owner: 'PUBLIC_WALLET_ADDRESS', complete: true, nativeLamports: '1000000000', scannedAt: '2026-11-19T19:00:00Z', positions: [first, second] };
  return { first, second, initial, discovery };
}

test('position tabs distinguish two positions in the same pool and display each own liquidity', async () => {
  const f = tabFixture(), ui = await makeUI(f.initial, { discovery: f.discovery }); await ui.settle();
  assert.deepEqual(ui.element('position-tabs').children.map(item => item.textContent), ['Tab 1', 'Tab 2']);
  assert.equal(ui.element('portfolio-statuses').children[0].hidden, false);
  assert.equal(ui.element('portfolio-statuses').children[1].hidden, true);
  const firstValue = ui.element('position-tab-selectors').children[0].children.find(item => item.className === 'setting-detail tab-liquidity').textContent;
  assert.match(firstValue, /\$123\.46/); assert.match(firstValue, /1\.25 TOKEN0 \+ 2 SOL/); assert.match(firstValue, /Excludes unclaimed fees/);
  assert.equal(ui.tabSelector().children.find(item => item.value === f.second.address).disabled, true, 'one LP cannot occupy two tabs');
  await ui.tab(1);
  assert.equal(ui.element('portfolio-statuses').children[0].hidden, true);
  assert.equal(ui.element('portfolio-statuses').children[1].hidden, false);
  assert.equal(ui.tabSelector().value, f.second.address);
  assert.match(ui.element('position-tab-selectors').children[0].children.find(item => item.className === 'setting-detail tab-liquidity').textContent, /\$250\.00/);
  assert.equal(ui.requests.some(item => item.path === '/api/start'), false);
  await ui.poll(); assert.equal(ui.tabSelector().value, f.second.address, 'polls keep the active tab bound to its LP address');
});

test('Tab 2 can select a second LP in the same pool and Save commits both without starting', async () => {
  const f = tabFixture(); f.initial.portfolio.selections.pop(); f.initial.positionStatuses.pop();
  const ui = await makeUI(f.initial, { discovery: f.discovery,
    onPortfolioSelect(status, request) {
      const body = JSON.parse(request.body); assert.equal(body.selections.length, 2);
      assert.equal(new Set(body.selections.map(item => item.poolAddress)).size, 1);
      assert.equal(new Set(body.selections.map(item => item.positionAddress)).size, 2);
      status.portfolio.selections = body.selections.map(item => ({ pool: f.first.pool, positionAddress: item.positionAddress }));
    } }); await ui.settle();
  await ui.chooseTabPosition(1, f.second.address);
  assert.equal(ui.element('portfolio-save').disabled, false);
  assert.equal(ui.element('start-button').disabled, true);
  await ui.poll(); assert.equal(ui.tabSelector().value, f.second.address);
  await ui.click('portfolio-save');
  assert.equal(ui.requests.filter(item => item.path === '/api/portfolio/select').length, 1);
  assert.equal(ui.requests.some(item => item.path === '/api/start'), false);
  assert.equal(ui.tabSelector().value, f.second.address);
});

test('per-position bin saves affect only the chosen LP and Edge widths stay independent', async () => {
  const f = tabFixture(), ui = await makeUI(f.initial, { discovery: f.discovery }); await ui.settle();
  assert.equal(ui.element('legacy-bins-value').hidden, true); assert.equal(ui.element('legacy-bins-editor').hidden, true);
  assert.equal(ui.positionBinControl(0).children[1].value, '3');
  assert.equal(ui.positionBinControl(1).children[1].disabled, true);
  await ui.selectPositionBins(5, 0);
  assert.equal(ui.element('start-button').disabled, true);
  await ui.savePositionBins(0);
  const request = ui.requests.find(item => item.path === '/api/positions/settings');
  assert.deepEqual(JSON.parse(request.body), { positionAddress: f.first.address, bins: 5, expectedRevision: 2 });
  assert.equal(ui.status.positionStatuses[0].bins, 5);
  assert.equal(ui.status.positionStatuses[1].bins, 10); assert.equal(ui.status.positionStatuses[1].edgeMode.width, 20);
  assert.equal(ui.requests.some(item => item.path === '/api/settings' || item.path === '/api/start'), false);
  await ui.tab(1); await ui.selectPositionBins(50, 1); await ui.savePositionBins(1);
  assert.equal(ui.requests.filter(item => item.path === '/api/positions/settings').length, 1, 'forced inactive bin events cannot edit Edge position settings');
});

test('tab position and bin edits remain blocked while running or pending, with token fallback for unknown USD', async () => {
  for (const changes of [{ running: true }, { pending: true }]) {
    const f = tabFixture(); Object.assign(f.initial, changes);
    const ui = await makeUI(f.initial);
    assert.equal(ui.tabSelector().disabled, true);
    assert.equal(ui.positionBinControl(0).children[1].disabled, true);
    await ui.chooseTabPosition(0, f.second.address); await ui.selectPositionBins(50); await ui.savePositionBins();
    assert.equal(ui.requests.some(item => item.path === '/api/positions/settings' || item.path === '/api/portfolio/select' || item.path === '/api/start'), false);
  }
  const f = tabFixture(); f.discovery.positions[0].liquidityValuationAvailable = false; f.discovery.positions[0].liquidityUsdMicro = null;
  const ui = await makeUI(f.initial, { discovery: f.discovery }); await ui.settle();
  const value = ui.element('position-tab-selectors').children[0].children.find(item => item.className === 'setting-detail tab-liquidity').textContent;
  assert.match(value, /USD estimate unavailable/); assert.match(value, /1\.25 TOKEN0 \+ 2 SOL/); assert.doesNotMatch(value, /\$0/);
});

test('unconfirmed per-position bin save keeps its draft and blocks Start without touching another tab', async () => {
  const f = tabFixture(), ui = await makeUI(f.initial, { discovery: f.discovery,
    onPositionSettings() { /* Deliberately return unchanged public status. */ } }); await ui.settle();
  await ui.selectPositionBins(15); await ui.savePositionBins();
  assert.equal(ui.positionBinControl(0).children[1].value, '15');
  assert.match(ui.element('portfolio-statuses').children[0].children.find(item => item.className === 'setting-detail position-bin-feedback').textContent, /could not be confirmed/);
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.status.positionStatuses[1].bins, 10); assert.equal(ui.status.positionStatuses[1].edgeMode.width, 20);
  assert.equal(ui.requests.some(item => item.path === '/api/start'), false);
});

test('running tabs display the last verified scan value from public status without a new wallet scan', async () => {
  const f = tabFixture(); f.initial.running = true;
  Object.assign(f.initial.positionStatuses[0], f.first, { positionAddress: f.first.address, liquidityScannedAt: '2026-11-19T19:00:00Z' });
  const ui = await makeUI(f.initial);
  const value = ui.element('position-tab-selectors').children[0].children.find(item => item.className === 'setting-detail tab-liquidity').textContent;
  assert.match(value, /\$123\.46/); assert.match(value, /snapshot/);
  assert.match(ui.element('portfolio-statuses').children[0].children.find(item => item.className === 'setting-detail selected-position-liquidity').textContent, /1\.25 TOKEN0 \+ 2 SOL/);
  assert.equal(ui.requests.some(item => item.path === '/api/positions/discover' || item.path === '/api/start'), false);
});

const confirmedCompoundReceipt = (changes = {}) => ({ signature: '3'.repeat(88), at: '2026-11-19T21:20:03Z',
  feeXRaw: '12345', feeYRaw: '176000000', solFeeUsdMicro: '12818000', totalFeeUsdMicro: '24000000', ...changes });
const compoundReceiptText = (ui, index = 0) => ui.element('portfolio-statuses').children[index].children
  .find(item => item.className === 'setting-detail position-compound-receipt').textContent;
const compoundReceiptLink = (ui, index = 0) => ui.element('portfolio-statuses').children[index].children
  .find(item => item.className === 'setting-detail position-compound-transaction');

test('leftover queues belong to their LP tab and explain automatic batching without starting trades', async () => {
  const f = tabFixture(); f.initial.config.positionResidualTrackingVersion = 1;
  f.initial.running = true; f.initial.positionResidualCapable = true;
  f.initial.positionStatuses[0].positionLeftovers = { xRaw: '1000000', yRaw: '2000000000' };
  const ui = await makeUI(f.initial);
  const note = index => ui.element('portfolio-statuses').children[index].children.find(item => item.className === 'setting-detail position-leftovers').textContent;
  assert.match(note(0), /Verified leftovers queued for this position: 1 .* \+ 2 /);
  assert.match(note(1), /Verified leftovers queued for this position: 0 .* \+ 0 /);
  assert.match(note(0), /next Active-bin or Edge-range rebalance or qualifying fee compounding/);
  assert.match(note(0), /Unverified wallet balances stay excluded/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  ui.status.running = true; ui.status.positionResidualCapable = false; await ui.poll();
  assert.match(note(0), /restarting this older worker/);
});

test('confirmed automatic compounding belongs to its LP tab and links only its confirmed transaction', async () => {
  const f = tabFixture(); f.initial.running = true;
  f.initial.positionStatuses[0].lastCompound = confirmedCompoundReceipt();
  const ui = await makeUI(f.initial);
  assert.match(compoundReceiptText(ui), /Last automatic compounding:.*SOL fees \$12\.82; both fee assets reinvested/);
  assert.match(compoundReceiptText(ui, 1), /No confirmed automatic compounding recorded yet/);
  assert.equal(compoundReceiptLink(ui).href, `https://solscan.io/tx/${'3'.repeat(88)}`);
  assert.equal(compoundReceiptLink(ui).rel, 'noopener noreferrer');
  assert.equal(compoundReceiptLink(ui, 1), undefined);
  await ui.tab(1);
  assert.match(compoundReceiptText(ui, 1), /No confirmed automatic compounding recorded yet/);
  ui.status.positionStatuses[1].lastCompound = confirmedCompoundReceipt({ signature: '4'.repeat(88), solFeeUsdMicro: '13086000' });
  await ui.poll();
  assert.match(compoundReceiptText(ui, 1), /SOL fees \$13\.09/);
  assert.equal(compoundReceiptLink(ui, 1).href, `https://solscan.io/tx/${'4'.repeat(88)}`);
  assert.match(compoundReceiptText(ui), /SOL fees \$12\.82/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('pending and failed actions never create a confirmed automatic compounding receipt', async () => {
  for (const action of [{ event: 'pending_confirmation', signature: '3'.repeat(88) },
    { event: 'transaction_failed', signature: '3'.repeat(88) }, { event: 'execute', claimsFees: true, signature: '3'.repeat(88) }]) {
    const initial = equalActiveUIStatus({ lastAction: action, pending: action.event === 'pending_confirmation' });
    const ui = await makeUI(initial);
    assert.match(compoundReceiptText(ui), /No confirmed automatic compounding recorded yet/);
    assert.equal(compoundReceiptLink(ui), undefined);
    assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  }
  const initial = equalActiveUIStatus({ lastAction: { event: 'pending_confirmation', signature: '4'.repeat(88) }, pending: true });
  initial.positionStatuses[0].lastCompound = confirmedCompoundReceipt();
  const ui = await makeUI(initial);
  assert.equal(compoundReceiptLink(ui).href, `https://solscan.io/tx/${'3'.repeat(88)}`, 'a later pending action does not replace the earlier confirmed receipt');
});

test('malformed or explicitly unconfirmed receipts cannot render a successful compounding or unsafe link', async () => {
  for (const changes of [{ status: 'submitted' }, { pending: true }, { error: 'failed' },
    { signature: 'javascript:alert(1)' }, { at: 'invalid date' }, { feeYRaw: '-1' },
    { feeXRaw: '0', feeYRaw: '0' }, { solFeeUsdMicro: 'not a number' }, { totalFeeUsdMicro: '1' }]) {
    const initial = equalActiveUIStatus(); initial.positionStatuses[0].lastCompound = confirmedCompoundReceipt(changes);
    const ui = await makeUI(initial);
    assert.match(compoundReceiptText(ui), /No confirmed automatic compounding recorded yet/);
    assert.equal(compoundReceiptLink(ui), undefined);
  }
});

test('compounding explains wallet rounding leftovers and marks scanned liquidity as cached', async () => {
  const initial = equalActiveUIStatus();
  Object.assign(initial.positionStatuses[0], demoPosition(0), { positionAddress: demoPosition(0).address,
    amountXRaw: '1000000', amountYRaw: '2000000000', liquidityValuationAvailable: true,
    liquidityUsdMicro: '100000000', liquidityScannedAt: '2026-11-19T21:00:00Z' });
  const ui = await makeUI(initial);
  assert.match(ui.element('compound-detail').textContent, /Small swap or rounding leftovers can remain in the wallet/);
  assert.match(ui.element('compound-detail').textContent, /0\.05 SOL reserve stays protected/);
  const value = ui.element('portfolio-statuses').children[0].children.find(item => item.className === 'setting-detail selected-position-liquidity').textContent;
  assert.match(value, /snapshot.*Last scan only; not a live balance/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('edge controls render OFF with five bins and the exact selectable widths without creating authorizations', async () => {
  const ui = await makeUI(edgeUIStatus());
  assert.equal(ui.edgeToggle().checked, false); assert.equal(ui.edgeSelect().value, '5');
  assert.equal(ui.edgeToggle().disabled, false); assert.equal(ui.edgeSelect().disabled, true);
  assert.deepEqual(ui.edgeSelect().children.map(child => Number(child.value)), NORMAL_BIN_WIDTHS.filter(width => width >= 5));
  assert.match(ui.edgeFeedback(), /OFF — adjacent-bin strategy/);
  await ui.poll();
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('current thirty-bin Edge mode describes a full recenter and the feasible even-width center', async () => {
  const initial = edgeUIStatus({ running: true, edgeModeCapable: true });
  Object.assign(initial.positionStatuses[0].edgeMode, { enabled: true, width: 30 });
  const ui = await makeUI(initial);
  assert.match(ui.edgeFeedback(), /ON — recentering the full range at the outer 20%/);
  const row = ui.element('portfolio-statuses').children[0];
  const notice = row.children.find(item => item.className?.includes('edge-mode-notice')).textContent;
  assert.match(notice, /30 target bins: recenter the entire range around the active bin.*first or last 6 bins/);
  assert.match(notice, /inner zone is bins 7–24/);
  assert.match(notice, /one of the two middle bins: 14 bins on one side and 15 on the other/);
  assert.match(notice, /same total bin count.*equal current dollar value per bin/);
  assert.match(notice, /center uses the active price after the bot’s balancing conversion/);
  assert.doesNotMatch(notice, /move the window one bin|slides the window/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('odd Edge width describes equal counts on both sides of the active bin', async () => {
  const initial = edgeUIStatus(); initial.positionStatuses[0].edgeMode.enabled = true;
  const ui = await makeUI(initial);
  const notice = ui.element('portfolio-statuses').children[0].children.find(item => item.className?.includes('edge-mode-notice')).textContent;
  assert.match(notice, /first or last 1 bin/);
  assert.match(notice, /active bin has 2 bins below and 2 above/);
  assert.match(notice, /center uses the active price after the bot’s balancing conversion/);
  assert.doesNotMatch(notice, /two middle bins/);
});

test('every Edge width describes preparation one bin before the outer twenty-percent boundary', async () => {
  for (const width of NORMAL_BIN_WIDTHS.filter(count => count >= 5)) {
    const initial = edgeUIStatus();
    Object.assign(initial.positionStatuses[0].edgeMode, { enabled: true, width });
    const ui = await makeUI(initial);
    const notice = ui.element('portfolio-statuses').children[0].children.find(item => item.className?.includes('edge-mode-notice')).textContent;
    const outer = Math.ceil(width / 5);
    assert.ok(notice.includes(`Prepares account details at bins ${outer + 1} and ${width - outer}, one bin before either edge`), `${width}-bin preparation`);
    assert.match(notice, /final amounts and safety checks refresh at the edge/);
    assert.doesNotMatch(notice, /instantly|same second|ready to trade|guaranteed/);
    assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  }
});

test('early Edge preparation events remain Running and describe preparation without a funded action', async () => {
  const cases = [
    ['edge_range_prepared', 'Edge account details prepared', 'Account details prepared one bin before the outer 20% boundary. Final amounts and safety checks refresh at the edge.'],
    ['edge_range_preparation_wait', 'Early preparation deferred', 'Early preparation is unavailable; monitoring continues with fresh checks at the edge.'],
    ['edge_range_preparation_cleared', 'Early preparation cleared', 'Price left the preparation zone; monitoring the current range.'],
  ];
  for (const [event, label, message] of cases) {
    const initial = edgeUIStatus({ running: true, edgeModeCapable: true, walletFundingActivated: false,
      lastAction: { event, message } });
    initial.positionStatuses[0].edgeMode.enabled = true;
    const ui = await makeUI(initial);
    assert.equal(ui.element('status-label').textContent, 'Running');
    assert.equal(ui.element('status').dataset.state, 'running');
    assert.equal(ui.element('last-action').textContent, label);
    assert.equal(ui.element('status-detail').textContent, message);
    assert.equal(ui.element('start-button').disabled, true); assert.equal(ui.element('stop-button').disabled, false);
    assert.equal(ui.requests.some(request => request.method === 'POST'), false);
    delete ui.status.lastAction.message; await ui.poll();
    assert.equal(ui.element('status-detail').textContent, message, 'known event has a fixed fallback message');
    ui.status.pending = true; await ui.poll();
    assert.equal(ui.element('status-detail').textContent, 'Waiting for transaction confirmation.');
    ui.status.pending = false; ui.status.running = false; await ui.poll();
    assert.equal(ui.element('status-label').textContent, 'Stopped');
    assert.doesNotMatch(ui.element('status-detail').textContent, /Account details prepared|Early preparation|preparation zone/);
  }
});

test('historic preparation does not describe current readiness after Edge is OFF or its selected policy changes', async () => {
  const message = 'Account details prepared one bin before the outer 20% boundary. Final amounts and safety checks refresh at the edge.';
  const initial = edgeUIStatus({ running: true, edgeModeCapable: true, walletFundingActivated: true,
    lastAction: { event: 'edge_range_prepared', message } });
  initial.positionStatuses[0].edgeMode.enabled = true;
  const ui = await makeUI(initial);
  assert.equal(ui.element('status-detail').textContent, message);
  for (const change of [
    mode => { mode.enabled = false; },
    mode => { mode.enabled = true; mode.strategyVersion = 3; },
    mode => { mode.strategyVersion = 4; mode.targetPolicy = 'source-center'; },
  ]) {
    change(ui.status.positionStatuses[0].edgeMode); await ui.poll();
    assert.equal(ui.element('status-label').textContent, 'Running');
    assert.equal(ui.element('status-detail').textContent, 'The bot is monitoring and managing your selected LP positions.');
    assert.equal(ui.element('last-action').textContent, 'Edge account details prepared', 'historical action remains visible');
  }
  Object.assign(ui.status.positionStatuses[0].edgeMode, { strategyVersion: 4, targetPolicy: 'post-swap-center' });
  ui.status.portfolio.selections = []; await ui.poll();
  assert.equal(ui.element('status-detail').textContent, 'The bot is monitoring and managing your selected LP positions.');
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('older dashboards cannot claim recentering is loaded or edit Edge presets', async () => {
  const initial = edgeUIStatus(); initial.config.edgeModeDefaultsVersion = 2;
  Object.assign(initial.positionStatuses[0].edgeMode, { enabled: true, strategyVersion: 2, movement: 'one-bin' });
  const ui = await makeUI(initial);
  assert.match(ui.edgeFeedback(), /Restart the local dashboard to load Edge-range recentering/);
  assert.match(ui.element('edge-mode-default-detail').textContent, /Restart.*load Edge-range recentering/);
  assert.doesNotMatch(ui.edgeFeedback(), /ON — recentering/);
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.edgeSelect().disabled, true);
  assert.equal(ui.edgeToggle().disabled, false, 'OFF still cancels a legacy setting');
  await ui.toggleEdge(false);
  assert.equal(ui.edgeToggle().checked, false);
  assert.equal(ui.requests.filter(request => request.method === 'POST').length, 1);
});

test('a version-three dashboard cannot claim post-swap centering support and still permits OFF', async () => {
  const initial = edgeUIStatus(); initial.config.edgeModeDefaultsVersion = 3;
  Object.assign(initial.positionStatuses[0].edgeMode, { enabled: true, strategyVersion: 3, movement: 'recenter' });
  delete initial.positionStatuses[0].edgeMode.targetPolicy;
  const ui = await makeUI(initial);
  assert.match(ui.edgeFeedback(), /Restart the local dashboard/);
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.edgeSelect().disabled, true);
  assert.equal(ui.edgeToggle().disabled, false);
  await ui.toggleEdge(false);
  assert.equal(ui.edgeToggle().checked, false);
  assert.equal(ui.requests.some(request => request.path === '/api/start'), false);
});

test('pre-swap or missing center policies never masquerade as current Edge settings', async () => {
  for (const policy of [
    { strategyVersion: 3, targetPolicy: undefined },
    { strategyVersion: 4, targetPolicy: undefined },
    { strategyVersion: 4, targetPolicy: 'source-center' },
  ]) for (const pending of [false, true]) {
    const initial = edgeUIStatus({ pending, canReconcilePending: pending });
    Object.assign(initial.positionStatuses[0].edgeMode, { enabled: true, ...policy });
    const ui = await makeUI(initial);
    assert.equal(ui.element('start-button').disabled, !pending);
    assert.equal(ui.edgeToggle().disabled, false);
    assert.match(ui.edgeFeedback(), /Legacy Edge mode saved/);
    assert.doesNotMatch(ui.edgeFeedback(), /ON — recentering the full range/);
    assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  }
});

test('legacy selected Edge blocks a normal Start but preserves pending reconciliation and OFF', async () => {
  for (const pending of [false, true]) {
    const initial = edgeUIStatus({ pending, canReconcilePending: pending });
    Object.assign(initial.positionStatuses[0].edgeMode, { enabled: true, strategyVersion: 2, movement: 'one-bin' });
    const ui = await makeUI(initial);
    assert.equal(ui.element('start-button').disabled, !pending);
    assert.equal(ui.edgeToggle().disabled, false);
    assert.match(ui.edgeFeedback(), /Legacy Edge mode saved/);
    assert.match(ui.element('portfolio-statuses').children[0].children.find(item => item.className?.includes('edge-mode-notice')).textContent,
      /previous movement rule/);
    assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  }
});

test('a current recenter setting on an older live worker is shown as saved rather than active', async () => {
  const initial = edgeUIStatus({ running: true, edgeModeCapable: false });
  initial.positionStatuses[0].edgeMode.enabled = true;
  const ui = await makeUI(initial);
  assert.match(ui.edgeFeedback(), /ON — recentering saved; stop the older worker/);
  assert.doesNotMatch(ui.edgeFeedback(), /ON — recentering the full range/);
  assert.equal(ui.element('stop-button').disabled, false);
});

test('Edge ON cannot accept an older movement policy returned by a server', async () => {
  const ui = await makeUI(edgeUIStatus(), { onEdgeMode: async (status, options) => {
    const body = JSON.parse(options.body), target = status.positionStatuses[0];
    Object.assign(target.edgeMode, { enabled: body.enabled, revision: 2, strategyVersion: 2, movement: 'one-bin' });
    target.activeMode.enabled = false;
  } });
  await ui.toggleEdge(true);
  assert.match(ui.edgeFeedback(), /server did not confirm the recentering strategy/);
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.requests.some(request => request.path === '/api/start'), false);
});

test('Edge ON requires the server to confirm post-swap centering rather than only the version number', async () => {
  const ui = await makeUI(edgeUIStatus(), { onEdgeMode: async (status, options) => {
    const body = JSON.parse(options.body), target = status.positionStatuses[0];
    Object.assign(target.edgeMode, { enabled: body.enabled, revision: 2, strategyVersion: 4, movement: 'recenter' });
    delete target.edgeMode.targetPolicy;
    target.activeMode.enabled = false;
  } });
  await ui.toggleEdge(true);
  assert.match(ui.edgeFeedback(), /server did not confirm the recentering strategy/);
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.requests.some(request => request.path === '/api/start'), false);
});

test('all Edge positions disable the inactive standard target and irrelevant drafts do not block Start', async () => {
  const initial = edgeUIStatus();
  initial.positionStatuses[0].edgeMode = { ...initial.positionStatuses[0].edgeMode, enabled: true, width: 30 };
  const ui = await makeUI(initial);
  assert.equal(ui.element('bins-select').disabled, true);
  assert.equal(ui.element('bins-save').disabled, true);
  assert.equal(ui.element('bins-value').textContent, 'Not used in Edge-range mode');
  assert.match(ui.element('bins-help').textContent, /every selected position uses its Edge-range bin selector/);
  assert.match(ui.element('portfolio-statuses').children[0].children.find(item => item.className?.includes('effective-strategy')).textContent,
    /Edge-range mode · 30 target bins/);
  await ui.select(5);
  assert.equal(ui.element('bins-select').value, '2', 'an irrelevant standard draft is discarded');
  assert.equal(ui.element('start-button').disabled, false);
  await ui.click('bins-save');
  assert.equal(ui.requests.some(request => request.path === '/api/settings'), false);
  ui.status.config.bins = undefined; await ui.poll();
  assert.equal(ui.element('start-button').disabled, false, 'missing inactive standard metadata does not override a known Edge target');
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('switching the final standard position to Edge discards only its unsaved standard draft and OFF restores the saved target', async () => {
  const ui = await makeUI(edgeUIStatus());
  await ui.select(5);
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.edgeToggle().disabled, false, 'an unrelated main draft cannot block choosing Edge');
  await ui.toggleEdge(true);
  assert.equal(ui.element('bins-select').value, '2');
  assert.equal(ui.element('bins-select').disabled, true);
  assert.equal(ui.element('start-button').disabled, false);
  await ui.toggleEdge(false);
  assert.equal(ui.element('bins-select').disabled, false);
  assert.equal(ui.element('bins-select').value, '2');
  assert.equal(ui.element('bins-value').textContent, '2 target bins');
  assert.equal(ui.element('start-button').disabled, false);
  assert.equal(ui.requests.some(request => ['/api/settings', '/api/start'].includes(request.path)), false);
});

test('mixed modes scope the standard target to non-Edge pools and display each selected target separately', async () => {
  const initial = edgeUIStatus();
  initial.positionStatuses[0].edgeMode = { ...initial.positionStatuses[0].edgeMode, enabled: true, width: 20 };
  initial.portfolio.selections.push({ pool: demoPool(1), positionAddress: demoPosition(1).address });
  initial.positionStatuses.push({ positionAddress: demoPosition(1).address, phase: 'ready',
    activeMode: { id: DEMO_MODE_ID, enabled: true, revision: 1 },
    edgeMode: { id: '00000000-0000-4000-8000-000000000212', enabled: false, width: 10, revision: 1 } });
  const ui = await makeUI(initial);
  assert.equal(ui.element('bins-select').disabled, false);
  assert.match(ui.element('bins-policy').textContent, /Applies only to TOKEN1 \/ SOL/);
  assert.doesNotMatch(ui.element('bins-policy').textContent, /TOKEN0/);
  const summaries = ui.element('portfolio-statuses').children.map(row => row.children.find(item => item.className?.includes('effective-strategy')).textContent);
  assert.match(summaries[0], /Edge-range mode · 20 target bins/);
  assert.match(summaries[1], /Active-bin mode · 2 target bins/);
  assert.equal(ui.edgeSelect(0).disabled, false); assert.equal(ui.edgeSelect(1).disabled, true);
  await ui.select(5); assert.equal(ui.element('start-button').disabled, true);
  await ui.click('bins-save');
  assert.equal(ui.status.positionStatuses[0].edgeMode.width, 20);
  assert.equal(ui.element('start-button').disabled, false);
});

test('Active mode uses the standard multi-asset width while inactive Edge text describes only a saved preset', async () => {
  const initial = edgeUIStatus(); initial.positionStatuses[0].activeMode.enabled = true;
  const ui = await makeUI(initial);
  assert.equal(ui.element('bins-select').disabled, false);
  assert.match(ui.element('bins-policy').textContent, /using both LP assets when available/);
  assert.doesNotMatch(ui.element('bins-policy').textContent, /assigned to the larger-value asset/);
  const row = ui.element('portfolio-statuses').children[0];
  assert.match(row.children.find(item => item.className?.includes('edge-mode-notice')).textContent, /Saved preset: 5 bins.*Turn Edge-range mode ON/);
  assert.doesNotMatch(row.children.find(item => item.className?.includes('edge-mode-notice')).textContent, /funded bins|move the window/);
});

function equalActiveUIStatus(changes = {}) {
  const initial = edgeUIStatus({ running: true, activeEqualCapable: true, ...changes });
  Object.assign(initial.config, { bins: 5, activeEqualPolicyVersion: 1, compoundTriggerAsset: 'SOL', minReserveLamports: '50000000' });
  initial.positionStatuses[0].activeMode = { ...initial.positionStatuses[0].activeMode, enabled: true,
    strategyVersion: 5, distribution: 'equal-value', activeConversionPolicy: 'full' };
  return initial;
}

function shiftActiveUIStatus(changes = {}) {
  const initial = equalActiveUIStatus({ activeShiftCapable: true, ...changes });
  Object.assign(initial.config, { activeEqualPolicyVersion: 2, activeShiftPolicyVersion: 1 });
  Object.assign(initial.positionStatuses[0].activeMode, { strategyVersion: 6, movement: 'minimal-shift', targetPolicy: 'post-swap-edge' });
  return initial;
}

function recycleActiveUIStatus(changes = {}) {
  const initial = shiftActiveUIStatus({ activeRecycleCapable: true, ...changes });
  initial.config.activeRecyclePolicyVersion = 1;
  Object.assign(initial.positionStatuses[0].activeMode, { strategyVersion: 7, distribution: 'spot', movement: 'bin-recycle',
    targetPolicy: 'one-bin-step', activeConversionPolicy: 'recycled-only', feeDistribution: 'spot' });
  return initial;
}

function noSwapActiveUIStatus(changes = {}) {
  const initial = recycleActiveUIStatus({ activeFeePolicyCapable: true, ...changes });
  initial.config.activeFeePolicyVersion = 1;
  Object.assign(initial.positionStatuses[0].activeMode, { strategyVersion: 8,
    feeReinvestmentPolicy: 'no-swap-compatible', combinedFeeThresholdUsdMicro: '20000000' });
  return initial;
}

const activeNotice = ui => ui.element('portfolio-statuses').children[0].children.find(item => item.className?.includes('active-mode-notice')).textContent;

test('fee handling OFF overrides the Active v8 threshold and leaves all fee funds untouched in the UI', async () => {
  const initial = noSwapActiveUIStatus({ feeManagementCapable: true });
  Object.assign(initial.config, { manageFees: false, feeManagementPolicyVersion: 1, positionResidualTrackingVersion: 1 });
  initial.positionStatuses[0].positionLeftovers = { xRaw: '1000000', yRaw: '2000000000' };
  const ui = await makeUI(initial);
  assert.equal(ui.element('compound-value').textContent, 'Off — fees stay unclaimed');
  assert.match(ui.element('compound-detail').textContent, /Earned fees remain unclaimed.*previously claimed amounts are not automatically reinvested/);
  assert.match(activeNotice(ui), /Automatic fee claiming and reinvestment are OFF/);
  assert.match(activeNotice(ui), /without the previous extra wait; transaction checks and RPC backoffs still apply/);
  assert.doesNotMatch(activeNotice(ui), /at least \$20|SOL fees are strictly above|fees are claimed|Spot deposits add/);
  assert.match(ui.element('funding-value').textContent, /principal; fees left unclaimed/);
  assert.match(ui.element('bins-policy').textContent, /fee claiming and reinvestment are OFF/);
  const queue = ui.element('portfolio-statuses').children[0].children.find(item => item.className === 'setting-detail position-leftovers').textContent;
  assert.match(queue, /Verified own funds held.*wallet amounts stay held/);
  assert.doesNotMatch(queue, /next.*rebalance|Spot to|without.*threshold/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('fee handling OFF overrides Edge and adjacent fee copy without changing Edge geometry', async () => {
  const f = tabFixture(); Object.assign(f.initial.config, { manageFees: false, feeManagementPolicyVersion: 1 });
  Object.assign(f.initial, { running: true, feeManagementCapable: true });
  f.initial.positionStatuses[0].activeMode.enabled = false;
  const ui = await makeUI(f.initial, { discovery: f.discovery }); await ui.settle();
  assert.equal(ui.element('compound-value').textContent, 'Off — fees stay unclaimed');
  const edgeNotice = ui.element('portfolio-statuses').children[1].children.find(item => item.className?.includes('edge-mode-notice')).textContent;
  assert.match(edgeNotice, /20 target bins: recenter the entire range.*first or last 4 bins/);
  assert.match(edgeNotice, /Automatic fee claiming and reinvestment are OFF/);
  assert.doesNotMatch(edgeNotice, /SOL fees exceed|earned fee assets/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('fee handling OFF hides historical Active v5, v6 and v7 fee triggers', async () => {
  for (const makeInitial of [equalActiveUIStatus, shiftActiveUIStatus, recycleActiveUIStatus]) {
    const initial = makeInitial({ feeManagementCapable: true }); initial.config.manageFees = false;
    const ui = await makeUI(initial);
    assert.match(activeNotice(ui), /Automatic fee claiming and reinvestment are OFF/);
    assert.doesNotMatch(activeNotice(ui), /Qualifying SOL fees|SOL fees are strictly above|leftovers join the next/);
    assert.equal(ui.element('compound-value').textContent, 'Off — fees stay unclaimed');
    assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  }
});

test('fee handling OFF labels old confirmed transactions as historical while preserving their links', async () => {
  for (const receipt of [confirmedCompoundReceipt(), confirmedCompoundReceipt({ strategyVersion: 8, feeReinvestmentPolicy: 'no-swap-compatible' })]) {
    const initial = noSwapActiveUIStatus({ feeManagementCapable: true }); initial.config.manageFees = false;
    initial.positionStatuses[0].lastCompound = receipt;
    const ui = await makeUI(initial);
    assert.match(compoundReceiptText(ui), /Historical automatic fee transaction:.*predates the current OFF setting/);
    assert.doesNotMatch(compoundReceiptText(ui), /both fee assets reinvested|remaining amounts stay queued/);
    assert.equal(compoundReceiptLink(ui).href, `https://solscan.io/tx/${receipt.signature}`);
    assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  }
});

test('an older running worker cannot be labelled as already honoring fee management OFF', async () => {
  for (const capability of [false, undefined]) {
    const initial = noSwapActiveUIStatus({ feeManagementCapable: capability }); initial.config.manageFees = false;
    const ui = await makeUI(initial);
    assert.match(ui.element('compound-value').textContent, /OFF saved; restart the older worker to apply/);
    assert.match(ui.element('compound-detail').textContent, /older worker has not loaded the setting.*Stop Bot.*Start Bot/);
    assert.match(ui.modeFeedback(), /OFF is saved; stop and restart the older worker/);
    assert.doesNotMatch(activeNotice(ui), /reinvestment are OFF\./);
    assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  }
});

test('the stopped dashboard displays fee management OFF without starting or claiming', async () => {
  const initial = noSwapActiveUIStatus({ running: false, feeManagementCapable: false }); initial.config.manageFees = false;
  const ui = await makeUI(initial);
  assert.equal(ui.element('compound-value').textContent, 'Off — fees stay unclaimed');
  assert.match(activeNotice(ui), /Earned fees remain unclaimed/);
  assert.doesNotMatch(ui.element('compound-detail').textContent, /older worker has not loaded/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('Active v8 claims at the combined $20 threshold and uses compatible inactive Spot deposits without swaps', async () => {
  const initial = noSwapActiveUIStatus(); initial.config.compoundThresholdUsdcMicro = null;
  const ui = await makeUI(initial), notice = activeNotice(ui), detail = ui.element('compound-detail').textContent;
  assert.match(notice, /combined accrued fees from both assets reach at least \$20.*all accrued fees are claimed/);
  assert.match(notice, /token X above the active bin and token Y below it.*active bin is excluded/);
  assert.match(notice, /Fees and verified leftovers are never swapped.*incompatible amounts remain queued.*without another \$20 threshold/);
  assert.match(notice, /Principal is never withdrawn for these additions/);
  assert.match(notice, /rotation conversions use only the outgoing bin’s principal/i);
  assert.match(ui.element('compound-value').textContent, /combined accrued fees at least \$20; claim both assets/);
  assert.match(detail, /two fee assets count together toward \$20 using verified USD prices/);
  assert.match(detail, /including amounts that cannot currently be deposited/);
  assert.match(detail, /active bin is excluded.*principal stays in place.*never swapped/);
  assert.match(detail, /0\.05 SOL reserve remains protected/);
  assert.doesNotMatch(notice, /SOL fees are strictly above|may include verified|equal current dollar/);
  assert.doesNotMatch(detail, /Only SOL fees count|both assets.*reinvested/i);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('Active v8 queued funds remain assigned to the LP and retry Spot additions without a new fee threshold', async () => {
  const initial = noSwapActiveUIStatus(); initial.config.positionResidualTrackingVersion = 1;
  initial.positionResidualCapable = true; initial.positionStatuses[0].positionLeftovers = { xRaw: '1000000', yRaw: '2000000000' };
  const ui = await makeUI(initial);
  const note = ui.element('portfolio-statuses').children[0].children.find(item => item.className === 'setting-detail position-leftovers').textContent;
  assert.match(note, /Verified own funds queued for this position: 1 .* \+ 2 /);
  assert.match(note, /Spot to compatible inactive bins without swaps or a new \$20 threshold/);
  assert.match(note, /Rotation conversions use only the outgoing bin’s principal.*Unverified wallet balances stay excluded/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('Active v8 supports a combined-fee trigger without SOL in the pair and still requires verified USD prices', async () => {
  const initial = noSwapActiveUIStatus();
  initial.portfolio.selections[0].pool = { ...initial.portfolio.selections[0].pool,
    tokenX: 'TOKEN_X_WITHOUT_SOL', tokenY: 'TOKEN_Y_WITHOUT_SOL', symbolX: 'AAA', symbolY: 'BBB' };
  const ui = await makeUI(initial);
  assert.match(ui.element('compound-value').textContent, /combined accrued fees at least \$20; claim both assets/);
  assert.match(ui.element('compound-detail').textContent, /For AAA \/ BBB.*verified USD prices/);
  assert.doesNotMatch(ui.element('compound-value').textContent, /Inactive/);
  assert.doesNotMatch(ui.element('compound-detail').textContent, /do not contain SOL|Only SOL fees count/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('Active v8 receipt records collection honestly when SOL fees are zero and some claimed funds may remain queued', async () => {
  const initial = noSwapActiveUIStatus();
  initial.positionStatuses[0].lastCompound = confirmedCompoundReceipt({ strategyVersion: 8,
    feeReinvestmentPolicy: 'no-swap-compatible', solFeeUsdMicro: '0', totalFeeUsdMicro: '20000000', feeXRaw: '12345', feeYRaw: '0' });
  const ui = await makeUI(initial), receipt = compoundReceiptText(ui);
  assert.match(receipt, /Last automatic fee collection:.*combined fees \$20\.00/);
  assert.match(receipt, /All accrued fees claimed.*compatible inactive bins.*remaining amounts stay queued/);
  assert.doesNotMatch(receipt, /both fee assets reinvested|SOL fees \$/);
  assert.equal(compoundReceiptLink(ui).href, `https://solscan.io/tx/${'3'.repeat(88)}`);
});

test('Active v8 rejects malformed or under-threshold collection receipts while legacy receipts keep their meaning', async () => {
  for (const changes of [{ totalFeeUsdMicro: '19999999' }, { feeReinvestmentPolicy: undefined },
    { feeReinvestmentPolicy: 'full' }, { strategyVersion: 7 }, { feeXRaw: '0', feeYRaw: '0' }]) {
    const initial = noSwapActiveUIStatus();
    initial.positionStatuses[0].lastCompound = confirmedCompoundReceipt({ strategyVersion: 8,
      feeReinvestmentPolicy: 'no-swap-compatible', solFeeUsdMicro: '0', totalFeeUsdMicro: '20000000', ...changes });
    const ui = await makeUI(initial);
    assert.match(compoundReceiptText(ui), /No confirmed automatic compounding recorded yet/);
    assert.equal(compoundReceiptLink(ui), undefined);
  }
  const initial = noSwapActiveUIStatus(); initial.positionStatuses[0].lastCompound = confirmedCompoundReceipt();
  const ui = await makeUI(initial);
  assert.match(compoundReceiptText(ui), /Last automatic compounding:.*SOL fees \$12\.82; both fee assets reinvested/);
});

test('Active v8 saved settings identify an older worker and do not start trading to apply the fee policy', async () => {
  for (const capability of [false, undefined]) {
    const ui = await makeUI(noSwapActiveUIStatus({ activeFeePolicyCapable: capability }));
    assert.match(ui.modeFeedback(), /combined-fee Spot setting saved; stop the older worker/);
    assert.match(activeNotice(ui), /Combined-fee, no-swap Spot.*worker has not loaded them.*Stop Bot.*Start Bot/);
    assert.match(ui.element('compound-value').textContent, /rule saved; restart to apply/);
    assert.doesNotMatch(activeNotice(ui), /upward exit removes bin 100/);
    assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  }
});

test('Active v8 copy requires every exact fee-policy marker and retains manual width-mismatch handling', async () => {
  for (const changes of [{ strategyVersion: 7 }, { feeReinvestmentPolicy: undefined }, { feeReinvestmentPolicy: 'full' },
    { combinedFeeThresholdUsdMicro: '10000000' }, { combinedFeeThresholdUsdMicro: undefined }, { feeDistribution: 'curve' }]) {
    const initial = noSwapActiveUIStatus(); Object.assign(initial.positionStatuses[0].activeMode, changes);
    const ui = await makeUI(initial);
    assert.match(ui.modeFeedback(), /previous fee policy/);
    assert.doesNotMatch(activeNotice(ui), /combined accrued fees from both assets reach at least \$20/);
  }
  for (const width of [1, 5, 10, 100]) {
    const initial = noSwapActiveUIStatus(); initial.config.bins = width;
    const ui = await makeUI(initial);
    assert.match(activeNotice(ui), new RegExp(`Keeps ${width} funded bin`));
    assert.match(activeNotice(ui), /wrong count or sparse layout waits for manual adjustment/);
    assert.equal(ui.requests.some(request => request.path === '/api/start'), false);
  }
});

test('Active v8 and Edge keep separate fee triggers and Edge-only text is unchanged', async () => {
  const baseline = edgeUIStatus({ running: true });
  Object.assign(baseline.config, { minReserveLamports: '50000000', compoundTriggerAsset: 'SOL' });
  baseline.positionStatuses[0].activeMode.enabled = false; baseline.positionStatuses[0].edgeMode.enabled = true;
  const old = await makeUI(baseline);
  const edge = noSwapActiveUIStatus(); edge.positionStatuses[0].activeMode.enabled = false; edge.positionStatuses[0].edgeMode.enabled = true;
  const current = await makeUI(edge);
  const edgeNotice = ui => ui.element('portfolio-statuses').children[0].children.find(item => item.className === 'setting-detail edge-mode-notice').textContent;
  assert.equal(edgeNotice(current), edgeNotice(old));
  assert.equal(current.element('compound-detail').textContent, old.element('compound-detail').textContent);
  assert.equal(current.element('compound-value').textContent, old.element('compound-value').textContent);
  const initial = noSwapActiveUIStatus(), item = demoPosition(1);
  initial.portfolio.selections.push({ pool: item.pool, positionAddress: item.address });
  initial.positionStatuses.push({ positionAddress: item.address, phase: 'ready', paused: false, pending: false,
    activeMode: { enabled: false }, edgeMode: { id: '00000000-0000-4000-8000-000000000211', revision: 1, enabled: true, width: 20,
      strategyVersion: 4, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center' } });
  const mixed = await makeUI(initial), detail = mixed.element('compound-detail').textContent;
  assert.match(detail, /two fee assets count together toward \$20/);
  assert.match(detail, /Edge-range positions rebuild the same window with principal and qualifying fees/);
  assert.match(detail, /Other selected SOL-fee strategies: SOL fees greater than \$10/);
  assert.equal(mixed.requests.some(request => request.method === 'POST'), false);
});

test('Active v7 recycles only the opposite endpoint and adds earned fees separately using Spot', async () => {
  const ui = await makeUI(recycleActiveUIStatus()), notice = activeNotice(ui);
  assert.match(notice, /Keeps 5 funded bins.*moving only the opposite-end bin one step/);
  assert.match(notice, /upward exit removes bin 100 and adds bin 105.*downward exit removes bin 104 and adds bin 99/);
  assert.match(notice, /principal and liquidity shares stay untouched during each rotation/);
  assert.match(notice, /Larger price jumps.*fresh one-bin steps/);
  assert.match(notice, /Dollar values may differ.*not redistributed to make them equal/);
  assert.match(notice, /SOL fees are strictly above \$10.*both fee assets.*separately using Spot deposits.*without withdrawing principal/);
  assert.match(notice, /this position’s funds and fees.*0\.05 SOL reserve/);
  assert.doesNotMatch(notice, /Targets approximately equal|20% in each|rebuild centered|outer 20%/);
  assert.match(ui.element('compound-detail').textContent, /Spot deposits in the existing range.*independently of rotations and without withdrawing principal/);
  assert.doesNotMatch(ui.element('compound-detail').textContent, /rebuild their own principal|restore equal bin values/);
  assert.match(ui.modeFeedback(), /active-bin strategy enabled/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('Active v7 selected count never claims to resize retained principal or use the legacy one-asset rule', async () => {
  for (const width of [1, 5, 10, 100]) {
    const initial = recycleActiveUIStatus(); initial.config.bins = width;
    const ui = await makeUI(initial), notice = activeNotice(ui);
    assert.match(notice, new RegExp(`Keeps ${width} funded bin`));
    assert.match(notice, /existing position must already have the selected count in a consecutive range/);
    assert.match(notice, /wrong count or sparse layout waits for manual adjustment/);
    assert.match(ui.element('bins-policy').textContent, /Match the open position’s existing consecutive funded count.*manual adjustment/);
    assert.doesNotMatch(ui.element('bins-policy').textContent, /larger pool value|larger-value asset|targeting approximately equal/);
    assert.equal(ui.requests.some(request => request.path === '/api/start'), false);
  }
});

test('Active v7 Spot fees respect the displayed configured threshold and disabled compounding', async () => {
  const initial = recycleActiveUIStatus(); initial.config.compoundThresholdUsdcMicro = '20000000';
  const ui = await makeUI(initial);
  assert.match(activeNotice(ui), /SOL fees are strictly above \$20/);
  assert.match(ui.element('compound-value').textContent, /greater than \$20; reinvest both fee assets/);
  ui.status.config.compoundThresholdUsdcMicro = null; await ui.poll();
  assert.match(activeNotice(ui), /Automatic fee compounding is off/);
  assert.doesNotMatch(activeNotice(ui), /Once SOL fees/);
  assert.equal(ui.element('compound-value').textContent, 'Off');
});

test('Active v7 settings cannot make an older worker appear to recycle bins or use Spot fees', async () => {
  for (const capability of [false, undefined]) {
    const ui = await makeUI(recycleActiveUIStatus({ activeRecycleCapable: capability }));
    assert.match(ui.modeFeedback(), /bin-recycling setting saved; stop the older worker/);
    assert.match(activeNotice(ui), /Bin-recycling and Spot-fee.*worker has not loaded them.*Stop Bot.*Start Bot/);
    assert.doesNotMatch(activeNotice(ui), /upward exit removes bin 100/);
    assert.match(ui.element('compound-detail').textContent, /Spot fee deposits are saved; restart this older worker/);
    assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  }
});

test('v7 requires the exact bin-recycle policy and never relabels historical v5/v6 or malformed settings', async () => {
  for (const changes of [{ strategyVersion: 6 }, { distribution: 'equal-value' }, { movement: 'minimal-shift' },
    { targetPolicy: 'post-swap-edge' }, { activeConversionPolicy: 'full' }, { feeDistribution: 'curve' }]) {
    const initial = recycleActiveUIStatus(); Object.assign(initial.positionStatuses[0].activeMode, changes);
    const ui = await makeUI(initial);
    assert.match(activeNotice(ui), /previous movement rule/);
    assert.match(ui.modeFeedback(), /previous movement policy/);
    assert.doesNotMatch(activeNotice(ui), /Retained bins’ principal|Spot deposits over compatible/);
  }
  const initial = recycleActiveUIStatus(); delete initial.config.activeRecyclePolicyVersion;
  const ui = await makeUI(initial);
  assert.doesNotMatch(activeNotice(ui), /Retained bins’ principal/);
});

test('v7 Active settings leave Edge-range controls, triggers and fee descriptions unchanged', async () => {
  const previous = await makeUI(edgeUIStatus());
  const initial = edgeUIStatus(); initial.config.activeRecyclePolicyVersion = 1;
  Object.assign(initial.positionStatuses[0].activeMode, { strategyVersion: 7, distribution: 'spot', movement: 'bin-recycle',
    targetPolicy: 'one-bin-step', activeConversionPolicy: 'recycled-only', feeDistribution: 'spot' });
  const current = await makeUI(initial);
  const edgeNotice = ui => ui.element('portfolio-statuses').children[0].children.find(item => item.className === 'setting-detail edge-mode-notice').textContent;
  assert.equal(current.edgeFeedback(), previous.edgeFeedback());
  assert.equal(edgeNotice(current), edgeNotice(previous));
  assert.equal(current.element('edge-mode-default-detail').textContent, previous.element('edge-mode-default-detail').textContent);
  assert.equal(current.element('compound-detail').textContent, previous.element('compound-detail').textContent);
  assert.equal(current.requests.some(request => request.path === '/api/edge-mode' || request.path === '/api/start'), false);
});

test('Active v6 explains equal five-bin minimum shifts at the crossed edge and preserves independent fees and leftovers', async () => {
  const ui = await makeUI(shiftActiveUIStatus());
  const notice = activeNotice(ui);
  assert.match(notice, /equal current dollar value across all 5 funded bins.*20% in each/);
  assert.match(notice, /range stays in place while price remains inside it/);
  assert.match(notice, /full-range exit.*shifts only enough.*highest bin after an upward exit.*lowest bin after a downward exit/);
  assert.match(notice, /price after its balancing conversion/);
  assert.match(notice, /wrong width or sparse layout.*selected count.*active bin included/);
  assert.match(notice, /SOL fees rebuild the same window separately.*leftovers join the next eligible action/);
  assert.match(notice, /this position’s funds and earned fees.*0\.05 SOL reserve/);
  assert.doesNotMatch(notice, /centered|outer 20%|larger-value asset/);
  assert.match(ui.element('compound-detail').textContent, /same window.*independently of the range-exit trigger/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('Active v6 uses the selected width through one to one hundred bins without legacy asset selection claims', async () => {
  for (const width of [1, 2, 5, 10, 15, 100]) {
    const initial = shiftActiveUIStatus(); initial.config.bins = width;
    const ui = await makeUI(initial), notice = activeNotice(ui);
    assert.match(notice, new RegExp(`equal current dollar value across all ${width} funded bin`));
    assert.match(notice, /highest bin after an upward exit.*lowest bin after a downward exit/);
    assert.doesNotMatch(notice, /larger-value asset|other asset.*stay in the wallet/);
    assert.match(ui.element('bins-policy').textContent, /targeting approximately equal current dollar value per bin/);
    assert.match(ui.element('bins-policy').textContent, /shifts only enough.*crossed edge/);
  }
});

test('saved minimum-shift settings never describe an older live worker as updated', async () => {
  for (const capability of [false, undefined]) {
    const ui = await makeUI(shiftActiveUIStatus({ activeShiftCapable: capability }));
    assert.match(ui.modeFeedback(), /minimum-shift setting saved; stop the older worker/);
    assert.match(activeNotice(ui), /worker has not loaded them.*Stop Bot.*Start Bot/);
    assert.doesNotMatch(activeNotice(ui), /highest bin after an upward exit|Targets approximately equal/);
    assert.match(ui.element('compound-detail').textContent, /restart this older worker to apply it/);
    assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  }
});

test('v6 mode requires the server and exact policy markers before minimum-shift copy can appear', async () => {
  for (const changes of [{ strategyVersion: 5 }, { movement: 'recenter' }, { targetPolicy: 'post-swap-center' }, { activeConversionPolicy: 'unknown' }]) {
    const initial = shiftActiveUIStatus(); Object.assign(initial.positionStatuses[0].activeMode, changes);
    const ui = await makeUI(initial);
    assert.match(activeNotice(ui), /previous movement rule/);
    assert.doesNotMatch(activeNotice(ui), /highest bin after an upward exit|Targets approximately equal/);
    assert.match(ui.modeFeedback(), /previous movement policy/);
  }
  const initial = shiftActiveUIStatus(); delete initial.config.activeShiftPolicyVersion;
  const ui = await makeUI(initial);
  assert.doesNotMatch(activeNotice(ui), /highest bin after an upward exit/);
  ui.status.config.activeShiftPolicyVersion = 1; await ui.poll();
  assert.match(activeNotice(ui), /highest bin after an upward exit/);
});

test('equal-value Active mode explains five equal bins, the full-range trigger and configured reserve', async () => {
  const ui = await makeUI(equalActiveUIStatus());
  const notice = ui.element('portfolio-statuses').children[0].children.find(item => item.className?.includes('active-mode-notice')).textContent;
  assert.match(notice, /equal current dollar value across all 5 funded bins.*20% in each/);
  assert.match(notice, /Values can drift between rebuilds/);
  assert.match(notice, /range stays in place while price remains inside it; leaving the full range triggers a rebuild/);
  assert.match(notice, /same window separately/);
  assert.match(notice, /swap fees, composition fees, token transfer taxes/);
  assert.match(notice, /this position’s funds and earned fees.*0\.05 SOL reserve/);
  assert.match(ui.modeFeedback(), /active-bin strategy enabled/);
  assert.doesNotMatch(notice, /outer 20%|larger-value asset|two-sided.*segment/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('saved equal-value Active settings do not describe an older live worker as updated', async () => {
  for (const capability of [false, undefined]) {
    const ui = await makeUI(equalActiveUIStatus({ activeEqualCapable: capability }));
    const notice = ui.element('portfolio-statuses').children[0].children.find(item => item.className?.includes('active-mode-notice')).textContent;
    assert.match(ui.modeFeedback(), /equal-value setting saved; stop the older worker/);
    assert.match(notice, /worker has not loaded them.*Stop Bot.*Start Bot/);
    assert.doesNotMatch(notice, /20% in each|Targets approximately equal/);
    assert.match(ui.element('compound-detail').textContent, /restart this older worker to apply it/);
    assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  }
});

test('Active equality copy requires the server policy and its mode marker, then updates on polling', async () => {
  const initial = equalActiveUIStatus(); delete initial.config.activeEqualPolicyVersion;
  const ui = await makeUI(initial);
  const notice = () => ui.element('portfolio-statuses').children[0].children.find(item => item.className?.includes('active-mode-notice')).textContent;
  assert.doesNotMatch(notice(), /20% in each|Targets approximately equal/);
  ui.status.config.activeEqualPolicyVersion = 1; await ui.poll();
  assert.match(notice(), /20% in each/);
  ui.status.positionStatuses[0].activeMode.activeConversionPolicy = 'unknown'; await ui.poll();
  assert.doesNotMatch(notice(), /20% in each|Targets approximately equal/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('mixed equal Active, adjacent and Edge compounding descriptions retain their separate placement rules', async () => {
  const initial = equalActiveUIStatus();
  for (let index = 1; index <= 2; index++) {
    const item = demoPosition(index);
    initial.portfolio.selections.push({ pool: item.pool, positionAddress: item.address });
    initial.positionStatuses.push({ positionAddress: item.address, phase: 'ready', paused: false, pending: false,
      activeMode: { id: DEMO_MODE_ID, revision: 1, enabled: false },
      edgeMode: { id: '00000000-0000-4000-8000-000000000211', revision: 1, enabled: index === 2, width: 20,
        strategyVersion: 4, distribution: 'equal-value', movement: 'recenter', targetPolicy: 'post-swap-center' } });
  }
  const ui = await makeUI(initial), detail = ui.element('compound-detail').textContent;
  assert.match(detail, /Active-bin positions rebuild their own principal and qualifying fees in the same window.*independently of the range-exit trigger/);
  assert.match(detail, /Adjacent positions add fees.*without withdrawing principal/);
  assert.match(detail, /Edge-range positions rebuild the same window with principal and qualifying fees/);
  assert.match(detail, /Only SOL fees count.*Both earned fee assets are reinvested.*0\.05 SOL reserve/);
  assert.match(ui.element('compound-value').textContent, /SOL LP fees greater than \$10/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('global staged phase disables Edge enabling and width edits but preserves OFF cancellation', async () => {
  const initial = edgeUIStatus({ phase: 'needs_review' });
  const off = await makeUI(initial);
  assert.equal(off.edgeToggle().disabled, true); assert.equal(off.edgeSelect().disabled, true);
  initial.positionStatuses[0].edgeMode.enabled = true;
  const on = await makeUI(initial);
  assert.equal(on.edgeToggle().disabled, false); assert.equal(on.edgeSelect().disabled, true);
  await on.toggleEdge(false);
  assert.equal(on.edgeToggle().checked, false);
  assert.equal(on.requests.filter(request => request.method === 'POST').length, 1);
});

test('edge width save and ON carry the server nonce, preserve normal bins, and never start or affect another pool', async () => {
  const initial = edgeUIStatus();
  initial.portfolio.selections.push({ pool: demoPool(1), positionAddress: demoPosition(1).address });
  initial.positionStatuses.push({ positionAddress: demoPosition(1).address, phase: 'ready', paused: false, pending: false, staged: false,
    activeMode: { id: DEMO_MODE_ID, enabled: true, revision: 1 },
    edgeMode: { id: '00000000-0000-4000-8000-000000000212', enabled: false, width: 10, revision: 1 } });
  const ui = await makeUI(initial);
  await ui.selectEdgeWidth(20);
  assert.equal(ui.requests.some(request => request.path === '/api/positions/edge-mode'), false, 'an inactive preset cannot be edited');
  await ui.toggleEdge(true);
  await ui.selectEdgeWidth(20);
  const first = ui.requests.find(request => request.path === '/api/positions/edge-mode');
  assert.deepEqual(JSON.parse(first.body), { positionAddress: demoPosition(0).address, enabled: true, width: 5,
    expectedRevision: 1, expectedModeId: initial.positionStatuses[0].edgeMode.id });
  assert.match(ui.element('portfolio-statuses').children[0].children.find(item => item.className === 'setting-detail edge-mode-notice').textContent,
    /recenter the entire range.*first or last 4 bins.*inner zone is bins 5–16.*same total bin count.*rebalances all position funds.*equal current dollar value per bin.*swaps in this Meteora pool.*SOL fees exceed \$10.*same window/);
  const requests = ui.requests.filter(request => request.path === '/api/positions/edge-mode');
  assert.equal(JSON.parse(requests[1].body).expectedRevision, 2);
  assert.equal(ui.edgeToggle().checked, true); assert.equal(ui.edgeSelect().value, '20');
  assert.equal(ui.status.config.bins, 2);
  assert.equal(ui.edgeToggle(1).checked, false); assert.equal(ui.edgeSelect(1).value, '10');
  assert.match(ui.modeFeedback(), /OFF — Edge-range mode selected/);
  assert.equal(ui.requests.some(request => request.path === '/api/start' || request.path === '/api/positions/rebalance-active'), false);
});

test('running edge mode freezes width edits while OFF remains available during pending work and a low reserve', async () => {
  const initial = edgeUIStatus({ running: true, pending: true, edgeModeCapable: true, nativeLamports: '100000000' });
  initial.positionStatuses[0].edgeMode = { ...initial.positionStatuses[0].edgeMode, enabled: true, width: 20 };
  initial.positionStatuses[0].pending = true;
  const ui = await makeUI(initial);
  assert.equal(ui.edgeSelect().disabled, true); assert.equal(ui.edgeToggle().disabled, false);
  await ui.toggleEdge(false);
  const request = ui.requests.find(item => item.path === '/api/positions/edge-mode');
  assert.deepEqual(JSON.parse(request.body), { positionAddress: demoPosition(0).address, enabled: false });
  assert.equal(ui.edgeToggle().checked, false); assert.equal(ui.edgeSelect().value, '20');
  assert.equal(ui.requests.some(item => item.path === '/api/start'), false);
});

test('missing edge authorization and old backends cannot be enabled by rendering or a forced control event', async () => {
  for (const mode of ['missing-id', 'old-service']) {
    const initial = edgeUIStatus();
    if (mode === 'missing-id') delete initial.positionStatuses[0].edgeMode.id;
    else delete initial.config.edgeModeDefaultsVersion;
    const ui = await makeUI(initial);
    assert.equal(ui.edgeToggle().disabled, true); assert.equal(ui.edgeSelect().disabled, true);
    await ui.toggleEdge(true);
    assert.equal(ui.requests.some(request => request.path === '/api/positions/edge-mode'), false);
  }
});

test('server-resolved ON default and a saved OFF choice render independently without writing settings or starting', async () => {
  const initial = manualUIStatus({ running: false });
  initial.portfolio.selections.push({ pool: demoPool(1), positionAddress: demoPosition(1).address });
  initial.positionStatuses[0].activeMode = { id: DEMO_MODE_ID, enabled: true, revision: 1 };
  initial.positionStatuses.push({ positionAddress: demoPosition(1).address, phase: 'ready', paused: false,
    pending: false, staged: false, activeMode: { id: '00000000-0000-4000-8000-000000000222', enabled: false, revision: 4 } });
  const ui = await makeUI(initial);
  assert.equal(ui.modeToggle(0).checked, true); assert.equal(ui.modeToggle(1).checked, false);
  assert.match(ui.modeFeedback(0), /ON — bot stopped; Start Bot to apply/);
  assert.match(ui.modeFeedback(1), /OFF — adjacent-bin strategy/);
  assert.match(ui.element('active-mode-default-detail').textContent, /default to Active-bin mode ON.*saved OFF choice stays OFF/);
  await ui.poll();
  assert.equal(ui.modeToggle(0).checked, true); assert.equal(ui.modeToggle(1).checked, false);
  assert.equal(ui.status.running, false);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('missing server mode data stays unchecked instead of authorizing the ON default in the browser', async () => {
  const initial = manualUIStatus({ running: false });
  delete initial.positionStatuses[0].activeMode;
  const ui = await makeUI(initial);
  assert.equal(ui.modeToggle().checked, false);
  assert.equal(ui.modeToggle().disabled, true);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('an OFF mode without a valid server nonce cannot be enabled from the page', async () => {
  for (const id of [undefined, '', 'invalid-mode-id']) {
    const initial = manualUIStatus({ running: false });
    initial.positionStatuses[0].activeMode.id = id;
    const ui = await makeUI(initial);
    assert.equal(ui.modeToggle().checked, false); assert.equal(ui.modeToggle().disabled, true);
    await ui.toggleMode(true);
    assert.equal(ui.requests.some(request => request.path === '/api/positions/active-mode'), false);
  }
});

test('the ON save sends the refreshed mode nonce even when its revision stays the same', async () => {
  const ui = await makeUI(manualUIStatus({ running: false }));
  const replacement = '00000000-0000-4000-8000-000000000333';
  ui.status.positionStatuses[0].activeMode = { id: replacement, enabled: false, revision: 1 };
  await ui.poll(); await ui.toggleMode(true);
  const request = ui.requests.find(item => item.path === '/api/positions/active-mode');
  assert.deepEqual(JSON.parse(request.body), { positionAddress: demoPosition(0).address,
    enabled: true, expectedRevision: 1, expectedModeId: replacement });
});

test('legacy controllers cannot enable modes before loading mutual-exclusion support', async () => {
  const initial = manualUIStatus({ running: false,
    config: { walletFundingLimit: 'positions_only', bins: 2, strategyModeExclusivityVersion: undefined } });
  initial.positionStatuses[0].activeMode = { enabled: false, revision: 0 };
  const ui = await makeUI(initial, { onActiveMode(status, request) {
    const body = JSON.parse(request.body);
    status.positionStatuses[0].activeMode = { enabled: body.enabled, revision: 1 };
  } });
  assert.equal(ui.modeToggle().checked, false); assert.equal(ui.modeToggle().disabled, true);
  assert.match(ui.element('active-mode-default-detail').textContent, /previous default.*Reload the updated dashboard/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  await ui.toggleMode(true);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  assert.equal(ui.status.running, false);
  assert.equal(ui.requests.some(item => ['/api/start', '/api/positions/rebalance-active'].includes(item.path)), false);
});

test('persistent mode saves ON and OFF without launching a worker, even when native SOL is below reserve', async () => {
  const ui = await makeUI(manualUIStatus({ running: false, nativeLamports: '100000000' }));
  assert.equal(ui.modeToggle().checked, false); assert.equal(ui.modeToggle().disabled, false);
  await ui.toggleMode(true);
  assert.equal(ui.modeToggle().checked, true);
  assert.match(ui.modeFeedback(), /ON — bot stopped; Start Bot to apply/);
  assert.equal(ui.status.running, false); assert.equal(ui.status.config.bins, 2);
  const first = ui.requests.find(item => item.path === '/api/positions/active-mode');
  assert.equal(first.headers['X-Meteora-Token'], 'test-session-token');
  assert.deepEqual(JSON.parse(first.body), { positionAddress: demoPosition(0).address, enabled: true,
    expectedRevision: 1, expectedModeId: DEMO_MODE_ID });
  await ui.toggleMode(false); assert.equal(ui.modeToggle().checked, false);
  assert.equal(ui.requests.some(item => ['/api/start', '/api/settings', '/api/positions/rebalance-active'].includes(item.path)), false);
  assert.equal(ui.element('portfolio-statuses').children[0].children.some(item => item.className?.includes('manual-active-button')), false);
});

test('OFF remains available while pending, paused, underfunded or on an old worker', async () => {
  const initial = manualUIStatus({ pending: true, nativeLamports: '100000000', activeModeCapable: false });
  initial.positionStatuses[0].activeMode = { id: DEMO_MODE_ID, enabled: true, revision: 1 };
  initial.positionStatuses[0].paused = true;
  const ui = await makeUI(initial);
  assert.equal(ui.modeToggle().checked, true); assert.equal(ui.modeToggle().disabled, false);
  await ui.toggleMode(false); assert.equal(ui.modeToggle().checked, false);
  const body = JSON.parse(ui.requests.find(item => item.path === '/api/positions/active-mode').body);
  assert.equal(body.enabled, false);
  assert.equal(Object.hasOwn(body, 'expectedModeId'), false);
});

test('mode saves serialize both switches and restore the saved state after a delayed error', async () => {
  let release;
  const initial = edgeUIStatus({ running: false });
  initial.positionStatuses[0].edgeMode.enabled = true;
  const ui = await makeUI(initial, { onActiveMode(status, request) {
    const body = JSON.parse(request.body);
    if (body.enabled) return new Promise((_resolve, reject) => { release = () => reject(new Error('The active-bin switch changed.')); });
  } });
  const pending = ui.toggleMode(true); await ui.settle();
  assert.equal(ui.modeToggle().checked, true); assert.equal(ui.modeToggle().disabled, true);
  assert.equal(ui.edgeToggle().checked, false); assert.equal(ui.edgeToggle().disabled, true);
  assert.equal(ui.edgeSelect().disabled, true);
  await ui.toggleMode(false); release(); await pending;
  assert.equal(ui.modeToggle().checked, false);
  assert.equal(ui.edgeToggle().checked, true);
  assert.match(ui.modeFeedback(), /could not be saved|active-bin switch changed/);
  assert.equal(ui.requests.filter(item => item.method === 'POST').length, 1);
});

test('turning either mode ON immediately unchecks the other and saves both states with one request', async () => {
  for (const selected of ['active', 'edge']) {
    const initial = edgeUIStatus();
    initial.positionStatuses[0][selected === 'active' ? 'edgeMode' : 'activeMode'].enabled = true;
    initial.positionStatuses[0].edgeMode.width = 30;
    let release;
    const hook = async (status, request) => {
      await new Promise(resolve => { release = resolve; });
      const item = status.positionStatuses[0], body = JSON.parse(request.body);
      item.activeMode = { ...item.activeMode, enabled: selected === 'active', revision: item.activeMode.revision + 1 };
      item.edgeMode = { ...item.edgeMode, enabled: selected === 'edge', revision: item.edgeMode.revision + 1, width: body.width ?? item.edgeMode.width };
    };
    const ui = await makeUI(initial, selected === 'active' ? { onActiveMode: hook } : { onEdgeMode: hook });
    const pending = selected === 'active' ? ui.toggleMode(true) : ui.toggleEdge(true);
    await ui.settle();
    assert.equal(ui.modeToggle().checked, selected === 'active'); assert.equal(ui.edgeToggle().checked, selected === 'edge');
    assert.equal(ui.modeToggle().disabled, true); assert.equal(ui.edgeToggle().disabled, true);
    release(); await pending;
    assert.equal(ui.modeToggle().checked, selected === 'active'); assert.equal(ui.edgeToggle().checked, selected === 'edge');
    assert.equal(ui.edgeSelect().value, '30'); assert.equal(ui.status.config.bins, 2);
    assert.equal(ui.requests.filter(item => item.method === 'POST').length, 1);
    assert.equal(ui.requests.some(item => item.path === '/api/start'), false);
  }
});

test('legacy conflicting settings show one effective switch and a conflict notice without posting changes', async () => {
  const initial = edgeUIStatus();
  initial.positionStatuses[0].activeMode.enabled = true; initial.positionStatuses[0].edgeMode.enabled = true;
  const ui = await makeUI(initial);
  assert.equal(ui.modeToggle().checked, false); assert.equal(ui.edgeToggle().checked, true);
  assert.match(ui.element('portfolio-statuses').children[0].children.find(item => item.className === 'setting-detail strategy-mode-notice').textContent, /Conflicting saved modes/);
  assert.equal(ui.requests.some(item => item.method === 'POST'), false);
});

test('the backend conflict flag remains visible when its effective Active switch is OFF', async () => {
  const initial = edgeUIStatus();
  initial.positionStatuses[0].edgeMode.enabled = true; initial.positionStatuses[0].strategyModeConflict = true;
  const ui = await makeUI(initial);
  assert.equal(ui.modeToggle().checked, false); assert.equal(ui.edgeToggle().checked, true);
  assert.match(ui.element('portfolio-statuses').children[0].children.find(item => item.className === 'setting-detail strategy-mode-notice').textContent, /Conflicting saved modes/);
  assert.equal(ui.requests.some(item => item.method === 'POST'), false);
});

test('old dashboard mode controls allow OFF cancellation while blocking either ON switch', async () => {
  for (const selected of ['activeMode', 'edgeMode']) {
    const initial = edgeUIStatus(); initial.config.strategyModeExclusivityVersion = undefined;
    initial.positionStatuses[0][selected].enabled = true;
    const ui = await makeUI(initial);
    const enabledToggle = selected === 'activeMode' ? ui.modeToggle() : ui.edgeToggle();
    const disabledToggle = selected === 'activeMode' ? ui.edgeToggle() : ui.modeToggle();
    assert.equal(enabledToggle.disabled, false); assert.equal(disabledToggle.disabled, true);
    if (selected === 'activeMode') await ui.toggleMode(false); else await ui.toggleEdge(false);
    const posts = ui.requests.filter(item => item.method === 'POST');
    assert.equal(posts.length, 1); assert.equal(JSON.parse(posts[0].body).enabled, false);
    assert.equal(ui.modeToggle().disabled, true); assert.equal(ui.edgeToggle().disabled, true);
  }
});

test('running edge mode cannot switch to active mode until stopped and Stop remains available', async () => {
  const initial = edgeUIStatus({ running: true, edgeModeCapable: true });
  initial.positionStatuses[0].edgeMode.enabled = true;
  const ui = await makeUI(initial);
  assert.equal(ui.modeToggle().disabled, true); assert.equal(ui.edgeToggle().disabled, false);
  assert.equal(ui.element('stop-button').disabled, false);
  await ui.toggleMode(true);
  assert.equal(ui.requests.some(item => item.method === 'POST'), false);
});

test('ON is disabled for incompatible running workers, paused targets and unsaved ranges', async () => {
  for (const changes of [{ activeModeCapable: false }, { positionStatuses: [{ positionAddress: demoPosition(0).address, paused: true }] }, { needsPoolSelection: true }]) {
    const ui = await makeUI(manualUIStatus(changes));
    assert.equal(ui.modeToggle().disabled, true); await ui.toggleMode(true);
    assert.equal(ui.requests.some(item => item.path === '/api/positions/active-mode'), false);
  }
  const ui = await makeUI(manualUIStatus()); await ui.select(3);
  assert.equal(ui.modeToggle().disabled, true);
});

test('manual one-shot worker is clearly distinguished from automatic management', async () => {
  const ui = await makeUI(manualUIStatus({ oneShotManualActive: '00000000-0000-4000-8000-000000000001' }));
  assert.equal(ui.element('status-label').textContent, 'One-time rebalance');
  assert.match(ui.element('status-detail').textContent, /Automatic management remains off/);
  assert.equal(ui.element('stop-button').disabled, false);
});

test('unsaved width survives status polls and blocks Start until authenticated save confirms', async () => {
  const ui = await makeUI();
  await ui.select(5);
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.element('bins-save').disabled, false);
  await ui.poll();
  assert.equal(ui.element('bins-select').value, '5');
  assert.equal(ui.element('bins-value').textContent, '3 target bins');
  await ui.click('start-button');
  assert.equal(ui.requests.some(request => request.path === '/api/start'), false);
  await ui.click('bins-save');
  const request = ui.requests.find(request => request.path === '/api/settings');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers['X-Meteora-Token'], 'test-session-token');
  assert.equal(request.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(request.body), { bins: 5 });
  assert.equal(ui.element('bins-value').textContent, '5 target bins');
  assert.equal(ui.element('start-button').disabled, false);
  assert.match(ui.element('bins-feedback').textContent, /Saved\. Start Bot to apply the 5-bin target/);
});

test('running and pending transactions prevent width changes', async () => {
  for (const initial of [{ running: true }, { pending: true }, { stopping: true }]) {
    const ui = await makeUI(initial);
    assert.equal(ui.element('bins-select').disabled, true);
    assert.equal(ui.element('start-button').disabled, true);
    await ui.select(4);
    await ui.click('bins-save');
    assert.equal(ui.requests.some(request => request.path === '/api/settings'), false);
  }
});

test('stopped paused state can save width while Start remains blocked', async () => {
  const ui = await makeUI({ paused: true, error: 'Review the existing pause reason.' });
  assert.equal(ui.element('bins-select').disabled, false);
  await ui.select(2);
  await ui.click('bins-save');
  assert.equal(ui.element('bins-value').textContent, '2 target bins');
  assert.match(ui.element('bins-feedback').textContent, /Saved\. Start Bot to apply the 2-bin target/);
  assert.equal(ui.element('start-button').disabled, true);
});

test('rejected save retains the unsaved selection and cannot start with the old setting', async () => {
  const ui = await makeUI({}, { saveError: 'Stop the bot before changing bins.' });
  await ui.select(4);
  await ui.click('bins-save');
  assert.equal(ui.element('bins-select').value, '4');
  assert.equal(ui.element('bins-value').textContent, '3 target bins');
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.element('bins-save').disabled, false);
  assert.match(ui.element('request-message').textContent, /Stop the bot/);
});

test('one funded bin does not claim both assets will be deployed', async () => {
  const ui = await makeUI({ config: { bins: 1 } });
  assert.equal(ui.element('bins-value').textContent, '1 target bin');
  assert.doesNotMatch(ui.element('funding-value').textContent, /All available SOL \+ USDC/);
  assert.match(ui.element('bins-policy').textContent, /asset with the larger pool value/);
  assert.match(ui.element('bins-policy').textContent, /other asset and any claimed fees in it stay in the wallet/);
});

test('one-bin help reflects an explicit private-config asset policy', async () => {
  for (const side of ['SOL', 'USDC']) {
    const ui = await makeUI({ config: { bins: 1, oneBinAssetPolicy: side } });
    assert.match(ui.element('bins-policy').textContent, new RegExp(`One bin uses ${side} only`));
    assert.match(ui.element('funding-value').textContent, new RegExp(`${side} only`));
  }
});

test('paused startup visibly explains the error and cannot be started again', async () => {
  const reason = 'The managed position disappeared outside a confirmed bot close. Inspect it before resuming.';
  const ui = await makeUI({ paused: true, error: reason });
  assert.equal(ui.element('status-label').textContent, 'Paused');
  assert.equal(ui.element('request-message').textContent, reason);
  assert.equal(ui.element('request-message').hidden, false);
  assert.equal(ui.element('start-button').disabled, true);
});

test('a verified legacy network pause offers explicit recovery without starting from rendering', async () => {
  const ui = await makeUI({ paused: true, canRecoverNetworkPause: true,
    error: 'Repeated execution errors. Last error: fetch failed' });
  assert.equal(ui.element('start-button').textContent, 'Recover and Start');
  assert.equal(ui.element('start-button').disabled, false);
  assert.match(ui.element('status-detail').textContent, /verify your saved position and SOL reserve/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  await ui.click('start-button');
  assert.equal(ui.requests.filter(request => request.path === '/api/start' && request.method === 'POST').length, 1);
});

test('SOL compounding policy reports the native-only trigger and both-asset reinvestment without starting', async () => {
  const ui = await makeUI({ config: { compoundTriggerAsset: 'SOL' } });
  assert.equal(ui.element('compound-value').textContent, 'Unclaimed SOL LP fees greater than $10; reinvest both fee assets');
  assert.match(ui.element('compound-detail').textContent, /Other-token fees do not count or block/);
  assert.match(ui.element('compound-detail').textContent, /Pools without SOL fees/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  const legacy = await makeUI();
  assert.match(legacy.element('compound-value').textContent, /LP fees greater than/);
  assert.match(legacy.element('compound-detail').textContent, /Restart the external launcher/);
  const oldWorker = await makeUI({ running: true, config: { compoundTriggerAsset: 'SOL', solFeeCompoundingCapable: false } });
  assert.match(oldWorker.element('compound-value').textContent, /restart the bot to apply/);
  assert.match(oldWorker.element('compound-detail').textContent, /Stop Bot, wait for Stopped/);
});

test('compounding explains Edge rebuilds separately from standard fee additions and excludes pools without SOL', async () => {
  const initial = edgeUIStatus();
  initial.config.compoundTriggerAsset = 'SOL';
  initial.positionStatuses[0].edgeMode.enabled = true;
  initial.portfolio.selections.push({ pool: demoPool(1), positionAddress: demoPosition(1).address });
  initial.positionStatuses.push({ positionAddress: demoPosition(1).address, activeMode: { enabled: true, id: DEMO_MODE_ID, revision: 1 } });
  const ui = await makeUI(initial);
  assert.match(ui.element('compound-detail').textContent, /Edge-range positions rebuild the same window with principal and qualifying fees/);
  assert.match(ui.element('compound-detail').textContent, /Active \/ adjacent positions add fees.*without withdrawing principal/);
  ui.status.config.compoundThresholdUsdcMicro = '20000000'; await ui.poll();
  assert.match(ui.element('portfolio-statuses').children[0].children.find(item => item.className?.includes('edge-mode-notice')).textContent,
    /SOL fees exceed \$20/);
  const noSol = edgeUIStatus(); noSol.config.compoundTriggerAsset = 'SOL';
  noSol.portfolio.selections[0].pool = { ...demoPool(0), tokenY: 'RANDOM_NON_SOL_MINT', symbolY: 'OTHER' };
  noSol.positionStatuses[0].edgeMode.enabled = true;
  const inactive = await makeUI(noSol);
  assert.equal(inactive.element('compound-value').textContent, 'Inactive — selected pools have no SOL fees');
  assert.match(inactive.element('compound-detail').textContent, /token fees alone do not trigger.*Range management continues/);
  assert.match(inactive.element('portfolio-statuses').children[0].children.find(item => item.className?.includes('edge-mode-notice')).textContent,
    /no SOL fee asset.*trigger is inactive/);
  inactive.status.config.compoundThresholdUsdcMicro = null; await inactive.poll();
  assert.equal(inactive.element('compound-value').textContent, 'Off');
  assert.match(inactive.element('compound-detail').textContent, /compounding is off/);
  assert.match(inactive.element('portfolio-statuses').children[0].children.find(item => item.className?.includes('edge-mode-notice')).textContent,
    /Automatic fee compounding is off/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  assert.equal(inactive.requests.some(request => request.method === 'POST'), false);
});

test('paused state outranks stale RPC and equal-range waits while partial pauses show attention', async () => {
  for (const event of ['rpc_rate_limited', 'rpc_unavailable', 'edge_range_wait']) {
    const all = manualUIStatus({ paused: true, lastAction: { event } }); all.positionStatuses[0].paused = true;
    const ui = await makeUI(all);
    assert.equal(ui.element('status-label').textContent, 'Paused');
    assert.equal(ui.element('stop-button').disabled, false);
    all.portfolio.selections.push({ pool: demoPool(1), positionAddress: demoPosition(1).address });
    all.positionStatuses.push({ positionAddress: demoPosition(1).address, paused: false, staged: false });
    const partial = await makeUI(all);
    assert.equal(partial.element('status-label').textContent, 'Running · attention needed');
    assert.equal(partial.element('stop-button').disabled, false);
  }
});

test('native wallet balance is labelled as the last verified sample rather than a continuous live amount', async () => {
  const ui = await makeUI({ nativeLamports: '929341843' });
  assert.equal(ui.element('native-balance').textContent, 'Last verified: 0.929341843 native SOL');
});

test('network recovery cannot bypass unsaved ranges, low reserve, or unverified pause flags', async () => {
  const ui = await makeUI({ paused: true, canRecoverNetworkPause: true });
  await ui.select(4);
  assert.equal(ui.element('start-button').disabled, true);
  const unverified = await makeUI({ paused: true, canRecoverNetworkPause: 'true' });
  assert.equal(unverified.element('start-button').disabled, true);
  const low = await makeUI({ paused: true, canRecoverNetworkPause: true, nativeLamports: '499999999' });
  assert.equal(low.element('start-button').disabled, true);
});

test('an authorized empty bootstrap clearly says Start will create a funded position', async () => {
  const ui = await makeUI({ positionAddress: null, config: { bootstrapWhenMissing: true, bins: 2 } });
  assert.equal(ui.element('position-address').textContent, 'Creates a new position on Start');
  assert.match(ui.element('status-detail').textContent, /create a new funded position, then manage it/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
});

test('a pause resolved outside the dashboard clears its old status error on the next poll', async () => {
  const ui = await makeUI({ paused: true, error: 'Synthetic reviewed pause.' });
  ui.status.paused = false;
  ui.status.error = null;
  await ui.poll();
  assert.equal(ui.element('status-label').textContent, 'Stopped');
  assert.equal(ui.element('request-message').hidden, true);
});

test('closed-position recovery requires the explicitly labelled user action and sends its intent once', async () => {
  const ui = await makeUI({ paused: true, canRestartClosedPosition: true, error: 'Position disappeared.' });
  assert.equal(ui.element('status-label').textContent, 'Closed position needs review');
  assert.equal(ui.element('start-button').textContent, 'Start New Position');
  assert.equal(ui.element('start-button').disabled, false);
  assert.match(ui.element('status-detail').textContent, /verify the closure, then create and fund/);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  await ui.click('start-button');
  const requests = ui.requests.filter(request => request.path === '/api/start');
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0].body), { restartClosedPosition: true });
});

test('Stop stays available during pending recovery and an older Start response cannot undo it', async () => {
  let complete;
  const ui = await makeUI({ paused: true, canRestartClosedPosition: true }, {
    onStart: async status => {
      status.starting = true; status.running = true; status.canRestartClosedPosition = false;
      await new Promise(resolve => { complete = resolve; });
      status.starting = false; status.running = false; status.paused = false; status.stopping = false;
    },
    onStop: status => { status.stopping = true; },
  });
  const starting = ui.click('start-button');
  await ui.settle();
  assert.equal(ui.element('status-label').textContent, 'Starting');
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.element('stop-button').disabled, false);
  await ui.click('stop-button');
  assert.equal(ui.element('status-label').textContent, 'Stopping');
  assert.equal(ui.requests.filter(request => request.path === '/api/stop').length, 1);
  complete();
  await starting;
  assert.equal(ui.element('status-label').textContent, 'Stopped');
  assert.equal(ui.element('start-button').textContent, 'Start Bot');
  assert.equal(ui.element('stop-button').disabled, true);
});

test('an initializing worker shows Starting and allows Stop without claiming active management', async () => {
  const ui = await makeUI({ running: true, lastAction: { event: 'initializing' } });
  assert.equal(ui.element('status-label').textContent, 'Starting');
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.element('stop-button').disabled, false);
  assert.match(ui.element('status-detail').textContent, /startup checks/);
});

test('a rate-limited worker visibly waits for RPC and keeps Stop available', async () => {
  const ui = await makeUI({ running: true, lastAction: { event: 'rpc_rate_limited', stage: 'management', retryAfterMs: 10000 } });
  assert.equal(ui.element('status-label').textContent, 'Waiting for RPC');
  assert.equal(ui.element('start-button').disabled, true);
  assert.equal(ui.element('stop-button').disabled, false);
  assert.match(ui.element('status-detail').textContent, /retry automatically after the cooldown/);
});

test('an equal-range packet wait shows the actual reason and keeps Stop available without claiming active execution', async () => {
  const reason = 'The 100-bin equal-value profile needs a larger transaction lookup table; funds remain unchanged.';
  const ui = await makeUI({ running: true, walletFundingActivated: false, lastAction: { event: 'edge_range_wait', message: reason } });
  assert.equal(ui.element('status-label').textContent, 'Waiting for equal range');
  assert.equal(ui.element('status-detail').textContent, reason);
  assert.equal(ui.element('start-button').disabled, true); assert.equal(ui.element('stop-button').disabled, false);
  ui.status.lastAction = { event: 'hold', reason: 'edge_range_inner' }; ui.status.walletFundingActivated = true;
  await ui.poll(); assert.equal(ui.element('status-label').textContent, 'Running');
});

test('unsigned replanning shows Refreshing quote and keeps Stop available until the range is ready', async () => {
  const message = 'The position amounts changed before submission. The next tick will refresh and replan.';
  const ui = await makeUI({ running: true, walletFundingActivated: false, lastAction: { event: 'replan', message } });
  assert.equal(ui.element('status-label').textContent, 'Refreshing quote');
  assert.equal(ui.element('last-action').textContent, 'Refreshing quote');
  assert.equal(ui.element('status').dataset.state, 'waiting'); assert.equal(ui.element('status-detail').textContent, message);
  assert.equal(ui.element('start-button').disabled, true); assert.equal(ui.element('stop-button').disabled, false);
  assert.equal(ui.requests.some(request => request.path === '/api/start'), false);
  ui.status.paused = true; await ui.poll(); assert.equal(ui.element('status-label').textContent, 'Paused');
  ui.status.paused = false; ui.status.walletFundingActivated = true; ui.status.lastAction = { event: 'hold', reason: 'edge_range_inner' };
  await ui.poll(); assert.equal(ui.element('status-label').textContent, 'Running');
});

test('a paid execution failure shows its public cause while the worker remains stoppable', async () => {
  const message = 'Transaction failed on chain. Instruction 5 (Meteora DLMM): Custom 6003.';
  const ui = await makeUI({ running: true, walletFundingActivated: true, lastAction: { event: 'position_error', message } });
  assert.equal(ui.element('status-label').textContent, 'Running · attention needed');
  assert.equal(ui.element('status-detail').textContent, message);
  assert.equal(ui.element('start-button').disabled, true); assert.equal(ui.element('stop-button').disabled, false);
  ui.status.lastAction = { event: 'replan' }; await ui.poll();
  assert.equal(ui.element('status-label').textContent, 'Refreshing quote');
  assert.match(ui.element('status-detail').textContent, /pool changed while planning/);
});

test('a disconnected worker waits and recovers while Stop remains available', async () => {
  const ui = await makeUI({ running: true, lastAction: { event: 'rpc_unavailable', retryAfterMs: 10000 } });
  assert.equal(ui.element('status-label').textContent, 'Waiting for RPC');
  assert.match(ui.element('status-detail').textContent, /connection is temporarily unavailable/);
  assert.equal(ui.element('stop-button').disabled, false);
  assert.equal(ui.element('start-button').disabled, true);
  ui.status.lastAction = { event: 'rpc_recovered' };
  await ui.poll();
  assert.equal(ui.element('status-label').textContent, 'Running');
});

test('initial creation and wallet funding are distinguished from ongoing management', async () => {
  const creating = await makeUI({ running: true, positionAddress: null, config: { bootstrapWhenMissing: true } });
  assert.equal(creating.element('status-label').textContent, 'Starting');
  assert.match(creating.element('status-detail').textContent, /Creating the initial funded position/);
  const funding = await makeUI({ running: true, walletFundingActivated: false, config: { bootstrapWhenMissing: true } });
  assert.equal(funding.element('status-label').textContent, 'Funding position');
  assert.equal(funding.element('stop-button').disabled, false);
  funding.status.walletFundingActivated = true;
  await funding.poll();
  assert.equal(funding.element('status-label').textContent, 'Running');
  const pending = await makeUI({ running: true, pending: true, walletFundingActivated: false });
  assert.equal(pending.element('status-detail').textContent, 'Waiting for transaction confirmation.');
});

const otherPool = { address: '11111111111111111111111111111111', tokenX: 'TEST_X_MINT', tokenY: 'TEST_Y_MINT',
  decimalsX: 8, decimalsY: 6, programX: 'TEST_TOKEN_PROGRAM_X', programY: 'TEST_TOKEN_PROGRAM_Y', symbolX: 'AAA', symbolY: 'BBB' };
const ownedPosition = 'TEST_OWNED_PUBLIC_POSITION';

test('pool selection requires explicit load, owned position choice and Save without starting', async () => {
  const ui = await makeUI({ paused: true, needsPoolSelection: true, canSelectPool: true }, {
    inspection: { pool: otherPool, oneBinAssetPolicy: 'larger', positions: [{ address: ownedPosition, eligible: true, fundedBinCount: 40 }] },
    onPoolSelect: (status, request) => {
      assert.deepEqual(JSON.parse(request.body), { pool: otherPool.address, positionAddress: ownedPosition });
      status.config.pool = otherPool; status.positionAddress = ownedPosition; status.paused = false; status.needsPoolSelection = false;
    },
  });
  assert.equal(ui.element('status-label').textContent, 'Choose positions');
  assert.equal(ui.element('start-button').disabled, true);
  await ui.enterPool(`https://www.meteora.ag/dlmm/${otherPool.address}`);
  assert.equal(ui.requests.some(request => request.method === 'POST'), false);
  await ui.click('pool-load');
  assert.equal(ui.element('pool-save').disabled, true, 'a new position must not be chosen automatically');
  assert.match(ui.element('preview-x-details').textContent, /TEST_X_MINT/);
  await ui.choosePosition(ownedPosition);
  assert.equal(ui.element('pool-save').disabled, false);
  assert.equal(ui.element('start-button').disabled, true);
  await ui.click('pool-save');
  assert.equal(ui.element('pair-title').textContent, 'AAA / BBB · Meteora DLMM');
  assert.equal(ui.element('funding-value').textContent, 'All available AAA + BBB');
  assert.equal(ui.element('status-label').textContent, 'Stopped');
  assert.equal(ui.requests.some(request => request.path === '/api/start'), false);
  assert.match(ui.element('compound-value').textContent, /Fee claims wait for verified USD pricing/);
});

test('no owned funded LP leaves pool Save disabled and no fallback position is created', async () => {
  const ui = await makeUI({ canSelectPool: true }, { inspection: { pool: otherPool, positions: [], oneBinAssetPolicy: 'larger' } });
  await ui.enterPool(otherPool.address); await ui.click('pool-load');
  assert.equal(ui.element('pool-save').disabled, true);
  assert.equal(ui.element('start-button').disabled, true);
  assert.match(ui.element('pool-feedback').textContent, /No supported funded position/);
  assert.equal(ui.requests.some(request => request.path === '/api/start'), false);
});

test('generic one-bin policy uses actual X/Y labels and always preserves a native SOL reserve label', async () => {
  const ui = await makeUI({ config: { pool: otherPool, bins: 1, oneBinAssetPolicy: 'Y' } });
  assert.match(ui.element('bins-policy').textContent, /One bin uses BBB only/);
  assert.equal(ui.element('reserve-value').textContent, '0.5 SOL minimum');
  assert.match(ui.element('selected-y-details').textContent, /Decimals: 6/);
});
