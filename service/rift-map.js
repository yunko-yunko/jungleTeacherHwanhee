'use strict';

const { CAMPS, EDGES } = require('./camps');

// Coordinates are a normalized schematic of the Rift, with the blue base at
// bottom left and the red base at top right. All weights are estimates at 350 MS.
const blueCamps = CAMPS.map(camp => ({ ...camp, side: 'ORDER', kind: 'camp' }));
const redCamps = blueCamps.map(camp => ({ ...camp, id: `red-${camp.id}`, side: 'CHAOS', x: 100 - camp.x, y: 100 - camp.y }));
const neutralCamps = [
  { id: 'scuttle-top', label: '상단 바위 게', shortLabel: '위 게', kind: 'scuttle', x: 22, y: 25, initialSpawnSeconds: 175, respawnSeconds: 150, clearSeconds: 12 },
  { id: 'scuttle-bottom', label: '하단 바위 게', shortLabel: '아래 게', kind: 'scuttle', x: 78, y: 75, initialSpawnSeconds: 175, respawnSeconds: 150, clearSeconds: 12 },
  { id: 'dragon', label: '드래곤 둥지', shortLabel: '용', kind: 'epic', x: 64, y: 75, initialSpawnSeconds: 300, respawnSeconds: 300, clearSeconds: 35 },
  { id: 'grubs', label: '공허 유충', shortLabel: '유충', kind: 'epic', x: 36, y: 25, initialSpawnSeconds: 480, respawnSeconds: null, clearSeconds: 35 },
  { id: 'herald', label: '협곡의 전령', shortLabel: '전령', kind: 'epic', x: 36, y: 25, initialSpawnSeconds: 900, respawnSeconds: null, clearSeconds: 40 },
  { id: 'baron', label: '내셔 남작', shortLabel: '바론', kind: 'epic', x: 36, y: 25, initialSpawnSeconds: 1200, respawnSeconds: 360, clearSeconds: 55 },
];

const RIFT_CAMPS = Object.freeze([...blueCamps, ...redCamps, ...neutralCamps].map(Object.freeze));
const MAX_ACTIVE_CAMPS = 16;
const upperObjectives = new Set(['grubs', 'herald', 'baron']);

function campsOnMap(camps, gameTime) {
  // Use approximate pit transitions. Manual toggles still determine presence.
  const upper = gameTime < 900 ? 'grubs' : gameTime < 1200 ? 'herald' : 'baron';
  return camps.filter(camp => !upperObjectives.has(camp.id) || camp.id === upper);
}

const WAYPOINTS = Object.freeze([
  { id: 'river-upper', x: 30, y: 31 },
  { id: 'upper-pit', x: 36, y: 25 },
  { id: 'river-mid', x: 50, y: 50 },
  { id: 'river-lower', x: 70, y: 69 },
  { id: 'blue-upper-entry', x: 27, y: 41 },
  { id: 'red-lower-entry', x: 73, y: 59 },
  { id: 'blue-lower-entry', x: 59, y: 67 },
  { id: 'red-upper-entry', x: 41, y: 33 },
].map(Object.freeze));

const RIFT_EDGES = Object.freeze([
  ...EDGES,
  ...EDGES.map(({ from, to, weight }) => ({ from: `red-${from}`, to: `red-${to}`, weight })),
  { from: 'river-upper', to: 'river-mid', weight: 18 },
  { from: 'river-mid', to: 'river-lower', weight: 18 },
  { from: 'scuttle-top', to: 'river-upper', weight: 7 },
  { from: 'scuttle-bottom', to: 'river-lower', weight: 7 },
  { from: 'dragon', to: 'river-lower', weight: 7 },
  { from: 'river-upper', to: 'upper-pit', weight: 7 },
  ...['grubs', 'herald', 'baron'].map(to => ({ from: 'upper-pit', to, weight: 0 })),
  { from: 'blue', to: 'blue-upper-entry', weight: 5 },
  { from: 'blue-upper-entry', to: 'river-upper', weight: 8 },
  { from: 'red-blue', to: 'red-lower-entry', weight: 5 },
  { from: 'red-lower-entry', to: 'river-lower', weight: 8 },
  { from: 'raptors', to: 'blue-lower-entry', weight: 9 },
  { from: 'blue-lower-entry', to: 'river-lower', weight: 9 },
  { from: 'red-raptors', to: 'red-upper-entry', weight: 9 },
  { from: 'red-upper-entry', to: 'river-upper', weight: 9 },
  { from: 'wolves', to: 'river-mid', weight: 15 },
  { from: 'red-wolves', to: 'river-mid', weight: 15 },
  { from: 'raptors', to: 'river-mid', weight: 13 },
  { from: 'red-raptors', to: 'river-mid', weight: 13 },
].map(Object.freeze));

module.exports = { RIFT_CAMPS, WAYPOINTS, RIFT_EDGES, MAX_ACTIVE_CAMPS, campsOnMap };
