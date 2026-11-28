// Headless tuning: settle the initial level and report stability metrics.
// usage: node tools/tune.mjs k kn coh spacing
import { Fluid2D } from '../src/fluid2d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';

const [k = 900, kn = 2400, coh = 0.35, sp = 0.11, steps = 300, visc = 0] = process.argv.slice(2).map(Number);
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const board = new Board();
board.carveDefault();
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02);
let t = performance.now();
field.build((x, y) => board.sdf(x, y));
const buildMs = performance.now() - t;
const sim = new Fluid2D({ spacing: sp, maxParticles: 3000, bounds: B, stiffness: k, nearStiffness: kn, cohesion: coh, viscosity: visc, killY: -1 });
sim.field = field;
sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel));
const n0 = sim.count;
const report = (label) => {
  let vmax = 0, vavg = 0, ytop = -9, inTank = 0;
  for (let i = 0; i < sim.count; i++) {
    const v = Math.hypot(sim.vx[i], sim.vy[i]); vmax = Math.max(vmax, v); vavg += v;
    if (sim.py[i] > MAP.tank.floor) { inTank++; ytop = Math.max(ytop, sim.py[i]); }
  }
  const cols = new Float32Array(40);
  sim.surfaceColumns(MAP.tank.x0, MAP.tank.x1, cols, MAP.tank.floor, MAP.tank.floor - 0.1);
  const lv = cols.reduce((a, b) => a + b, 0) / cols.length;
  console.log(`${label.padEnd(8)} n=${sim.count} vavg=${(vavg / sim.count).toFixed(3)} vmax=${vmax.toFixed(2)} level=${lv.toFixed(3)} ytop=${ytop.toFixed(2)} inTank=${inTank}`);
};
console.log(`rho0=${sim.rho0.toFixed(3)} field build ${buildMs.toFixed(1)}ms initial n=${n0}`);
report('t=0');
t = performance.now();
for (let s = 1; s <= steps; s++) {
  sim.step(1 / 60);
  if (s % 60 === 0) report(`t=${s / 60}s`);
}
console.log(`avg step ${((performance.now() - t) / steps).toFixed(3)} ms`);
