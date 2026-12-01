'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildUndirectedGraph } = require('../service/algorithms/graph');
const { planRoute, advancePlan } = require('../service/algorithms/route-planner');
const { CAMPS } = require('../service/camps');

function alive(id, clearSeconds = 1) {
  return { id, label: id, shortLabel: id, status: 'alive', source: 'manual', initialSpawnSeconds: 0, availableAt: 0, clearSeconds };
}

// Independent oracle: Floyd-Warshall plus exhaustive enumeration of every
// k-permutation. It shares neither Dijkstra nor subset-DP implementation.
function bruteForce(graph, camps, start, count, movementSpeed = 350) {
  const ids = [...graph.keys()];
  const distances = new Map(ids.map(from => [from, new Map(ids.map(to => [to, from === to ? 0 : graph.get(from).get(to) ?? Infinity]))]));
  for (const via of ids) for (const from of ids) for (const to of ids) {
    distances.get(from).set(to, Math.min(distances.get(from).get(to), distances.get(from).get(via) + distances.get(via).get(to)));
  }
  let best = Infinity;
  function visit(from, remaining, size, cost) {
    if (size === count) { best = Math.min(best, cost); return; }
    for (let index = 0; index < remaining.length; index++) {
      const camp = remaining[index];
      visit(camp.id, remaining.filter((_, item) => item !== index), size + 1, cost + distances.get(from).get(camp.id) * 350 / movementSpeed + camp.clearSeconds);
    }
  }
  visit(start, camps, 0, 0);
  return best;
}

test('exact DP beats the nearest-next greedy counterexample', () => {
  const graph = buildUndirectedGraph(['origin', 'a', 'b', 'c'], [
    { from: 'origin', to: 'a', weight: 1 },
    { from: 'origin', to: 'b', weight: 2 },
    { from: 'a', to: 'c', weight: 2 },
  ]);
  const route = planRoute({ camps: ['a', 'b', 'c'].map(id => alive(id)), graph, startCamp: 'origin', routeLength: 3, gameTime: 100 });
  assert.deepEqual(route.stops.map(stop => stop.campId), ['b', 'a', 'c']);
  assert.equal(route.travelSeconds, 7);
  assert.equal(route.totalSeconds, 10); // greedy a -> c -> b costs 11.
  assert.equal(route.optimal, true);
  assert.equal(route.objective, 'minimum-total-seconds');
  assert.match(route.algorithm, /Dijkstra.*exact.*Kahn/);
});

test('subset optimization chooses the best k camps and treats origin only as a position', () => {
  const graph = buildUndirectedGraph(['a', 'b', 'c'], [
    { from: 'a', to: 'b', weight: 2 }, { from: 'b', to: 'c', weight: 1 },
  ]);
  const route = planRoute({ camps: [alive('a', 100), alive('b'), alive('c')], graph, startCamp: 'a', routeLength: 2, gameTime: 100 });
  assert.deepEqual(route.stops.map(stop => stop.campId), ['b', 'c']);
  assert.deepEqual(route.path, ['a', 'b', 'c']);
  assert.equal(route.totalSeconds, 5);
  assert.deepEqual(route.candidateCampIds, ['a', 'b', 'c']);
  assert.deepEqual(route.selectedCampIds, ['b', 'c']);
});

test('exact objective equals exhaustive optimum over varied graphs, subsets, clear times and speeds', () => {
  let seed = 9451;
  const random = limit => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % limit; };
  for (let sample = 0; sample < 18; sample++) {
    const count = 2 + sample % 5;
    const ids = Array.from({ length: count }, (_, index) => 'camp-' + index);
    const camps = ids.map(id => alive(id, random(19)));
    const nodes = ['origin', ...ids];
    const edges = [];
    for (let index = 1; index < nodes.length; index++) edges.push({ from: nodes[index - 1], to: nodes[index], weight: 1 + random(20) });
    for (let from = 0; from < nodes.length; from++) for (let to = from + 2; to < nodes.length; to++) {
      if (random(2)) edges.push({ from: nodes[from], to: nodes[to], weight: 1 + random(35) });
    }
    const graph = buildUndirectedGraph(nodes, edges);
    const movementSpeed = sample % 2 ? 420 : 350;
    for (let length = 1; length <= count; length++) {
      const route = planRoute({ camps, graph, startCamp: 'origin', routeLength: length, gameTime: 200, movementSpeed });
      const optimum = bruteForce(graph, camps, 'origin', length, movementSpeed);
      assert.ok(Math.abs(route.totalSeconds - optimum) < 1e-8, 'sample ' + sample + ', k=' + length);
      assert.equal(route.stops.length, length);
      assert.equal(new Set(route.selectedCampIds).size, length);
      assert.equal(route.waitSeconds, 0);
      assert.equal(route.optimal, true);
    }
  }
});

