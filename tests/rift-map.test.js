'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { AppService } = require('../service/app-service');
const { planRoute } = require('../service/algorithms/route-planner');
const { MAX_ACTIVE_CAMPS, RIFT_CAMPS, RIFT_EDGES, campsOnMap } = require('../service/rift-map');

class Transport extends EventEmitter {
  start() {}
  stop() {}
  async refresh() {}
}

function connect(t, time) {
  const live = new Transport();
  const service = new AppService({ live, lcu: new Transport() });
  service.start();
  t.after(() => service.stop());
  const tick = time => live.emit('data', { time, team: 'CHAOS', mode: 'CLASSIC', mapNumber: 11, movementSpeed: 350 });
  tick(time);
  return { service, tick, matchKey: service.snapshot().matchKey };
}

test('the full map routes through connected corridors and visits each of its 16 active targets once', () => {
  const gameTime = 1500;
  const camps = campsOnMap(RIFT_CAMPS, gameTime).map(camp => ({ ...camp, status: 'alive', availableAt: gameTime }));
  assert.equal(camps.filter(camp => camp.side === 'ORDER').length, 6);
  assert.equal(camps.filter(camp => camp.side === 'CHAOS').length, 6);
  assert.equal(camps.filter(camp => !camp.side).length, 4);
  const plan = planRoute({ camps, gameTime, routeLength: MAX_ACTIVE_CAMPS, startCamp: 'red-blue' });
  assert.deepEqual(plan.stops.map(stop => stop.campId).sort(), camps.map(camp => camp.id).sort());
  assert.equal(plan.optimal, true);
  assert.equal(plan.waitSeconds, 0);
  assert.equal(plan.searchStateCount, 1 + 16 * (2 ** 15));
  assert.ok(plan.path.some(id => id.startsWith('river-')));
  assert.equal(plan.path[0], 'red-blue');
  for (let i = 1; i < plan.path.length; i++) {
    const from = plan.path[i - 1];
    const to = plan.path[i];
    assert.ok(RIFT_EDGES.some(edge => edge.from === from && edge.to === to || edge.from === to && edge.to === from), `${from} to ${to}`);
  }
  assert.equal(plan.taskOrder.length, 4 * camps.length);
});

test('manual selection persists across polls, while an off or cooling-down marker stays outside the route', async t => {
  const { service, tick, matchKey } = connect(t, 1250);
  assert.throws(() => service.toggleCamp('dragon', 'previous-match'), /경기가 변경/);
  service.toggleCamp('dragon', matchKey);
  service.toggleCamp('red-blue', matchKey);
  service.toggleCamp('dragon', matchKey);
  tick(1300);
  const snapshot = service.snapshot();
  assert.equal(snapshot.camps.find(camp => camp.id === 'red-blue').status, 'alive');
  const dragon = snapshot.camps.find(camp => camp.id === 'dragon');
  assert.equal(dragon.status, 'absent');
  assert.equal(dragon.availableAt, null);
  assert.equal(snapshot.plan.stops.length, 0);

  const requested = await service.recommendRoute({ matchKey });
  assert.deepEqual(requested.plan.selectedCampIds, ['red-blue']);
  service.completeNext({ matchKey, campId: 'red-blue' });
  assert.throws(() => service.toggleCamp('red-blue', matchKey), /아직 생성/);
  tick(1600);
  assert.equal(service.snapshot().camps.find(camp => camp.id === 'red-blue').status, 'estimated');
  assert.deepEqual((await service.recommendRoute({ matchKey })).plan.selectedCampIds, []);
  service.toggleCamp('red-blue', matchKey);
  assert.deepEqual((await service.recommendRoute({ matchKey })).plan.selectedCampIds, ['red-blue']);
});

test('only the current upper pit objective can be enabled and one-time clears stay excluded', async t => {
  const { service, tick, matchKey } = connect(t, 479);
  const currentEpic = () => service.snapshot().camps.filter(camp => camp.kind === 'epic').map(camp => camp.id);
  assert.deepEqual(currentEpic(), ['dragon', 'grubs']);
  assert.throws(() => service.toggleCamp('grubs', matchKey), /아직 생성/);
  assert.throws(() => service.toggleCamp('baron', matchKey), /현재 지도/);
  tick(480);
  service.toggleCamp('grubs', matchKey);
  assert.deepEqual((await service.recommendRoute({ matchKey })).plan.selectedCampIds, ['grubs']);
  service.completeNext({ matchKey, campId: 'grubs' });
  assert.equal(service.snapshot().camps.find(camp => camp.id === 'grubs').status, 'cleared');
  assert.throws(() => service.toggleCamp('grubs', matchKey), /처치된/);
  assert.throws(() => service.observeCamp('grubs', 'alive'), /일회성/);

  tick(900);
  assert.deepEqual(currentEpic(), ['dragon', 'herald']);
  service.toggleCamp('herald', matchKey);
  assert.deepEqual((await service.recommendRoute({ matchKey })).plan.selectedCampIds, ['herald']);
  tick(1200);
  assert.deepEqual(currentEpic(), ['dragon', 'baron']);
  assert.equal(service.snapshot().recommendation.status, 'stale');
  service.toggleCamp('baron', matchKey);
  assert.deepEqual((await service.recommendRoute({ matchKey })).plan.selectedCampIds, ['baron']);
});
