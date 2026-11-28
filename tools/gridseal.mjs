// Block board sealing tests (2D + 3D): corner-only contact stays sealed, the column next to the drain doesn't
// drain, and breaking the single block under the drain opening starts draining.
import { Fluid2D } from '../src/fluid2d.js';
import { Fluid3D } from '../src/fluid3d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const zMin = MAP.waterZ - MAP.waterHalfDepth, zMax = MAP.waterZ + MAP.waterHalfDepth;
for (const dim of ['2d', '3d']) {
  const board = new Board(); board.carveDefault();
  const t = board.topCell.c, d = board.drainCell.c;
  const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02);
  const rebuild = () => field.build((x, y) => board.sdf(x, y));
  rebuild();
  const sim = dim === '3d'
    ? new Fluid3D({ spacing: 0.2, maxParticles: 8000, bounds: { ...B, z0: zMin - 0.4, z1: zMax + 0.4 }, zMin, zMax, gravityScale: +(process.env.GS || 2) })
    : new Fluid2D({ spacing: 0.11, maxParticles: 4000, bounds: B, gravityScale: +(process.env.GS || 2) });
  sim.field = field;
  const wet = (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel);
  if (dim === '3d') sim.fill(MAP.tank.x0, MAP.board.y0, zMin + sim.r, MAP.tank.x1, MAP.startLevel, zMax - sim.r, (x, y) => wet(x, y));
  else sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, wet);
  const inCell = (r, c) => { const k = board.cell(r, c); let n = 0; for (let i = 0; i < sim.count; i++) if (board.inCell(k, sim.px[i], sim.py[i])) n++; return n; };
  const run = (sec) => { let out = 0; for (let s = 0; s < sec * 60; s++) { sim.step(1 / 60); out += sim.removedBelow; } return out; };
  run(2);
  // 1) corner-only: (5, t-1) touches the channel end (4, t) only at a corner
  board.cell(5, t - 1).open = true; rebuild();
  const out1 = run(3);
  console.log(`${dim} corner-only (5,${t - 1}): particles inside ${inCell(5, t - 1)}, drained ${out1}  -> ${inCell(5, t - 1) === 0 ? 'SEALED ok' : 'LEAK'}`);
  board.cell(5, t - 1).open = false; rebuild();
  // 2) column t below the channel opened (rows 5-7): connects to the channel but not to the drain (column d)
  for (const r of [5, 6, 7]) board.cell(r, t).open = true; rebuild();
  const out2 = run(4);
  console.log(`${dim} column ${t} rows 5-7 open: water reached (7,${t}) ${inCell(7, t)} particles, drained ${out2}  -> ${out2 === 0 ? 'no drain ok' : 'UNEXPECTED DRAIN'}`);
  // 3) break the single block (7, d) under the drain: connects
  board.cell(7, d).open = true; rebuild();
  const before = sim.count, out3 = run(5);
  console.log(`${dim} + block (7,${d}) broken: drained ${out3} of ${before} in 5 s  -> ${out3 > 50 ? 'DRAINS ok' : 'NOT DRAINING'}`);
}
