'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { AppService } = require('../service/app-service');
const { planRoute } = require('../service/algorithms/route-planner');

const game = (time = 500, overrides = {}) => ({ time, mapNumber: 11, mode: 'CLASSIC', team: 'ORDER', movementSpeed: 350, ...overrides });
class FakeTransport extends EventEmitter { start() {} stop() {} }
class FakeLive extends FakeTransport {
  constructor() {
    super();
    this.current = game();
    this.refreshes = 0;
    this.on('data', data => { this.current = data; });
  }
  async refresh() {
    this.refreshes++;
    if (this.refreshImpl) return this.refreshImpl();
    this.emit('data', this.current);
    return this.current;
  }
}

function setup(t, mode = 'live') {
  const live = new FakeLive();
  const lcu = new FakeTransport();
  const clock = { now: 1000 };
  const calls = [];
  const service = new AppService({ live, lcu, mode, now: () => clock.now, planner: options => {
    calls.push(options);
    return planRoute(options);
  } });
  service.start();
  if (mode === 'live') live.emit('data', game());
  t.after(() => service.stop());
  const markAlive = (ids = ['wolves', 'raptors', 'red', 'krugs']) => {
    for (const id of ids) service.observeCamp(id, 'alive');
  };
  const recommend = () => service.recommendRoute({ matchKey: service.snapshot().matchKey });
  return { service, live, lcu, clock, calls, markAlive, recommend };
}

test('start, snapshots, periodic ticks, API updates, observations, and settings never select a route', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { service, live, lcu, calls, markAlive } = setup(t);
  markAlive();
  service.updateSettings({ startCamp: 'red', routeLength: 4 });
  lcu.emit('state', { connected: true, phase: 'InProgress', gameId: 123, summoner: null, error: null });
  live.emit('data', game(501));
  service.publish();
  for (let index = 0; index < 3; index++) service.snapshot();
  t.mock.timers.tick(4000);
  assert.equal(calls.length, 0);
  assert.equal(service.snapshot().plan.stops.length, 0);
  assert.equal(service.snapshot().recommendation.status, 'idle');
});

test('recommendation performs one fresh GET and uses the latest clock and confirmed available candidates', async t => {
  const { service, live, calls, markAlive, recommend } = setup(t);
  markAlive(['blue']);
  live.emit('data', game(515));
  markAlive(['red']);
  service.updateSettings({ includeUnknown: true });
  live.refreshImpl = async () => { live.emit('data', game(532)); return game(532); };
  const after = await recommend();
  assert.equal(live.refreshes, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].gameTime, 532);
  assert.equal(calls[0].includeUnknown, false);
  assert.equal(after.settings.includeUnknown, false);
  assert.deepEqual(after.plan.stops.map(stop => stop.campId), ['red']);
  assert.equal(after.recommendation.status, 'ready');
  assert.equal(after.recommendation.generatedAt, 532);
});

test('cached visiting order and ETAs stay fixed during healthy polling and snapshots', async t => {
  const { service, live, calls, markAlive, recommend } = setup(t);
  markAlive();
  const before = await recommend();
  live.emit('data', game(505, { movementSpeed: 500 }));
  service.publish();
  const after = service.snapshot();
  assert.equal(calls.length, 1);
  assert.deepEqual(after.plan, before.plan);
  assert.equal(after.recommendation.requestId, before.recommendation.requestId);
});

test('concurrent recommendation commands from multiple windows share one refresh and one calculation', async t => {
  const { service, live, calls, markAlive, recommend } = setup(t);
  markAlive();
  let release;
  live.refreshImpl = () => new Promise(resolve => { release = resolve; });
  const first = recommend();
  const second = recommend();
  assert.strictEqual(second, first);
  assert.equal(service.snapshot().recommendation.status, 'loading');
  assert.equal(calls.length, 0);
  await Promise.resolve();
  assert.equal(live.refreshes, 1);
  release(game());
  await first;
  assert.equal(calls.length, 1);
});

