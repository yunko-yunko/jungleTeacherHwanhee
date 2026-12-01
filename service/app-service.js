'use strict';
const { EventEmitter } = require('node:events');
const { LcuClient } = require('./lcu-client');
const { LiveClient } = require('./live-client');
const { RIFT_CAMPS, WAYPOINTS, RIFT_EDGES, MAX_ACTIVE_CAMPS, campsOnMap } = require('./rift-map');
const { JungleTracker } = require('./jungle-tracker');
const { planRoute, advancePlan } = require('./algorithms/route-planner');
const ACTIVE_PHASES = new Set(['GameStart', 'InProgress', 'Reconnect']);
const IDLE_PHASES = new Set(['None', 'Lobby', 'Matchmaking', 'ReadyCheck', 'ChampSelect', 'WaitingForStats', 'PreEndOfGame', 'EndOfGame']);
const DEFAULT_SETTINGS = Object.freeze({ startCamp: 'blue', routeLength: MAX_ACTIVE_CAMPS, includeUnknown: false, team: 'auto' });
const mapGraph = { points: [...RIFT_CAMPS, ...WAYPOINTS].map(({ id, x, y }) => ({ id, x, y })), edges: RIFT_EDGES };
const emptyPlan = reason => ({ stops: [], path: [], taskOrder: [], totalSeconds: 0, travelSeconds: 0, waitSeconds: 0, clearSeconds: 0, candidateCampIds: [], excludedCampIds: [], nextAvailableAt: null, optimal: false, objective: 'minimum-total-seconds', reason, algorithm: 'Dijkstra + subset DAG DP + Kahn' });

function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('설정 형식이 올바르지 않습니다.');
  const clean = {};
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(DEFAULT_SETTINGS, key)) throw new Error('지원하지 않는 설정입니다.');
    if (key === 'startCamp' && !RIFT_CAMPS.some(camp => camp.id === value)) throw new Error('시작 캠프를 확인하세요.');
    if (key === 'routeLength' && (!Number.isInteger(value) || value < 1 || value > MAX_ACTIVE_CAMPS)) throw new Error(`캠프 수는 1~${MAX_ACTIVE_CAMPS}이어야 합니다.`);
    if (key === 'includeUnknown' && typeof value !== 'boolean') throw new Error('미확인 캠프 설정을 확인하세요.');
    if (key === 'team' && !['auto', 'ORDER', 'CHAOS'].includes(value)) throw new Error('진영 설정을 확인하세요.');
    // Legacy callers cannot turn unconfirmed camps back into route candidates.
    clean[key] = key === 'includeUnknown' ? false : value;
  }
  return clean;
}

