import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { LocalBotController } from './local-controller.mjs';
import { readBotConfig, redactError } from './bot-config.mjs';
import { readPortfolio } from './portfolio-store.mjs';
import { PublicKey } from '@solana/web3.js';
import { isEdgeBinWidth } from './edge-range.mjs';
import { isBinWidth } from './bin-widths.mjs';

const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url));

export function createControlServer({ controller = new LocalBotController(), testMode = false } = {}) {
  if (typeof testMode !== 'boolean') throw new TypeError('The testMode option must be a boolean.');
  const token = randomBytes(32).toString('hex');
  const server = http.createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const json = (status, value) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(value));
    };
    const port = server.address()?.port;
    const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    const expectedOrigin = `http://${request.headers.host}`;
    const route = (request.url || '').split('?')[0];
    const publicAsset = request.method === 'GET' && ['/', '/control.js', '/control.css'].includes(route);
    if (!hosts.has(request.headers.host) || !['127.0.0.1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress) ||
        (!publicAsset && request.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(request.headers['sec-fetch-site']))) {
      json(403, { error: 'Only this local dashboard may control the bot.' }); return;
    }
    try {
      if (testMode && request.method === 'POST') {
        json(403, { error: 'The test dashboard is read-only.' }); return;
      }
      if (request.method === 'GET' && route === '/api/session') { json(200, { token }); return; }
      if (request.method === 'GET' && route === '/api/status') { json(200, { ...controller.status(), ...(testMode ? { testMode: true } : {}) }); return; }
      if (request.method === 'POST' && ['/api/start', '/api/stop', '/api/settings', '/api/pool/inspect', '/api/pool/select', '/api/positions/discover', '/api/positions/settings', '/api/portfolio/select', '/api/positions/rebalance-active', '/api/positions/active-mode', '/api/positions/edge-mode'].includes(route)) {
        const supplied = request.headers['x-meteora-token'];
        if (request.headers.origin !== expectedOrigin || typeof supplied !== 'string' || !/^[0-9a-f]{64}$/.test(supplied) ||
            !timingSafeEqual(Buffer.from(supplied), Buffer.from(token)) ||
            request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
          json(403, { error: 'Dashboard session check failed. Reload this page.' }); return;
        }
        let bodySize = 0;
        let body = '';
        for await (const chunk of request) {
          bodySize += chunk.length;
          if (bodySize > 1024) { json(413, { error: 'Request is too large.' }); return; }
          body += chunk.toString('utf8');
        }
        let status;
        let settings;
        try { settings = JSON.parse(body); } catch { json(400, { error: 'Invalid control JSON.' }); return; }
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) { json(400, { error: 'Invalid control options.' }); return; }
        if (route === '/api/positions/settings') {
          if (Object.keys(settings).some(key => !['positionAddress', 'bins', 'expectedRevision'].includes(key)) ||
              typeof settings.positionAddress !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(settings.positionAddress) ||
              !isBinWidth(settings.bins) || ('expectedRevision' in settings && (!Number.isSafeInteger(settings.expectedRevision) || settings.expectedRevision < 0))) {
            json(400, { error: 'Choose a saved position and supported bin count. Refresh its settings before saving.' }); return;
          }
          status = await controller.updatePositionSettings(settings);
        } else if (route === '/api/positions/edge-mode') {
          const edit = settings.enabled === true || Object.hasOwn(settings, 'width');
          if (Object.keys(settings).some(key => !['positionAddress', 'enabled', 'width', 'expectedRevision', 'expectedModeId'].includes(key)) ||
              typeof settings.positionAddress !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(settings.positionAddress) ||
              typeof settings.enabled !== 'boolean' || ('width' in settings && !isEdgeBinWidth(settings.width)) ||
              (('expectedRevision' in settings || edit) && (!Number.isSafeInteger(settings.expectedRevision) || settings.expectedRevision < 0)) ||
              (('expectedModeId' in settings || edit) && (typeof settings.expectedModeId !== 'string' ||
                !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(settings.expectedModeId)))) {
            json(400, { error: 'Choose a selected position and supported edge range. Refresh its current switch before enabling or changing bins.' }); return;
          }
          status = controller.setEdgeMode(settings);
        } else if (route === '/api/positions/active-mode') {
          if (Object.keys(settings).some(key => !['positionAddress', 'enabled', 'expectedRevision', 'expectedModeId'].includes(key)) ||
              typeof settings.positionAddress !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(settings.positionAddress) ||
              typeof settings.enabled !== 'boolean' ||
              (('expectedRevision' in settings || settings.enabled) && (!Number.isSafeInteger(settings.expectedRevision) || settings.expectedRevision < 0)) ||
              (('expectedModeId' in settings || settings.enabled) && (typeof settings.expectedModeId !== 'string' ||
                !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(settings.expectedModeId)))) {
            json(400, { error: 'Choose a selected position and ON or OFF. Refresh its current mode before enabling it.' }); return;
          }
          status = controller.setActiveMode(settings);
        } else if (route === '/api/positions/rebalance-active') {
          if (Object.keys(settings).length !== 2 || typeof settings.positionAddress !== 'string' ||
              !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(settings.positionAddress) || typeof settings.requestId !== 'string' ||
              !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(settings.requestId)) {
            json(400, { error: 'Choose a selected position and a valid one-time request ID.' }); return;
          }
          status = await controller.rebalanceActive(settings);
        } else if (route === '/api/positions/discover') {
          if (Object.keys(settings).length) { json(400, { error: 'Wallet discovery does not accept an owner override.' }); return; }
          status = await controller.discoverPositions();
        } else if (route === '/api/portfolio/select') {
          const chosen = settings.selections;
          const key = value => typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
          if (Object.keys(settings).length !== 2 || settings.fundingPolicy !== 'positions_only' ||
              !Array.isArray(chosen) || chosen.length < 1 || chosen.length > 3 || chosen.some(item =>
                !item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 2 ||
                !key(item.poolAddress) || !key(item.positionAddress)) ||
              new Set(chosen.map(item => item.positionAddress)).size !== chosen.length) {
            json(400, { error: 'Choose one to three distinct positions, using each position’s own funds.' }); return;
          }
          status = await controller.selectPortfolio(settings);
        } else if (route === '/api/pool/inspect' || route === '/api/pool/select') {
          const allowed = route === '/api/pool/inspect' ? ['pool'] : ['pool', 'positionAddress'];
          if (Object.keys(settings).length !== allowed.length || Object.keys(settings).some(key => !allowed.includes(key)) ||
              typeof settings.pool !== 'string' || !settings.pool.trim() || settings.pool.length > 512 ||
              (route === '/api/pool/select' && (typeof settings.positionAddress !== 'string' || !settings.positionAddress.trim() || settings.positionAddress.length > 64))) {
            json(400, { error: 'Enter a valid pool URL/address and choose one owned position.' }); return;
          }
          status = route === '/api/pool/inspect' ? await controller.inspectPool(settings) : await controller.selectPool(settings);
        } else if (route === '/api/settings') {
          if (!settings || Array.isArray(settings) || Object.keys(settings).length !== 1 ||
              !isBinWidth(settings.bins)) {
            json(400, { error: 'Choose 1 through 5 bins, or 10 through 100 in steps of five.' }); return;
          }
          status = controller.updateSettings(settings);
        } else if (route === '/api/start') {
          if (Object.keys(settings).some(key => key !== 'restartClosedPosition') ||
              ('restartClosedPosition' in settings && typeof settings.restartClosedPosition !== 'boolean')) {
            json(400, { error: 'Invalid start options.' }); return;
          }
          status = await controller.start(settings);
        } else {
          if (Object.keys(settings).length) { json(400, { error: 'Invalid stop options.' }); return; }
          status = controller.stop();
        }
        json(200, { ...status, ...(testMode ? { testMode: true } : {}) }); return;
      }
      if (request.method === 'GET') {
        const assets = {
          '/': ['control.html', 'text/html'],
          '/control.css': ['control.css', 'text/css'],
          '/control.js': ['control.js', 'text/javascript'],
        };
        if (assets[route]) {
          const [file, contentType] = assets[route];
          response.writeHead(200, { 'Content-Type': `${contentType}; charset=utf-8` });
          let content = fs.readFileSync(path.join(publicDirectory, file), 'utf8');
          if (testMode && file === 'control.html') content = content
            .replace('<title>Meteora bot</title>', '<title>DRY RUN TEST · Meteora bot</title>')
            .replace('<main class="app">', '<main class="app"><section class="notice" role="note"><strong>DRY RUN TEST — NO TRANSACTION SIGNING</strong><br>Uses an isolated test profile without a usable signing key. Test actions cannot activate the real bot.</section>')
            .replace('<h1>Meteora bot</h1>', '<h1>Meteora bot · DRY RUN</h1>');
          response.end(content); return;
        }
      }
      json(404, { error: 'Not found.' });
    } catch (error) {
      // Controller errors are local, controlled messages; never expose stacks.
      const message = error instanceof Error ? error.message : 'The local action could not finish.';
      json(409, { error: message });
    }
  });
  return server;
}

