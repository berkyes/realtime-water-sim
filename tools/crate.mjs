import { Fluid2D, StreamEmitter } from '../src/fluid2d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
const shed = +(process.argv[2] ?? 6);
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const board = new Board(); board.carveDefault();
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); field.build((x, y) => board.sdf(x, y));
const sim = new Fluid2D({ spacing: 0.11, maxParticles: 3000, bounds: B, killY: -1 }); sim.field = field;
const crate = { x: -1.55, y: 5.03, a: 0, vx: 0, vy: 0, w: 0, hw: 0.62, hh: 0.30, shed };
const inC = (x, y) => Math.abs(x - crate.x) < crate.hw + sim.r && Math.abs(y - crate.y) < crate.hh + sim.r;
sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, (x, y) => field.sample(x, y) > sim.r && !inC(x, y) && board.initiallyWet(x, y, MAP.startLevel));
sim.boxes = [crate];
const P = MAP.pipe; sim.emitters = [new StreamEmitter({ x: P.x, y: P.y, dirX: P.dirX, dirY: P.dirY, speed: 1.4, width: P.width, rate: 13 })];
for (let s = 0; s < 600; s++) sim.step(1 / 60);
// histogram of particle tops by x band in the tank
const bands = {};
for (let i = 0; i < sim.count; i++) { if (sim.py[i] < MAP.tank.floor) continue; const b = Math.floor((sim.px[i] + 2.4) / 0.4); const k = (-2.4 + b * 0.4).toFixed(1); bands[k] = Math.max(bands[k] ?? 0, sim.py[i]); }
console.log(`shed=${shed}`, Object.entries(bands).sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v.toFixed(2)}`).join(' '));
let onTop = 0; for (let i = 0; i < sim.count; i++) if (Math.abs(sim.px[i] - crate.x) < crate.hw && sim.py[i] > crate.y + crate.hh) onTop++;
console.log('particles above crate top:', onTop, ' crate top y', (crate.y + crate.hh).toFixed(2));
const cols = new Float32Array(48);
sim.surfaceColumns(MAP.tank.x0, MAP.tank.x1, cols, MAP.tank.floor, MAP.tank.floor - 0.1);
const so = Array.from(cols).sort((a, b) => a - b); let lv = 0; for (let i = 9; i < 38; i++) lv += so[i]; lv /= 29;
// true surface: per column, highest particle that has >=3 particles within 0.25 below it
const ys = Array.from({ length: 48 }, () => []);
for (let i = 0; i < sim.count; i++) { if (sim.py[i] < MAP.tank.floor) continue; const c = Math.floor((sim.px[i] - MAP.tank.x0) / ((MAP.tank.x1 - MAP.tank.x0) / 48)); if (c >= 0 && c < 48) ys[c].push(sim.py[i]); }
const tops = ys.map(a => a.sort((x, y) => y - x)).map(a => a.length > 3 ? a[2] : 0).filter(Boolean).sort((a, b) => a - b);
let rho = 0, nb = 0; for (let i = 0; i < sim.count; i++) if (sim.py[i] > 4.2 && sim.py[i] < 4.8) { rho += sim.rho[i]; nb++; }
console.log('measured level', lv.toFixed(2), '| median 3rd-highest particle per column', tops[tops.length >> 1].toFixed(2), '| bulk rho/rho0', (rho / nb / sim.rho0).toFixed(2), '| surface rho/rho0 sample');
