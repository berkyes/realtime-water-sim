// Where is the drain bottleneck? Vary the opened path and the physics; measure 90% drain time (2D).
import { Fluid2D } from '../src/fluid2d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const run = (name, open, phys = {}) => {
  const board = new Board(); board.carveDefault();
  open(board);
  const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); field.build((x, y) => board.sdf(x, y));
  const sim = new Fluid2D({ spacing: 0.11, maxParticles: 4000, bounds: B, ...phys }); sim.field = field;
  sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel));
  const n0 = sim.count; let half = null, ninety = null, tankEmpty = null;
  for (let s = 1; s <= 1500 && ninety === null; s++) {
    sim.step(1 / 60);
    if (half === null && sim.count < n0 * 0.5) half = s / 60;
    if (sim.count < n0 * 0.1) ninety = s / 60;
    if (tankEmpty === null) { let inTank = 0; for (let i = 0; i < sim.count; i++) if (sim.py[i] > MAP.tank.floor) inTank++; if (inTank < 20) tankEmpty = s / 60; }
  }
  console.log(`${name.padEnd(40)} half ${half?.toFixed(1)} s | tank empty ${tankEmpty?.toFixed(1) ?? '-'} s | 90% ${ninety?.toFixed(1) ?? '>25'} s`);
};
const t = 4, d = 3;
const path = (b) => { for (const [r, c] of [...[5, 6, 7].map((r) => [r, t]), [7, d]]) b.cell(r, c).open = true; };
run('current path (channel + col4 + (7,3))', path);
run('straight wide: cols 3-4 all rows', (b) => { for (let r = 0; r < 8; r++) for (const c of [3, 4]) b.cell(r, c).open = true; });
run('whole board open', (b) => { for (const k of b.cells) k.open = true; });
run('current path, cohesion 0.15', path, { cohesion: 0.15 });
run('current path, cohesion 0.05', path, { cohesion: 0.05 });
run('current path, stiffness 300/600', path, { stiffness: 300, nearStiffness: 600 });
run('current path, friction 0', path, { friction: 0 });
