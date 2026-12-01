'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { AppService } = require('../service/app-service');

class FakeTransport extends EventEmitter {
  start() {}
  stop() {}
  async refresh() { return this.current; }
}
const game = (overrides = {}) => ({ time: 500, mapNumber: 11, mode: 'CLASSIC', team: 'ORDER', movementSpeed: 350, championName: 'Vi', summonerName: 'Tester#KR1', ...overrides });

function setup(t, mode = 'live') {
  const lcu = new FakeTransport();
  const live = new FakeTransport();
  const clock = { now: 1000 };
  const service = new AppService({ lcu, live, mode, now: () => clock.now });
  service.start();
  t.after(() => service.stop());
  return { service, lcu, live, clock };
}

async function prepare(service, live) {
  live.current = game();
  live.emit('data', live.current);
  for (const id of ['wolves', 'raptors', 'red', 'krugs']) service.observeCamp(id, 'alive');
  return service.recommendRoute();
}

test('manual demo completion advances the physical origin along the explicitly requested cached route', async t => {
  const { service } = setup(t, 'demo');
  assert.equal(service.snapshot().plan.stops.length, 0);
  const before = await service.recommendRoute();
  const completedId = before.plan.stops[0].campId;
  let published = null;
  service.once('state', state => { published = state; });
  const after = service.completeNext();
  const completed = after.camps.find(camp => camp.id === completedId);
  assert.notEqual(before.settings.startCamp, completedId);
  assert.equal(after.settings.startCamp, completedId);
  assert.equal(completed.observedAt, before.game.time);
  assert.equal(completed.status, 'respawning');
  assert.equal(completed.source, 'timer');
  assert.equal(completed.availableAt, before.game.time + completed.respawnSeconds);
  assert.deepEqual(after.plan.stops.map(stop => stop.campId), before.plan.stops.slice(1).map(stop => stop.campId));
  assert.equal(after.plan.path[0], completedId);
  assert.equal(after.plan.stops[0].path[0], completedId);
  assert.strictEqual(published, after);
});

test('connected Live data supports explicit recommendation and completion while LCU is unavailable', async t => {
  const { service, live } = setup(t);
  const before = await prepare(service, live);
  const campId = before.plan.stops[0].campId;
  assert.equal(before.connection.lcu, 'waiting');
  const after = service.completeNext();
  assert.equal(after.settings.startCamp, campId);
  assert.equal(after.camps.find(camp => camp.id === campId).observedAt, 500);
  assert.notEqual(after.plan.stops[0].campId, campId);
});

test('offline or disconnected sessions reject completion without changing observations or origin', t => {
  const { service, live } = setup(t);
  const original = service.snapshot();
  assert.throws(() => service.completeNext(), /게임 연결/);
  assert.deepEqual(service.snapshot().settings, original.settings);
  assert.ok(service.snapshot().camps.every(camp => camp.observedAt === null));
  live.emit('data', game());
  live.emit('status', { connected: false, error: '연결 중단' });
  assert.throws(() => service.completeNext(), /게임 연결/);
  assert.deepEqual(service.snapshot().settings, original.settings);
  assert.ok(service.snapshot().camps.every(camp => camp.observedAt === null));
});

test('unsupported maps and unknown teams reject completion before mutation', t => {
  const { service, live } = setup(t);
  live.emit('data', game({ mapNumber: 12, mode: 'ARAM' }));
  assert.throws(() => service.completeNext(), /소환사의 협곡/);
  live.emit('data', game({ team: null }));
  assert.throws(() => service.completeNext(), /아군 진영/);
  assert.ok(service.snapshot().camps.every(camp => camp.observedAt === null));
  assert.equal(service.snapshot().settings.startCamp, 'blue');
});

test('an explicitly requested empty route rejects completion instead of inventing an unconfirmed target', async t => {
  const { service, live } = setup(t);
  live.current = game();
  live.emit('data', live.current);
  await service.recommendRoute();
  assert.equal(service.snapshot().plan.stops.length, 0);
  assert.equal(service.snapshot().recommendation.status, 'empty');
  assert.throws(() => service.completeNext(), /동선 추천/);
  assert.ok(service.snapshot().camps.every(camp => camp.status === 'unknown' && camp.observedAt === null));
  assert.equal(service.snapshot().settings.startCamp, 'blue');
});

test('time updates never automatically record completion or replace the cached visiting order', async t => {
  const { service, live } = setup(t);
  const before = await prepare(service, live);
  const nextId = before.plan.stops[0].campId;
  service.publish();
  live.emit('data', game({ time: 501 }));
  assert.equal(service.snapshot().camps.find(camp => camp.id === nextId).status, 'alive');
  assert.deepEqual(service.snapshot().plan, before.plan);
  const recorded = service.completeNext();
  assert.equal(recorded.settings.startCamp, nextId);
  assert.equal(recorded.camps.find(camp => camp.id === nextId).observedAt, 501);
  assert.equal(recorded.camps.find(camp => camp.id === nextId).status, 'respawning');
  live.emit('data', game({ time: 502 }));
  assert.equal(service.snapshot().camps.find(camp => camp.id === nextId).observedAt, 501);
  assert.ok(service.snapshot().camps.filter(camp => camp.id !== nextId).every(camp => camp.status !== 'respawning'));
});

test('stopped demo sessions reject completion even though preview snapshots contain demo data', t => {
  const { service } = setup(t, 'demo');
  service.stop();
  assert.throws(() => service.completeNext(), /게임 연결/);
  assert.ok(service.snapshot().camps.every(camp => camp.observedAt === null));
});
