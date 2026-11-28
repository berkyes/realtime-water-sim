// Drain speed vs gravity and opening width (2D quick check). Opening width is changed by widening the gap/drain
// connectors and opening the extra column of cells.
import { Fluid2D } from '../src/fluid2d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const run = (name, { g = -9.8, wide = false } = {}) => {
  const board = new Board(); board.carveDefault();
  for (const [r, c] of [[5, 4], [6, 4], [7, 4], [7, 3]]) board.cell(r, c).open = true;
  if (wide) { // 2-column openings: add column 5 at the top gap and column 2 at the drain
    for (const r of [0, 1, 2, 3, 4]) board.cell(r, 5).open = true;
    board.cell(7, 2).open = true;
    board.connectors[0].x1 += board.cw; board.connectors[1].x0 -= board.cw;
  }
  const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); field.build((x, y) => board.sdf(x, y));
  const sim = new Fluid2D({ spacing: 0.11, maxParticles: 4000, bounds: B, gravity: g, maxSpeed: 9 * Math.sqrt(g / -9.8) }); sim.field = field;
  sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel));
  const n0 = sim.count; let half = null, ninety = null, jit = 0;
  for (let s = 1; s <= 1500 && ninety === null; s++) { sim.step(1 / 60); if (half === null && sim.count < n0 * 0.5) half = s / 60; if (sim.count < n0 * 0.1) ninety = s / 60; }
  console.log(`${name.padEnd(30)} half ${half?.toFixed(1)} s | 90% ${ninety?.toFixed(1) ?? '>25'} s`);
};
run('1 col, gravity 9.8 (now)');
run('1 col, gravity 19.6', { g: -19.6 });
run('1 col, gravity 29.4', { g: -29.4 });
run('2 col openings, gravity 9.8', { wide: true });
run('2 col openings, gravity 19.6', { wide: true, g: -19.6 });
