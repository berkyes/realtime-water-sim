// Time for the tank to drain once a path to the drain is opened (grid default vs hex), 2D and 3D.
import { Fluid2D } from '../src/fluid2d.js';
import { Fluid3D } from '../src/fluid3d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 }, zMin = MAP.waterZ - MAP.waterHalfDepth, zMax = MAP.waterZ + MAP.waterHalfDepth;
for (const shape of ['grid', 'hex']) for (const dim of ['2d', '3d']) {
  const board = new Board({ shape }); board.carveDefault();
  const t = board.topCell.c, d = board.drainCell.c;
  const path = shape === 'grid'
    ? [...[5, 6, 7].map((r) => [r, t]), ...Array.from({ length: Math.abs(t - d) + 1 }, (_, i) => [7, Math.min(t, d) + i])]
    : [[5, t - 1], [6, d], [6, d + 1], [7, d]];
  for (const [r, c] of path) board.cell(r, c).open = true;
  const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); field.build((x, y) => board.sdf(x, y));
  const sim = dim === '3d' ? new Fluid3D({ spacing: 0.2, maxParticles: 8000, bounds: { ...B, z0: zMin - 0.4, z1: zMax + 0.4 }, zMin, zMax })
    : new Fluid2D({ spacing: 0.11, maxParticles: 4000, bounds: B });
  sim.field = field;
  const wet = (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel);
  if (dim === '3d') sim.fill(MAP.tank.x0, MAP.board.y0, zMin + sim.r, MAP.tank.x1, MAP.startLevel, zMax - sim.r, (x, y) => wet(x, y)); else sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, wet);
  const n0 = sim.count; let half = null, ninety = null;
  for (let s = 1; s <= 1200 && ninety === null; s++) { sim.step(1 / 60); if (half === null && sim.count < n0 * 0.5) half = s / 60; if (sim.count < n0 * 0.1) ninety = s / 60; }
  console.log(`${shape.padEnd(4)} ${dim}: half drained ${half?.toFixed(1)} s, 90% drained ${ninety?.toFixed(1) ?? '>20'} s (n=${n0})`);
}
