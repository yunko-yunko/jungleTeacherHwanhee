'use strict';

const { CAMPS, BASE_MOVEMENT_SPEED } = require('../camps');
const { RIFT_CAMPS, WAYPOINTS, RIFT_EDGES, MAX_ACTIVE_CAMPS } = require('../rift-map');
const { buildUndirectedGraph, dijkstra, reconstructPath } = require('./graph');
const { scheduleTasks } = require('./topological');

const DEFAULT_GRAPH = buildUndirectedGraph([...RIFT_CAMPS, ...WAYPOINTS], RIFT_EDGES);
const VALID_STATUSES = new Set(['unknown', 'alive', 'absent', 'respawning', 'estimated', 'cleared']);

function validateTime(gameTime) {
  if (!Number.isFinite(gameTime) || gameTime < 0) throw new RangeError('Invalid game time.');
}

function availableTime(camp) {
  if (camp.status === 'absent') return Infinity;
  if (['respawning', 'cleared'].includes(camp.status) && !Number.isFinite(camp.availableAt)) return Infinity;
  return Math.max(camp.initialSpawnSeconds ?? 0, Number.isFinite(camp.availableAt) ? camp.availableAt : 0);
}

// The state graph has one node per (visited camp mask, last camp).
// A child is ready when all states in its previous mask have been evaluated.
function exactOrder(candidates, startCamp, shortest, speedFactor, targetCount) {
  const count = candidates.length;
  const maskCount = 1 << count;
  const fullMask = maskCount - 1;
  const costs = new Float64Array(maskCount * count).fill(Infinity);
  const predecessors = new Int8Array(costs.length).fill(-1);
  const seenParents = new Uint8Array(costs.length);
  const sizes = new Uint8Array(maskCount);
  for (let mask = 1; mask < maskCount; mask++) sizes[mask] = sizes[mask >>> 1] + (mask & 1);

  const queue = new Uint32Array(costs.length);
  let tail = 0;
  let transitions = count;
  let best = -1;

  const legCost = (from, camp) => shortest.get(from).distances.get(camp.id) * speedFactor + camp.clearSeconds;
  const legs = candidates.map(from => candidates.map(to => legCost(from.id, to)));
  for (let last = 0; last < count; last++) {
    const state = (1 << last) * count + last;
    costs[state] = legCost(startCamp, candidates[last]);
    queue[tail++] = state;
  }
  // Kahn's algorithm with implicit edges. Singleton states follow the origin.
  for (let head = 0; head < tail; head++) {
    const state = queue[head];
    const mask = Math.floor(state / count);
    const last = state % count;
    if (sizes[mask] === targetCount) {
      if (Number.isFinite(costs[state]) && (best === -1 || costs[state] < costs[best])) best = state;
      continue;
    }
    for (let remaining = fullMask ^ mask; remaining; remaining &= remaining - 1) {
      const bit = remaining & -remaining;
      const next = 31 - Math.clz32(bit);
      const child = (mask | bit) * count + next;
      const cost = costs[state] + legs[last][next];
      if (cost < costs[child]) {
        costs[child] = cost;
        predecessors[child] = last;
      }
      transitions++;
      if (++seenParents[child] === sizes[mask]) queue[tail++] = child;
    }
  }

  const order = [];
  for (let state = best; state !== -1;) {
    const last = state % count;
    order.push(last);
    const previous = predecessors[state];
    const previousMask = Math.floor(state / count) ^ (1 << last);
    state = previous === -1 ? -1 : previousMask * count + previous;
  }
  order.reverse();
  return { order, searchStateCount: tail + 1, searchTransitionCount: transitions };
}