class AppService extends EventEmitter {
  constructor({ lcu = new LcuClient(), live = new LiveClient(), tracker = new JungleTracker({ camps: RIFT_CAMPS }), planner = planRoute, now = Date.now, mode = 'live' } = {}) {
    super();
    Object.assign(this, { lcu, live, tracker, planner, now, mode });
    this.settings = { ...DEFAULT_SETTINGS };
    this.lcuState = { connected: false, phase: 'None', summoner: null, gameId: null, error: null };
    this.liveStatus = { connected: false, error: null };
    this.liveData = null;
    this.lastTime = null;
    this.lastGameId = null;
    this.matchRevision = 0;
    this.revision = 0;
    this.routeContextVersion = 0;
    this.requestSequence = 0;
    this.cachedPlan = null;
    this.routeRequest = null;
    this.completionRequest = null;
    this.recommendation = { status: 'idle', generatedAt: null, requestId: null, message: '확인한 캠프를 선택하고 동선 추천을 눌러 주세요.' };
    this.running = false;
    this.lcu.on('state', state => {
      if (this.mode !== 'live' || !this.running) return;
      const previousPhase = this.lcuState.phase;
      this.lcuState = state;
      if (state.gameId != null) {
        if (this.lastGameId != null && String(this.lastGameId) !== String(state.gameId)) this.resetMatch();
        this.lastGameId = state.gameId;
        if (this.routeRequest && this.routeRequest.matchKey !== this.matchKey()) this.invalidatePlan('경기 정보가 갱신되었습니다. 동선 추천을 다시 눌러 주세요.', 'stale');
      }
      if (state.connected && IDLE_PHASES.has(state.phase) && (ACTIVE_PHASES.has(previousPhase) || this.liveData)) this.resetMatch();
      this.publish();
    });
    this.live.on('data', data => {
      if (this.mode !== 'live' || !this.running) return;
      if (this.lastTime != null && data.time < this.lastTime - 5) this.resetMatch();
      if (this.settings.team === 'auto' && this.liveData?.team && data.team && this.liveData.team !== data.team) {
        this.tracker.reset();
        this.invalidatePlan('아군 진영이 변경되었습니다. 캠프를 확인하고 다시 추천해 주세요.');
      }
      this.lastTime = data.time;
      this.liveData = data;
      this.liveStatus = { connected: true, error: null };
      this.publish();
    });
    this.live.on('status', status => {
      if (this.mode !== 'live' || !this.running) return;
      this.liveStatus = status;
      if (!status.connected) {
        this.liveData = null;
        if (this.cachedPlan) this.invalidatePlan('게임 연결이 끊겼습니다. 연결 후 다시 추천해 주세요.');
      }
      this.publish();
    });
  }

  matchKey() { return `${this.mode}:${this.matchRevision}:${this.lastGameId ?? 'unknown'}`; }

  context() {
    const idle = this.lcuState.connected && IDLE_PHASES.has(this.lcuState.phase);
    const realGame = this.liveStatus.connected && !idle ? this.liveData : null;
    const game = this.mode === 'demo' ? { time: 494 + Math.max(0, (this.now() - (this.demoStartedAt ?? this.now())) / 1000), mapNumber: 11, mode: 'CLASSIC', team: 'ORDER', summonerName: 'Jungle Teacher', championName: 'Lee Sin', level: 6, health: 824, maxHealth: 1050, gold: 1240, kills: 2, deaths: 0, assists: 3, cs: 52, movementSpeed: 350 } : realGame ? { ...realGame } : null;
    if (game && this.settings.team !== 'auto') game.team = this.settings.team;
    const gameTime = game?.time ?? this.lastTime ?? 0;
    return { game, supportedMap: Boolean(game && game.mapNumber === 11), camps: campsOnMap(this.tracker.snapshot(gameTime), gameTime) };
  }

  start() {
    if (this.running) return;
    this.running = true;
    if (this.mode === 'demo') this.seedDemo();
    else { this.lcu.start(); this.live.start(); }
    // Clock/status updates continue, but this timer never invokes the planner.
    this.timer = setInterval(() => this.publish(), 1000);
    this.timer.unref?.();
    this.publish();
  }

  stop() {
    this.running = false;
    clearInterval(this.timer);
    this.lcu.stop();
    this.live.stop();
    this.resetMatch();
    this.lastGameId = null;
    this.lcuState = { connected: false, phase: 'None', summoner: null, gameId: null, error: null };
    this.liveStatus = { connected: false, error: null };
  }

  invalidatePlan(message, status = this.cachedPlan ? 'stale' : 'idle') {
    this.routeContextVersion++;
    this.cachedPlan = null;
    this.routeRequest = null;
    this.recommendation = { status, generatedAt: null, requestId: null, message };
  }

  resetMatch() {
    this.matchRevision++;
    this.tracker.reset();
    this.liveData = null;
    this.lastTime = null;
    this.invalidatePlan('확인한 캠프를 선택하고 동선 추천을 눌러 주세요.', 'idle');
  }

