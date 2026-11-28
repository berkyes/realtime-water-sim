// Fluid3D tuning: rest jitter + level (settled tank), dam-break liveliness, and cost per frame.
// usage: node tools/tune3d.mjs k kn visc spacing
import { Fluid3D } from '../src/fluid3d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';

const [k = 150, kn = 400, visc = 0.05, sp = 0.2] = process.argv.slice(2).map(Number);
const zMin = MAP.waterZ - MAP.waterHalfDepth, zMax = MAP.waterZ + MAP.waterHalfDepth;
const B = { x0: -2.7, y0: -1.2, z0: zMin - 0.3, x1: 2.8, y1: 8.2, z1: zMax + 0.3 };
const board = new Board(); board.carveDefault();
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); field.build((x, y) => board.sdf(x, y));
const mk = () => { const s = new Fluid3D({ spacing: sp, maxParticles: 20000, bounds: B, zMin, zMax, stiffness: k, nearStiffness: kn, viscosity: visc }); s.field = field; return s; };

// rest test
let sim = mk();
sim.fill(MAP.tank.x0, MAP.board.y0, zMin + sp / 2, MAP.tank.x1, MAP.startLevel, zMax - sp / 2,
  (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel));
const n0 = sim.count;
let t = performance.now();
for (let i = 0; i < 120; i++) sim.step(1 / 60);
const ms = (performance.now() - t) / 120;
for (let i = 0; i < 180; i++) sim.step(1 / 60);
let v = 0, vmax = 0; for (let i = 0; i < sim.count; i++) { const s = Math.hypot(sim.vx[i], sim.vy[i], sim.vz[i]); v += s; vmax = Math.max(vmax, s); }
const cols = new Float32Array(48); sim.surfaceColumns(MAP.tank.x0, MAP.tank.x1, cols, MAP.tank.floor, MAP.tank.floor - 0.1);
const so = Array.from(cols).sort((a, b) => a - b); let lv = 0; for (let i = 10; i < 38; i++) lv += so[i]; lv /= 28;
let rho = 0, nb = 0; for (let i = 0; i < sim.count; i++) if (sim.py[i] > 4.2 && sim.py[i] < 4.7) { rho += sim.rho[i]; nb++; }
console.log(`k=${k} kn=${kn} visc=${visc} sp=${sp} | n=${n0}->${sim.count} | ${ms.toFixed(2)} ms/frame | rest jitter ${(v / sim.count).toFixed(3)} max ${vmax.toFixed(2)} | level ${lv.toFixed(2)} | bulk rho/rho0 ${(rho / nb / sim.rho0).toFixed(2)}`);

// dam break
sim = mk();
sim.fill(MAP.tank.x0 + 0.1, MAP.tank.floor + 0.1, zMin + sp / 2, -1.0, 6.4, zMax - sp / 2, (x, y) => field.sample(x, y) > sim.r);
let reach = null, top = 0, capped = false;
for (let s = 1; s <= 360; s++) {
  sim.step(1 / 60);
  let front = -9, mx = 0, vm = 0;
  for (let i = 0; i < sim.count; i++) {
    if (sim.py[i] > MAP.tank.floor && sim.py[i] < MAP.tank.floor + 0.4) front = Math.max(front, sim.px[i]);
    mx = Math.max(mx, sim.py[i]); vm = Math.max(vm, Math.hypot(sim.vx[i], sim.vy[i], sim.vz[i]));
  }
  if (s > 60) top = Math.max(top, mx);
  if (vm > 8.9) capped = true;
  if (reach === null && front > MAP.tank.x1 - 0.25) reach = s / 60;
}
console.log(`   dam-break: front reaches wall ${reach?.toFixed(2)}s, splash top ${top.toFixed(2)}${capped ? ' (hit speed cap)' : ''}, n=${sim.count}`);
