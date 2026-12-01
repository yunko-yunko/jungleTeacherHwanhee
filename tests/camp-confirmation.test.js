'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { AppService } = require('../service/app-service');
class Transport extends EventEmitter { start() {} stop() {} }

test('camp confirmation from a previous match cannot modify the new match', t => {
  const live = new Transport();
  const service = new AppService({ live, lcu: new Transport() });
  service.start();
  t.after(() => service.stop());
  live.emit('data', { time: 500, mapNumber: 11, mode: 'CLASSIC', team: 'ORDER', movementSpeed: 350 });
  const oldKey = service.snapshot().matchKey;
  service.setMode('demo');
  const before = service.snapshot();
  assert.throws(() => service.observeCamp('red', 'cleared', oldKey), /경기가 변경/);
  assert.deepEqual(service.snapshot().camps, before.camps);
  const current = service.observeCamp('red', 'alive', before.matchKey);
  assert.equal(current.camps.find(camp => camp.id === 'red').source, 'manual');
  assert.equal(current.plan.stops.length, 0);
});

test('absent observation excludes a candidate without inventing a timer or locking a later presence confirmation', async t => {
  const service = new AppService({ live: new Transport(), lcu: new Transport(), mode: 'demo' });
  service.start();
  t.after(() => service.stop());
  const key = service.snapshot().matchKey;
  const missing = service.observeCamp('raptors', 'absent', key).camps.find(camp => camp.id === 'raptors');
  assert.equal(missing.availableAt, null);
  assert.equal(missing.status, 'absent');
  const without = await service.recommendRoute({ matchKey: key });
  assert.ok(!without.plan.candidateCampIds.includes('raptors'));
  const confirmed = service.observeCamp('raptors', 'alive', key);
  assert.equal(confirmed.camps.find(camp => camp.id === 'raptors').status, 'alive');
  assert.equal(confirmed.plan.stops.length, 0);
  const withCamp = await service.recommendRoute({ matchKey: key });
  assert.ok(withCamp.plan.candidateCampIds.includes('raptors'));
});