function scheduleStops(segments, gameTime, startCamp) {
  let projectedFinish = gameTime;
  for (const segment of segments) {
    projectedFinish += segment.travelSeconds + segment.clearSeconds;
    if (!Number.isFinite(projectedFinish)) throw new RangeError('Route schedule is not finite.');
  }
  const tasks = [];
  segments.forEach((segment, index) => {
    const prefix = 'stop-' + (index + 1);
    tasks.push({ id: prefix + ':available', label: segment.label + ' 이용 조건', duration: 0, releaseAt: Math.min(segment.availableAt ?? gameTime, gameTime) });
    tasks.push({ id: prefix + ':travel', label: segment.label + ' 이동', duration: segment.travelSeconds, releaseAt: gameTime, dependsOn: index ? ['stop-' + index + ':clear'] : [] });
    tasks.push({ id: prefix + ':wait', label: segment.label + ' 선행 조건', duration: 0, dependsOn: [prefix + ':travel', prefix + ':available'] });
    tasks.push({ id: prefix + ':clear', label: segment.label + ' 사냥', duration: segment.clearSeconds, dependsOn: [prefix + ':wait'] });
  });
  const taskOrder = scheduleTasks(tasks);
  const taskById = new Map(taskOrder.map(task => [task.id, task]));
  const stops = segments.map((segment, index) => {
    const prefix = 'stop-' + (index + 1);
    const arrivalAt = taskById.get(prefix + ':travel').finishAt;
    return {
      ...segment,
      path: [...segment.path],
      arrivalAt,
      finishAt: taskById.get(prefix + ':clear').finishAt,
      waitSeconds: taskById.get(prefix + ':wait').finishAt - arrivalAt,
    };
  });
  const path = [startCamp];
  for (const stop of stops) path.push(...stop.path.slice(1));
  const sum = field => stops.reduce((total, stop) => total + stop[field], 0);
  const travelSeconds = sum('travelSeconds');
  const waitSeconds = sum('waitSeconds');
  const clearSeconds = sum('clearSeconds');
  return { stops, path, taskOrder, travelSeconds, waitSeconds, clearSeconds, totalSeconds: travelSeconds + waitSeconds + clearSeconds };
}

