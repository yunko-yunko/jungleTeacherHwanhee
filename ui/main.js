'use strict';
const { app, BrowserWindow, ipcMain, globalShortcut, protocol, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { AppService } = require('../service/app-service');
const { OverlayPolicy } = require('./overlay-policy');
const { createOverlayBounds, clampBoundsToDisplays, OVERLAY_WIDTH, OVERLAY_HEIGHT } = require('./window-layout');
protocol.registerSchemesAsPrivileged([{ scheme: 'jungle', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
const smoke = process.argv.includes('--smoke');
const demo = smoke || process.argv.includes('--demo');
if (smoke) {
  const smokeProfile = path.join(app.getPath('temp'), 'jungle-teacher-smoke-profile');
  require('node:fs').mkdirSync(smokeProfile, { recursive: true });
  app.setPath('userData', smokeProfile);
}
let dashboard;
let overlay;
let service;
let quitting = false;
let lastState;
let overlayInteractionLocked;
let positionSaveTimer;
let positionWrite = Promise.resolve();
let exitReady = false;
const policy = new OverlayPolicy();
const shortcuts = { toggle: false, lock: false };
const smokeErrors = [];
const uiPath = __dirname;
const contentSecurityPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function overlayBounds() {
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  let saved = null;
  if (!smoke) {
    try { saved = JSON.parse(await fs.readFile(path.join(app.getPath('userData'), 'overlay-position.json'), 'utf8')); } catch { /* First launch or corrupt position: use the default. */ }
  }
  const areas = screen.getAllDisplays().map(display => display.workArea);
  const bounds = saved && Number.isSafeInteger(saved.x) && Number.isSafeInteger(saved.y)
    ? { x: saved.x, y: saved.y, width: OVERLAY_WIDTH, height: OVERLAY_HEIGHT }
    : createOverlayBounds(workArea);
  return clampBoundsToDisplays(bounds, areas);
}

function saveOverlayPosition() {
  if (smoke || !overlay || overlay.isDestroyed()) return positionWrite;
  const bounds = overlay.getBounds();
  const file = path.join(app.getPath('userData'), 'overlay-position.json');
  positionWrite = positionWrite.catch(() => {}).then(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(`${file}.tmp`, JSON.stringify(bounds));
    await fs.rename(`${file}.tmp`, file);
  }).catch(() => {});
  return positionWrite;
}

function keepOverlayOnScreen() {
  if (!overlay || overlay.isDestroyed()) return;
  overlay.setBounds(clampBoundsToDisplays(overlay.getBounds(), screen.getAllDisplays().map(display => display.workArea)));
}

function secureWindow(options) {
  const win = new BrowserWindow({
    show: false,
    backgroundColor: '#091522',
    ...options,
    webPreferences: { preload: path.join(uiPath, 'preload.js'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, backgroundThrottling: false }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  if (smoke) win.webContents.on('console-message', details => { if (details.level === 'error') smokeErrors.push(details.message); });
  return win;
}

function decoratedState() {
  return { ...lastState, overlay: { visible: policy.visible, locked: policy.locked, shortcutsAvailable: shortcuts.toggle && shortcuts.lock, shortcuts: { ...shortcuts } } };
}

function broadcast() {
  if (!lastState) return;
  const state = decoratedState();
  for (const win of [dashboard, overlay]) if (win && !win.isDestroyed()) win.webContents.send('jungle:state', state);
}

function syncOverlay() {
  if (!overlay || overlay.isDestroyed()) return;
  if (overlayInteractionLocked !== policy.locked) {
    overlay.setIgnoreMouseEvents(policy.locked, { forward: true });
    overlay.setFocusable(!policy.locked);
    overlayInteractionLocked = policy.locked;
  }
  if (policy.visible) {
    if (!overlay.isVisible()) overlay.showInactive();
    overlay.setAlwaysOnTop(true, 'screen-saver');
  } else overlay.hide();
  broadcast();
}

function trustedSender(event) {
  const sender = [dashboard, overlay].find(win => win && !win.isDestroyed() && win.webContents === event.sender);
  if (!sender || event.senderFrame !== event.sender.mainFrame) throw new Error('허용되지 않은 요청입니다.');
  const url = new URL(event.senderFrame.url);
  if (url.protocol !== 'jungle:' || url.hostname !== 'app' || url.pathname !== '/index.html') throw new Error('허용되지 않은 화면입니다.');
  return sender;
}

async function initialize() {
  protocol.handle('jungle', async request => {
    const url = new URL(request.url);
    const allowed = { '/index.html': 'text/html; charset=utf-8', '/styles.css': 'text/css; charset=utf-8', '/renderer.js': 'text/javascript; charset=utf-8', '/rift-map.js': 'text/javascript; charset=utf-8' };
    if (url.hostname !== 'app' || !Object.hasOwn(allowed, url.pathname)) return new Response('Not found', { status: 404 });
    const body = await fs.readFile(path.join(uiPath, url.pathname.slice(1)));
    return new Response(body, { headers: { 'Content-Type': allowed[url.pathname], 'Content-Security-Policy': contentSecurityPolicy, 'X-Content-Type-Options': 'nosniff' } });
  });
  const { workArea } = screen.getPrimaryDisplay();
  dashboard = secureWindow({ width: Math.min(420, workArea.width), height: Math.min(594, workArea.height), minWidth: 340, minHeight: 440, title: 'Jungle Teacher', frame: false });
  overlay = secureWindow({ ...await overlayBounds(), frame: false, transparent: true, backgroundColor: '#00000000', resizable: false, movable: true, maximizable: false, minimizable: false, fullscreenable: false, skipTaskbar: true, focusable: true, hasShadow: false, title: 'Jungle Teacher Overlay', alwaysOnTop: true });
  if (process.platform === 'darwin') overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlay.on('move', () => { clearTimeout(positionSaveTimer); positionSaveTimer = setTimeout(saveOverlayPosition, 180); });
  screen.on('display-removed', keepOverlayOnScreen);
  screen.on('display-metrics-changed', keepOverlayOnScreen);
  overlay.on('close', event => { if (!quitting) { event.preventDefault(); policy.visible = false; syncOverlay(); } });
  dashboard.on('closed', () => { dashboard = null; app.quit(); });
  service = new AppService({ mode: demo ? 'demo' : 'live' });
  lastState = service.snapshot();
  service.on('state', state => { lastState = state; policy.update(state); syncOverlay(); });

  ipcMain.handle('jungle:command', async (event, action, payload) => {
    const sender = trustedSender(event);
    switch (action) {
      case 'get-state': return decoratedState();
      case 'observe': service.observeCamp(payload?.campId, payload?.status, payload?.matchKey); break;
      case 'toggle-camp': service.toggleCamp(payload?.campId, payload?.matchKey); break;
      case 'recommend-route': await service.recommendRoute(payload); break;
      case 'complete-next': await service.completeNextAndRefresh(payload); break;
      case 'settings': service.updateSettings(payload); break;
      case 'mode': service.setMode(payload); break;
      case 'toggle-overlay': policy.toggle(); syncOverlay(); break;
      case 'toggle-lock': policy.locked = !policy.locked; syncOverlay(); break;
      case 'close': if (sender === overlay) { policy.visible = false; syncOverlay(); } else app.quit(); return;
      case 'minimize': sender.minimize(); return;
      default: throw new Error('지원하지 않는 동작입니다.');
    }
    return decoratedState();
  });

  if (!smoke) {
    shortcuts.toggle = globalShortcut.register('CommandOrControl+Shift+O', () => { policy.toggle(); syncOverlay(); });
    shortcuts.lock = globalShortcut.register('CommandOrControl+Shift+L', () => { policy.locked = !policy.locked; syncOverlay(); });
  }
  await Promise.all([dashboard.loadURL('jungle://app/index.html?view=dashboard'), overlay.loadURL('jungle://app/index.html?view=overlay')]);
  service.start();
  if (smoke) await runSmoke();
  else dashboard.show();
}

async function runSmoke() {
  const output = process.env.JUNGLE_ARTIFACT_DIR || (app.isPackaged ? path.join(app.getPath('temp'), 'jungle-teacher-smoke') : path.join(app.getAppPath(), 'artifacts'));
  await fs.mkdir(output, { recursive: true });
  const evaluate = code => dashboard.webContents.executeJavaScript(code);
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  await evaluate('document.fonts.ready.then(() => true)');
  const leagueConnect = await import('league-connect');
  if (typeof leagueConnect.authenticate !== 'function') throw new Error('league-connect 로딩 검증 실패');
  const initial = await evaluate('window.jungle.getState()');
  if (initial.mode !== 'demo' || initial.camps.length !== 16 || initial.plan.stops.length || initial.recommendation.status !== 'idle') throw new Error('요청 전 빈 동선 검증 실패');
  if (!(await evaluate("document.querySelectorAll('.map-camp').length === 16 && Boolean(document.querySelector('[data-camp-id=grubs]'))"))) throw new Error('초기 미니맵 캠프 배치 검증 실패');
  let calculations = 0;
  const originalPlanner = service.planner;
  service.planner = args => { calculations++; return originalPlanner(args); };
  const marker = id => `document.querySelector('.map-camp[data-camp-id="${id}"]')`;
  async function clickMarker(id) {
    await evaluate(`${marker(id)}.click()`);
    await pause(70);
  }
  await clickMarker('raptors');
  const missing = service.snapshot().camps.find(camp => camp.id === 'raptors');
  if (missing.status !== 'absent' || missing.availableAt !== null || calculations) throw new Error('없음 입력에 임의 타이머 생성 금지 검증 실패');
  service.demoStartedAt -= 800_000;
  service.publish();
  await pause(100);
  if (!(await evaluate(`Boolean(${marker('baron')}) && !${marker('grubs')}`))) throw new Error('상단 둥지 교체 검증 실패');
  for (const id of ['wolves', 'red', 'krugs']) await clickMarker(id);
  await evaluate("document.getElementById('pick-origin').click()");
  await clickMarker('wolves');
  const selected = ['wolves', 'raptors', 'dragon', 'red-raptors', 'red-blue', 'baron'];
  for (const id of selected) await clickMarker(id);
  const confirmed = service.snapshot();
  if (confirmed.settings.startCamp !== 'wolves' || confirmed.camps.filter(camp => camp.status === 'alive').length !== selected.length || confirmed.plan.stops.length || calculations) throw new Error('출발 위치, 캠프 선택과 자동 계산 금지 검증 실패');
  await evaluate("document.getElementById('recommend-route').click()");
  await pause(120);
  const requested = await evaluate('window.jungle.getState()');
  if (calculations !== 1 || requested.recommendation.status !== 'ready' || !requested.plan.optimal || requested.plan.stops.length !== selected.length || !requested.plan.stops.every(stop => selected.includes(stop.campId))) throw new Error('요청 버튼 최적 동선 검증 실패');
  const numberMarkers = await evaluate("Array.from(document.querySelectorAll('.map-camp.on-route'), button => [button.dataset.campId, Number(button.querySelector('.camp-mark').textContent)])");
  if (numberMarkers.length !== selected.length || numberMarkers.some(([id, number]) => requested.plan.stops[number - 1]?.campId !== id) || !requested.plan.path.some(id => id.startsWith('river-'))) throw new Error('미니맵 방문 순서와 강을 건너는 경로 검증 실패');
  const frozen = requested.plan.stops.map(stop => [stop.campId, stop.arrivalAt, stop.finishAt]);
  await pause(1150);
  const ticked = service.snapshot();
  if (calculations !== 1 || JSON.stringify(ticked.plan.stops.map(stop => [stop.campId, stop.arrivalAt, stop.finishAt])) !== JSON.stringify(frozen)) throw new Error('주기 갱신 중 동선 고정 검증 실패');
  await evaluate("document.getElementById('settings-toggle').click()");
  if (!(await evaluate("!document.getElementById('settings-panel').hidden"))) throw new Error('설정 열기 검증 실패');
  await evaluate("document.getElementById('settings-toggle').click()");
  await evaluate('window.jungle.toggleOverlay()');
  if (!overlay.isVisible() || !overlay.isMovable() || initial.overlay.locked) throw new Error('오버레이 표시 및 이동 검증 실패');
  const locked = await evaluate('window.jungle.toggleLock()');
  if (!locked.overlay.locked) throw new Error('오버레이 잠금 검증 실패');
  await evaluate('window.jungle.toggleLock()');
  const original = overlay.getBounds();
  const moved = clampBoundsToDisplays({ ...original, x: original.x - 48, y: original.y + 32 }, screen.getAllDisplays().map(display => display.workArea));
  overlay.setBounds(moved);
  if (overlay.getBounds().x !== moved.x || overlay.getBounds().y !== moved.y) throw new Error('창 이동 검증 실패');
  overlay.setBounds(original);
  async function capture(name, win) {
    win.showInactive();
    await win.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    await fs.writeFile(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG());
  }
  await capture('dashboard', dashboard);
  await capture('overlay', overlay);
  const firstId = requested.plan.stops[0].campId;
  await evaluate("document.getElementById('next-complete').click()");
  await pause(100);
  const progressed = service.snapshot();
  if (calculations !== 1 || progressed.camps.find(camp => camp.id === firstId).status !== 'respawning' || JSON.stringify(progressed.plan.stops.map(stop => stop.campId)) !== JSON.stringify(requested.plan.stops.slice(1).map(stop => stop.campId))) throw new Error('저장된 동선 진행 검증 실패');
  const latest = decoratedState();
  overlay.webContents.send('jungle:state', { ...latest, revision: latest.revision - 1, plan: { ...latest.plan, stops: [{ ...latest.plan.stops[0], label: '오래된 응답' }] } });
  await pause(50);
  if (!(await overlay.webContents.executeJavaScript("!document.getElementById('next-camp').textContent.includes('오래된 응답')"))) throw new Error('오래된 응답 무시 검증 실패');
  for (const camp of service.snapshot().camps) service.observeCamp(camp.id, 'cleared');
  if (service.snapshot().plan.stops.length || calculations !== 1) throw new Error('수동 상태 변경 시 자동 재추천 금지 검증 실패');
  await evaluate("document.getElementById('recommend-route').click()");
  await pause(100);
  const empty = service.snapshot();
  if (calculations !== 2 || empty.recommendation.status !== 'empty' || empty.plan.stops.length) throw new Error('없는 캠프 제외 검증 실패');
  await capture('cooldown', overlay);
  service.demoStartedAt -= (empty.plan.nextAvailableAt - empty.game.time + 0.2) * 1000;
  await pause(1150);
  const elapsed = service.snapshot();
  if (calculations !== 2 || elapsed.plan.stops.length) throw new Error('재생성 후 자동 재추천 금지 검증 실패');
  const available = elapsed.camps.find(camp => camp.status === 'estimated' && camp.availableAt <= elapsed.game.time);
  if (!available) throw new Error('재확인 대상 준비 실패');
  await clickMarker(available.id);
  if (calculations !== 2 || service.snapshot().plan.stops.length) throw new Error('재확인만으로 자동 계산 금지 검증 실패');
  await evaluate("document.getElementById('recommend-route').click()");
  await pause(100);
  const reRequested = service.snapshot();
  if (calculations !== 3 || reRequested.plan.stops.length !== 1 || reRequested.plan.stops[0].campId !== available.id) throw new Error('재요청 시 확인된 캠프만 선택 검증 실패');
  await capture('confirmed-only', overlay);
  const security = await evaluate("({node:typeof require,bridge:typeof jungle,horizontalOverflow:document.documentElement.scrollWidth>innerWidth})");
  const overlayUi = await overlay.webContents.executeJavaScript("({background:getComputedStyle(document.querySelector('.app-shell')).backgroundColor,drag:getComputedStyle(document.querySelector('.titlebar')).getPropertyValue('-webkit-app-region'),buttonDrag:getComputedStyle(document.getElementById('close-button')).getPropertyValue('-webkit-app-region'),horizontalOverflow:document.documentElement.scrollWidth>innerWidth})");
  if (security.node !== 'undefined' || security.bridge !== 'object' || security.horizontalOverflow || overlayUi.horizontalOverflow || overlayUi.drag !== 'drag' || overlayUi.buttonDrag !== 'no-drag' || !overlayUi.background.startsWith('rgba')) throw new Error('렌더러 및 반투명 드래그 검증 실패');
  let rejected = false;
  try { await evaluate("window.jungle.updateSettings({routeLength:999})"); } catch { rejected = true; }
  if (!rejected || smokeErrors.length) throw new Error('입력 또는 렌더러 오류 검증 실패: ' + smokeErrors.join(', '));
  await fs.writeFile(path.join(output, 'smoke-result.json'), JSON.stringify({ passed: true, checks: ['both teams and neutral camps on minimap','upper pit rotation','manual camp toggles','origin selected on minimap','explicit recommendation button','numbered visits and river path','exact optimal plan','frozen order and ETA across ticks','cached completion progression','no automatic replan after input or respawn','explicit re-confirmation','active camps only','stale response ignored','settings','native movement','overlay lock','translucent drag region','renderer isolation','input validation'], calculations, security, overlayUi }, null, 2));
  console.log('Electron smoke 통과: ' + output);
  app.quit();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (dashboard) { dashboard.restore(); dashboard.show(); dashboard.focus(); } });
  app.on('before-quit', event => {
    quitting = true;
    service?.stop();
    globalShortcut.unregisterAll();
    clearTimeout(positionSaveTimer);
    if (!smoke && !exitReady) {
      event.preventDefault();
      saveOverlayPosition().finally(() => { exitReady = true; app.quit(); });
    }
  });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(initialize).catch(error => { console.error(error); app.exit(1); });
}
