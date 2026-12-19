'use strict';

(() => {
  const element = id => document.getElementById(id);
  const startButton = element('start-button');
  const stopButton = element('stop-button');
  const binsSelect = element('bins-select');
  const binsSave = element('bins-save');
  const poolInput = element('pool-input');
  const poolLoad = element('pool-load');
  const poolSave = element('pool-save');
  const positionSelect = element('position-select');
  const positionsRefresh = element('positions-refresh');
  const portfolioSave = element('portfolio-save');
  const SOL_MINT = 'So11111111111111111111111111111111111111112';
  const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const LEGACY_POOL = { address: '5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6', tokenX: SOL_MINT, tokenY: USDC_MINT, symbolX: 'SOL', symbolY: 'USDC' };
  let latestStatus = null;
  let connected = false;
  let statusBusy = false;
  let actionBusy = false;
  let activeAction = null;
  let stopBusy = false;
  let startRequestSent = false;
  let checkingClosedStart = false;
  let requestError = null;
  let sessionToken = null;
  let actionGeneration = 0;
  let savedBins = null;
  let settingsMessage = '';
  let lastStatusError = null;
  let poolInspection = null;
  let poolInputTouched = false;
  let savedPoolAddress = null;
  let savedPositionAddress = '';
  let poolNotice = '';
  let discoveredPositions = null;
  let draftPositions = new Map();
  let draftTouched = false;
  let positionsNotice = '';
  let positionInputs = [];
  let selectionRemoveInputs = [];
  let discoveryAutoAttempted = false;
  const closedDiscoveryAttempts = new Set();
  let nativeLamports = null;
  let modeInputs = [];
  const modeSaves = new Map();
  const modeMessages = new Map();
  let edgeModeInputs = [];
  const edgeModeSaves = new Map();
  const edgeModeMessages = new Map();
  let activeTab = 0;
  let tabPositions = [null, null];
  let tabSelectors = [];
  let positionBinInputs = [];
  const positionBinDrafts = new Map();
  const positionBinSaves = new Map();
  const positionBinMessages = new Map();
  const normalBinWidths = [1, 2, 3, 4, 5, ...Array.from({ length: 19 }, (_, index) => 10 + index * 5)];
  const edgeBinWidths = normalBinWidths.filter(width => width >= 5);
  let modeGeneration = 0;
  const workerAction = action => action === 'start';
  const manualTerminal = state => ['confirmed', 'failed', 'expired', 'canceled', 'cancelled'].includes(state);
  const validModeId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
  const modeNonceRequired = () => latestStatus?.config?.activeModeDefaultsVersion === 1;
  function manualRequestFor(data, positionAddress) {
    return data.manualActiveRequests?.filter(item => item.positionAddress === positionAddress)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] || null;
  }
  function manualLabel(request) {
    if (!request) return '';
    const labels = { queued: 'Queued', claimed: 'Executing', executing: 'Executing', submitted: 'Waiting for confirmation',
      uncertain: 'Needs transaction review', confirmed: 'Confirmed', failed: 'Failed', expired: 'Expired', canceled: 'Cancelled', cancelled: 'Cancelled' };
    return `${labels[request.status] || 'Needs review'}${request.message ? ': ' + request.message : ''}`;
  }
  function insufficientReserve() {
    if (nativeLamports == null || latestStatus?.config?.minReserveLamports == null) return false;
    try { return BigInt(nativeLamports) < BigInt(latestStatus.config.minReserveLamports) + BigInt(latestStatus.config.maxTxFeeLamports || '0'); }
    catch { return true; }
  }
  function reserveLabel(data = latestStatus) {
    const amount = data?.config?.minReserveLamports == null ? null : units(data.config.minReserveLamports, 9);
    return amount === null ? 'configured native SOL' : `${amount} SOL`;
  }

  const selectionKey = selections => selections.map(item => `${item.poolAddress || item.pool?.address}:${item.positionAddress}`).sort().join('|');
  const savedSelections = () => latestStatus?.portfolio?.selections || [];
  const emptySavedPortfolio = data => Array.isArray(data?.portfolio?.selections) && data.portfolio.selections.length === 0;
  const needsPositionSelection = data => data?.needsPoolSelection === true || emptySavedPortfolio(data);
  const unsavedPortfolio = () => draftTouched && selectionKey([...draftPositions.values()]) !== selectionKey(savedSelections());
  const positionsOnly = data => data?.config?.walletFundingLimit === 'positions_only' || data?.portfolio?.fundingPolicy === 'positions_only';
  const positionStatus = (data, selection) => data?.positionStatuses?.find(item => item.positionAddress === selection.positionAddress);
  const standardSelections = data => (data?.portfolio?.selections || []).filter(selection => !positionStatus(data, selection)?.edgeMode?.enabled);
  const standardBinsApplicable = data => data?.portfolio?.selections?.length
    ? standardSelections(data).length > 0 : data?.config?.standardBinsApplicable !== false;
  const isRecenterMode = mode => mode?.strategyVersion === 4 && mode?.targetPolicy === 'post-swap-center' && mode?.movement === 'recenter' && mode?.distribution === 'equal-value';
  const feesDisabled = data => data?.config?.manageFees === false;
  const feeManagementNeedsRestart = data => feesDisabled(data) && data.running && data.feeManagementCapable !== true;
  const feesOffNotice = data => feeManagementNeedsRestart(data)
    ? 'Automatic fee claiming and reinvestment are set to OFF. This older worker has not loaded the setting; Stop Bot, wait for Stopped, then Start Bot before relying on it.'
    : 'Automatic fee claiming and reinvestment are OFF. Earned fees remain unclaimed in the position; previously claimed amounts are not automatically reinvested. Range rebalancing continues.';
  const isNoSwapActiveFeeMode = (data, mode) => data?.config?.activeFeePolicyVersion === 1 && data?.config?.activeRecyclePolicyVersion === 1 &&
    mode?.strategyVersion === 8 && mode?.distribution === 'spot' && mode?.movement === 'bin-recycle' && mode?.targetPolicy === 'one-bin-step' &&
    mode?.activeConversionPolicy === 'recycled-only' && mode?.feeDistribution === 'spot' &&
    mode?.feeReinvestmentPolicy === 'no-swap-compatible' && mode?.combinedFeeThresholdUsdMicro === '20000000';
  const isRecycleActiveMode = (data, mode) => data?.config?.activeRecyclePolicyVersion === 1 &&
    (mode?.strategyVersion === 7 && mode?.feeReinvestmentPolicy === undefined && mode?.combinedFeeThresholdUsdMicro === undefined || isNoSwapActiveFeeMode(data, mode)) &&
    mode?.distribution === 'spot' && mode?.movement === 'bin-recycle' && mode?.targetPolicy === 'one-bin-step' &&
    mode?.activeConversionPolicy === 'recycled-only' && mode?.feeDistribution === 'spot';
  const isShiftActiveMode = (data, mode) => data?.config?.activeEqualPolicyVersion >= 2 && data?.config?.activeShiftPolicyVersion === 1 &&
    mode?.strategyVersion === 6 && mode?.movement === 'minimal-shift' && mode?.targetPolicy === 'post-swap-edge' &&
    mode?.distribution === 'equal-value' && mode?.activeConversionPolicy === 'full';
  const isEqualActiveMode = (data, mode) => isShiftActiveMode(data, mode) || data?.config?.activeEqualPolicyVersion >= 1 &&
    mode?.strategyVersion === 5 && mode?.distribution === 'equal-value' && mode?.activeConversionPolicy === 'full';
  const equalActiveWorkerReady = (data, mode) => data?.activeEqualCapable === true &&
    (mode?.strategyVersion !== 6 || data?.activeShiftCapable === true);
  const edgePreparationMessages = {
    edge_range_prepared: 'Account details prepared one bin before the outer 20% boundary. Final amounts and safety checks refresh at the edge.',
    edge_range_preparation_wait: 'Early preparation is unavailable; monitoring continues with fresh checks at the edge.',
    edge_range_preparation_cleared: 'Price left the preparation zone; monitoring the current range.',
  };
  const poolName = selection => `${selection.pool.symbolX} / ${selection.pool.symbolY}`;
  const poolHasSol = pool => [pool?.tokenX, pool?.tokenY].includes(SOL_MINT);
  const canEditPositionSelection = () => connected && latestStatus && !actionBusy && !stopBusy &&
    !latestStatus.poolSelectionBusy && !latestStatus.manualSubmissionBusy && !latestStatus.running &&
    !latestStatus.starting && !latestStatus.stopping && !latestStatus.pending && !positionBinSaves.size && latestStatus.canSelectPool !== false;
  const draftIsVerified = () => discoveredPositions && [...draftPositions.values()].every(selection =>
    discoveredPositions.some(item => item.address === selection.positionAddress && item.poolAddress === selection.poolAddress && item.eligible));
  const perPositionSettings = data => data?.config?.positionSettingsVersion === 1 && (data.portfolio?.selections?.length || 0) > 0;
  const standardWidth = (data, status) => status?.bins ?? data?.config?.bins ?? 2;
  const hasUnsavedPositionBins = () => (latestStatus?.positionStatuses || []).some(status =>
    !status.edgeMode?.enabled && positionBinDrafts.has(status.positionAddress) && Number(positionBinDrafts.get(status.positionAddress)) !== standardWidth(latestStatus, status));

  function liquidityText(item) {
    if (!item?.pool) return 'Position liquidity unavailable. Refresh positions to check.';
    const amounts = ['X', 'Y'].map(side => {
      const value = item[`amount${side}Raw`];
      const amount = value == null ? null : units(value, item.pool[`decimals${side}`]);
      return amount === null ? null : `${amount} ${item.pool[`symbol${side}`]}`;
    });
    const value = item.liquidityValuationAvailable === true && item.liquidityUsdMicro != null ? units(item.liquidityUsdMicro, 6) : null;
    const dollars = value === null ? 'USD estimate unavailable' : `Estimated $${Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const checkedAt = item.liquidityValuedAt || item.liquidityScannedAt;
    const checked = checkedAt && Number.isFinite(Date.parse(checkedAt))
      ? ` · snapshot ${new Date(checkedAt).toLocaleTimeString()}` : '';
    return `Position liquidity: ${dollars}${amounts.every(amount => amount !== null) ? ` · ${amounts.join(' + ')}` : ''}. Excludes unclaimed fees${checked}. Last scan only; not a live balance.`;
  }

  function confirmedCompound(receipt) {
    if (!receipt || typeof receipt.signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(receipt.signature) ||
        typeof receipt.at !== 'string' || !Number.isFinite(Date.parse(receipt.at)) ||
        (receipt.status !== undefined && receipt.status !== 'confirmed') || receipt.error != null || receipt.pending === true) return null;
    const fields = ['feeXRaw', 'feeYRaw', 'solFeeUsdMicro', 'totalFeeUsdMicro'];
    const noSwapFees = receipt.strategyVersion === 8 && receipt.feeReinvestmentPolicy === 'no-swap-compatible';
    if ((receipt.strategyVersion === 8 || receipt.feeReinvestmentPolicy !== undefined) && !noSwapFees) return null;
    if (fields.some(field => typeof receipt[field] !== 'string' || !/^\d{1,40}$/.test(receipt[field])) ||
        BigInt(receipt.feeXRaw) + BigInt(receipt.feeYRaw) === 0n || (noSwapFees ? BigInt(receipt.totalFeeUsdMicro) < 20000000n : BigInt(receipt.solFeeUsdMicro) === 0n) ||
        BigInt(receipt.totalFeeUsdMicro) < BigInt(receipt.solFeeUsdMicro)) return null;
    return receipt;
  }

  function positionLiquidity(data, address) {
    const discovered = discoveredPositions?.find(item => item.address === address);
    if (discovered) return discovered;
    const status = data.positionStatuses?.find(item => item.positionAddress === address);
    const selection = data.portfolio?.selections?.find(item => item.positionAddress === address);
    return status ? { ...status, pool: status.pool || selection?.pool } : null;
  }

  function syncTabs(data) {
    const wanted = [...draftPositions.keys()];
    const needed = Math.max(2, wanted.length, tabPositions.length);
    tabPositions = tabPositions.map(address => wanted.includes(address) ? address : null);
    while (tabPositions.length < needed) tabPositions.push(null);
    for (const address of wanted) if (!tabPositions.includes(address)) tabPositions[tabPositions.indexOf(null)] = address;
    if (activeTab >= tabPositions.length) activeTab = 0;
  }

  function renderTabs(data) {
    syncTabs(data);
    const nav = element('position-tabs'), selectors = element('position-tab-selectors');
    nav.replaceChildren(); selectors.replaceChildren(); tabSelectors = [];
    for (const [index, address] of tabPositions.entries()) {
      const tab = document.createElement('button'); tab.type = 'button'; tab.role = 'tab';
      tab.className = `position-tab${activeTab === index ? ' is-active' : ''}`; tab.id = `position-tab-${index + 1}`;
      tab.ariaSelected = activeTab === index ? 'true' : 'false'; tab.ariaControls = `position-tab-panel-${index + 1}`;
      tab.tabIndex = activeTab === index ? 0 : -1; tab.textContent = `Tab ${index + 1}`;
      tab.addEventListener('click', () => { activeTab = index; renderPortfolio(latestStatus); buttons(); });
      tab.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault(); activeTab = event.key === 'Home' ? 0 : event.key === 'End' ? tabPositions.length - 1
          : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabPositions.length) % tabPositions.length;
        renderPortfolio(latestStatus); buttons(); document.getElementById(`position-tab-${activeTab + 1}`)?.focus?.();
      });
      nav.append(tab);
      if (activeTab !== index) continue;
      const panel = document.createElement('div'); panel.className = 'position-tab-picker'; panel.role = 'tabpanel';
      panel.id = `position-tab-panel-${index + 1}`; panel.ariaLabelledBy = tab.id;
      const label = document.createElement('label'); label.className = 'field-label'; label.textContent = `Position for Tab ${index + 1}`;
      const select = document.createElement('select'); select.className = 'position-select tab-position-select'; select.id = `tab-position-${index + 1}`; label.htmlFor = select.id;
      select.append(option('', 'Choose a position'));
      const choices = discoveredPositions || (data.portfolio?.selections || []).map(selection => ({ address: selection.positionAddress, poolAddress: selection.pool.address, pool: selection.pool, eligible: true }));
      for (const item of choices) {
        const used = tabPositions.some((selected, other) => other !== index && selected === item.address);
        select.append(option(item.address, `${item.pool ? poolName(item) : 'Unverified pool'} · ${shortAddress(item.address)}${used ? ' · selected in another tab' : ''}`, used || !item.eligible));
      }
      if (address && !choices.some(item => item.address === address)) select.append(option(address, `${shortAddress(address)} · unavailable`, false));
      select.value = address || '';
      select.addEventListener('change', () => {
        if (select.disabled || !canEditPositionSelection() || !tabSelectors.some(item => item.select === select)) return;
        const next = select.value;
        const item = discoveredPositions?.find(item => item.address === next && item.eligible);
        if (next && (!item || tabPositions.some((value, other) => other !== index && value === next))) { select.value = address || ''; return; }
        if (address) draftPositions.delete(address);
        if (item) draftPositions.set(next, { poolAddress: item.poolAddress, positionAddress: next });
        tabPositions[index] = next || null; draftTouched = true; positionsNotice = 'Tab selection changed. Save selected positions before starting.';
        renderPortfolio(latestStatus); buttons();
      });
      const note = document.createElement('p'); note.className = 'setting-detail';
      const saved = savedSelections().some(selection => selection.positionAddress === address);
      note.textContent = !address ? 'Choose an LP position for this tab. Two tabs can manage different positions in the same pool.'
        : !saved ? 'Save selected positions to configure this tab’s strategy.' : 'This tab’s strategy and bin settings apply only to this LP position.';
      const amount = document.createElement('p'); amount.className = 'setting-detail tab-liquidity';
      amount.textContent = liquidityText(positionLiquidity(data, address));
      panel.append(label, select, note, amount); selectors.append(panel); tabSelectors.push({ select, index });
    }
  }

  function closedDiscoveryKey(data) {
    const closedReasons = new Set([
      'The managed position disappeared outside a confirmed bot close. Inspect it before resuming.',
      'The selected position was closed by your wallet. Refresh positions, choose your replacement, and Save selected positions before starting.',
    ]);
    const saved = new Set((data.portfolio?.selections || []).map(item => item.positionAddress));
    const closed = (data.positionStatuses || []).filter(item => saved.has(item.positionAddress) && item.paused === true && closedReasons.has(item.error))
      .map(item => item.positionAddress).sort();
    return closed.length ? `${data.portfolio?.fingerprint || selectionKey(data.portfolio.selections)}:${closed.join('|')}` : null;
  }

  function renderDiscovered(data) {
    if (data?.complete !== true || data.owner !== latestStatus?.owner || !Array.isArray(data.positions)) throw new Error('The wallet position scan is incomplete or belongs to another wallet.');
    let removedClosed = false;
    if (Array.isArray(data.removedClosedPositions) && data.removedClosedPositions.length) {
      if (!Array.isArray(data.portfolio?.selections) || (data.portfolio.owner && data.portfolio.owner !== latestStatus.owner) ||
          latestStatus.running || latestStatus.starting || latestStatus.stopping || latestStatus.pending) {
        throw new Error('The closed-position selection update could not be verified. Refresh its status.');
      }
      const previous = savedSelections();
      const removed = data.removedClosedPositions.filter(item => previous.some(saved => saved.positionAddress === item.positionAddress && saved.pool.address === item.poolAddress) &&
        !data.portfolio.selections.some(saved => saved.positionAddress === item.positionAddress));
      if (removed.length !== data.removedClosedPositions.length) throw new Error('The closed-position selection update is inconsistent. Refresh its status.');
      const remaining = new Set(data.portfolio.selections.map(item => item.positionAddress));
      render({ ...latestStatus, portfolio: data.portfolio,
        positionStatuses: latestStatus.positionStatuses?.filter(item => remaining.has(item.positionAddress)),
        positionAddress: data.portfolio.selections.length === 1 ? data.portfolio.selections[0].positionAddress : null,
        ...(remaining.size === 0 ? { needsPoolSelection: true, canRestartClosedPosition: false, paused: false, error: null } : {}),
      });
      removedClosed = true;
    }
    discoveredPositions = data.positions.map(item => ({ ...item, liquidityScannedAt: data.scannedAt }));
    if (typeof data.nativeLamports === 'string' && /^\d+$/.test(data.nativeLamports)) nativeLamports = data.nativeLamports;
    const eligible = new Set(data.positions.filter(item => item.eligible).map(item => item.address));
    const saved = new Set(savedSelections().map(item => item.positionAddress));
    // A missing scan row alone does not confirm a closed saved LP. Retain it
    // unless the backend has updated the saved portfolio after verification.
    let removedUnsaved = false;
    for (const address of draftPositions.keys()) if (!eligible.has(address) && !saved.has(address)) {
      draftPositions.delete(address); draftTouched = true; removedUnsaved = true;
    }
    const list = element('positions-list');
    list.replaceChildren(); positionInputs = [];
    if (!data.positions.length) {
      const empty = document.createElement('p'); empty.className = 'setting-detail';
      empty.textContent = 'No DLMM positions were found for this wallet. Open a position manually in Meteora, then refresh.'; list.append(empty);
    }
    for (const [index, item] of discoveredPositions.entries()) {
      const row = document.createElement('div'); row.className = `position-choice${item.eligible ? '' : ' is-disabled'}`;
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.id = `wallet-position-${index}`;
      checkbox.checked = draftPositions.has(item.address);
      const body = document.createElement('div');
      const label = document.createElement('label'); label.htmlFor = checkbox.id;
      const title = document.createElement('strong'); title.textContent = item.pool ? `${item.pool.symbolX} / ${item.pool.symbolY}` : 'Pool verification unavailable';
      const info = document.createElement('p'); info.className = 'setting-detail';
      info.textContent = `${shortAddress(item.address)} · ${item.fundedBinCount ?? '?'} funded bins${item.reason ? ' · ' + item.reason : ''}`;
      info.title = `Position: ${item.address}\nPool: ${item.poolAddress}`;
      label.append(title, info); body.append(label);
      const liquidity = document.createElement('p'); liquidity.className = 'setting-detail position-liquidity';
      liquidity.textContent = liquidityText(item); body.append(liquidity);
      const details = document.createElement('details'); details.className = 'token-details';
      const summary = document.createElement('summary'); summary.textContent = 'Position and token details';
      const identity = document.createElement('p'); identity.textContent = `Position: ${item.address}\nPool: ${item.poolAddress}`;
      details.append(summary, identity);
      if (item.pool) for (const side of ['X', 'Y']) {
        const token = document.createElement('p'); token.textContent = `${item.pool[`symbol${side}`]} (${side})\nMint: ${item.pool[`token${side}`]}\nDecimals: ${item.pool[`decimals${side}`]}\nProgram: ${item.pool[`program${side}`]}`; details.append(token);
      }
      body.append(details); row.append(checkbox, body); list.append(row);
      checkbox.addEventListener('change', () => {
        if (!canEditPositionSelection() || !positionInputs.some(input => input.checkbox === checkbox)) { checkbox.checked = draftPositions.has(item.address); return; }
        if (checkbox.checked) {
          if (!item.eligible || draftPositions.size >= 3) {
            checkbox.checked = false; positionsNotice = 'Choose up to three distinct LP positions. Different positions may use the same pool.'; buttons(); return;
          }
          draftPositions.set(item.address, { poolAddress: item.poolAddress, positionAddress: item.address });
        } else draftPositions.delete(item.address);
        draftTouched = true; positionsNotice = ''; renderPortfolio(latestStatus); buttons();
      });
      positionInputs.push({ checkbox, item });
    }
    positionsNotice = [...draftPositions.keys()].some(address => !eligible.has(address))
      ? 'Remove unavailable saved positions below, choose their replacements, then save. The bot stays stopped.'
      : removedClosed ? 'Closed positions were automatically removed from the saved selection. Choose positions, then save. The bot stays stopped.'
      : removedUnsaved ? 'An unsaved position is no longer available. Choose a replacement, then save. The bot stays stopped.'
      : 'Choose positions, then save. The bot stays stopped.';
    renderPortfolio(latestStatus);
    buttons();
  }

  function renderPortfolio(data) {
    const selected = data.portfolio?.selections || [];
    element('portfolio-summary').hidden = !selected.length && !data.portfolio && !discoveredPositions;
    renderTabs(data);
    element('legacy-bins-value').hidden = perPositionSettings(data);
    element('legacy-bins-editor').hidden = perPositionSettings(data);
    const defaultNotice = element('active-mode-default-detail');
    if (defaultNotice) defaultNotice.textContent = data.config?.activeModeDefaultsVersion === 1
      ? 'Newly selected positions default to Active-bin mode ON. A saved OFF choice stays OFF when you refresh or restart the bot.'
      : 'This dashboard service uses the previous default. Reload the updated dashboard before changing strategy.';
    const edgeDefaultNotice = element('edge-mode-default-detail');
    if (edgeDefaultNotice) edgeDefaultNotice.textContent = data.config?.edgeModeDefaultsVersion === 4
      ? 'One automatic mode per position: turning Active-bin or Edge-range ON turns the other OFF. With both OFF, the bot uses adjacent-bin management. Edge-range recenters the whole range at the outer 20%, using the active price after its balancing conversion, keeping the same bin count and targeting equal current dollar value per bin.'
      : 'Restart the local dashboard to load Edge-range recentering. Its saved strategy and any pending transaction still require review; OFF remains available.';
    element('single-pool-setting').hidden = Boolean(selected.length || needsPositionSelection(data));
    element('single-position-setting').hidden = Boolean(selected.length || needsPositionSelection(data));
    const output = element('portfolio-statuses'); output.replaceChildren();
    modeInputs = []; edgeModeInputs = []; selectionRemoveInputs = []; positionBinInputs = [];
    for (const selection of selected) {
      const status = data.positionStatuses?.find(item => item.positionAddress === selection.positionAddress);
      const row = document.createElement('div'); row.className = 'portfolio-position';
      row.hidden = tabPositions[activeTab] !== selection.positionAddress;
      const title = document.createElement('strong'); title.textContent = `${selection.pool.symbolX} / ${selection.pool.symbolY}`;
      const info = document.createElement('p'); info.className = 'setting-detail';
      info.textContent = `${status?.paused ? 'Paused' : status?.pending ? data.running ? 'Waiting for confirmation' : 'Needs reconciliation' : data.running ? 'Monitoring' : 'Ready'} · ${shortAddress(selection.positionAddress)}`;
      info.title = `Position: ${selection.positionAddress}\nPool: ${selection.pool.address}`;
      row.append(title, info);
      const positionValue = document.createElement('p'); positionValue.className = 'setting-detail selected-position-liquidity';
      positionValue.textContent = liquidityText(positionLiquidity(data, selection.positionAddress)); row.append(positionValue);
      const compound = confirmedCompound(status?.lastCompound);
      const compoundReceipt = document.createElement('p'); compoundReceipt.className = 'setting-detail position-compound-receipt';
      compoundReceipt.textContent = feesDisabled(data)
        ? compound
          ? `Historical automatic fee transaction: ${new Date(compound.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} — combined fees $${Number(units(compound.totalFeeUsdMicro, 6)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. This receipt predates the current OFF setting.`
          : 'Automatic fee claiming and reinvestment are set to OFF. No historical automatic fee transaction recorded.'
        : compound
        ? compound.strategyVersion === 8
          ? `Last automatic fee collection: ${new Date(compound.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} — combined fees $${Number(units(compound.totalFeeUsdMicro, 6)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. All accrued fees claimed; Spot deposits use compatible inactive bins and remaining amounts stay queued.`
          : `Last automatic compounding: ${new Date(compound.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} — SOL fees $${Number(units(compound.solFeeUsdMicro, 6)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}; both fee assets reinvested.`
        : 'No confirmed automatic compounding recorded yet.';
      row.append(compoundReceipt);
      if (data.config?.positionResidualTrackingVersion === 1) {
        const leftovers = status?.positionLeftovers;
        const amounts = ['X', 'Y'].map(side => units(leftovers?.[side === 'X' ? 'xRaw' : 'yRaw'] ?? '0', selection.pool[`decimals${side}`]));
        const note = document.createElement('p'); note.className = 'setting-detail position-leftovers';
        note.textContent = feesDisabled(data)
          ? `Verified own funds held for this position: ${amounts[0] ?? '0'} ${selection.pool.symbolX} + ${amounts[1] ?? '0'} ${selection.pool.symbolY}. Automatic fee and leftover reinvestment are set to OFF. These wallet amounts stay held; unverified wallet balances stay excluded.${feeManagementNeedsRestart(data) ? ' Stop and restart this older worker to apply the OFF setting.' : ''}`
          : data.running && data.positionResidualCapable !== true
          ? 'Automatic leftover reinvestment is available after restarting this older worker.'
          : isNoSwapActiveFeeMode(data, status?.activeMode)
          ? `Verified own funds queued for this position: ${amounts[0] ?? '0'} ${selection.pool.symbolX} + ${amounts[1] ?? '0'} ${selection.pool.symbolY}. Added using Spot to compatible inactive bins without swaps or a new $20 threshold. Rotation conversions use only the outgoing bin’s principal. Unverified wallet balances stay excluded.`
          : `Verified leftovers queued for this position: ${amounts[0] ?? '0'} ${selection.pool.symbolX} + ${amounts[1] ?? '0'} ${selection.pool.symbolY}. Included in its next Active-bin or Edge-range rebalance or qualifying fee compounding. Unverified wallet balances stay excluded.`;
        row.append(note);
      }
      if (compound) {
        const transactionLink = document.createElement('a'); transactionLink.className = 'setting-detail position-compound-transaction';
        transactionLink.textContent = 'View confirmed transaction'; transactionLink.href = `https://solscan.io/tx/${encodeURIComponent(compound.signature)}`;
        transactionLink.target = '_blank'; transactionLink.rel = 'noopener noreferrer'; row.append(transactionLink);
      }
      const remove = document.createElement('button'); remove.type = 'button';
      remove.className = 'button button-save selection-remove';
      remove.addEventListener('click', () => {
        if (!canEditPositionSelection() || !draftPositions.has(selection.positionAddress)) return;
        draftPositions.delete(selection.positionAddress); draftTouched = true;
        positionsNotice = 'Position removed from the next selection. Choose a replacement, then Save selected positions. The bot stays stopped.';
        renderPortfolio(latestStatus); buttons();
      });
      const selectionNote = document.createElement('p'); selectionNote.className = 'setting-detail selection-edit-detail';
      const discovered = discoveredPositions?.find(item => item.address === selection.positionAddress);
      selectionNote.textContent = !draftPositions.has(selection.positionAddress)
        ? 'Removed from the next selection. Save your replacement selection to apply.'
        : discoveredPositions && !discovered
        ? 'Not found in the latest wallet scan. Remove this saved position and choose its replacement.'
        : discovered && !discovered.eligible
        ? 'This saved position is unavailable for management. Remove it and choose an eligible position.'
        : 'Removing this selection does not close or withdraw the LP position. Save to apply.';
      row.append(remove, selectionNote);
      selectionRemoveInputs.push({ button: remove, selection });
      if (status?.error) { const error = document.createElement('p'); error.className = 'setting-detail'; error.textContent = status.error; row.append(error); }
      // The server resolves the ON default and saved OFF overrides. Missing
      // status stays unchecked; rendering must never create an authorization.
      const mode = status?.activeMode || { enabled: false, revision: 0 };
      const edgeMode = status?.edgeMode || { enabled: false, width: 5, revision: 0 };
      const recenterMode = isRecenterMode(edgeMode);
      const saving = modeSaves.get(selection.positionAddress);
      const edgeSaving = edgeModeSaves.get(selection.positionAddress);
      const activeSelected = saving ? saving.enabled : edgeSaving?.enabled ? false : mode.enabled && !edgeMode.enabled;
      const edgeSelected = edgeSaving ? edgeSaving.enabled : saving?.enabled ? false : edgeMode.enabled;
      const activeEqualPolicy = isEqualActiveMode(data, mode);
      const activeShiftPolicy = isShiftActiveMode(data, mode);
      const activeRecyclePolicy = isRecycleActiveMode(data, mode);
      const activeNoSwapFees = activeRecyclePolicy && isNoSwapActiveFeeMode(data, mode);
      const activeFeeNeedsUpgrade = !feesDisabled(data) && activeSelected && data.config?.activeFeePolicyVersion === 1 && !activeNoSwapFees;
      const activeMovementNeedsUpgrade = activeSelected && (data.config?.activeRecyclePolicyVersion === 1
        ? !activeRecyclePolicy : data.config?.activeShiftPolicyVersion === 1 && !activeShiftPolicy);
      const activeEqualNeedsRestart = activeSelected && data.running && (activeRecyclePolicy
        ? data.activeRecycleCapable !== true || !feesDisabled(data) && activeNoSwapFees && data.activeFeePolicyCapable !== true : activeEqualPolicy && !equalActiveWorkerReady(data, mode));
      const conflictingModes = !saving && !edgeSaving && (status?.strategyModeConflict || (mode.enabled && edgeMode.enabled));
      const effectiveWidth = edgeSelected ? edgeSaving?.width ?? edgeMode.width : standardWidth(data, status);
      const strategySummary = document.createElement('p'); strategySummary.className = 'setting-detail effective-strategy';
      strategySummary.textContent = `${edgeSelected ? 'Edge-range' : activeSelected ? 'Active-bin' : 'Adjacent-bin'} mode · ${effectiveWidth ?? 'unknown'} target ${effectiveWidth === 1 ? 'bin' : 'bins'}${saving || edgeSaving ? ' · saving' : ''}`;
      row.append(strategySummary);
      const switchRow = document.createElement('div'); switchRow.className = 'active-mode-control';
      const toggle = document.createElement('input'); toggle.type = 'checkbox'; toggle.role = 'switch'; toggle.className = 'active-mode-toggle';
      toggle.id = `active-mode-${selection.positionAddress}`; toggle.checked = activeSelected;
      const label = document.createElement('label'); label.htmlFor = toggle.id; label.textContent = 'Active-bin mode';
      switchRow.append(toggle, label);
      const feedback = document.createElement('p'); feedback.className = 'setting-detail active-mode-feedback'; feedback.role = 'status';
      const modeText = saving ? `Saving ${saving.enabled ? 'ON' : 'OFF'}…` : edgeSelected
        ? 'OFF — Edge-range mode selected.' : activeSelected
        ? status?.paused ? 'ON — saved; this position needs review.' : feeManagementNeedsRestart(data)
          ? 'ON — fee management OFF is saved; stop and restart the older worker to apply.' : activeFeeNeedsUpgrade
          ? 'ON — previous fee policy; reload the dashboard before starting.' : activeMovementNeedsUpgrade
          ? 'ON — previous movement policy; reload the dashboard before starting.' : data.running
          ? activeEqualNeedsRestart ? activeNoSwapFees ? 'ON — combined-fee Spot setting saved; stop the older worker, then Start Bot to apply.'
            : activeRecyclePolicy ? 'ON — bin-recycling setting saved; stop the older worker, then Start Bot to apply.'
            : activeShiftPolicy ? 'ON — minimum-shift setting saved; stop the older worker, then Start Bot to apply.'
            : 'ON — equal-value setting saved; stop the older worker, then Start Bot to apply.'
          : data.activeModeCapable ? 'ON — active-bin strategy enabled.' : 'ON — saved; stop the older or unsigned worker, then Start Bot to apply.'
          : 'ON — bot stopped; Start Bot to apply.'
        : 'OFF — adjacent-bin strategy.';
      feedback.textContent = `${modeText}${modeMessages.has(selection.positionAddress) ? ' ' + modeMessages.get(selection.positionAddress) : ''}`;
      const notice = document.createElement('p'); notice.className = 'setting-detail active-mode-notice';
      const width = standardWidth(data, status);
      const recycleThreshold = data.config?.compoundThresholdUsdcMicro == null || data.config.compoundThresholdUsdcMicro === ''
        ? null : units(data.config.compoundThresholdUsdcMicro, 6);
      const recycleFeeNotice = feesDisabled(data) ? feesOffNotice(data) : recycleThreshold === null ? 'Automatic fee compounding is off.'
        : `Once SOL fees are strictly above $${recycleThreshold}, both fee assets are added separately using Spot deposits over compatible existing bins, without withdrawing principal.`;
      const noSwapFeeNotice = feesDisabled(data) ? feesOffNotice(data) : 'When combined accrued fees from both assets reach at least $20 for this position, all accrued fees are claimed. Each asset is added separately with Spot distribution to compatible funded bins: token X above the active bin and token Y below it. The active bin is excluded. Fees and verified leftovers are never swapped; incompatible amounts remain queued for this same position and receive Spot deposits later without another $20 threshold. Principal is never withdrawn for these additions.';
      notice.textContent = activeSelected
        ? activeFeeNeedsUpgrade
        ? `This Active-bin setting still has the previous fee policy. Reload the dashboard to verify the $20 combined-fee, no-swap Spot policy before starting. The selected target remains ${width} ${width === 1 ? 'bin' : 'bins'}.`
        : activeMovementNeedsUpgrade
        ? `This Active-bin setting still has the previous movement rule. Reload the dashboard to verify the ${data.config?.activeRecyclePolicyVersion === 1 ? 'bin-recycling' : 'minimum-shift'} policy before starting. The selected target remains ${width} ${width === 1 ? 'bin' : 'bins'}.`
        : activeEqualNeedsRestart
        ? `${activeNoSwapFees ? 'Combined-fee, no-swap Spot' : activeRecyclePolicy ? 'Bin-recycling and Spot-fee' : activeShiftPolicy ? 'Minimum-shift, equal-value' : 'Equal-value'} Active-bin settings are saved, but this worker has not loaded them. Stop Bot, wait for Stopped, then Start Bot to apply the updated policy. The selected target remains ${width} ${width === 1 ? 'bin' : 'bins'}.`
        : activeRecyclePolicy
        ? `Keeps ${width} funded ${width === 1 ? 'bin' : 'bins'} by moving only the opposite-end bin one step to the new end after price exits the full range. For 100–104, an upward exit removes bin 100 and adds bin 105; a downward exit removes bin 104 and adds bin 99. Retained bins’ principal and liquidity shares stay untouched during each rotation. Larger price jumps are followed with fresh one-bin steps until the range catches up. After a successful confirmed rotation, the updated worker checks the next step without the previous extra wait; transaction checks and RPC backoffs still apply. Dollar values may differ; retained bins are not redistributed to make them equal. The existing position must already have the selected count in a consecutive range; a wrong count or sparse layout waits for manual adjustment instead of rebuilding principal. ${activeNoSwapFees ? noSwapFeeNotice : recycleFeeNotice} ${feesDisabled(data) || activeNoSwapFees ? 'Rotation conversions use only the outgoing bin’s principal.' : 'Verified own leftovers can join an eligible action.'} Uses only this position’s ${feesDisabled(data) ? 'principal' : 'funds and fees'} and protects the ${reserveLabel(data)} reserve. Saving does not start the bot.`
        : activeShiftPolicy
        ? `Targets approximately equal current dollar value across all ${width} funded ${width === 1 ? 'bin' : 'bins'}${width === 5 ? ' (about 20% in each)' : ''}, including the active bin. Values can drift between rebuilds. The range stays in place while price remains inside it. On a full-range exit, it shifts only enough to put the active bin at the crossed edge: the highest bin after an upward exit, or the lowest bin after a downward exit. Placement uses the price after its balancing conversion. A wrong width or sparse layout is repaired to the selected count with the active bin included. ${feesDisabled(data) ? feesOffNotice(data) : 'Qualifying SOL fees rebuild the same window separately; verified own leftovers join the next eligible action.'} Swaps, composition fees, token transfer taxes and rounding can apply. Uses only this position’s ${feesDisabled(data) ? 'principal' : 'funds and earned fees'} and protects the ${reserveLabel(data)} reserve. Saving does not start the bot.`
        : activeEqualPolicy
        ? `Targets approximately equal current dollar value across all ${width} funded ${width === 1 ? 'bin' : 'bins'}${width === 5 ? ' (about 20% in each)' : ''}, including the active bin. Values can drift between rebuilds. The range stays in place while price remains inside it; leaving the full range triggers a rebuild centered on the price after its balancing conversion. ${feesDisabled(data) ? feesOffNotice(data) : 'Qualifying SOL fees can rebuild the same window separately.'} Conversion through this Meteora pool, swap fees, composition fees, token transfer taxes and rounding can apply. Uses only this position’s ${feesDisabled(data) ? 'principal' : 'funds and earned fees'} and protects the ${reserveLabel(data)} reserve. Saving this switch does not start the bot.`
        : `Uses the saved ${width}-bin Active / adjacent target ${perPositionSettings(data) ? 'for this position' : 'below'}, including the active bin. With 2–100 bins, both LP assets are used when available; one bin uses the larger-value asset. Updates can convert tokens and charge composition fees. No spare wallet funds are added. ${feesDisabled(data) ? feesOffNotice(data) + ' ' : ''}Saving this switch does not start the bot.`
        : `Not selected. Active-bin mode uses the Active / adjacent bin setting ${perPositionSettings(data) ? 'for this position' : 'below'}; the saved target is ${width} ${width === 1 ? 'bin' : 'bins'}.`;
      toggle.addEventListener('change', () => saveMode(selection.positionAddress, toggle.checked, mode.revision, mode.id));
      row.append(switchRow, feedback, notice);
      modeInputs.push({ toggle, selection, status });
      if (data.config?.positionSettingsVersion === 1) {
        if (edgeSelected) positionBinDrafts.delete(selection.positionAddress);
        const binControl = document.createElement('div'); binControl.className = 'position-bin-control';
        const binLabel = document.createElement('label'); binLabel.textContent = 'Active / adjacent bins for this position';
        const binSelect = document.createElement('select'); binSelect.className = 'position-bin-width'; binSelect.id = `position-bins-${selection.positionAddress}`; binLabel.htmlFor = binSelect.id;
        for (const count of normalBinWidths) binSelect.append(option(String(count), `${count} ${count === 1 ? 'bin' : 'bins'}`));
        binSelect.value = positionBinDrafts.get(selection.positionAddress) ?? String(width);
        const save = document.createElement('button'); save.type = 'button'; save.className = 'button button-save position-bin-save'; save.textContent = 'Save position bins';
        const binFeedback = document.createElement('p'); binFeedback.className = 'setting-detail position-bin-feedback'; binFeedback.role = 'status';
        binFeedback.textContent = edgeSelected ? 'Inactive while Edge-range mode is ON. Use this tab’s Edge-range bin selector.'
          : positionBinSaves.has(selection.positionAddress) ? 'Saving this position’s bin setting…'
          : positionBinMessages.get(selection.positionAddress) || (activeRecyclePolicy
            ? 'Applies only to this tab. Match the open position’s existing consecutive funded count before starting; saving does not resize its principal.'
            : 'Applies only to this tab’s position. Save while stopped, then Start Bot.');
        binSelect.addEventListener('change', () => {
          if (binSelect.disabled || !positionBinInputs.some(item => item.select === binSelect)) return;
          positionBinDrafts.set(selection.positionAddress, binSelect.value); positionBinMessages.delete(selection.positionAddress); buttons();
        });
        save.addEventListener('click', () => savePositionBins(selection.positionAddress));
        binControl.append(binLabel, binSelect, save); row.append(binControl, binFeedback);
        positionBinInputs.push({ select: binSelect, button: save, selection, status });
      }
      const edgeControl = document.createElement('div'); edgeControl.className = 'edge-mode-control';
      const edgeToggle = document.createElement('input'); edgeToggle.type = 'checkbox'; edgeToggle.role = 'switch'; edgeToggle.className = 'active-mode-toggle edge-mode-toggle';
      edgeToggle.id = `edge-mode-${selection.positionAddress}`; edgeToggle.checked = edgeSelected;
      const edgeLabel = document.createElement('label'); edgeLabel.htmlFor = edgeToggle.id; edgeLabel.textContent = 'Edge-range mode';
      const edgeSelect = document.createElement('select'); edgeSelect.className = 'edge-mode-width'; edgeSelect.ariaLabel = 'Edge-range funded bins';
      edgeSelect.id = `edge-bins-${selection.positionAddress}`;
      for (const width of edgeBinWidths) edgeSelect.append(option(String(width), `${width} bins`));
      const edgeWidth = edgeSaving?.width ?? edgeMode.width;
      edgeSelect.value = String(edgeBinWidths.includes(edgeWidth) ? edgeWidth : 5);
      edgeControl.append(edgeToggle, edgeLabel, edgeSelect);
      const edgeFeedback = document.createElement('p'); edgeFeedback.className = 'setting-detail edge-mode-feedback'; edgeFeedback.role = 'status';
      const edgeText = edgeSaving ? 'Saving edge range…' : data.config?.edgeModeDefaultsVersion !== 4
        ? 'Restart the local dashboard to load Edge-range recentering controls.' : edgeSelected && !recenterMode
          ? 'Legacy Edge mode saved. Stop the bot, turn this mode OFF, then ON to select recentering.' : edgeSelected
          ? status?.paused ? 'ON — saved; this position needs review.' : data.running
            ? data.edgeModeCapable ? 'ON — recentering the full range at the outer 20%.' : 'ON — recentering saved; stop the older worker, then Start Bot to apply.'
            : 'ON — bot stopped; Start Bot to apply.' : activeSelected ? 'OFF — Active-bin mode selected.' : 'OFF — adjacent-bin strategy.';
      edgeFeedback.textContent = `${edgeText}${edgeModeMessages.has(selection.positionAddress) ? ' ' + edgeModeMessages.get(selection.positionAddress) : ''}`;
      const edgeNotice = document.createElement('p'); edgeNotice.className = 'setting-detail edge-mode-notice';
      const outer = Math.ceil(Number(edgeSelect.value) / 5), count = Number(edgeSelect.value);
      const below = Math.floor((count - 1) / 2), above = count - 1 - below;
      const centerNote = below === above
        ? `After recentering, the active bin has ${below} bins below and ${above} above.`
        : `With ${count} total bins, the active bin occupies one of the two middle bins: ${below} bins on one side and ${above} on the other.`;
      const edgeCompoundThreshold = data.config?.compoundThresholdUsdcMicro == null || data.config.compoundThresholdUsdcMicro === ''
        ? null : units(data.config.compoundThresholdUsdcMicro, 6);
      const edgeCompoundNote = feesDisabled(data) ? feesOffNotice(data) : edgeCompoundThreshold === null ? 'Automatic fee compounding is off.'
        : poolHasSol(selection.pool) ? `When SOL fees exceed $${edgeCompoundThreshold}, rebuilds the same window with both earned fee assets.`
        : 'This pair has no SOL fee asset, so the SOL fee compounding trigger is inactive.';
      edgeNotice.textContent = edgeSelected && !recenterMode && !edgeSaving?.enabled
        ? `The saved ${count}-bin Edge strategy uses the previous movement rule. Stop the bot and select recentering before starting automatic management. OFF remains available to cancel the saved mode.`
        : edgeSelected
        ? `${count} target bins: recenter the entire range around the active bin when price enters the first or last ${outer} ${outer === 1 ? 'bin' : 'bins'}. The center uses the active price after the bot’s balancing conversion. The inner zone is bins ${outer + 1}–${count - outer}. Prepares account details at bins ${outer + 1} and ${count - outer}, one bin before either edge; final amounts and safety checks refresh at the edge. ${centerNote} Keeps the same total bin count and rebalances all position funds to target equal current dollar value per bin, allowing full conversion through swaps in this Meteora pool. Swap fees, composition fees, price impact and rounding can apply. ${edgeCompoundNote} Uses only this position’s funds and protects the ${reserveLabel(data)} reserve. Change bins while stopped. Saving does not start the bot.`
        : `Saved preset: ${count} ${count === 1 ? 'bin' : 'bins'}. Turn Edge-range mode ON while stopped to use and edit this range. Its width is independent of the Active / adjacent bin setting below.`;
      edgeToggle.addEventListener('change', () => saveEdgeMode(selection.positionAddress, edgeToggle.checked,
        edgeMode.revision, edgeMode.id, edgeToggle.checked ? Number(edgeSelect.value) : undefined));
      edgeSelect.addEventListener('change', () => saveEdgeMode(selection.positionAddress, edgeMode.enabled,
        edgeMode.revision, edgeMode.id, Number(edgeSelect.value), true));
      row.append(edgeControl, edgeFeedback, edgeNotice);
      edgeModeInputs.push({ toggle: edgeToggle, select: edgeSelect, selection, status });
      const strategyNotice = document.createElement('p'); strategyNotice.className = 'setting-detail strategy-mode-notice';
      strategyNotice.textContent = conflictingModes
        ? 'Conflicting saved modes: Edge-range currently takes priority. Stop the bot and select one mode to resolve these saved settings.'
        : data.config?.strategyModeExclusivityVersion !== 1
        ? 'Restart the local dashboard to enable mutually exclusive strategy controls. OFF remains available.'
        : 'One automatic mode per position: turning either switch ON turns the other OFF. With both OFF, the bot uses adjacent-bin management.';
      row.append(strategyNotice);
      const request = manualRequestFor(data, selection.positionAddress);
      if (request && !manualTerminal(request.status)) {
        const recovery = document.createElement('p'); recovery.className = 'setting-detail'; recovery.textContent = `Earlier one-time request: ${manualLabel(request)}`; row.append(recovery);
      }
      output.append(row);
    }
  }

  const pair = data => data?.config?.pool || LEGACY_POOL;
  const shortAddress = value => `${value.slice(0, 7)}…${value.slice(-7)}`;
  function assetLabel(policy, pool) {
    if (policy === 'X' || (policy === 'SOL' && pool.tokenX === SOL_MINT) || (policy === 'USDC' && pool.tokenX === USDC_MINT)) return pool.symbolX;
    if (policy === 'Y' || (policy === 'SOL' && pool.tokenY === SOL_MINT) || (policy === 'USDC' && pool.tokenY === USDC_MINT)) return pool.symbolY;
    return null;
  }
  function unsavedPool() {
    return poolInspection ? poolInspection.pool.address !== savedPoolAddress || positionSelect.value !== savedPositionAddress : poolInputTouched;
  }
  function tokenDetails(prefix, pool) {
    for (const side of ['X', 'Y']) element(`${prefix}-${side.toLowerCase()}-details`).textContent =
      `${pool[`symbol${side}`]} (${side})\nMint: ${pool[`token${side}`] || 'Unavailable'}\nDecimals: ${pool[`decimals${side}`] ?? 'Unavailable'}\nProgram: ${pool[`program${side}`] || 'Unavailable'}`;
  }
  function option(value, text, disabled = false) {
    const item = document.createElement('option');
    item.value = value; item.textContent = text; item.disabled = disabled;
    return item;
  }
  function renderInspection(data) {
    if (!data?.pool?.address || !Array.isArray(data.positions)) throw new Error('The verified pool response is incomplete.');
    poolInspection = data;
    element('pool-preview').hidden = false;
    element('pool-preview-label').textContent = `Verified pair: ${data.pool.symbolX} / ${data.pool.symbolY}`;
    tokenDetails('preview', data.pool);
    positionSelect.replaceChildren(option('', 'Choose a position'));
    for (const position of data.positions) {
      const count = Number.isInteger(position.fundedBinCount) ? `${position.fundedBinCount} funded bins` : 'funded position';
      positionSelect.append(option(position.address, `${shortAddress(position.address)} · ${count}${position.eligible ? '' : ' · ' + position.reason}`, !position.eligible));
    }
    positionSelect.value = data.pool.address === savedPoolAddress && data.positions.some(item => item.address === savedPositionAddress && item.eligible)
      ? savedPositionAddress : '';
    const selectedAsset = assetLabel(data.oneBinAssetPolicy, data.pool);
    element('pool-policy-preview').textContent = `One-bin policy: ${selectedAsset ? selectedAsset + ' only' : 'the asset with the larger pool value'}.`;
    poolNotice = data.positions.some(item => item.eligible)
      ? 'Choose your position, then save the selection. The bot stays stopped.'
      : 'No supported funded position was found for this wallet. Open one manually in Meteora, then load again.';
  }

  function message(text) {
    const notice = element('request-message');
    notice.textContent = text || '';
    notice.hidden = !text;
  }

  function units(value, decimals) {
    try {
      const amount = BigInt(value);
      if (amount < 0n) return null;
      const scale = 10n ** BigInt(decimals);
      const whole = amount / scale;
      const fraction = (amount % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
      return fraction ? `${whole}.${fraction}` : whole.toString();
    } catch { return null; }
  }

  function address(id, value, emptyLabel) {
    const output = element(id);
    const full = typeof value === 'string' ? value : '';
    output.textContent = full ? `${full.slice(0, 7)}…${full.slice(-7)}` : emptyLabel;
    output.title = full;
    output.setAttribute('aria-label', full || emptyLabel);
  }

  function buttons() {
    const ready = connected && latestStatus && !actionBusy && !stopBusy && !latestStatus.poolSelectionBusy && !latestStatus.manualSubmissionBusy && !positionBinSaves.size;
    const stopping = Boolean(latestStatus?.stopping);
    const mainApplies = !perPositionSettings(latestStatus) && standardBinsApplicable(latestStatus);
    // An inactive standard target must not retain a draft that blocks Edge startup.
    if (!mainApplies && savedBins !== null) { binsSelect.value = String(savedBins); settingsMessage = ''; }
    const selectedBins = Number(binsSelect.value);
    const validSelection = normalBinWidths.includes(selectedBins);
    const unsavedBins = mainApplies && savedBins !== null && selectedBins !== savedBins;
    const canEdit = ready && !latestStatus.running && !stopping && !latestStatus.pending;
    const restartClosed = latestStatus?.canRestartClosedPosition === true;
    const legacyEdgeNeedsSelection = latestStatus?.positionStatuses?.some(item => item.edgeMode?.enabled && !isRecenterMode(item.edgeMode)) && !latestStatus?.canReconcilePending;
    element('watch-only').hidden = latestStatus?.signingWalletPresent !== false;
    startButton.disabled = latestStatus?.signingWalletPresent === false || !ready || Boolean(latestStatus?.running) || Boolean(latestStatus?.starting) || stopping ||
      (Boolean(latestStatus?.paused) && !restartClosed && !latestStatus?.canReconcilePending && latestStatus?.canRecoverNetworkPause !== true) || (Boolean(latestStatus?.pending) && !latestStatus?.canReconcilePending) || needsPositionSelection(latestStatus) || legacyEdgeNeedsSelection || (mainApplies && (savedBins === null || !validSelection || unsavedBins)) || hasUnsavedPositionBins() || unsavedPool() || unsavedPortfolio() || insufficientReserve() || modeSaves.size > 0 || edgeModeSaves.size > 0;
    const canStop = latestStatus?.running || latestStatus?.starting || (workerAction(activeAction) && startRequestSent);
    stopButton.disabled = !connected || stopBusy || (actionBusy && !workerAction(activeAction)) || !canStop || stopping;
    startButton.textContent = activeAction === 'start' ? 'Starting…' : restartClosed ? 'Start New Position' : latestStatus?.canReconcilePending ? 'Reconcile pending' : latestStatus?.canRecoverNetworkPause === true ? 'Recover and Start' : 'Start Bot';
    stopButton.textContent = stopBusy || activeAction === 'stop' ? 'Stopping…' : 'Stop Bot';
    binsSave.textContent = activeAction === 'settings' ? 'Saving…' : 'Save bin setting';
    const canPickPool = canEditPositionSelection();
    positionsRefresh.disabled = !canPickPool;
    positionsRefresh.textContent = activeAction === 'positions/discover' ? 'Refreshing…' : 'Refresh positions';
    portfolioSave.disabled = !canPickPool || !draftIsVerified() || draftPositions.size < 1 || draftPositions.size > 3 || !unsavedPortfolio();
    portfolioSave.textContent = activeAction === 'portfolio/select' ? 'Saving…' : 'Save selected positions';
    for (const { checkbox, item } of positionInputs) {
      checkbox.checked = draftPositions.has(item.address);
      checkbox.disabled = !canPickPool || (!item.eligible && !checkbox.checked);
    }
    for (const { select } of tabSelectors) select.disabled = !canPickPool || !discoveredPositions;
    for (const item of positionBinInputs) {
      const saving = positionBinSaves.has(item.selection.positionAddress) || modeSaves.has(item.selection.positionAddress) || edgeModeSaves.has(item.selection.positionAddress);
      const applies = !item.status?.edgeMode?.enabled;
      const editable = canEdit && !latestStatus.starting && !latestStatus.manualActiveOutstanding && !item.status?.paused && !item.status?.staged && !saving && !unsavedPortfolio() && !unsavedPool();
      item.select.disabled = !editable || !applies;
      item.button.disabled = !editable || !applies || !normalBinWidths.includes(Number(item.select.value)) || Number(item.select.value) === standardWidth(latestStatus, item.status);
      item.button.textContent = positionBinSaves.has(item.selection.positionAddress) ? 'Saving…' : 'Save position bins';
    }
    for (const { button, selection } of selectionRemoveInputs) {
      const removed = !draftPositions.has(selection.positionAddress);
      button.textContent = removed ? 'Removed from next selection' : 'Remove from selection';
      button.disabled = !canPickPool || removed;
    }
    element('positions-count').textContent = `${draftPositions.size} of 3 positions selected`;
    element('positions-feedback').textContent = positionsNotice || (unsavedPortfolio() ? 'Unsaved selection. Save before starting.' : '');
    element('reserve-warning').hidden = !insufficientReserve();
    element('reserve-warning').textContent = insufficientReserve() ? `Native SOL balance: ${units(nativeLamports, 9)} SOL. Add native SOL manually above the ${reserveLabel()} reserve, with extra for fees and rent, then refresh positions. Start is blocked.` : '';
    element('native-balance').textContent = nativeLamports == null ? '' : `Last verified: ${units(nativeLamports, 9)} native SOL`;
    for (const item of modeInputs) {
      const savingMode = modeSaves.has(item.selection.positionAddress) || edgeModeSaves.has(item.selection.positionAddress);
      // OFF is a strategy cancellation and stays available while pending or underfunded.
      item.toggle.disabled = item.toggle.checked ? !connected || savingMode : Boolean(!ready || savingMode || latestStatus?.config?.strategyModeExclusivityVersion !== 1 ||
        (modeNonceRequired() && !validModeId(item.status?.activeMode?.id)) ||
        latestStatus?.starting || item.status?.paused || item.status?.staged ||
        (latestStatus?.running && (!latestStatus.activeModeCapable || item.status?.edgeMode?.enabled)) || unsavedBins || unsavedPool() || unsavedPortfolio() || latestStatus?.needsPoolSelection);
    }
    for (const item of edgeModeInputs) {
      const savingMode = modeSaves.has(item.selection.positionAddress) || edgeModeSaves.has(item.selection.positionAddress);
      const canSaveEdge = Boolean(canEdit && latestStatus?.config?.edgeModeDefaultsVersion === 4 &&
        (!latestStatus?.phase || latestStatus.phase === 'ready') &&
        !latestStatus?.starting && !latestStatus?.manualActiveOutstanding && !item.status?.paused && !item.status?.staged &&
        validModeId(item.status?.edgeMode?.id) && !savingMode &&
        !unsavedPool() && !unsavedPortfolio() && !latestStatus?.needsPoolSelection);
      // OFF is always available as a strategy cancellation; it never sends a width edit.
      item.toggle.disabled = item.toggle.checked ? !connected || savingMode : !canSaveEdge || latestStatus?.config?.strategyModeExclusivityVersion !== 1;
      item.select.disabled = !item.status?.edgeMode?.enabled || !canSaveEdge || latestStatus?.config?.strategyModeExclusivityVersion !== 1;
    }
    poolInput.disabled = !canPickPool;
    poolLoad.disabled = !canPickPool || !poolInput.value.trim();
    positionSelect.disabled = !canPickPool || !poolInspection?.positions?.some(item => item.eligible);
    poolSave.disabled = !canPickPool || !poolInspection?.positions?.some(item => item.address === positionSelect.value && item.eligible);
    poolLoad.textContent = activeAction === 'pool/inspect' ? 'Loading…' : 'Load positions';
    poolSave.textContent = activeAction === 'pool/select' ? 'Saving…' : 'Save pool selection';
    element('pool-feedback').textContent = poolNotice || (unsavedPool() ? 'Unsaved pool selection. Save it before starting.' : '');
    binsSelect.disabled = !canEdit || !mainApplies;
    binsSave.disabled = !canEdit || !mainApplies || !validSelection || !unsavedBins;
    element('bins-title').textContent = mainApplies ? 'Active / adjacent target' : 'Active / adjacent target (inactive)';
    element('bins-value').textContent = !mainApplies ? 'Not used in Edge-range mode'
      : savedBins === null ? 'Loading…' : `${savedBins} target ${savedBins === 1 ? 'bin' : 'bins'}`;
    element('bins-help').textContent = !mainApplies
      ? 'Not used: every selected position uses its Edge-range bin selector above. Turn Edge-range OFF to use this saved target.'
      : latestStatus?.running || latestStatus?.starting || activeAction === 'start' || stopping
      ? 'Stop the bot to change bins.'
      : latestStatus?.pending ? 'Reconcile the pending transaction before changing bins.'
      : 'Save while stopped, then start the bot to apply the range.';
    const policy = latestStatus?.config?.oneBinAssetPolicy;
    const selectedPool = pair(latestStatus);
    const selectedAsset = assetLabel(policy, selectedPool);
    const oneBinAsset = selectedAsset ? `${selectedAsset} only` : 'the asset with the larger pool value';
    const hasActiveMode = latestStatus?.positionStatuses?.some(item => item.activeMode?.enabled && !item.edgeMode?.enabled);
    const hasEqualActiveMode = latestStatus?.positionStatuses?.some(item => item.activeMode?.enabled && !item.edgeMode?.enabled && isEqualActiveMode(latestStatus, item.activeMode));
    const hasRecycleActiveMode = latestStatus?.positionStatuses?.some(item => item.activeMode?.enabled && !item.edgeMode?.enabled && isRecycleActiveMode(latestStatus, item.activeMode));
    const hasEdgeMode = latestStatus?.positionStatuses?.some(item => item.edgeMode?.enabled);
    const affected = standardSelections(latestStatus).map(poolName);
    element('bins-policy').textContent = !mainApplies
      ? 'Edge-range mode uses each position’s own width. This saved Active / adjacent width will not change those positions.'
      : hasEdgeMode
      ? `Applies only to ${affected.join(', ')}. Edge-range positions keep their own width. Active-bin mode includes the active bin; adjacent-bin mode places assets on either side.`
      : selectedBins === 1 && !hasEqualActiveMode && !hasRecycleActiveMode
      ? `One bin uses ${latestStatus?.portfolio ? 'the selected asset in each pool' : oneBinAsset}. The other asset and any claimed fees in it stay in the wallet${positionsOnly(latestStatus) ? ' and are not automatically redeposited' : ''}.`
      : hasActiveMode ? hasRecycleActiveMode
        ? `Active-bin recycling keeps this selected bin count. Each rotation moves only the opposite-end bin and preserves the other bins’ principal; ${feesDisabled(latestStatus) ? 'automatic fee claiming and reinvestment are OFF' : 'fee additions use Spot'}. Match the open position’s existing consecutive funded count before starting. A different count or sparse layout waits for manual adjustment. Save while stopped; saving never starts trading.`
        : hasEqualActiveMode
        ? `Active-bin positions use this target width including the active bin, targeting approximately equal current dollar value per bin after the updated worker loads. The range stays in place while price remains inside it.${latestStatus?.config?.activeShiftPolicyVersion === 1 ? ' On a full-range exit, it shifts only enough to put the active bin at the crossed edge.' : ''} Adjacent-bin positions place assets on either side. Save while stopped, then Start Bot to apply.`
        : 'Active-bin positions use this target width including the active bin, using both LP assets when available. Adjacent-bin positions place assets on either side. Save while stopped, then Start Bot to apply.'
      : latestStatus?.portfolio ? 'This target applies to every selected pool. Token X goes above its active bin and token Y below; an extra bin goes to the larger-value asset.'
      : `${selectedPool.symbolX} goes above the active bin and ${selectedPool.symbolY} below it. An extra bin goes to the larger-value asset.`;
    element('bins-feedback').textContent = unsavedBins
      ? 'Unsaved change. Save the bin setting before starting.'
      : settingsMessage;
  }

  function actionLabel(action) {
    if (!action) return 'No recent action';
    if (action.event === 'confirmed' || action.event === 'transaction_confirmed') {
      return action.kind === 'rebalance' ? 'Rebalance confirmed' : 'Transaction confirmed';
    }
    const labels = {
      start: 'Bot started',
      portfolio_start: 'Selected pools started',
      watching_portfolio: 'Monitoring selected pools',
      portfolio_pending_barrier: 'Reconciling a transaction; other pools are waiting',
      position_error: 'One selected position needs attention',
      position_paused: 'One selected position is paused',
      initializing: 'Initializing the pool connection',
      rpc_rate_limited: 'Waiting for RPC capacity',
      rpc_unavailable: 'Waiting for RPC connection',
      rpc_recovered: 'RPC connection restored',
      rpc_recovered: 'RPC connection restored',
      watching: 'Watching the pool',
      hold: 'Watching the current range',
      fee_compound_wait: 'Fees waiting for a supported deposit',
      edge_range_wait: 'Waiting for equal range',
      edge_range_prepared: 'Edge account details prepared',
      edge_range_preparation_wait: 'Early preparation deferred',
      edge_range_preparation_cleared: 'Early preparation cleared',
      replan: 'Refreshing quote',
      transaction_failed: 'Transaction failed on chain',
      fee_valuation_unavailable: 'Fees waiting for verified USD pricing',
      expired_fee_compound_reconciled: 'Expired fee transaction reconciled',
      execute: 'Updating the position',
      simulate: 'Simulating an update',
      stopping: 'Stop requested',
      paused: 'Bot paused',
      error: 'Update needs attention',
      recovered_confirmed_transaction: 'Transaction confirmed',
    };
    return labels[action.event] || 'Bot update';
  }

  function render(data) {
    if (Array.isArray(latestStatus?.portfolio?.selections) && Array.isArray(data.portfolio?.selections)) {
      const selected = new Set(data.portfolio.selections.map(item => `${item.pool.address}:${item.positionAddress}`));
      for (const old of latestStatus.portfolio.selections) if (!selected.has(`${old.pool.address}:${old.positionAddress}`)) {
        if (draftPositions.delete(old.positionAddress)) draftTouched = true;
        positionBinDrafts.delete(old.positionAddress); positionBinMessages.delete(old.positionAddress);
      }
    }
    latestStatus = data;
    connected = true;
    const config = data.config || {};
    const hasCurrentEdgeMode = (data.portfolio?.selections || []).some(selection => {
      const mode = positionStatus(data, selection)?.edgeMode;
      return mode?.enabled === true && isRecenterMode(mode);
    });
    const edgePreparationMessage = hasCurrentEdgeMode && Object.hasOwn(edgePreparationMessages, data.lastAction?.event)
      ? edgePreparationMessages[data.lastAction.event] : null;
    const swapTolerance = config.edgeSwapSlippageBps ?? 0;
    element('edge-swap-tolerance').textContent = !Number.isSafeInteger(swapTolerance) || swapTolerance < 0 || swapTolerance > 10000
      ? 'Swap tolerance unavailable' : swapTolerance === 0 ? 'Exact swap quotes' : `${swapTolerance / 100}% max swap tolerance`;
    if (typeof data.nativeLamports === 'string' && /^\d+$/.test(data.nativeLamports)) nativeLamports = data.nativeLamports;
    const selectedPool = pair(data);
    if (!draftTouched) draftPositions = new Map(savedSelections().map(item => [item.positionAddress, { poolAddress: item.pool.address, positionAddress: item.positionAddress }]));
    renderPortfolio(data);
    savedPoolAddress = selectedPool.address;
    savedPositionAddress = data.positionAddress || '';
    element('pair-title').textContent = data.portfolio ? `${data.portfolio.selections.length} selected ${data.portfolio.selections.length === 1 ? 'position' : 'positions'} · Meteora DLMM` : needsPositionSelection(data) ? 'Choose wallet positions · Meteora DLMM' : `${selectedPool.symbolX} / ${selectedPool.symbolY} · Meteora DLMM`;
    const poolLink = element('pool-link');
    const validPool = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(selectedPool.address || '');
    poolLink.hidden = !validPool || Boolean(data.portfolio) || data.needsPoolSelection;
    if (validPool) poolLink.href = `https://www.meteora.ag/dlmm/${selectedPool.address}`;
    else poolLink.removeAttribute('href');
    address('selected-pool-address', selectedPool.address, 'No pool selected');
    tokenDetails('selected', selectedPool);
    if (!poolInputTouched && !poolInspection) poolInput.value = validPool ? `https://www.meteora.ag/dlmm/${selectedPool.address}` : '';
    const state = data.stopping ? 'stopping' : data.starting || activeAction === 'start' ||
      (data.running && data.lastAction?.event === 'initializing') ? 'starting'
      : data.running && !data.paused && data.lastAction?.event === 'replan' ? 'waiting'
      : data.running && !data.paused && ['position_error', 'transaction_failed'].includes(data.lastAction?.event) ? 'attention'
      : data.running && !data.paused && ['rpc_rate_limited', 'rpc_unavailable', 'edge_range_wait'].includes(data.lastAction?.event) ? 'waiting'
      : data.running && data.oneShotManualActive ? 'manual'
      : data.running && data.paused && data.positionStatuses?.some(item => !item.paused && !item.staged) ? 'attention'
      : !data.running && needsPositionSelection(data) ? 'selection' : data.canRestartClosedPosition ? 'closed' : data.paused ? 'paused'
      : data.running && !positionsOnly(data) && config.bootstrapWhenMissing && !data.positionAddress ? 'starting'
      : data.running && config.useWalletFunds && (data.portfolio || data.positionAddress) && data.walletFundingActivated === false &&
        !(positionsOnly(data) && (data.lastAction?.event === 'hold' || edgePreparationMessage)) ? 'funding'
      : data.running ? 'running' : 'stopped';
    const labels = { running: 'Running', manual: 'One-time rebalance', attention: 'Running · attention needed', funding: positionsOnly(data) ? 'Preparing positions' : 'Funding position', stopped: 'Stopped', starting: 'Starting', waiting: data.lastAction?.event === 'replan' ? 'Refreshing quote' : data.lastAction?.event === 'edge_range_wait' ? 'Waiting for equal range' : 'Waiting for RPC', stopping: 'Stopping', paused: 'Paused', closed: 'Closed position needs review', selection: 'Choose positions' };
    element('status').dataset.state = state;
    element('status-label').textContent = labels[state];
    if (state === 'running' && activeAction !== 'start') requestError = null;
    const details = {
      running: edgePreparationMessage ? data.lastAction.message || edgePreparationMessage : data.lastAction?.reason === 'active_funded_bin'
        ? feesDisabled(data) ? 'The funded bin is trading. Range changes wait for price to leave; automatic fee claiming and reinvestment are set to OFF.'
          : 'The funded bin is trading. Range changes wait for price to leave; eligible fees are checked separately.'
        : 'The bot is monitoring and managing your selected LP positions.',
      attention: ['position_error', 'transaction_failed'].includes(data.lastAction?.event) && data.lastAction.message
        ? data.lastAction.message : 'Some selected pools need review; the other positions continue. Check their status below.',
      manual: 'Executing only the requested active-bin update. Automatic management remains off afterward.',
      starting: checkingClosedStart ? 'Checking the closed position and preparing startup…'
        : data.running && config.bootstrapWhenMissing && !data.positionAddress && data.lastAction?.event !== 'initializing'
          ? 'Creating the initial funded position…' : 'Connecting to the pool and completing startup checks…',
      funding: positionsOnly(data) ? 'Moving each position’s own capital into its configured range before ongoing management.' : 'Funding the selected range before ongoing management begins.',
      waiting: data.lastAction?.event === 'replan'
        ? data.lastAction.message || 'The pool changed while planning. Refreshing before another transaction.'
        : data.lastAction?.event === 'edge_range_wait'
        ? data.lastAction.message || 'Waiting for a verified equal-value allocation. Nothing was submitted.'
        : data.lastAction?.event === 'rpc_unavailable'
        ? 'The RPC connection is temporarily unavailable. The bot will retry automatically after the cooldown.'
        : 'RPC requests are rate-limited. The bot will retry automatically after the cooldown.',
      closed: 'Start New Position will verify the closure, then create and fund a new position.',
      selection: 'Refresh your wallet positions, choose up to three distinct LP positions, and save. Positions may share the same pool. The bot stays stopped.',
      stopped: !positionsOnly(data) && config.bootstrapWhenMissing && !data.positionAddress
        ? 'Start Bot will create a new funded position, then manage it.'
        : 'The bot is not managing the position. Start it when you are ready.',
      stopping: 'Waiting for the current action to finish.',
      paused: data.canRecoverNetworkPause === true
        ? 'A temporary connection failure stopped the bot. Recover and Start will verify your saved position and SOL reserve before resuming live management.'
        : 'The bot needs attention before it can continue.',
    };
    element('status-detail').textContent = data.pending
      ? data.running || data.starting ? 'Waiting for transaction confirmation.' : 'A transaction needs reconciliation before another action.'
      : details[state];
    element('checked-at').textContent = `Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    address('wallet-address', data.owner, 'Wallet not connected');
    address('position-address', data.positionAddress,
      config.bootstrapWhenMissing ? 'Creates a new position on Start' : 'No position selected');

    const reserve = config.minReserveLamports == null ? null : units(config.minReserveLamports, 9);
    element('reserve-value').textContent = reserve === null ? 'Loading…' : `${reserve} SOL minimum`;
    const hasSavedBins = normalBinWidths.includes(config.bins);
    const hadUnsavedBins = savedBins !== null && Number(binsSelect.value) !== savedBins;
    if (hasSavedBins) {
      if (savedBins !== null && savedBins !== config.bins) settingsMessage = '';
      if (!hadUnsavedBins) binsSelect.value = String(config.bins);
      savedBins = config.bins;
    }
    element('bins-value').textContent = hasSavedBins ? `${config.bins} target ${config.bins === 1 ? 'bin' : 'bins'}` : 'Loading…';
    const chosenAsset = assetLabel(config.oneBinAssetPolicy, selectedPool);
    element('funding-value').textContent = positionsOnly(data) ? feesDisabled(data) ? 'Each position’s own principal; fees left unclaimed' : 'Each position’s own principal + LP fees' : config.useWalletFunds === true
      ? (config.bins === 1 ? (chosenAsset ? `${chosenAsset} only; the other asset stays in wallet`
        : 'Larger-value asset; other asset stays in wallet')
        : config.twoSided ? `All available ${selectedPool.symbolX} + ${selectedPool.symbolY}` : 'Available starting asset')
      : config.useWalletFunds === false ? 'Existing position only' : 'Loading…';
    element('funding-detail').textContent = positionsOnly(data) ? `Spare wallet tokens are not deposited. Native SOL pays gas and rent above the ${reserveLabel(data)} reserve.` : config.useWalletFunds
      ? 'Uses the selected pair only. Protects native SOL for the reserve, fees and rent.'
      : 'Wallet funds can still pay network fees and account rent.';
    const threshold = config.compoundThresholdUsdcMicro == null || config.compoundThresholdUsdcMicro === ''
      ? null : units(config.compoundThresholdUsdcMicro, 6);
    const usdAnchor = [selectedPool.tokenX, selectedPool.tokenY].some(mint => mint === SOL_MINT || mint === USDC_MINT);
    const solTrigger = config.compoundTriggerAsset === 'SOL';
    const pendingSolPolicy = solTrigger && data.running && config.solFeeCompoundingCapable === false;
    const selections = data.portfolio?.selections || [];
    const solSelections = selections.filter(selection => poolHasSol(selection.pool));
    const noSolTrigger = solTrigger && (selections.length ? solSelections.length === 0 : !poolHasSol(selectedPool));
    const compoundEdge = solSelections.some(selection => positionStatus(data, selection)?.edgeMode?.enabled);
    const compoundEqualActive = solSelections.some(selection => {
      const status = positionStatus(data, selection);
      return !status?.edgeMode?.enabled && status?.activeMode?.enabled && isEqualActiveMode(data, status.activeMode);
    });
    const compoundRecycleActive = solSelections.some(selection => {
      const status = positionStatus(data, selection);
      return !status?.edgeMode?.enabled && status?.activeMode?.enabled && isRecycleActiveMode(data, status.activeMode) && !isNoSwapActiveFeeMode(data, status.activeMode);
    });
    const compoundStandard = solSelections.some(selection => {
      const status = positionStatus(data, selection);
      return !status?.edgeMode?.enabled && !(status?.activeMode?.enabled && (isEqualActiveMode(data, status.activeMode) || isRecycleActiveMode(data, status.activeMode)));
    });
    const compoundEqualActiveNeedsRestart = data.running && solSelections.some(selection => {
      const status = positionStatus(data, selection);
      return !status?.edgeMode?.enabled && status?.activeMode?.enabled && isEqualActiveMode(data, status.activeMode) && !equalActiveWorkerReady(data, status.activeMode);
    });
    const compoundPlacement = selections.length
      ? `${compoundEdge ? 'Edge-range positions rebuild the same window with principal and qualifying fees to restore equal bin values. ' : ''}${compoundEqualActive ? compoundEqualActiveNeedsRestart ? 'Equal-value Active-bin compounding is saved; restart this older worker to apply it. ' : 'Active-bin positions rebuild their own principal and qualifying fees in the same window to restore equal bin values, independently of the range-exit trigger. ' : ''}${compoundRecycleActive ? data.running && data.activeRecycleCapable !== true ? 'Active-bin Spot fee deposits are saved; restart this older worker to apply them. ' : 'Active-bin fee compounding adds both earned fee assets using Spot deposits in the existing range, independently of rotations and without withdrawing principal. ' : ''}${compoundStandard ? `${data.config?.activeEqualPolicyVersion >= 1 ? 'Adjacent' : 'Active / adjacent'} positions add fees to compatible existing bins without withdrawing principal. ` : ''}`
      : 'Fees are added to compatible existing bins. ';
    element('compound-value').textContent = threshold === null ? 'Off' : pendingSolPolicy
      ? 'SOL fee rule saved; restart the bot to apply'
      : noSolTrigger ? 'Inactive — selected pools have no SOL fees'
      : solTrigger
      ? `Unclaimed SOL LP fees greater than $${threshold}; reinvest both fee assets`
      : data.portfolio
      ? `Each LP’s own fees greater than $${threshold}; claims wait when USD pricing is unavailable`
      : usdAnchor
      ? `LP fees greater than $${threshold} when USD pricing is verified`
      : 'Fee claims wait for verified USD pricing; range management continues.';
    element('compound-detail').textContent = threshold === null ? 'Automatic fee compounding is off. Range management continues.' : pendingSolPolicy
      ? 'The current worker was started before this compounding update. Stop Bot, wait for Stopped, and start again to load the SOL-only threshold.'
      : noSolTrigger ? 'These pools do not contain SOL, so token fees alone do not trigger automatic compounding. Range management continues.'
      : solTrigger
      ? `Only SOL fees count toward the trigger. Other-token fees do not count or block a supported fee deposit. ${selections.length ? `Applies to ${solSelections.map(poolName).join(', ')}. ` : ''}${compoundPlacement}Both earned fee assets are reinvested; the ${reserveLabel(data)} reserve stays protected. ${data.config?.positionResidualTrackingVersion === 1 ? 'Verified swap and rounding leftovers are queued for the same position’s next Active-bin or Edge-range rebalance or qualifying fee compounding.' : 'Small swap or rounding leftovers can remain in the wallet.'} Pools without SOL fees do not trigger compounding.`
      : 'SOL-only fees can compound within the current range. Fees in other tokens compound on a range update. Restart the external launcher to load a changed backend policy.';

    const noSwapActiveSelections = selections.filter(selection => {
      const status = positionStatus(data, selection);
      return !status?.edgeMode?.enabled && status?.activeMode?.enabled && isNoSwapActiveFeeMode(data, status.activeMode);
    });
    if (noSwapActiveSelections.length) {
      const legacySelections = selections.filter(selection => !noSwapActiveSelections.includes(selection));
      const legacySolSelections = legacySelections.filter(selection => poolHasSol(selection.pool));
      const needsFeeRestart = data.running && data.activeFeePolicyCapable !== true;
      const legacyThreshold = legacySolSelections.length ? threshold === null
        ? ' Other selected SOL-fee strategies: compounding off.' : ` Other selected SOL-fee strategies: SOL fees greater than $${threshold}.` : '';
      element('compound-value').textContent = `${needsFeeRestart ? 'Active-bin combined-fee rule saved; restart to apply. ' : ''}Each Active-bin position: combined accrued fees at least $20; claim both assets.${legacyThreshold}`;
      element('compound-detail').textContent = `${needsFeeRestart ? 'This worker has not loaded the combined-fee, no-swap Spot policy. Stop Bot, wait for Stopped, then Start Bot to apply it. ' : ''}For ${noSwapActiveSelections.map(poolName).join(', ')}, each position’s two fee assets count together toward $20 using verified USD prices. All accrued fees are claimed, including amounts that cannot currently be deposited. Spot deposits add each asset separately to compatible existing inactive bins: token X above the active bin and token Y below it. The active bin is excluded, principal stays in place, and fees and verified leftovers are never swapped. Incompatible claimed amounts stay queued for the same position and are retried later without a new $20 threshold. Bin-rotation conversions use only the outgoing bin’s principal. The ${reserveLabel(data)} reserve remains protected.${legacySelections.length ? ` ${compoundPlacement}${legacyThreshold.trim()}` : ''}`;
    }
    if (feesDisabled(data)) {
      element('compound-value').textContent = feeManagementNeedsRestart(data)
        ? 'Fee claiming and reinvestment OFF saved; restart the older worker to apply'
        : 'Off — fees stay unclaimed';
      element('compound-detail').textContent = `${feesOffNotice(data)} No $20 combined-fee or SOL-fee threshold is active. Rebalancing uses position principal and preserves the ${reserveLabel(data)} reserve.`;
    }

    const action = data.lastAction;
    element('last-action').textContent = actionLabel(action);
    const time = element('last-action-time');
    const actionDate = action?.at ? new Date(action.at) : null;
    if (actionDate && !Number.isNaN(actionDate.getTime())) {
      time.dateTime = actionDate.toISOString();
      time.textContent = actionDate.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    } else {
      time.textContent = '';
      time.removeAttribute('datetime');
    }
    const transaction = element('transaction-link');
    const signature = typeof action?.signature === 'string' ? action.signature : '';
    const validSignature = /^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(signature);
    transaction.hidden = !validSignature;
    if (validSignature) transaction.href = `https://solscan.io/tx/${encodeURIComponent(signature)}`;
    else transaction.removeAttribute('href');
    if (requestError) message(requestError);
    else if (data.error && state !== 'starting' && state !== 'stopping') {
      lastStatusError = String(data.error);
      message(lastStatusError);
    } else {
      if (lastStatusError && element('request-message').textContent === lastStatusError) message('');
      lastStatusError = null;
    }
    buttons();
  }

  async function getJson(path, options = {}, timeoutMs = 8000) {
    const response = await fetch(path, { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(timeoutMs), ...options });
    let data;
    try { data = await response.json(); }
    catch { throw new Error('The local controls returned an unreadable response.'); }
    if (!response.ok) throw new Error(data?.error || `Local request failed (${response.status}).`);
    return data;
  }

  async function refreshStatus() {
    if (statusBusy || stopBusy || (actionBusy && !workerAction(activeAction))) return;
    statusBusy = true;
    const generation = actionGeneration;
    const capturedModeGeneration = modeGeneration;
    try {
      const data = await getJson('/api/status');
      if (generation === actionGeneration && capturedModeGeneration === modeGeneration && (!actionBusy || workerAction(activeAction))) {
        render(data);
        const closedKey = closedDiscoveryKey(data);
        if ((!discoveryAutoAttempted || (closedKey && !closedDiscoveryAttempts.has(closedKey))) && positionsOnly(data) &&
            data.canSelectPool === true && !data.running && !data.starting && !data.stopping && !data.pending &&
            !data.poolSelectionBusy && !data.manualSubmissionBusy && modeSaves.size === 0 && edgeModeSaves.size === 0) {
          discoveryAutoAttempted = true;
          if (closedKey) closedDiscoveryAttempts.add(closedKey);
          Promise.resolve().then(() => requestAction('positions/discover'));
        }
      }
    } catch {
      if (generation !== actionGeneration || (actionBusy && !workerAction(activeAction))) return;
      connected = false;
      element('status').dataset.state = 'unavailable';
      element('status-label').textContent = 'Unavailable';
      element('status-detail').textContent = 'Cannot reach the local controls. Status will be checked again automatically.';
      buttons();
    } finally { statusBusy = false; }
  }

  async function postAction(action, body) {
    if (!sessionToken) {
      const session = await getJson('/api/session');
      if (typeof session.token !== 'string' || !session.token) throw new Error('Reload this page to reconnect the local controls.');
      sessionToken = session.token;
    }
    if (workerAction(action)) { startRequestSent = true; buttons(); }
    return getJson(`/api/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Meteora-Token': sessionToken },
      body: JSON.stringify(body),
    }, action === 'start' || action.includes('/') ? 30000 : 8000);
  }

  async function savePositionBins(positionAddress) {
    const input = positionBinInputs.find(item => item.selection.positionAddress === positionAddress);
    if (!input || input.button.disabled || !connected) return;
    const bins = Number(input.select.value), expectedRevision = input.status?.binsRevision;
    if (!normalBinWidths.includes(bins)) return;
    const generation = ++modeGeneration;
    positionBinSaves.set(positionAddress, generation); positionBinMessages.delete(positionAddress); buttons();
    try {
      const data = await postAction('positions/settings', { positionAddress, bins,
        ...(Number.isSafeInteger(expectedRevision) ? { expectedRevision } : {}) });
      if (positionBinSaves.get(positionAddress) !== generation) return;
      const current = data.positionStatuses?.find(item => item.positionAddress === positionAddress);
      if (current?.bins !== bins) throw new Error('The position’s bin setting could not be confirmed. Refresh before starting.');
      const target = latestStatus.positionStatuses?.find(item => item.positionAddress === positionAddress);
      if (target) Object.assign(target, current);
      positionBinDrafts.delete(positionAddress);
      positionBinMessages.set(positionAddress, `Saved ${bins} ${bins === 1 ? 'bin' : 'bins'} for this position. Start Bot to apply.`);
    } catch (error) {
      positionBinMessages.set(positionAddress, error instanceof Error ? error.message : 'The position’s bins could not be saved.');
    } finally {
      if (positionBinSaves.get(positionAddress) === generation) {
        positionBinSaves.delete(positionAddress); modeGeneration++;
        renderPortfolio(latestStatus); buttons(); await refreshStatus();
      }
    }
  }

  async function saveMode(positionAddress, enabled, expectedRevision, expectedModeId) {
    const input = modeInputs.find(item => item.selection.positionAddress === positionAddress)?.toggle;
    if (!input || input.disabled || !connected) return;
    if (enabled && modeNonceRequired() && !validModeId(expectedModeId)) { renderPortfolio(latestStatus); buttons(); return; }
    const generation = ++modeGeneration;
    modeSaves.set(positionAddress, { generation, enabled }); modeMessages.delete(positionAddress);
    renderPortfolio(latestStatus); buttons();
    try {
      const data = await postAction('positions/active-mode', { positionAddress, enabled, expectedRevision,
        ...(enabled && modeNonceRequired() ? { expectedModeId } : {}) });
      if (modeSaves.get(positionAddress)?.generation !== generation) return;
      const current = data.positionStatuses?.find(item => item.positionAddress === positionAddress)?.activeMode || data.activeMode;
      if (!current || current.enabled !== enabled || !Number.isSafeInteger(current.revision)) throw new Error('The saved mode could not be confirmed. Refresh its status before trying again.');
      const savedStatus = data.positionStatuses?.find(item => item.positionAddress === positionAddress);
      if (enabled && (savedStatus?.edgeMode?.enabled || savedStatus?.strategyModeConflict)) throw new Error('The other strategy is still ON. Refresh the dashboard before choosing a mode.');
      const target = latestStatus?.positionStatuses?.find(item => item.positionAddress === positionAddress);
      if (target && savedStatus) Object.assign(target, savedStatus);
      else if (target) target.activeMode = current;
    } catch (error) {
      if (modeSaves.get(positionAddress)?.generation === generation) modeMessages.set(positionAddress,
        error instanceof Error ? error.message : 'The mode could not be saved. Refresh before trying again.');
    } finally {
      if (modeSaves.get(positionAddress)?.generation === generation) {
        modeSaves.delete(positionAddress); modeGeneration++;
        renderPortfolio(latestStatus); buttons(); await refreshStatus();
      }
    }
  }

  async function saveEdgeMode(positionAddress, enabled, expectedRevision, expectedModeId, width, widthOnly = false) {
    const inputs = edgeModeInputs.find(item => item.selection.positionAddress === positionAddress);
    const editingWidth = width !== undefined;
    if (!inputs || !connected || (widthOnly ? inputs.select.disabled : inputs.toggle.disabled)) return;
    if ((enabled || editingWidth) && (!validModeId(expectedModeId) || !edgeBinWidths.includes(width))) {
      renderPortfolio(latestStatus); buttons(); return;
    }
    const generation = ++modeGeneration;
    const currentWidth = width ?? latestStatus?.positionStatuses?.find(item => item.positionAddress === positionAddress)?.edgeMode?.width ?? 5;
    edgeModeSaves.set(positionAddress, { generation, enabled, width: currentWidth }); edgeModeMessages.delete(positionAddress);
    renderPortfolio(latestStatus); buttons();
    try {
      const data = await postAction('positions/edge-mode', { positionAddress, enabled,
        ...(editingWidth ? { width, expectedRevision, expectedModeId } : {}) });
      if (edgeModeSaves.get(positionAddress)?.generation !== generation) return;
      const current = data.positionStatuses?.find(item => item.positionAddress === positionAddress)?.edgeMode || data.edgeMode;
      if (!current || current.enabled !== enabled || !edgeBinWidths.includes(current.width) || !Number.isSafeInteger(current.revision) ||
          (editingWidth && current.width !== width)) throw new Error('The saved edge range could not be confirmed. Refresh before trying again.');
      if (enabled && !isRecenterMode(current)) throw new Error('The server did not confirm the recentering strategy. Reload the updated dashboard before starting.');
      const savedStatus = data.positionStatuses?.find(item => item.positionAddress === positionAddress);
      if (enabled && (savedStatus?.activeMode?.enabled || savedStatus?.strategyModeConflict)) throw new Error('The other strategy is still ON. Refresh the dashboard before choosing a mode.');
      const target = latestStatus?.positionStatuses?.find(item => item.positionAddress === positionAddress);
      if (target && savedStatus) Object.assign(target, savedStatus);
      else if (target) target.edgeMode = current;
    } catch (error) {
      if (edgeModeSaves.get(positionAddress)?.generation === generation) edgeModeMessages.set(positionAddress,
        error instanceof Error ? error.message : 'The edge range could not be saved. Refresh before trying again.');
    } finally {
      if (edgeModeSaves.get(positionAddress)?.generation === generation) {
        edgeModeSaves.delete(positionAddress); modeGeneration++;
        renderPortfolio(latestStatus); buttons(); await refreshStatus();
      }
    }
  }

  async function stopDuringStart() {
    if (stopBusy || stopButton.disabled) return;
    stopBusy = true;
    const generation = ++actionGeneration;
    requestError = null;
    message(''); buttons();
    try {
      const data = await postAction('stop', {});
      if (generation === actionGeneration) render(data);
    } catch (error) {
      sessionToken = null;
      requestError = error instanceof Error ? error.message : 'Stop could not be confirmed. Check the status.';
      message(requestError);
    } finally { stopBusy = false; buttons(); await refreshStatus(); }
  }

  async function requestAction(action) {
    if (!connected) return;
    if (action === 'stop' && workerAction(activeAction)) return stopDuringStart();
    if (actionBusy || stopBusy) return;
    const button = action === 'start' ? startButton : action === 'stop' ? stopButton
      : action === 'pool/inspect' ? poolLoad : action === 'pool/select' ? poolSave : action === 'positions/discover' ? positionsRefresh : action === 'portfolio/select' ? portfolioSave : binsSave;
    if (!button) return;
    if (button.disabled) return;
    const requestedBins = Number(binsSelect.value);
    const restartClosedPosition = action === 'start' && latestStatus?.canRestartClosedPosition === true;
    actionBusy = true;
    activeAction = action;
    checkingClosedStart = restartClosedPosition;
    const generation = ++actionGeneration;
    requestError = null;
    message('');
    if (action === 'start') render(latestStatus);
    else buttons();
    try {
      const body = action === 'settings' ? { bins: requestedBins } : action === 'pool/inspect' ? { pool: poolInput.value.trim() }
        : action === 'pool/select' ? { pool: poolInspection.pool.address, positionAddress: positionSelect.value }
        : action === 'portfolio/select' ? { selections: [...draftPositions.values()], fundingPolicy: 'positions_only' }
        : restartClosedPosition ? { restartClosedPosition: true } : {};
      const data = await postAction(action, body);
      if (generation !== actionGeneration) return;
      if (data?.error && action !== 'settings') throw new Error(String(data.error));
      if (action === 'pool/inspect') { renderInspection(data); return; }
      if (action === 'positions/discover') { renderDiscovered(data); return; }
      if (action === 'portfolio/select') {
        draftTouched = false; positionsNotice = 'Positions saved. Each uses its own capital and fees. The bot remains stopped.';
        poolInspection = null; poolInputTouched = false; element('pool-preview').hidden = true;
      }
      if (action === 'pool/select') {
        poolInspection = null; poolInputTouched = false;
        element('pool-preview').hidden = true;
        positionSelect.replaceChildren(option('', 'Choose a position'));
        poolNotice = 'Pool and position saved. Existing LPs stay open; the bot remains stopped.';
      }
      if (action === 'settings') {
        if (data.config?.bins !== requestedBins) throw new Error('The saved bin setting could not be confirmed. Check the current range before starting.');
        savedBins = requestedBins;
        binsSelect.value = String(requestedBins);
        settingsMessage = `Saved. Start Bot to apply the ${requestedBins}-bin target to Active / adjacent positions.`;
      }
      render(data);
    } catch (error) {
      sessionToken = null;
      if (generation === actionGeneration) {
        requestError = action === 'start' && ['TimeoutError', 'AbortError'].includes(error?.name)
          ? 'Startup is taking longer. Check the status; Stop Bot can cancel a start still in progress.'
          : error instanceof Error ? error.message : 'The request could not be confirmed. Checking status again.';
        message(requestError);
        if (action.startsWith('pool/')) poolNotice = requestError;
      }
    } finally {
      actionBusy = false;
      activeAction = null;
      startRequestSent = false;
      buttons();
      await refreshStatus();
    }
  }

  startButton.addEventListener('click', () => requestAction('start'));
  positionsRefresh.addEventListener('click', () => requestAction('positions/discover'));
  portfolioSave.addEventListener('click', () => requestAction('portfolio/select'));
  stopButton.addEventListener('click', () => requestAction('stop'));
  binsSave.addEventListener('click', () => requestAction('settings'));
  binsSelect.addEventListener('change', () => { settingsMessage = ''; buttons(); });
  poolLoad.addEventListener('click', () => requestAction('pool/inspect'));
  poolSave.addEventListener('click', () => requestAction('pool/select'));
  poolInput.addEventListener('input', () => {
    poolInputTouched = true; poolInspection = null; poolNotice = '';
    element('pool-preview').hidden = true;
    positionSelect.replaceChildren(option('', 'Choose a position'));
    buttons();
  });
  positionSelect.addEventListener('change', buttons);
  window.addEventListener('pageshow', refreshStatus);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshStatus(); });
  refreshStatus();
  window.setInterval(refreshStatus, 3000);
})();
