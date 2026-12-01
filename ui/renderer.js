'use strict';

(() => {
  const $ = id => document.getElementById(id);
  document.body.classList.toggle('overlay', new URLSearchParams(location.search).get('view') === 'overlay');
  const dom = Object.fromEntries(['game-time','connection-dot','lock-button','settings-toggle','settings-panel','next-caption','next-camp','next-uncertain','waiting-message','next-timing','next-arrival','next-finish','next-complete','route-section','route-total','route-steps','start-camp','route-length','team','live-mode','demo-mode','overlay-toggle','shortcut-hint','toast','recommend-route','pick-origin','active-count','map-hint','map-drawing','map-camps'].map(id => [id, $(id)]));
  let state;
  let toastTimer;
  let routeKey = '';
  let campKey = '';
  let pickingOrigin = false;
  let completing = false;
  let recommending = false;
  let previousMatchKey;
  let unsubscribe;
  const pendingCamps = new Set();
  const paintMap = window.createRiftMap(dom['map-drawing'], dom['map-camps'], selectMapCamp);
  const finite = (value, fallback = 0) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  const clock = value => { const t = Math.max(0, Math.floor(finite(value))); return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };
  const seconds = value => Math.max(0, Math.round(finite(value)));
  const element = (tag, className, text) => { const node = document.createElement(tag); node.className = className; if (text !== undefined) node.textContent = text; return node; };
  const setText = (id, value) => { if (dom[id].textContent !== value) dom[id].textContent = value; };

  function toast(message) {
    setText('toast', message);
    dom.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { dom.toast.hidden = true; }, 3300);
  }

  async function invoke(method, ...args) {
    if (!window.jungle || typeof window.jungle[method] !== 'function') { toast('Electron 앱에서 실행해 주세요.'); return; }
    try {
      const result = await window.jungle[method](...args);
      if (result?.ok === false) toast(result.error || '변경 내용을 적용하지 못했습니다.');
      else if (result?.settings) render(result);
      return result;
    } catch { toast('요청을 적용하지 못했습니다. 연결 상태를 확인해 주세요.'); }
  }

  function stopLabel(stop) {
    const side = state.camps?.find(camp => camp.id === stop.campId)?.side;
    const prefix = side ? (side === state.game?.team ? '아군 ' : '적군 ') : '';
    return prefix + (stop.label || stop.campId);
  }

  function renderRoute(stops) {
    const labels = stops.map(stopLabel);
    const key = JSON.stringify(stops.map((stop, index) => [stop.campId, labels[index], stop.uncertain]));
    if (key !== routeKey) {
      const previousScroll = dom['route-steps'].scrollTop;
      routeKey = key;
      const rows = stops.map((stop, index) => {
        const row = element('li', 'route-step');
        row.append(element('span', 'step-index', String(index + 1)), element('span', 'step-name', labels[index]));
        if (stop.uncertain) row.append(element('span', 'step-uncertain', '추정'));
        row.append(element('time', 'step-time', clock(stop.arrivalAt)));
        return row;
      });
      dom['route-steps'].replaceChildren(...rows);
      dom['route-steps'].scrollTop = previousScroll;
    }
    Array.from(dom['route-steps'].children).forEach((row,index) => {
      const stop = stops[index];
      row.querySelector('.step-time').textContent = clock(stop.arrivalAt);
      row.title = `이동 ${seconds(stop.travelSeconds)}초 · 대기 ${seconds(stop.waitSeconds)}초 · 사냥 ${seconds(stop.clearSeconds)}초`;
    });
  }

  async function selectMapCamp(id) {
    if (pendingCamps.size || !state) return;
    const matchKey = state.matchKey;
    pendingCamps.add(id);
    if (pickingOrigin) {
      pickingOrigin = false;
      render(state);
      await invoke('updateSettings', { startCamp: id });
    } else {
      render(state);
      await invoke('toggleCamp', id, matchKey);
    }
    pendingCamps.delete(id);
    render(state);
  }

  function updateMapControls(game, canObserve, busy, stops) {
    const camps = state.camps || [];
    const points = state.graph?.points || [];
    const team = game?.team;
    const optionsKey = camps.map(camp => camp.id).join('|');
    if (campKey !== optionsKey) {
      campKey = optionsKey;
      dom['start-camp'].replaceChildren(...camps.map(camp => {
        const prefix = camp.side === 'ORDER' ? '파랑 ' : camp.side === 'CHAOS' ? '빨강 ' : '';
        const option = element('option', '', prefix + camp.shortLabel);
        option.value = camp.id;
        return option;
      }));
      dom['route-length'].replaceChildren(...camps.map((_, index) => {
        const option = element('option', '', index + 1 === camps.length ? '켜진 캠프 전체' : `${index + 1}곳`);
        option.value = String(index + 1);
        return option;
      }));
    }
    const originPoint = points.find(point => point.id === state.settings.startCamp);
    const sameSpot = camps.find(camp => camp.x === originPoint?.x && camp.y === originPoint?.y);
    if (document.activeElement !== dom['start-camp']) dom['start-camp'].value = sameSpot?.id || state.settings.startCamp;
    const time = finite(game?.time);
    const activeCount = game ? camps.filter(camp => camp.status === 'alive' && camp.availableAt <= time && camp.initialSpawnSeconds <= time).length : 0;
    setText('active-count', `${activeCount}곳 켜짐`);
    setText('map-hint', pickingOrigin ? '지도에서 출발할 위치를 누르세요.' : '원을 눌러 캠프 켜기·끄기 · 점선 원은 출발 위치');
    dom['pick-origin'].disabled = busy || pendingCamps.size > 0 || !camps.length;
    dom['pick-origin'].setAttribute('aria-pressed', String(pickingOrigin));
    paintMap({
      camps, graph: points, stops, origin: state.settings.startCamp, gameTime: time, team,
      enabled: !busy && (pickingOrigin || canObserve) && !pendingCamps.size, picking: pickingOrigin, pending: pendingCamps
    });
  }

  function render(nextState) {
    if (!nextState?.settings) return;
    if (finite(nextState.revision, -1) < finite(state?.revision, -1)) return;
    state = nextState;
    const game = state.game;
    const demo = state.mode === 'demo';
    const connected = demo || state.connection?.live === 'connected';
    const supported = state.supportedMap !== false;
    const teamKnown = ['ORDER','CHAOS'].includes(game?.team) || ['ORDER','CHAOS'].includes(state.settings.team);
    const recommendation = state.recommendation || {status:'idle'};
    const status = recommendation.status || 'idle';
    const busy = recommending || status === 'loading';
    const stops = game && supported && status === 'ready' ? state.plan?.stops || [] : [];
    const next = stops[0];
    const ready = Boolean(next && game && connected && teamKnown && status === 'ready');
    const canObserve = Boolean(game && connected && supported && teamKnown);
    if (state.matchKey !== previousMatchKey) {
      pickingOrigin = false;
      previousMatchKey = state.matchKey;
    }
    const dot = dom['connection-dot'];
    dot.className = `connection-dot ${connected ? 'connected' : state.connection?.live === 'stale' ? 'stale' : ''}`;
    const connectionTitle = demo ? '체험 모드 · 예제 데이터' : connected ? '게임 데이터 연결됨' : state.connection?.message || '게임 연결 대기';
    dot.title = connectionTitle;
    dot.setAttribute('aria-label', connectionTitle);
    setText('game-time', game ? clock(game.time) : '--:--');
    dom['lock-button'].setAttribute('aria-pressed', String(Boolean(state.overlay?.locked)));
    dom['lock-button'].setAttribute('aria-label', state.overlay?.locked ? '클릭 통과 끄기' : '클릭 통과 켜기');
    dom['lock-button'].title = state.overlay?.locked ? '클릭 통과 켜짐 · Ctrl/Cmd + Shift + L로 해제' : '클릭 통과 끔 · 드래그로 이동 · Ctrl/Cmd + Shift + L';
    document.querySelector('.companion').classList.toggle('waiting', !next);
    dom['waiting-message'].hidden = Boolean(next);
    dom['next-timing'].hidden = !next;
    dom['next-uncertain'].hidden = !next?.uncertain;
    dom['next-complete'].disabled = !ready || completing || busy;
    dom['next-complete'].title = ready ? '직접 확인한 처치를 기록하고 저장된 동선의 다음 캠프로 이동합니다.' : '동선 추천을 요청한 뒤 처치를 기록할 수 있습니다.';
    dom['recommend-route'].disabled = !canObserve || busy || completing || pendingCamps.size > 0;
    dom['recommend-route'].setAttribute('aria-busy', String(busy));
    dom['recommend-route'].querySelector('span').textContent = busy ? '계산 중...' : '동선 추천';
    if (next) {
      setText('next-caption', typeof recommendation.generatedAt === 'number' && Number.isFinite(recommendation.generatedAt) ? `다음 캠프 · ${clock(recommendation.generatedAt)} 기준` : '다음 캠프');
      setText('next-camp', stopLabel(next));
      setText('next-arrival', clock(next.arrivalAt));
      setText('next-finish', clock(next.finishAt));
    } else {
      setText('next-caption', demo ? '체험 모드' : '정글 동선');
      if (!game) {setText('next-camp', '연결을 기다리는 중');setText('waiting-message', '게임에 들어가거나 설정에서 체험 모드를 선택하세요.');}
      else if (!supported) {setText('next-camp', '소환사의 협곡에서 만나요');setText('waiting-message', '이 지도에서는 정글 동선을 표시하지 않습니다.');}
      else if (busy) {setText('next-camp', '동선을 계산하고 있어요');setText('waiting-message', '확인한 캠프를 기준으로 계산합니다.');}
      else if (status === 'idle') {setText('next-camp', '동선 추천을 눌러 주세요');setText('waiting-message', '지도에서 캠프를 켠 뒤 추천을 누르세요.');}
      else if (status === 'stale') {setText('next-camp', '동선을 다시 계산해 주세요');setText('waiting-message', '캠프를 확인한 뒤 동선 추천을 눌러 주세요.');}
      else if (status === 'error') {setText('next-camp', '동선을 계산하지 못했어요');setText('waiting-message', recommendation.message || '연결을 확인한 뒤 다시 눌러 주세요.');}
      else if (typeof state.plan?.nextAvailableAt === 'number' && Number.isFinite(state.plan.nextAvailableAt) && state.plan.nextAvailableAt > finite(game.time)) {
        setText('next-camp', '정글 재생성 대기');
        setText('waiting-message', `${clock(Math.ceil(state.plan.nextAvailableAt - game.time))} 후 직접 확인해 주세요.`);
      } else {setText('next-camp', '추천 가능한 캠프가 없어요');setText('waiting-message', '잡을 수 있는 캠프를 켠 뒤 다시 눌러 주세요.');}
    }
    dom['route-section'].hidden = !stops.length;
    setText('route-total', `약 ${seconds(state.plan?.totalSeconds)}초`);
    renderRoute(stops);
    updateMapControls(game, canObserve, busy || completing, stops);
    if (document.activeElement !== dom['route-length']) dom['route-length'].value = String(state.settings.routeLength);
    if (document.activeElement !== dom.team) dom.team.value = state.settings.team;
    dom['live-mode'].setAttribute('aria-pressed', String(!demo));
    dom['demo-mode'].setAttribute('aria-pressed', String(demo));
    dom['overlay-toggle'].firstChild.textContent = state.overlay?.visible ? '오버레이 숨기기' : '오버레이 보기';
    setText('shortcut-hint', state.overlay?.shortcutsAvailable === false ? '단축키를 등록하지 못했습니다. 버튼으로 제어하세요.' : 'Ctrl/Cmd + Shift + O 보기 · L 클릭 통과');
  }

  dom['pick-origin'].addEventListener('click', () => {
    if (!state) return;
    pickingOrigin = !pickingOrigin;
    render(state);
  });
  dom['recommend-route'].addEventListener('click', async event => {
    if (event.detail > 1 || recommending || dom['recommend-route'].disabled || !state) return;
    const target = {matchKey:state.matchKey};
    recommending = true;
    render(state);
    await invoke('recommendRoute', target);
    recommending = false;
    if (state) render(state);
  });
  dom['settings-toggle'].addEventListener('click', () => {
    const open = dom['settings-panel'].hidden;
    dom['settings-panel'].hidden = !open;
    dom['settings-toggle'].setAttribute('aria-expanded', String(open));
    dom['settings-toggle'].setAttribute('aria-label', open ? '설정 닫기' : '설정 열기');
    if (open) dom['settings-panel'].scrollIntoView({block:'nearest'});
  });
  dom['lock-button'].addEventListener('click', () => invoke('toggleLock'));
  $('close-button').addEventListener('click', () => invoke('closeWindow'));
  dom['next-complete'].addEventListener('click', async event => {
    if (event.detail > 1 || completing || dom['next-complete'].disabled) return;
    const campId = state?.plan?.stops?.[0]?.campId;
    if (!campId) return;
    const target = {campId,matchKey:state.matchKey,recommendationId:state.recommendation?.requestId};
    completing = true;
    render(state);
    await invoke('completeNext', target);
    completing = false;
    if (state) render(state);
  });
  dom['live-mode'].addEventListener('click', () => invoke('setMode', 'live'));
  dom['demo-mode'].addEventListener('click', () => invoke('setMode', 'demo'));
  dom['start-camp'].addEventListener('change', event => invoke('updateSettings', {startCamp:event.target.value}));
  dom['route-length'].addEventListener('change', event => invoke('updateSettings', {routeLength:Number(event.target.value)}));
  dom.team.addEventListener('change', event => invoke('updateSettings', {team:event.target.value}));
  dom['overlay-toggle'].addEventListener('click', () => invoke('toggleOverlay'));
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (!dom.toast.hidden) dom.toast.hidden = true;
    else if (!dom['settings-panel'].hidden) {
      dom['settings-panel'].hidden = true;
      dom['settings-toggle'].setAttribute('aria-expanded', 'false');
      dom['settings-toggle'].setAttribute('aria-label', '설정 열기');
      dom['settings-toggle'].focus();
    }
  });
  window.addEventListener('beforeunload', () => {clearTimeout(toastTimer);unsubscribe?.();});
  if (window.jungle) {
    unsubscribe = window.jungle.onState(render);
    window.jungle.getState().then(render).catch(() => toast('초기 정보를 불러오지 못했습니다.'));
  } else toast('Electron 앱에서 실행해 주세요.');
})();