export function parseControlOptions(args = []) {
  let startBot = false, checkOnly = false, profile = null;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--start-bot' && !startBot) startBot = true;
    else if (args[index] === '--check-only' && !checkOnly) checkOnly = true;
    else if (args[index] === '--profile' && profile === null && typeof args[index + 1] === 'string' &&
        args[index + 1].trim() && !args[index + 1].startsWith('--')) profile = path.resolve(args[++index]);
    else throw new Error('Usage: node src/control-server.mjs [--profile DIRECTORY] [--start-bot | --check-only]');
  }
  if (checkOnly && (profile === null || startBot)) throw new Error('--check-only requires --profile and cannot start the bot.');
  return { startBot, checkOnly, profile };
}

function startupMessage(error, config) {
  return redactError(error, config).replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, '[URL redacted]').slice(0, 1000);
}

/** The explicit profile is also inherited by the worker launched by this dashboard. */
export async function main(args = process.argv.slice(2), {
  environment = process.env, platform = process.platform, print = console.log,
  controllerFactory = options => new LocalBotController(options), serverFactory = createControlServer,
} = {}) {
  const options = parseControlOptions(args);
  const port = Number(environment.BOT_CONTROL_PORT || '8787');
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid local dashboard port.');
  let config;
  let restoreEnvironment = () => {};
  if (options.profile !== null) {
    const bound = { BOT_ENV_FILE: path.join(options.profile, 'bot.env'),
      BOT_STATE_FILE: path.join(options.profile, 'state.json'),
      BOT_WALLET_FILE: path.join(options.profile, platform === 'win32' ? 'wallet.dpapi' : 'wallet.json') };
    try {
      if (!fs.existsSync(bound.BOT_ENV_FILE)) throw new Error('The selected profile has no bot.env file. Use the existing saved profile directory.');
      config = readBotConfig({ ...environment, ...bound });
      try { new PublicKey(config.ownerPublicKey); } catch { throw new Error('The selected profile has no valid public wallet address.'); }
      if (!fs.existsSync(config.walletFile)) throw new Error('The selected profile has no saved signing wallet.');
      const portfolio = readPortfolio(config);
      const count = portfolio ? portfolio.selections.length : (config.positionAddress ? 1 : 0);
      if (!count && !portfolio) throw new Error('The selected profile has no saved positions. Choose and save an owned position first.');
      print(JSON.stringify({ event: options.checkOnly ? 'profile_checked' : 'dashboard_profile', directory: options.profile,
        owner: config.ownerPublicKey, positions: count, reserveLamports: config.minReserveLamports.toString() }));
      if (options.checkOnly) return { checked: true };
      const previous = Object.fromEntries(Object.keys(bound).map(key => [key, environment[key]]));
      Object.assign(environment, bound);
      restoreEnvironment = () => {
        for (const key of Object.keys(bound)) {
          if (environment[key] !== bound[key]) continue;
          if (previous[key] === undefined) delete environment[key]; else environment[key] = previous[key];
        }
      };
    } catch (error) { throw new Error(`Profile check failed: ${startupMessage(error, config)}`); }
  }
  let controller, server;
  try {
    controller = controllerFactory({ loadConfig: () => readBotConfig(environment) });
    server = serverFactory({ controller });
  } catch (error) { restoreEnvironment(); throw new Error(`Dashboard initialization failed: ${startupMessage(error, config)}`); }
  server.once('close', restoreEnvironment);
  try {
    await new Promise((resolve, reject) => {
      const ready = () => { server.removeListener('error', reject); resolve(); };
      server.once('error', reject); server.listen(port, '127.0.0.1', ready);
    });
  } catch (error) {
    restoreEnvironment();
    if (error?.code === 'EADDRINUSE') throw new Error(`Dashboard port ${port} is already in use. Inspect the existing dashboard; no second bot was started.`);
    throw new Error(`Dashboard listen failed: ${startupMessage(error, config)}`);
  }
  if (options.startBot) {
    try { await controller.start(); }
    catch (error) {
      // This closes only the HTTP listener created above. Never kill or retry a worker.
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
      throw new Error(`Bot startup failed: ${startupMessage(error, config)}`);
    }
  }
  print(JSON.stringify({ event: 'dashboard_ready', url: `http://127.0.0.1:${port}` }));
  return { server, controller };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(startupMessage(error)); process.exitCode = 1; });
}
