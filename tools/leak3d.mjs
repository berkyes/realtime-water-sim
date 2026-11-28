// 3D: pour into the default level for 15 s and check no particle ends up inside a wall or leaves early
import { Fluid3D, StreamEmitter3D } from '../src/fluid3d.js';
import { CollisionField } from '../src/collisionField.js';
import { MAP, Board } from '../src/level.js';
const cr = +(process.argv[2] || 0.35), sp = 0.2;
const zMin = MAP.waterZ - MAP.waterHalfDepth, zMax = MAP.waterZ + MAP.waterHalfDepth;
const B = { x0: -2.7, y0: -1.2, z0: zMin - 0.4, x1: 2.8, y1: 8.2, z1: zMax + 0.4 };
const board = new Board(); board.carveDefault();
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02); field.build((x, y) => board.sdf(x, y));
const sim = new Fluid3D({ spacing: sp, maxParticles: 6000, bounds: B, zMin, zMax, collisionRadius: cr }); sim.field = field;
sim.fill(MAP.tank.x0, MAP.board.y0, zMin + sim.r, MAP.tank.x1, MAP.startLevel, zMax - sim.r, (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel));
const P = MAP.pipe; sim.emitters = [new StreamEmitter3D({ x: P.x, y: P.y, z: MAP.waterZ, dirX: P.dirX, dirY: P.dirY, speed: 1.4, radius: 0.14, rate: 40 })];
let inside = 0, lost = 0, minWall = 9;
for (let s = 0; s < 900; s++) {
  sim.step(1 / 60); lost += sim.removedBelow;
  for (let i = 0; i < sim.count; i++) { const d = field.sample(sim.px[i], sim.py[i]); if (d < -0.01) inside++; if (sim.py[i] < MAP.tank.floor + 0.3 && sim.py[i] > MAP.tank.floor - 0.1) minWall = Math.min(minWall, sim.py[i] - MAP.tank.floor); }
}
console.log(`wallDist ${cr}: r=${sim.r.toFixed(3)} n=${sim.count} inside-wall samples ${inside} leaked ${lost} | closest tank-floor particle ${minWall.toFixed(3)}`);