test('failed fresh GET clears a previous plan, rejects safely, and does not invoke the planner', async t => {
  const { service, live, calls, markAlive, recommend } = setup(t);
  markAlive();
  await recommend();
  live.refreshImpl = async () => { throw new Error('private-local-detail'); };
  await assert.rejects(recommend(), error => {
    assert.equal(error.message.includes('private-local-detail'), false);
    return true;
  });
  assert.equal(calls.length, 1);
  assert.equal(service.snapshot().plan.stops.length, 0);
  assert.equal(service.snapshot().recommendation.status, 'error');
});

for (const mutation of ['settings', 'observation', 'mode', 'match', 'stop']) {
  test(`pending recommendation cannot apply after a ${mutation} change`, async t => {
    const { service, live, calls, markAlive, recommend } = setup(t);
    markAlive();
    let release;
    live.refreshImpl = () => new Promise(resolve => { release = resolve; });
    const pending = recommend();
    const rejected = assert.rejects(pending);
    await Promise.resolve();
    if (mutation === 'settings') service.updateSettings({ routeLength: 2 });
    if (mutation === 'observation') service.observeCamp('wolves', 'cleared');
    if (mutation === 'mode') service.setMode('demo');
    if (mutation === 'match') live.emit('data', game(1));
    if (mutation === 'stop') service.stop();
    const current = service.snapshot();
    release(game());
    await rejected;
    const after = service.snapshot();
    assert.equal(calls.length, 0);
    assert.equal(after.plan.stops.length, 0);
    assert.equal(after.matchKey, current.matchKey);
    assert.notEqual(after.recommendation.status, 'loading');
  });
}

test('a cancelled old request cannot overwrite a newer recommendation after settings change', async t => {
  const { service, live, calls, markAlive, recommend } = setup(t);
  markAlive();
  const releases = [];
  live.refreshImpl = () => new Promise(resolve => releases.push(resolve));
  const old = recommend();
  const oldRejected = assert.rejects(old);
  await Promise.resolve();
  service.updateSettings({ routeLength: 2 });
  const next = recommend();
  await Promise.resolve();
  assert.equal(releases.length, 2);
  releases[1](game());
  const ready = await next;
  releases[0](game());
  await oldRejected;
  assert.equal(calls.length, 1);
  assert.equal(service.snapshot().recommendation.requestId, ready.recommendation.requestId);
  assert.deepEqual(service.snapshot().plan, ready.plan);
});

test('recording a death immediately invalidates cached targets and never reroutes automatically', async t => {
  const { service, live, calls, markAlive, recommend } = setup(t);
  markAlive();
  const ready = await recommend();
  const killed = ready.plan.stops[0].campId;
  const changed = service.observeCamp(killed, 'cleared');
  assert.equal(changed.plan.stops.length, 0);
  assert.equal(changed.recommendation.status, 'stale');
  assert.equal(changed.camps.find(camp => camp.id === killed).status, 'respawning');
  live.emit('data', game(800));
  service.publish();
  assert.equal(calls.length, 1);
  assert.equal(service.snapshot().plan.stops.length, 0);
});

test('expired confirmations preserve the frozen route but are excluded from the next explicit recommendation', async t => {
  const { service, live, calls, markAlive, recommend } = setup(t);
  markAlive();
  const before = await recommend();
  live.emit('data', game(531));
  const frozen = service.snapshot();
  assert.deepEqual(frozen.plan, before.plan);
  assert.equal(frozen.recommendation.status, 'ready');
  assert.equal(frozen.recommendation.requestId, before.recommendation.requestId);
  live.emit('data', game(532));
  service.publish();
  assert.equal(calls.length, 1);
  assert.deepEqual(service.snapshot().plan, before.plan);
  const next = await recommend();
  assert.equal(calls.length, 2);
  assert.equal(next.plan.stops.length, 0);
  assert.equal(next.recommendation.status, 'empty');
});

test('disconnect invalidates the recommendation and reconnecting cannot resurrect the cached route', async t => {
  const { service, live, calls, markAlive, recommend } = setup(t);
  markAlive();
  await recommend();
  live.emit('status', { connected: false, error: '연결 중단' });
  assert.equal(service.snapshot().plan.stops.length, 0);
  live.emit('data', game(501));
  assert.equal(service.snapshot().plan.stops.length, 0);
  assert.equal(calls.length, 1);
});