function planRoute({ camps = CAMPS.map(camp => ({ ...camp, status: 'unknown' })), startCamp = 'blue', routeLength = 3, includeUnknown = false, gameTime = 0, movementSpeed = BASE_MOVEMENT_SPEED, graph = DEFAULT_GRAPH } = {}) {
  if (!Number.isInteger(routeLength) || routeLength < 1 || routeLength > MAX_ACTIVE_CAMPS) throw new RangeError(`Route length must be between 1 and ${MAX_ACTIVE_CAMPS}.`);
  validateTime(gameTime);
  if (!Number.isFinite(movementSpeed) || movementSpeed <= 0 || !Number.isFinite(BASE_MOVEMENT_SPEED / movementSpeed)) throw new RangeError('Invalid movement speed.');
  if (typeof includeUnknown !== 'boolean') throw new TypeError('includeUnknown must be boolean.');
  if (!(graph instanceof Map) || !graph.has(startCamp)) throw new RangeError('Unknown start camp.');
  if (!Array.isArray(camps) || camps.length > MAX_ACTIVE_CAMPS || new Set(camps.map(camp => camp?.id)).size !== camps.length) throw new TypeError(`At most ${MAX_ACTIVE_CAMPS} unique camp IDs are supported.`);
  for (const camp of camps) {
    if (!camp || !graph.has(camp.id) || !VALID_STATUSES.has(camp.status)) throw new RangeError('Invalid camp state.');
    if (!Number.isFinite(camp.clearSeconds) || camp.clearSeconds < 0) throw new RangeError('Invalid clear time.');
    for (const field of ['availableAt', 'initialSpawnSeconds']) {
      if (camp[field] != null && (!Number.isFinite(camp[field]) || camp[field] < 0)) throw new RangeError('Invalid ' + field + ' time.');
    }
  }
  const excludedCampIds = [];
  let nextAvailableAt = null;
  let waitingForRespawn = false;
  const eligible = camps.filter(camp => {
    const releaseAt = availableTime(camp);
    const absent = camp.status === 'absent';
    const coolingDown = !absent && (['respawning', 'cleared'].includes(camp.status) || releaseAt > gameTime);
    // Production passes false: elapsed timers and unobserved camps do not
    // become confirmed targets. true is an explicit legacy opt-in only.
    const unconfirmed = camp.status === 'unknown' || camp.status === 'estimated';
    const excluded = absent || coolingDown || (unconfirmed && !includeUnknown);
    if (excluded) {
      excludedCampIds.push(camp.id);
      waitingForRespawn ||= coolingDown;
      if (Number.isFinite(releaseAt) && releaseAt > gameTime) nextAvailableAt = Math.min(nextAvailableAt ?? Infinity, releaseAt);
    }
    return !excluded;
  });
  // Freeze availability for this single user-requested calculation. Every
  // original graph node remains usable as a position anchor and for transit.
  const shortest = new Map([[startCamp, dijkstra(graph, startCamp)]]);
  const unreachable = eligible.filter(camp => !Number.isFinite(shortest.get(startCamp).distances.get(camp.id)));
  excludedCampIds.push(...unreachable.map(camp => camp.id));
  const candidates = eligible.filter(camp => !unreachable.includes(camp));
  for (const camp of candidates) if (!shortest.has(camp.id)) shortest.set(camp.id, dijkstra(graph, camp.id));
  const targetCount = Math.min(routeLength, candidates.length);
  const speedFactor = BASE_MOVEMENT_SPEED / movementSpeed;
  const search = targetCount ? exactOrder(candidates, startCamp, shortest, speedFactor, targetCount) : { order: [], searchStateCount: 1, searchTransitionCount: 0 };
  if (targetCount && search.order.length !== targetCount) throw new RangeError('Route cost is not finite or the candidate sequence is unreachable.');
  let current = startCamp;
  const segments = search.order.map(index => {
    const camp = candidates[index];
    const result = shortest.get(current);
    const segment = {
      campId: camp.id,
      label: camp.shortLabel || camp.label || camp.id,
      travelSeconds: result.distances.get(camp.id) * speedFactor,
      clearSeconds: camp.clearSeconds,
      availableAt: availableTime(camp),
      path: reconstructPath(result, current, camp.id),
      uncertain: camp.status !== 'alive',
    };
    current = camp.id;
    return segment;
  });
  const schedule = scheduleStops(segments, gameTime, startCamp);
  return {
    ...schedule,
    originCampId: startCamp,
    nextAvailableAt,
    excludedCampIds,
    candidateCampIds: candidates.map(camp => camp.id),
    selectedCampIds: schedule.stops.map(stop => stop.campId),
    searchStateCount: search.searchStateCount,
    searchTransitionCount: search.searchTransitionCount,
    optimal: true,
    objective: 'minimum-total-seconds',
    algorithm: 'Dijkstra + exact subset DP + Kahn DAG',
    reason: !schedule.stops.length ? (waitingForRespawn ? '재생성을 기다리는 중입니다.' : unreachable.length ? '현재 위치에서 도달할 수 있는 캠프가 없습니다.' : '현재 존재를 확인한 캠프가 없습니다.') : unreachable.length && schedule.stops.length < routeLength ? '일부 캠프는 그래프에서 도달할 수 없습니다.' : null,
  };
}

// Advance a cached route without graph search or new candidate selection.
function advancePlan(plan, { gameTime, completedCampId } = {}) {
  validateTime(gameTime);
  if (!plan || !Array.isArray(plan.stops)) throw new TypeError('Invalid cached route.');
  const completing = completedCampId !== undefined;
  if (completing && plan.stops[0]?.campId !== completedCampId) throw new RangeError('완료할 추천 캠프가 현재 동선과 다릅니다.');
  const segments = completing ? plan.stops.slice(1) : [...plan.stops];
  for (const stop of segments) {
    if (!stop || !Array.isArray(stop.path) || !Number.isFinite(stop.travelSeconds) || stop.travelSeconds < 0 || !Number.isFinite(stop.clearSeconds) || stop.clearSeconds < 0) throw new TypeError('Invalid cached route stop.');
  }
  const startCamp = completing ? completedCampId : plan.originCampId ?? plan.path?.[0];
  if (typeof startCamp !== 'string' || !startCamp) throw new TypeError('Invalid cached route origin.');
  return {
    ...plan,
    ...scheduleStops(segments, gameTime, startCamp),
    originCampId: startCamp,
    selectedCampIds: segments.map(stop => stop.campId),
    excludedCampIds: [...new Set([...(plan.excludedCampIds || []), ...(completing ? [completedCampId] : [])])],
    reason: segments.length ? null : '선택한 동선을 모두 완료했습니다.',
  };
}

module.exports = { planRoute, advancePlan };