  seedDemo() {
    this.demoStartedAt = this.now();
    this.tracker.reset();
    this.tracker.observe('blue', 'cleared', 430);
    this.tracker.observe('gromp', 'cleared', 460);
    for (const id of ['wolves', 'raptors', 'red', 'krugs']) this.tracker.observe(id, 'alive', 494, { persistent: true });
  }

  setMode(mode) {
    if (!['live', 'demo'].includes(mode)) throw new Error('지원하지 않는 실행 모드입니다.');
    if (mode === this.mode) return this.snapshot();
    this.lcu.stop();
    this.live.stop();
    this.mode = mode;
    this.resetMatch();
    this.lastGameId = null;
    this.lcuState = { connected: false, phase: 'None', summoner: null, gameId: null, error: null };
    this.liveStatus = { connected: false, error: null };
    if (mode === 'demo') this.seedDemo();
    else if (this.running) { this.lcu.start(); this.live.start(); }
    return this.publish();
  }

  updateSettings(input) {
    const clean = validateSettings(input);
    const changed = Object.entries(clean).some(([key, value]) => this.settings[key] !== value);
    if (clean.team !== undefined && clean.team !== this.settings.team) this.tracker.reset();
    this.settings = { ...this.settings, ...clean };
    if (changed) this.invalidatePlan('설정이 변경되었습니다. 동선 추천을 다시 눌러 주세요.');
    return this.publish();
  }

  requireGame(context = this.context()) {
    if (!this.running || !context.game || (this.mode === 'live' && !this.liveStatus.connected)) throw new Error('게임 연결을 확인해 주세요.');
    if (!context.supportedMap) throw new Error('소환사의 협곡에서 사용할 수 있습니다.');
    if (!['ORDER', 'CHAOS'].includes(context.game.team)) throw new Error('아군 진영을 먼저 선택하세요.');
    return context;
  }

  observeCamp(campId, status, expectedMatchKey) {
    if (expectedMatchKey !== undefined && expectedMatchKey !== this.matchKey()) throw new Error('경기가 변경되었습니다. 현재 캠프를 다시 확인해 주세요.');
    const context = this.requireGame();
    const old = context.camps.find(camp => camp.id === campId);
    if (!old || !['alive', 'absent', 'cleared', 'unknown'].includes(status)) throw new Error('캠프 상태를 확인하세요.');
    if (status === 'alive' && old.initialSpawnSeconds > context.game.time) throw new Error('최초 생성 전인 캠프는 아직 선택할 수 없습니다.');
    if (old.status === 'respawning' && old.availableAt > context.game.time && status !== 'cleared') throw new Error('재생성 대기 중인 캠프는 아직 선택할 수 없습니다.');
    if (old.status === 'cleared' && status !== 'cleared') throw new Error('이미 처치한 일회성 캠프입니다.');
    this.tracker.observe(campId, status, context.game.time);
    this.invalidatePlan('캠프 상태가 변경되었습니다. 동선 추천을 눌러 계산해 주세요.');
    return this.publish();
  }

  toggleCamp(campId, expectedMatchKey) {
    if (expectedMatchKey !== this.matchKey()) throw new Error('경기가 변경되었습니다. 캠프를 다시 확인해 주세요.');
    const { camps, game } = this.requireGame();
    const camp = camps.find(item => item.id === campId);
    if (!camp) throw new Error('현재 지도에 표시된 캠프를 선택하세요.');
    if (camp.status === 'respawning' || camp.status === 'cleared' || camp.initialSpawnSeconds > game.time) {
      throw new Error('아직 생성되지 않았거나 처치된 캠프입니다.');
    }
    const status = camp.status === 'alive' ? 'absent' : 'alive';
    this.tracker.observe(campId, status, game.time, { persistent: true });
    this.invalidatePlan('캠프 선택이 변경되었습니다. 동선 추천을 눌러 주세요.');
    return this.publish();
  }

