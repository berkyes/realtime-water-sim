// Drain speed variants on the grid board (path to drain opened): kill height, drain suction zone, cohesion.
import { Fluid2D } from '../src/fluid2d.js';
import { Fluid3D } from '../src/fluid3d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 }, zMin = MAP.waterZ - MAP.waterHalfDepth, zMax = MAP.waterZ + MAP.waterHalfDepth;
const dims = (process.argv[2] || '2d,3d').split(',');
const variants = [
  { name: 'baseline', killY: -1.0, pull: 0 },
  { name: 'kill at frame exit', killY: MAP.slab.y0 - 0.15, pull: 0 },
  { name: 'pull 20 in passage', killY: -1.0, pull: 20 },
  { name: 'kill exit + pull 20', killY: MAP.slab.y0 - 0.15, pull: 20 },
  { name: 'kill exit + pull 40', killY: MAP.slab.y0 - 0.15, pull: 40 },
  { name: 'kill exit + pull 40 up into cell', killY: MAP.slab.y0 - 0.15, pull: 40, deep: true },
];
for (const dim of dims) for (const v of variants) {
  const board = new Board(); board.carveDefault();
  const t = board.topCell.c, d = board.drainCell.c;
  for (const [r, c] of [...[5, 6, 7].map((r) => [r, t]), ...Array.from({ length: Math.abs(t - d) + 1 }, (_, i) => [7, Math.min(t, d) + i])]) board.cell(r, c).open = true;
  const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); field.build((x, y) => board.sdf(x, y));
  const sim = dim === '3d' ? new Fluid3D({ spacing: 0.2, maxParticles: 8000, bounds: { ...B, z0: zMin - 0.4, z1: zMax + 0.4 }, zMin, zMax, killY: v.killY })
    : new Fluid2D({ spacing: 0.11, maxParticles: 4000, bounds: B, killY: v.killY });
  sim.field = field;
  if (v.pull) sim.zones = [{ x0: board.drainX[0], x1: board.drainX[1], y0: -2, y1: v.deep ? MAP.board.y0 + board.ch : MAP.board.y0, ay: -v.pull }];
  const wet = (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel);
  if (dim === '3d') sim.fill(MAP.tank.x0, MAP.board.y0, zMin + sim.r, MAP.tank.x1, MAP.startLevel, zMax - sim.r, (x, y) => wet(x, y)); else sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, wet);
  const n0 = sim.count; let half = null, ninety = null;
  for (let s = 1; s <= 1200 && ninety === null; s++) { sim.step(1 / 60); if (half === null && sim.count < n0 * 0.5) half = s / 60; if (sim.count < n0 * 0.1) ninety = s / 60; }
  console.log(`${dim} ${v.name.padEnd(34)} half ${half?.toFixed(1)} s | 90% ${ninety?.toFixed(1) ?? '>20'} s`);
}
