import { Fluid2D } from '../src/fluid2d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
const [k = 250, kn = 600, visc = 0.05, coh = 0.15, dmax = 0.1] = process.argv.slice(2).map(Number);
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const board = new Board(); board.carveDefault();
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); if (process.env.ANALYTIC) { field.build = function (fn) { for (let j = 0; j < this.h; j++) for (let i = 0; i < this.w; i++) this.d[j * this.w + i] = fn(this.x0 + i * this.res, this.y0 + j * this.res); }; } if (process.env.NOSEAM) { const nb = field.build.bind(field); } field.build((x, y) => board.sdf(x, y));
const sim = new Fluid2D({ spacing: 0.11, maxParticles: 3000, bounds: B, killY: -1, stiffness: k, nearStiffness: kn, viscosity: visc, cohesion: coh, dMaxFrac: dmax });
sim.field = field;
sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel));
for (let s = 0; s < 600; s++) sim.step(1 / 60);
const bins = {};
for (let s = 0; s < 60; s++) { sim.step(1 / 60);
  for (let i = 0; i < sim.count; i++) { const y = sim.py[i]; const key = y > MAP.tank.floor ? 'tank' : y > 2.5 ? 'board-top' : y > 1.5 ? 'board-mid' : 'board-low';
    const b = (bins[key] ??= { v: 0, n: 0, max: 0 }); const v = Math.hypot(sim.vx[i], sim.vy[i]); b.v += v; b.n++; b.max = Math.max(b.max, v); } }
console.log(`k=${k} kn=${kn} visc=${visc} coh=${coh} dmax=${dmax}`, Object.entries(bins).map(([k, b]) => `${k}: avg ${(b.v / b.n).toFixed(3)} max ${b.max.toFixed(2)} n ${(b.n / 60) | 0}`).join(' | '));
