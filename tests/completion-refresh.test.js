'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { AppService } = require('../service/app-service');

const game = time => ({ time, mapNumber: 11, mode: 'CLASSIC', team: 'ORDER', movementSpeed: 350 });
class FakeTransport extends EventEmitter {
  start() {}
  stop() {}
  async refresh() { return game(500); }
}
async function setup(t) {
  const lcu = new FakeTransport();
  const live = new FakeTransport();
  const service = new AppService({ lcu, live });
  service.start();
  live.emit('data', game(500));
  service.updateSettings({ routeLength: 6 });
  for (const camp of service.snapshot().camps) service.observeCamp(camp.id, 'alive');
  await service.recommendRoute();
  t.after(() => service.stop());
  const state = service.snapshot();
  return { service, live, target: { campId: state.plan.stops[0].campId, matchKey: state.matchKey, recommendationId: state.recommendation.requestId } };
}

test('completion excludes the clicked camp before one fresh GET and preserves the remaining cached order', async t => {
  const { service, live, target } = await setup(t);
  const originalIds = service.snapshot().plan.stops.map(stop => stop.campId);
  let release;
  let refreshes = 0;
  live.refresh = () => { refreshes++; return new Promise(resolve => { release = () => { live.emit('data', game(501)); resolve(game(501)); }; }); };
  const pending = service.completeNextAndRefresh(target);
  assert.equal(service.snapshot().camps.find(camp => camp.id === target.campId).status, 'respawning');
  assert.deepEqual(service.snapshot().plan.stops.map(stop => stop.campId), originalIds.slice(1));
  await Promise.resolve();
  assert.equal(refreshes, 1);
  release();
  const after = await pending;
  assert.equal(after.game.time, 501);
  assert.deepEqual(after.plan.stops.map(stop => stop.campId), originalIds.slice(1));
  assert.equal(after.camps.find(camp => camp.id === target.campId).observedAt, 500);
});

test('concurrent completion from two windows shares the refresh and records only one camp', async t => {
  const { service, live, target } = await setup(t);
  let release;
  live.refresh = () => new Promise(resolve => { release = resolve; });
  const first = service.completeNextAndRefresh(target);
  const second = service.completeNextAndRefresh(target);
  assert.strictEqual(second, first);
  assert.equal(service.snapshot().camps.filter(camp => camp.status === 'respawning').length, 1);
  await Promise.resolve();
  release();
  await first;
});

test('failed completion refresh preserves the clear and reconnecting never restores a cached recommendation', async t => {
  const { service, live, target } = await setup(t);
  live.refresh = async () => { live.emit('status', { connected: false, error: '연결 끊김' }); throw new Error('offline'); };
  const failed = await service.completeNextAndRefresh(target);
  assert.equal(failed.game, null);
  live.emit('data', game(503));
  const after = service.snapshot();
  assert.equal(after.camps.find(camp => camp.id === target.campId).status, 'respawning');
  assert.equal(after.plan.stops.length, 0);
});

test('stale clicked camp and previous-match completions are rejected without clearing another camp', async t => {
  const { service, target } = await setup(t);
  const different = service.snapshot().camps.find(camp => camp.id !== target.campId).id;
  assert.throws(() => service.completeNext({ ...target, campId: different }), /추천 캠프가 변경/);
  assert.throws(() => service.completeNext({ ...target, matchKey: 'old-match' }), /경기가 변경/);
  assert.ok(service.snapshot().camps.every(camp => camp.status === 'alive'));
});

test('a slightly older in-flight game clock cannot erase a recorded death', async t => {
  const { service, live, target } = await setup(t);
  live.refresh = async () => { live.emit('data', game(499.8)); };
  const after = await service.completeNextAndRefresh(target);
  assert.equal(after.camps.find(camp => camp.id === target.campId).status, 'respawning');
  assert.ok(after.plan.stops.every(stop => stop.campId !== target.campId));
});

test('completion responses crossing mode changes return current state and never apply a second clear', async t => {
  const { service, live, target } = await setup(t);
  let release;
  live.refresh = () => new Promise(resolve => { release = resolve; });
  const pending = service.completeNextAndRefresh(target);
  await Promise.resolve();
  service.setMode('demo');
  const before = service.snapshot();
  release();
  const after = await pending;
  assert.equal(after.mode, 'demo');
  assert.deepEqual(after.camps.map(camp => [camp.id, camp.observedAt]), before.camps.map(camp => [camp.id, camp.observedAt]));
  assert.ok(after.revision > before.revision);
});

test('elapsed respawn time never automatically creates a new route without fresh confirmation and a recommendation command', async t => {
  const { service, live } = await setup(t);
  for (const camp of service.snapshot().camps) service.observeCamp(camp.id, 'cleared');
  let state = await service.recommendRoute();
  assert.equal(state.plan.stops.length, 0);
  assert.equal(state.recommendation.status, 'empty');
  live.emit('data', game(634.9));
  assert.equal(service.snapshot().plan.stops.length, 0);
  live.emit('data', game(635));
  state = service.snapshot();
  assert.equal(state.plan.stops.length, 0);
  assert.equal(state.camps.find(camp => camp.id === 'gromp').status, 'estimated');
  service.observeCamp('gromp', 'alive');
  live.refresh = async () => game(635);
  state = await service.recommendRoute();
  assert.deepEqual(state.plan.stops.map(stop => stop.campId), ['gromp']);
});
