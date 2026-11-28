// Thickness macro sweep: dam-break front time, splash height, rest jitter and drain time per thickness value.
import { Fluid2D } from '../src/fluid2d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
import { thicknessParams } from '../src/thickness.js';
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const board = new Board(); board.carveDefault();
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); field.build((x, y) => board.sdf(x, y));
const drainBoard = new Board(); drainBoard.carveDefault();
const d = drainBoard.drainCell, tc = drainBoard.topCell.c;
for (const [r, c] of [...[5, 6, 7].map((r) => [r, tc]), ...Array.from({ length: Math.abs(tc - d.c) + 1 }, (_, i) => [7, Math.min(tc, d.c) + i])]) drainBoard.cell(r, c).open = true;
const dfield = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); dfield.build((x, y) => drainBoard.sdf(x, y));
if (process.argv[1].endsWith('thickness.mjs')) for (const t of [0, 0.25, 0.5, 0.75, 1]) {
  const p = thicknessParams(t);
  // dam-break
  let sim = new Fluid2D({ spacing: 0.11, maxParticles: 3000, bounds: B, killY: -1, ...p }); sim.field = field;
  sim.fill(MAP.tank.x0 + 0.06, MAP.tank.floor + 0.06, -1.0, 6.4, (x, y) => field.sample(x, y) > sim.r);
  let reach = null, top = 0;
  for (let s = 1; s <= 300; s++) { sim.step(1 / 60); let front = -9;
    for (let i = 0; i < sim.count; i++) { if (s > 60) top = Math.max(top, sim.py[i]); if (sim.py[i] < MAP.tank.floor + 0.4 && sim.py[i] > MAP.tank.floor) front = Math.max(front, sim.px[i]); }
    if (reach === null && front > MAP.tank.x1 - 0.2) reach = s / 60; }
  let jv = 0; for (let i = 0; i < sim.count; i++) jv += Math.hypot(sim.vx[i], sim.vy[i]);
  // drain: time to empty half the tank through the carved path
  sim = new Fluid2D({ spacing: 0.11, maxParticles: 3000, bounds: B, killY: -1, ...p }); sim.field = dfield;
  sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, (x, y) => dfield.sample(x, y) > sim.r && drainBoard.initiallyWet(x, y, MAP.startLevel));
  const n0 = sim.count; let half = null;
  for (let s = 1; s <= 900 && half === null; s++) { sim.step(1 / 60); if (sim.count < n0 / 2) half = s / 60; }
  console.log(`thickness ${t.toFixed(2)} | coh ${p.cohesion.toFixed(2)} visc ${p.viscosity.toFixed(3)} fric ${p.friction.toFixed(3)} | dam front ${reach?.toFixed(2)}s splash ${top.toFixed(2)} settle-jitter ${(jv / sim.count).toFixed(3)} | half-drain ${half?.toFixed(1)}s`);
}
