// What does negative XSPH viscosity do? 2D tank at rest + dam-break, with the viscosity pass forced on for v<0.
import { Fluid2D } from '../src/fluid2d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const board = new Board(); board.carveDefault();
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); field.build((x, y) => board.sdf(x, y));
for (const visc of [0, -0.02, -0.05, -0.1, -0.2]) {
  for (const test of ['rest', 'dam']) {
    const sim = new Fluid2D({ spacing: 0.11, maxParticles: 3000, bounds: B, killY: -1, viscosity: visc });
    sim.field = field;
    if (visc < 0) { const orig = sim._substep.bind(sim); sim._viscosityNeg = true; const o = sim.o; const vis = sim._viscosity.bind(sim);
      // run the solver normally, plus the (anti-)smoothing pass that step() skips for v <= 0
      sim._substep = (dt) => { orig(dt); vis(); }; }
    if (test === 'rest') sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel));
    else sim.fill(MAP.tank.x0 + 0.06, MAP.tank.floor + 0.06, -1.0, 6.4, (x, y) => field.sample(x, y) > sim.r);
    const n0 = sim.count; let vmax = 0, top = 0, reach = null;
    for (let s = 1; s <= 360; s++) {
      sim.step(1 / 60);
      let front = -9;
      for (let i = 0; i < sim.count; i++) { vmax = Math.max(vmax, Math.hypot(sim.vx[i], sim.vy[i])); if (s > 60) top = Math.max(top, sim.py[i]); if (sim.py[i] < MAP.tank.floor + 0.4 && sim.py[i] > MAP.tank.floor) front = Math.max(front, sim.px[i]); }
      if (test === 'dam' && reach === null && front > MAP.tank.x1 - 0.2) reach = s / 60;
    }
    let v = 0; for (let i = 0; i < sim.count; i++) v += Math.hypot(sim.vx[i], sim.vy[i]);
    console.log(`visc ${String(visc).padStart(5)} ${test.padEnd(4)} | jitter@6s ${(v / Math.max(1, sim.count)).toFixed(3)} | vmax ${vmax.toFixed(1)} | splash top ${top.toFixed(2)}${test === 'dam' ? ' | front ' + (reach?.toFixed(2) ?? '-') + 's' : ''} | lost ${n0 - sim.count}`);
  }
}