test('completion advances only the cached order without calculating a replacement route', async t => {
  const { service, calls, markAlive, recommend } = setup(t);
  markAlive();
  service.updateSettings({ routeLength: 4 });
  const before = await recommend();
  const ids = before.plan.stops.map(stop => stop.campId);
  const after = service.completeNext({ campId: ids[0], matchKey: before.matchKey, recommendationId: before.recommendation.requestId });
  assert.equal(calls.length, 1);
  assert.deepEqual(after.plan.stops.map(stop => stop.campId), ids.slice(1));
  assert.equal(after.settings.startCamp, ids[0]);
  assert.equal(after.plan.originCampId, ids[0]);
  assert.equal(after.camps.find(camp => camp.id === ids[0]).status, 'respawning');
  assert.equal(after.recommendation.requestId, before.recommendation.requestId);
});

test('stale recommendation IDs cannot clear a newly requested route', async t => {
  const { service, markAlive, recommend } = setup(t);
  markAlive();
  const first = await recommend();
  const next = await recommend();
  assert.notEqual(next.recommendation.requestId, first.recommendation.requestId);
  assert.throws(() => service.completeNext({ recommendationId: first.recommendation.requestId }), /추천이 변경/);
  assert.ok(service.snapshot().camps.every(camp => camp.status !== 'respawning'));
});

test('demo requires the recommendation command, calculates once, and makes no real GET', async t => {
  const { service, live, calls, recommend } = setup(t, 'demo');
  assert.equal(service.snapshot().plan.stops.length, 0);
  assert.equal(calls.length, 0);
  const ready = await recommend();
  assert.equal(ready.recommendation.status, 'ready');
  assert.equal(calls.length, 1);
  assert.equal(live.refreshes, 0);
});

test('unconfirmed and elapsed respawn estimates remain excluded even after explicit recommendation', async t => {
  const { service, live, calls, recommend } = setup(t);
  service.observeCamp('blue', 'cleared');
  live.emit('data', game(801));
  service.updateSettings({ includeUnknown: true });
  const after = await recommend();
  assert.equal(after.camps.find(camp => camp.id === 'blue').status, 'estimated');
  assert.equal(after.plan.stops.length, 0);
  assert.equal(after.recommendation.status, 'empty');
  assert.equal(calls.length, 1);
});

test('invalid game context and previous-match requests reject before network or planner work', async t => {
  const { service, live, calls, recommend } = setup(t);
  await assert.rejects(async () => service.recommendRoute({ matchKey: 'old-match' }), /경기가 변경/);
  live.emit('data', game(501, { mapNumber: 12 }));
  await assert.rejects(async () => recommend(), /소환사의 협곡/);
  live.emit('data', game(502, { team: null }));
  await assert.rejects(async () => recommend(), /아군 진영/);
  service.stop();
  await assert.rejects(async () => recommend(), /게임 연결/);
  assert.equal(calls.length, 0);
  assert.equal(live.refreshes, 0);
});

test('context changed immediately after clicking recommendation cancels it before a GET starts', async t => {
  const { service, live, calls, markAlive, recommend } = setup(t);
  markAlive();
  const pending = recommend();
  const rejected = assert.rejects(pending);
  service.updateSettings({ routeLength: 2 });
  await rejected;
  assert.equal(live.refreshes, 0);
  assert.equal(calls.length, 0);
  assert.equal(service.snapshot().plan.stops.length, 0);
});

test('first discovered LCU game ID cancels a pending Live-only request without leaving loading state stuck', async t => {
  const { service, live, lcu, calls, markAlive, recommend } = setup(t);
  markAlive();
  let release;
  live.refreshImpl = () => new Promise(resolve => { release = resolve; });
  const pending = recommend();
  const rejected = assert.rejects(pending);
  await Promise.resolve();
  lcu.emit('state', { connected: true, phase: 'InProgress', gameId: 123, summoner: null, error: null });
  release(game());
  await rejected;
  assert.equal(calls.length, 0);
  assert.equal(service.snapshot().plan.stops.length, 0);
  assert.notEqual(service.snapshot().recommendation.status, 'loading');
});