  recommendRoute(target = {}) {
    if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error('추천 요청을 확인하세요.');
    if (target.matchKey !== undefined && target.matchKey !== this.matchKey()) throw new Error('경기가 변경되었습니다. 다시 추천해 주세요.');
    this.requireGame();
    const key = this.matchKey();
    const version = this.routeContextVersion;
    if (this.routeRequest?.matchKey === key && this.routeRequest.version === version) return this.routeRequest.promise;
    const request = { matchKey: key, version, id: `route-${++this.requestSequence}`, promise: null };
    this.routeRequest = request;
    this.cachedPlan = null;
    this.recommendation = { status: 'loading', generatedAt: null, requestId: request.id, message: '현재 게임 정보와 확인한 캠프로 동선을 계산합니다.' };
    this.publish();
    const active = () => this.running && this.routeRequest === request && this.matchKey() === key && this.routeContextVersion === version;
    request.promise = Promise.resolve().then(async () => {
      if (!active()) throw new Error('추천 요청의 입력이 변경되었습니다.');
      if (this.mode === 'live') await this.live.refresh();
      if (!active()) throw new Error('캠프 상태나 설정이 변경되었습니다. 다시 추천해 주세요.');
      const context = this.requireGame();
      // Only this explicit command computes a new visiting order.
      const plan = this.planner({ camps: context.camps, startCamp: this.settings.startCamp, routeLength: this.settings.routeLength, includeUnknown: false, gameTime: context.game.time, movementSpeed: context.game.movementSpeed });
      const campObservations = Object.fromEntries(context.camps.filter(camp => plan.stops.some(stop => stop.campId === camp.id)).map(camp => [camp.id, camp.observedAt]));
      this.cachedPlan = { ...plan, matchKey: key, team: context.game.team, requestId: request.id, generatedAt: context.game.time, campObservations };
      this.recommendation = { status: plan.stops.length ? 'ready' : 'empty', generatedAt: context.game.time, requestId: request.id, message: plan.stops.length ? null : '현재 있음으로 확인한 캠프가 없습니다. 캠프 상태를 확인해 주세요.' };
      return this.publish();
    }).catch(() => {
      if (active()) {
        this.cachedPlan = null;
        this.recommendation = { status: 'error', generatedAt: null, requestId: request.id, message: '게임 정보를 갱신하지 못했습니다. 연결을 확인하고 다시 눌러 주세요.' };
        this.publish();
        throw new Error('게임 정보를 갱신하지 못했습니다. 연결을 확인하고 다시 눌러 주세요.');
      }
      if (this.routeRequest === request) {
        this.invalidatePlan('추천 요청의 기준이 변경되었습니다. 다시 추천해 주세요.', 'stale');
        this.publish();
      }
      throw new Error('캠프 상태나 설정이 변경되었습니다. 다시 추천해 주세요.');
    }).finally(() => { if (this.routeRequest === request) this.routeRequest = null; });
    return request.promise;
  }

  invalidPlanReason(context) {
    if (!this.cachedPlan) return null;
    if (!context.game || !context.supportedMap || this.cachedPlan.matchKey !== this.matchKey() || context.game.team !== this.cachedPlan.team) return '게임 정보가 변경되었습니다. 다시 추천해 주세요.';
    const byId = new Map(context.camps.map(camp => [camp.id, camp]));
    if (this.cachedPlan.stops.some(stop => {
      const camp = byId.get(stop.campId);
      // Keep the original request snapshot when its manual observation merely
      // ages. A new request still requires a current confirmation. Explicit
      // unavailable/changed observations always invalidate the cached result.
      const frozenConfirmation = camp?.status === 'unknown' && camp.observationExpired && camp.observedAt === this.cachedPlan.campObservations?.[stop.campId];
      return !camp || (camp.status !== 'alive' && !frozenConfirmation) || camp.availableAt > context.game.time || camp.initialSpawnSeconds > context.game.time;
    })) return '캠프 확인이 오래되었거나 상태가 변경되었습니다. 다시 확인하고 추천해 주세요.';
    return null;
  }

