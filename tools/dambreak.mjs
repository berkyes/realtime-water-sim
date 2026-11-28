// Dam-break liveliness test: release a column on the left of the tank, measure front speed, splash and settle jitter.
// usage: node tools/dambreak.mjs k kn visc coh dmaxFrac
import { Fluid2D } from '../src/fluid2d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';

const [k = 120, kn = 350, visc = 0.25, coh = 0.3, dmax = 0.06] = process.argv.slice(2).map(Number);
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const board = new Board(); // no carved cells: tank floor is solid except the top gap
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02);
field.build((x, y) => board.sdf(x, y));
const sim = new Fluid2D({ spacing: 0.11, maxParticles: 3000, bounds: B, killY: -1, stiffness: k, nearStiffness: kn, viscosity: visc, cohesion: coh, dMaxFrac: dmax });
sim.field = field;
sim.fill(MAP.tank.x0 + 0.06, MAP.tank.floor + 0.06, -1.0, 6.4, (x, y) => field.sample(x, y) > sim.r);
let reach = null, splash = 0, exploded = false;
for (let s = 1; s <= 600; s++) {
  sim.step(1 / 60);
  let front = -9, top = 0, vmax = 0;
  for (let i = 0; i < sim.count; i++) {
    if (sim.py[i] > MAP.tank.floor && sim.py[i] < MAP.tank.floor + 0.4) front = Math.max(front, sim.px[i]);
    top = Math.max(top, sim.py[i]);
    vmax = Math.max(vmax, Math.hypot(sim.vx[i], sim.vy[i]));
  }
  if (s > 60) splash = Math.max(splash, top);
  if (vmax > 8.9) exploded = true;
  if (reach === null && front > MAP.tank.x1 - 0.2) reach = s / 60;
}
let vavg = 0;
for (let i = 0; i < sim.count; i++) vavg += Math.hypot(sim.vx[i], sim.vy[i]);
console.log(`k=${k} kn=${kn} visc=${visc} coh=${coh} dmax=${dmax} | front reaches wall ${reach?.toFixed(2)}s | splash top ${splash.toFixed(2)} | jitter@10s ${(vavg / sim.count).toFixed(3)} | n=${sim.count}${exploded ? ' | HIT SPEED CAP' : ''}`);