test('Kahn evaluates the full six-camp subset state DAG and schedule respects every predecessor', () => {
  const camps = CAMPS.map(camp => ({ ...camp, status: 'alive', availableAt: 100 }));
  const route = planRoute({ camps, routeLength: 6, gameTime: 100 });
  assert.equal(route.searchStateCount, 193); // origin + n * 2^(n-1).
  assert.equal(route.searchTransitionCount, 486); // singleton origins + all subset transitions.
  const tasks = new Map(route.taskOrder.map(task => [task.id, task]));
  for (const task of route.taskOrder) for (const dependency of task.dependsOn || []) assert.ok(tasks.get(dependency).finishAt <= task.startAt);
  assert.equal(route.stops.length, 6);
});

test('default candidate set includes only currently confirmed alive reachable camps', () => {
  const camps = CAMPS.map(camp => ({ ...camp, status: 'unknown' }));
  camps[0].status = 'alive';
  camps[1].status = 'estimated';
  camps[2].status = 'respawning'; camps[2].availableAt = 300;
  camps[3].status = 'cleared'; camps[3].availableAt = 100;
  camps[4].status = 'alive'; camps[4].availableAt = 300;
  const route = planRoute({ camps, gameTime: 200, routeLength: 6 });
  assert.deepEqual(route.candidateCampIds, ['blue']);
  assert.deepEqual(route.selectedCampIds, ['blue']);
  assert.equal(route.nextAvailableAt, 300);
  assert.deepEqual(route.excludedCampIds, ['gromp', 'wolves', 'raptors', 'red', 'krugs']);
  assert.equal(route.stops[0].uncertain, false);
});

test('unreachable alive camps are excluded and k is reduced to reachable candidates', () => {
  const graph = buildUndirectedGraph(['origin', 'a', 'b'], [{ from: 'origin', to: 'a', weight: 4 }]);
  const route = planRoute({ camps: [alive('a'), alive('b')], graph, startCamp: 'origin', routeLength: 2, gameTime: 100 });
  assert.deepEqual(route.candidateCampIds, ['a']);
  assert.deepEqual(route.excludedCampIds, ['b']);
  assert.deepEqual(route.selectedCampIds, ['a']);
  assert.equal(route.totalSeconds, 5);
  assert.match(route.reason, /도달/);
});

test('cached plan advancement preserves order and metadata without recalculating a new selection', () => {
  const camps = CAMPS.map(camp => ({ ...camp, status: 'alive', availableAt: 180 }));
  const original = { ...planRoute({ camps, gameTime: 180 }), generatedAt: 180, requestId: 'manual-request-7' };
  const originalJson = JSON.stringify(original);
  const completedCampId = original.stops[0].campId;
  const advanced = advancePlan(original, { gameTime: 212, completedCampId });
  assert.deepEqual(advanced.selectedCampIds, original.selectedCampIds.slice(1));
  assert.deepEqual(advanced.stops.map(stop => stop.path), original.stops.slice(1).map(stop => stop.path));
  assert.equal(advanced.originCampId, completedCampId);
  assert.equal(advanced.path[0], completedCampId);
  assert.equal(advanced.generatedAt, 180);
  assert.equal(advanced.requestId, 'manual-request-7');
  assert.equal(advanced.searchStateCount, original.searchStateCount);
  assert.equal(advanced.stops[0].arrivalAt, 212 + original.stops[1].travelSeconds);
  assert.equal(advanced.totalSeconds, original.totalSeconds - original.stops[0].travelSeconds - original.stops[0].clearSeconds);
  assert.equal(JSON.stringify(original), originalJson);
  assert.throws(() => advancePlan(original, { gameTime: 212, completedCampId: 'not-current' }), /현재 동선/);
});

test('advancing the last stop yields an empty completed route while preserving request metadata', () => {
  const plan = { ...planRoute({ camps: [alive('blue')], gameTime: 100, routeLength: 1 }), requestId: 'request' };
  const done = advancePlan(plan, { gameTime: 105, completedCampId: 'blue' });
  assert.deepEqual(done.stops, []);
  assert.deepEqual(done.path, ['blue']);
  assert.equal(done.totalSeconds, 0);
  assert.equal(done.requestId, 'request');
  assert.match(done.reason, /완료/);
});

test('invalid numeric inputs and oversized candidate sets fail before search', () => {
  assert.throws(() => planRoute({ movementSpeed: Number.MIN_VALUE }), /movement/);
  assert.throws(() => planRoute({ camps: [{ ...alive('blue'), clearSeconds: Infinity }] }), /clear/);
  assert.throws(() => planRoute({ camps: [{ ...alive('blue'), availableAt: NaN }] }), /availableAt/);
  assert.throws(() => planRoute({ camps: [alive('blue', 1e308), alive('gromp', 1e308)], routeLength: 2 }), /not finite/);
  assert.throws(() => planRoute({ camps: Array.from({ length: 17 }, (_, index) => alive('camp-' + index)) }), /16/);
  assert.throws(() => advancePlan({ stops: [] }, { gameTime: Infinity }), /game time/);
});