  completeNext(target = {}) {
    const state = this.snapshot();
    this.requireGame();
    if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error('처치 기록 요청을 확인하세요.');
    if (target.matchKey !== undefined && target.matchKey !== state.matchKey) throw new Error('경기가 변경되었습니다. 현재 추천을 다시 확인하세요.');
    if (target.recommendationId !== undefined && target.recommendationId !== state.recommendation.requestId) throw new Error('추천이 변경되었습니다. 현재 동선을 확인하세요.');
    if (state.recommendation.status !== 'ready' || !state.plan.stops.length) throw new Error('먼저 동선 추천을 눌러 주세요.');
    const campId = state.plan.stops[0].campId;
    if (target.campId !== undefined && target.campId !== campId) throw new Error('추천 캠프가 변경되었습니다. 현재 캠프를 다시 확인하세요.');
    this.tracker.observe(campId, 'cleared', state.game.time);
    this.settings = { ...this.settings, startCamp: campId };
    this.routeContextVersion++;
    this.routeRequest = null;
    // Progress the stored order only, without route search or candidate selection.
    this.cachedPlan = advancePlan(this.cachedPlan, { gameTime: state.game.time, completedCampId: campId });
    this.recommendation = { ...this.recommendation, status: this.cachedPlan.stops.length ? 'ready' : 'empty', message: this.cachedPlan.stops.length ? null : '동선을 완료했습니다. 새 동선이 필요하면 추천을 눌러 주세요.' };
    return this.publish();
  }

  completeNextAndRefresh(target = {}) {
    const key = this.matchKey();
    if (this.completionRequest?.matchKey === key) return this.completionRequest.promise;
    const completed = this.completeNext(target);
    if (this.mode === 'demo') return Promise.resolve(completed);
    const request = { matchKey: key, promise: null };
    this.completionRequest = request;
    request.promise = Promise.resolve().then(async () => {
      try { await this.live.refresh(); } catch { /* Keep recorded deaths; connection status hides stale plans. */ }
      return this.running ? this.publish() : this.snapshot();
    }).finally(() => { if (this.completionRequest === request) this.completionRequest = null; });
    return request.promise;
  }

  snapshot() {
    const context = this.context();
    const invalid = this.invalidPlanReason(context);
    const recommendation = invalid ? { status: 'stale', generatedAt: null, requestId: null, message: invalid } : { ...this.recommendation };
    const plan = !invalid && this.cachedPlan ? structuredClone(this.cachedPlan) : emptyPlan(recommendation.message);
    const demo = this.mode === 'demo';
    return {
      mode: this.mode, revision: this.revision, matchKey: this.matchKey(),
      connection: { lcu: demo ? 'demo' : this.lcuState.connected ? 'connected' : 'waiting', live: demo ? 'demo' : context.game ? 'connected' : this.liveStatus.error ? 'stale' : 'waiting', message: demo ? '체험용 데이터 · 실제 경기와 무관합니다.' : this.lcuState.error || this.liveStatus.error || '클라이언트와 게임에 자동 연결합니다.' },
      phase: demo ? 'InProgress' : this.lcuState.connected ? this.lcuState.phase : context.game ? 'InProgress' : 'None',
      summoner: demo ? { displayName: 'Jungle Teacher', summonerLevel: 30 } : this.lcuState.summoner,
      ...context, plan, recommendation, settings: { ...this.settings }, graph: mapGraph, updatedAt: this.now()
    };
  }

  publish() {
    const invalid = this.invalidPlanReason(this.context());
    if (invalid) this.invalidatePlan(invalid, 'stale');
    this.revision++;
    const state = this.snapshot();
    this.emit('state', state);
    return state;
  }
}

module.exports = { AppService, validateSettings, ACTIVE_PHASES };
