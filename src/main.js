import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Fluid2D, StreamEmitter } from './fluid2d.js';
import { CollisionField } from './collisionField.js';
import { WaterRenderer } from './waterRenderer.js';
import { WaterRenderer3D } from './waterRenderer3d.js';
import { createMilestonePanel } from './milestones.js';
import { thicknessParams } from './thickness.js';
import { Fluid3D, StreamEmitter3D } from './fluid3d.js';
import { WaterVolume3D } from './waterVolume3d.js';
import { MAP, Board } from './level.js';

const params = new URLSearchParams(location.search);
const QUALITY = {
  // spacing/max: 2D sim; s3/max3/vox: full-3D milestone
  low: { spacing: 0.13, max: 1300, pr: 1.25, steps: 10, s3: 0.24, max3: 3000, vox: 0.08 },
  med: { spacing: 0.11, max: 1700, pr: 1.75, steps: 16, s3: 0.2, max3: 4500, vox: 0.06 },
  high: { spacing: 0.095, max: 2400, pr: 2, steps: 24, s3: 0.17, max3: 7000, vox: 0.05 },
};
const qName = QUALITY[params.get('q')] ? params.get('q') : 'med';
const Q = QUALITY[qName];

// ------------------------------------------------------------------ tunables
const CFG = {
  pourRate: 14, // particles per second out of the pipe (0 = off); live slider in the physics panel
  crateWaveFollow: 0.35, // 0 = crate floats on the average level, 1 = fully on the local surface beside it
  crateDamping: 10, // bobbing damping in water (higher = calmer crate, fewer self-made waves)
  charHeight: 1.0,
  hexColors: [0xcfb222, 0x2c30d2, 0x9a39d5, 0xd90000], // yellow, blue, purple, red (block board: ~15% darker)
};

// ------------------------------------------------------------------ renderer / scene
const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, Q.pr));
renderer.outputColorSpace = THREE.SRGBColorSpace;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1a2233);
const camera = new THREE.PerspectiveCamera(35, 1, 1, 80);
scene.add(new THREE.AmbientLight(0xffffff, 0.6));
const sun = new THREE.DirectionalLight(0xffffff, 2.2);
sun.position.set(0, 15, 30);
scene.add(sun);

const hud = document.getElementById('hud');

const gltfLoader = new GLTFLoader();
const [mapGltf, charGltf, env, noiseTex, cubeGltf] = await Promise.all([
  gltfLoader.loadAsync('assets/map/map.gltf'),
  gltfLoader.loadAsync('assets/char/char.gltf'),
  new RGBELoader().loadAsync('assets/env.hdr'),
  new THREE.TextureLoader().loadAsync('assets/map/textures/water_normy.jpg'),
  gltfLoader.loadAsync('assets/board/cube.glb'), // bevelled cube: the destroyable blocks
]);
env.mapping = THREE.EquirectangularReflectionMapping;
scene.environment = env;
noiseTex.wrapS = noiseTex.wrapT = THREE.RepeatWrapping;

// ------------------------------------------------------------------ map
const map = mapGltf.scene;
scene.add(map);
const N = (name) => map.getObjectByName(name);
for (const n of ['wave', 'water_source', 'water_out', 'mask']) { const o = N(n); if (o) o.visible = false; }
N('pipe').position.z += MAP.waterZ - 0.17; // pipe mouth at the water slab's centre depth so the jet comes out of it
N('outer_ring').position.z += 0.25;
if (params.get('board') !== 'hex') N('outer_ring').visible = false; // block board: metal ring over the drain removed
map.updateMatrixWorld(true);

// crate: detach from the baked wave rig into a free body
const crateMesh = N('crate');
const crateBox = new THREE.Box3().setFromObject(crateMesh);
const crateGroup = new THREE.Group();
crateBox.getCenter(crateGroup.position);
scene.add(crateGroup);
crateGroup.attach(crateMesh);
crateGroup.position.z = MAP.waterZ; // floats inside the 3D water volume
const crateSize = crateBox.getSize(new THREE.Vector3());
const crate = {
  x: crateGroup.position.x, y: MAP.startLevel, a: 0, vx: 0, vy: 0, w: 0,
  hw: crateSize.x * 0.47, hh: crateSize.y * 0.45, ix: 0, iy: 0, it: 0, shed: 2,
  z: MAP.waterZ, hd: crateSize.z * 0.45, // depth extent, used by the 3D simulation
};

// meter indicator follows the level
const meterInd = N('meter_indicator');
scene.attach(meterInd);

// character on the crate
const charRoot = charGltf.scene;
const charBox = new THREE.Box3().setFromObject(charRoot);
const charScale = CFG.charHeight / charBox.getSize(new THREE.Vector3()).y;
charRoot.scale.setScalar(charScale);
charRoot.position.set(0.05, crateSize.y * 0.5 - charBox.min.y * charScale, 0);
crateGroup.add(charRoot);
const mixer = new THREE.AnimationMixer(charRoot);
const actions = Object.fromEntries(charGltf.animations.map((c) => [c.name, mixer.clipAction(c)]));
let curAction = null;
function playAnim(name, fade = 0.3) {
  const a = actions[name];
  if (!a || a === curAction) return;
  a.reset().fadeIn(fade).play();
  curAction?.fadeOut(fade);
  curAction = a;
}

// ------------------------------------------------------------------ board
// Toon Blast style block board by default; ?board=hex restores the original hex stacks
const board = new Board({ shape: params.get('board') === 'hex' ? 'hex' : 'grid' });
const STACK_FRONT_Z = 2.19; // front face of the blocks (where the hex prisms' front was)
const hexGeo = board.shape === 'grid'
  ? (() => {
      let src = null;
      cubeGltf.scene.traverse((o) => { if (o.isMesh && !src) src = o; });
      const g = src.geometry.clone();
      g.computeBoundingBox();
      const bb = g.boundingBox, c = bb.getCenter(new THREE.Vector3()), size = bb.getSize(new THREE.Vector3());
      // > 1: blocks overlap at their rounded edges -> no gaps (only curved parts meet, so no z-fighting)
      const BLOCK_FILL = +(params.get('blockFill') ?? 1.1);
      const sx = (board.cw * BLOCK_FILL) / size.x, sy = (board.ch * BLOCK_FILL) / size.y, sz = board.ch / size.z;
      g.translate(-c.x, -c.y, -c.z).scale(sx, sy, sz); // size baked in: the pop animation drives mesh.scale
      g.translate(0, 0, STACK_FRONT_Z - board.ch / 2 - 2.05); // meshes are placed at z = 2.05
      return g;
    })()
  : (() => {
      const g = new THREE.CylinderGeometry(board.R * 0.93, board.R * 0.93, 0.28, 6, 1);
      g.rotateX(Math.PI / 2); // axis along z, pointy-top
      return g;
    })();
const hexMats = board.shape === 'grid'
  ? CFG.hexColors.map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.4, metalness: 0.2 }))
  : [0xf3d128, 0x3439f7, 0xb543fa, 0xff0000].map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.25, metalness: 0.35 }));

// Snap the frame's two openings (board <-> tank gap, drain) to exactly one block column. Each opening edge is a
// cluster of bevel vertices in the playground mesh; the whole cluster is shifted so the bevel keeps its shape.
// Windows measured on this map.gltf (map coordinates).
if (board.shape === 'grid') {
  const pg = N('playground'), geo = pg.geometry, pos = geo.attributes.position;
  map.updateMatrixWorld(true);
  const toMap = new THREE.Matrix4().copy(map.matrixWorld).invert().multiply(pg.matrixWorld), toLocal = toMap.clone().invert();
  const v = new THREE.Vector3();
  const moveEdge = (yBand, xWin, inner, target) => {
    const ids = []; let edge = inner === 'max' ? -1e9 : 1e9;
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(toMap);
      if (v.y < yBand[0] || v.y > yBand[1] || v.x < xWin[0] || v.x > xWin[1]) continue;
      ids.push(i); edge = inner === 'max' ? Math.max(edge, v.x) : Math.min(edge, v.x);
    }
    if (!ids.length) { console.warn('frame edge not found', yBand, xWin); return; }
    const dx = target - edge;
    for (const i of ids) { v.fromBufferAttribute(pos, i).applyMatrix4(toMap); v.x += dx; v.applyMatrix4(toLocal); pos.setXYZ(i, v.x, v.y, v.z); }
  };
  moveEdge([3.6, 4.2], [-0.36, -0.27], 'max', board.gapX[0]);
  moveEdge([3.6, 4.2], [0.30, 0.38], 'min', board.gapX[1]);
  moveEdge([-0.3, 0.4], [-0.62, -0.54], 'max', board.drainX[0]);
  moveEdge([-0.3, 0.4], [0.06, 0.12], 'min', board.drainX[1]);
  pos.needsUpdate = true; geo.computeBoundingBox(); geo.computeBoundingSphere();
}
const hexGroup = new THREE.Group();
scene.add(hexGroup);

// ------------------------------------------------------------------ fluid
const B = { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 };
const field = new CollisionField(B.x0, B.y0, B.x1, B.y1, 0.02);
let sim, emitter, water, game;
let simMode = '2d'; // '2d' (milestones 1-3) or '3d' (milestone 4)
let layoutMode = params.has('fillTest') ? 'fillTest' : 'default'; // board layout used by reset()

// both renderers live side by side; the milestone panel switches between them at runtime
const flatWater = new WaterRenderer(renderer, camera, { maxParticles: Q.max, radius: Q.spacing * 1.5, planeZ: MAP.waterPlaneZ, noiseTex });
const rayWater = new WaterRenderer3D(renderer, camera, {
  maxParticles: Q.max, spacing: Q.spacing, bounds: B, steps: Q.steps, envMap: env, noiseTex,
  zCenter: MAP.waterZ, halfDepth: MAP.waterHalfDepth,
});
water = params.has('flat') ? flatWater : rayWater;
const volWater = new WaterVolume3D(renderer, camera, scene, {
  maxParticles: Q.max3, spacing: Q.s3, bounds: B, voxel: Q.vox, envMap: env,
  zMin: MAP.waterZ - MAP.waterHalfDepth, zMax: MAP.waterZ + MAP.waterHalfDepth,
});
const simOverrides = { '2d': {}, '3d': {} }; // physics slider values per sim, survive reset()

const tankW = MAP.tank.x1 - MAP.tank.x0;
const COLS = 48;
const colTops = new Float32Array(COLS);
const colSmooth = new Float32Array(COLS);
const capY = MAP.tank.ceiling - CFG.charHeight - crateSize.y * 0.5 - 0.02; // highest crate centre before the head hits

function surfaceAt(x) {
  const f = ((x - MAP.tank.x0) / tankW) * COLS - 0.5;
  const i = Math.max(0, Math.min(COLS - 2, Math.floor(f))), t = Math.min(1, Math.max(0, f - i));
  return colSmooth[i] * (1 - t) + colSmooth[i + 1] * t;
}

function reset() {
  const zMin = MAP.waterZ - MAP.waterHalfDepth, zMax = MAP.waterZ + MAP.waterHalfDepth;
  sim = simMode === '3d'
    ? new Fluid3D({ spacing: Q.s3, maxParticles: Q.max3, bounds: { ...B, z0: zMin - 0.4, z1: zMax + 0.4 }, zMin, zMax, killY: -1.0, ...simOverrides['3d'] })
    : new Fluid2D({ spacing: Q.spacing, maxParticles: Q.max, bounds: B, killY: -1.0, ...simOverrides['2d'] });
  // board layout
  if (layoutMode === 'fillTest') board.carveFillTest(); else board.carveDefault();
  field.build((x, y) => board.sdf(x, y));
  sim.field = field;
  volWater.setWallField(field); // walls for the 3D renderer's wall-aware density
  clearFx();
  hexGroup.clear();
  for (const k of board.cells) {
    k.color = (k.r * 7 + k.c * 3 + ((k.r * k.c) % 5)) % hexMats.length; // fixed pattern; needed for group blasts
    if (k.open) continue;
    const m = new THREE.Mesh(hexGeo, hexMats[k.color]);
    m.position.set(k.x, k.y, 2.05);
    m.userData.cell = k;
    k.mesh = m;
    hexGroup.add(m);
  }
  // initial water
  // crate first (at its floating rest height) so the initial water doesn't spawn inside it
  Object.assign(crate, { x: -1.55, y: MAP.startLevel + crate.hh * 0.1, a: 0, vx: 0, vy: 0, w: 0, ix: 0, iy: 0, it: 0 });
  drag = null; // a reset drops a held crate
  const inCrate = (x, y) => Math.abs(x - crate.x) < crate.hw + sim.r && Math.abs(y - crate.y) < crate.hh + sim.r;
  const wet = (x, y) => field.sample(x, y) > sim.r && board.initiallyWet(x, y, MAP.startLevel);
  if (simMode === '3d') {
    const inCrate3 = (x, y, z) => inCrate(x, y) && Math.abs(z - crate.z) < crate.hd + sim.r;
    sim.fill(MAP.tank.x0, MAP.board.y0, zMin + sim.r, MAP.tank.x1, MAP.startLevel, zMax - sim.r, (x, y, z) => wet(x, y) && !inCrate3(x, y, z));
  } else sim.fill(MAP.tank.x0, MAP.board.y0, MAP.tank.x1, MAP.startLevel, (x, y) => wet(x, y) && !inCrate(x, y));
  // pipe: constant stream at CFG.pourRate (experiment area — no game timing)
  const P = MAP.pipe;
  emitter = simMode === '3d'
    ? new StreamEmitter3D({ x: P.x, y: P.y, z: MAP.waterZ, dirX: P.dirX, dirY: P.dirY, speed: 1.4, radius: 0.14, rate: CFG.pourRate })
    : new StreamEmitter({ x: P.x, y: P.y, dirX: P.dirX, dirY: P.dirY, speed: Math.max(1.0, 14 * Q.spacing * 0.95), width: P.width, rate: CFG.pourRate });
  emitter.enabled = false;
  sim.emitters = [emitter];
  sim.boxes = params.has('nocrate') ? [] : [crate];
  colSmooth.fill(MAP.startLevel);
  crateGroup.position.set(crate.x, crate.y, crateGroup.position.z);
  crateGroup.rotation.z = 0;
  // settle quasi-statically (damped) so the first visible frame is already at rest, then a few free steps
  for (let i = 0; i < 90; i++) {
    sim.step(1 / 60);
    for (let j = 0; j < sim.count; j++) { sim.vx[j] *= 0.3; sim.vy[j] *= 0.3; }
  }
  for (let i = 0; i < 20; i++) sim.step(1 / 60);
  game = { t: 0, drained: 0, level: MAP.startLevel };
  playAnim('idle');
}

// rebuild the collision field (and the 3D renderer's wall copy) over a region
function rebuildField(x0, y0, x1, y1) {
  field.build((x, y) => board.sdf(x, y), x0, y0, x1, y1);
  volWater.updateWallField();
}

function clearCell(k, delay = 0, rebuild = true) {
  if (k.open) return;
  k.open = true;
  popBlock(k, delay);
  if (!rebuild) return;
  const R = board.R * 2;
  rebuildField(k.x - R, k.y - R, k.x + R, k.y + R);
}

// Toon Blast: clear the whole connected same-colour group (a lone block still breaks), rippling outward from the
// tapped block; the collision field is rebuilt once for the whole group.
function blast(k0) {
  if (k0.open) return 0;
  const group = [k0], depth = new Map([[k0, 0]]);
  for (let i = 0; i < group.length; i++)
    for (const n of board.neighbors(group[i]))
      if (!n.open && n.color === k0.color && !depth.has(n)) { depth.set(n, depth.get(group[i]) + 1); group.push(n); }
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const k of group) {
    clearCell(k, depth.get(k) * 28, false); // ripple: 28 ms per step outward
    x0 = Math.min(x0, k.x); x1 = Math.max(x1, k.x); y0 = Math.min(y0, k.y); y1 = Math.max(y1, k.y);
  }
  const R = board.R * 2;
  rebuildField(x0 - R, y0 - R, x1 + R, y1 + R);
  return group.length;
}

// ------------------------------------------------------------------ break effect
// small swell + soft light-up (70 ms), then a quick shrink (110 ms) while 4 small shards drift out and fall
const fx = { pops: [], bits: [] };
const bitGeo = new THREE.BoxGeometry(1, 1, 1);
const FX_GROW = 0.07, FX_SHRINK = 0.11, BIT_LIFE = 0.35, FX_POP = 0.12, FX_FLASH = 0.35, FX_BITS = 4;
function popBlock(k, delayMs) {
  const m = k.mesh;
  if (!m) return;
  m.material = m.material.clone(); // own material for the light-up (block materials are shared)
  m.material.emissive.set(0xffffff); m.material.emissiveIntensity = 0;
  fx.pops.push({ m, k, t: -delayMs / 1000, burst: false });
}
function burstBits(k) {
  const s = board.shape === 'grid' ? Math.min(board.cw, board.ch) : board.R * 1.6;
  for (let i = 0; i < FX_BITS; i++) {
    const a = (i / FX_BITS) * Math.PI * 2 + Math.random() * 0.8, sp = 1.0 + Math.random() * 0.9;
    const b = new THREE.Mesh(bitGeo, hexMats[k.color]);
    b.position.set(k.x + Math.cos(a) * s * 0.2, k.y + Math.sin(a) * s * 0.2, STACK_FRONT_Z + 0.05);
    b.rotation.set(Math.random() * 3, Math.random() * 3, Math.random() * 3);
    const size = s * (0.1 + Math.random() * 0.06);
    b.scale.setScalar(size);
    scene.add(b);
    fx.bits.push({ b, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp + 0.6, vz: 0.2 + Math.random() * 0.3, w: (Math.random() - 0.5) * 8, t: 0, size });
  }
}
function updateFx(dt) {
  for (let i = fx.pops.length - 1; i >= 0; i--) {
    const p = fx.pops[i];
    p.t += dt;
    if (p.t < 0) continue;
    const m = p.m;
    if (p.t < FX_GROW) {
      const u = p.t / FX_GROW, e = 1 - (1 - u) * (1 - u);
      m.scale.setScalar(1 + FX_POP * e); m.material.emissiveIntensity = FX_FLASH * e;
    } else {
      if (!p.burst) { p.burst = true; burstBits(p.k); }
      const u = Math.min(1, (p.t - FX_GROW) / FX_SHRINK), e = u * u;
      m.scale.setScalar((1 + FX_POP) * (1 - e)); m.material.emissiveIntensity = FX_FLASH * (1 - u);
      if (u >= 1) { hexGroup.remove(m); m.material.dispose(); fx.pops.splice(i, 1); }
    }
  }
  for (let i = fx.bits.length - 1; i >= 0; i--) {
    const q = fx.bits[i];
    q.t += dt;
    q.vy -= 8 * dt;
    q.b.position.x += q.vx * dt; q.b.position.y += q.vy * dt; q.b.position.z += q.vz * dt;
    q.b.rotation.x += q.w * dt; q.b.rotation.y += q.w * 0.7 * dt;
    const u = q.t / BIT_LIFE;
    q.b.scale.setScalar(q.size * Math.max(0, 1 - u * u));
    if (u >= 1) { scene.remove(q.b); fx.bits.splice(i, 1); }
  }
}
function clearFx() {
  for (const q of fx.bits) scene.remove(q.b);
  for (const p of fx.pops) p.m.material.dispose();
  fx.pops.length = 0; fx.bits.length = 0;
}

// ------------------------------------------------------------------ crate physics (floats on measured surface)
// dragging: the crate follows the finger (inside the tank walls, above the floor, head under the ceiling); its
// velocity from the drag goes to the fluid's moving-box collision, so it pushes water aside. On release it is
// handed straight back to the buoyancy below (falls if above the water, floats/bobs once it's in it).
const DRAG_VMAX = 8, THROW_VMAX = 4;
function crateLimits() {
  return { x0: MAP.tank.x0 + crate.hw + 0.03, x1: MAP.tank.x1 - crate.hw - 0.03, y0: MAP.tank.floor + crate.hh, y1: capY };
}
function updateCrate(dt) {
  const c = crate, g = 9.8, M = 1.0;
  if (drag) {
    const L = crateLimits(), k = 1 / Math.max(dt, 1e-3);
    const x = THREE.MathUtils.clamp(drag.tx, L.x0, L.x1), y = THREE.MathUtils.clamp(drag.ty, L.y0, L.y1);
    c.vx = THREE.MathUtils.clamp((x - c.x) * k, -DRAG_VMAX, DRAG_VMAX);
    c.vy = THREE.MathUtils.clamp((y - c.y) * k, -DRAG_VMAX, DRAG_VMAX);
    c.x = x; c.y = y;
    c.w = 0; c.a *= Math.exp(-dt * 8); // level out while held
    c.pinned = false;
    crateGroup.position.x = c.x; crateGroup.position.y = c.y; crateGroup.rotation.z = c.a;
    const wl = Math.min(game.level, c.y + c.hh);
    rayWater.setFiller(0, { x0: c.x - c.hw - 0.05, x1: c.x + c.hw + 0.05, y0: c.y - c.hh - 0.2, y1: wl, angle: c.a });
    return;
  }
  const cos = Math.cos(c.a), sin = Math.sin(c.a);
  const sideL = c.x - c.hw - 0.12, sideR = c.x + c.hw + 0.12;
  // Float mostly on the averaged tank level, only partly on the local wave beside the crate: reading the
  // local surface alone fed the crate's own bow wave back into its buoyancy -> a self-exciting slosh.
  const local = CFG.crateWaveFollow;
  const hL = game.level + ((sideL > MAP.tank.x0 ? surfaceAt(sideL) : surfaceAt(sideR)) - game.level) * local;
  const hR = game.level + ((sideR < MAP.tank.x1 ? surfaceAt(sideR) : surfaceAt(sideL)) - game.level) * local;
  // bottom corners
  const lx = c.hw * 0.8;
  const byL = c.y + -lx * sin - c.hh * cos, byR = c.y + lx * sin - c.hh * cos;
  const H = c.hh * 2, kB = (M * g) / (H * 0.45 * 2); // ~45% submerged at rest
  const fL = kB * Math.min(Math.max(hL - byL, 0), H), fR = kB * Math.min(Math.max(hR - byR, 0), H);
  const wet = Math.min(1, (fL + fR) / (M * g));
  let ay = (fL + fR) / M - g;
  let aw = ((fR - fL) * lx) / (M * 0.25) - c.a * 6 * wet; // self-righting
  // particle impacts (scaled: particles are light)
  const imp = 0.004;
  c.vx += c.ix * imp; c.vy += c.iy * imp * 0.5; c.w += c.it * imp * 1.5;
  c.vy += ay * dt; c.w += aw * dt;
  // near-critical damping in water (bob natural frequency is ~6 rad/s)
  const damp = Math.exp(-dt * (0.6 + CFG.crateDamping * wet));
  c.vy *= damp; c.w *= Math.exp(-dt * (1 + CFG.crateDamping * 0.8 * wet)); c.vx *= Math.exp(-dt * 0.8 * (0.3 + wet));
  c.x += c.vx * dt; c.y += c.vy * dt; c.a += c.w * dt;
  c.a = Math.max(-0.4, Math.min(0.4, c.a));
  const xmin = MAP.tank.x0 + c.hw + 0.02, xmax = MAP.tank.x1 - c.hw - 0.02;
  if (c.x < xmin) { c.x = xmin; c.vx = Math.abs(c.vx) * 0.3; }
  if (c.x > xmax) { c.x = xmax; c.vx = -Math.abs(c.vx) * 0.3; }
  const ymin = MAP.tank.floor + c.hh;
  if (c.y < ymin) { c.y = ymin; c.vy = Math.max(0, c.vy); }
  c.pinned = c.y > capY;
  if (c.pinned) { c.y = capY; c.vy = Math.min(0, c.vy); }
  crateGroup.position.x = c.x;
  crateGroup.position.y = c.y;
  crateGroup.rotation.z = c.a;
  // fill the crate's submerged footprint so the 3D water wraps around it (no hole through the slab)
  const waterline = Math.min((hL + hR) / 2, c.y + c.hh);
  rayWater.setFiller(0, { x0: c.x - c.hw - 0.05, x1: c.x + c.hw + 0.05, y0: c.y - c.hh - 0.2, y1: waterline, angle: c.a });
}

// ------------------------------------------------------------------ game flow
function updateGame(dt) {
  game.t += dt;
  // surface & level
  sim.surfaceColumns(MAP.tank.x0, MAP.tank.x1, colTops, MAP.tank.floor, MAP.tank.floor - 0.1);
  for (let i = 0; i < COLS; i++) {
    const a = colTops[Math.max(0, i - 1)], b = colTops[i], c = colTops[Math.min(COLS - 1, i + 1)];
    const v = (a + 2 * b + c) * 0.25;
    colSmooth[i] += (v - colSmooth[i]) * Math.min(1, dt * 20);
  }
  // robust level: mean of the middle 60% of sorted column heights
  const s = Array.from(colSmooth).sort((x, y) => x - y);
  let lv = 0;
  for (let i = Math.floor(COLS * 0.2); i < Math.floor(COLS * 0.8); i++) lv += s[i];
  lv /= Math.floor(COLS * 0.8) - Math.floor(COLS * 0.2);
  game.level += (lv - game.level) * Math.min(1, dt * 4);
  meterInd.position.y = game.level;

  // experiment area: the pipe just pours at the slider rate (stops before the particle pool is full)
  // the slider is in 2D particles/s; a 3D particle carries less volume than a 2D one extruded through the tank
  emitter.rate = simMode === '3d' ? CFG.pourRate * (2 * MAP.waterHalfDepth * Q.spacing * Q.spacing * 0.866) / (Q.s3 ** 3) : CFG.pourRate;
  emitter.enabled = game.t > 1.0 && CFG.pourRate > 0 && sim.count < sim.max - 40;
  game.drained += sim.removedBelow;
  playAnim(crate.pinned || game.level > capY - 0.4 ? 'scared' : 'idle');
}

// ------------------------------------------------------------------ input
const ray = new THREE.Raycaster();
const ndc = new THREE.Vector2();
// a tap (not a drag) clears a hex, so orbit drags in free-cam mode don't clear stacks by accident
let downAt = null;
const pointerRay = (e) => { ndc.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1); ray.setFromCamera(ndc, camera); };
// crate / character drag in the plane z = crate.z (registered BEFORE OrbitControls, so a grab can stop the orbit)
const dragPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0), dragHit = new THREE.Vector3();
var drag = null; // var: updateCrate (called from reset() above) reads it
function planePoint(e) { pointerRay(e); dragPlane.constant = -crate.z; return ray.ray.intersectPlane(dragPlane, dragHit); }
renderer.domElement.addEventListener('pointerdown', (e) => {
  downAt = [e.clientX, e.clientY];
  pointerRay(e);
  if (ray.intersectObject(crateGroup, true).length && planePoint(e)) { // crate OR character (recursive)
    drag = { id: e.pointerId, ox: dragHit.x - crate.x, oy: dragHit.y - crate.y, tx: crate.x, ty: crate.y }; // grab offset: no jump
    try { renderer.domElement.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
    e.stopImmediatePropagation(); // no orbit start
    hideHint();
  }
});
renderer.domElement.addEventListener('pointermove', (e) => {
  if (drag && e.pointerId === drag.id && planePoint(e)) { drag.tx = dragHit.x - drag.ox; drag.ty = dragHit.y - drag.oy; }
});
function releaseCrate() {
  if (!drag) return;
  drag = null;
  crate.vx = THREE.MathUtils.clamp(crate.vx, -THROW_VMAX, THROW_VMAX); // a small throw, not a launch
  crate.vy = THREE.MathUtils.clamp(crate.vy, -THROW_VMAX, THROW_VMAX);
  crate.ix = crate.iy = crate.it = 0;
}
const endDrag = (e) => { if (drag && e.pointerId === drag.id) { releaseCrate(); downAt = null; } };
renderer.domElement.addEventListener('pointerup', endDrag); // BEFORE the tap handler: a drag release is never a tap
renderer.domElement.addEventListener('pointercancel', endDrag);
renderer.domElement.addEventListener('pointerup', (e) => {
  if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 8) return;
  downAt = null;
  pointerRay(e);
  const hit = ray.intersectObjects(hexGroup.children, false)[0];
  if (hit) blast(hit.object.userData.cell); // Toon Blast: the whole connected same-colour group
});

// ------------------------------------------------------------------ free camera (A)
const orbit = new OrbitControls(camera, renderer.domElement);
orbit.enabled = false;
orbit.enableDamping = true;
orbit.dampingFactor = 0.1;
let freeCam = false;
const camBtn = document.getElementById('freecam');
function setFreeCam(on) {
  freeCam = on;
  orbit.enabled = on;
  camBtn.classList.toggle('on', on);
  if (on) {
    orbit.target.set(0.05, 4.2, MAP.waterZ);
    camera.near = 0.1; camera.far = 200;
    camera.updateProjectionMatrix();
    orbit.update();
  } else resize(); // snap back to the game framing
}
addEventListener('keydown', (e) => { if (e.code === 'KeyA' && !e.repeat) setFreeCam(!freeCam); });
camBtn.onclick = () => setFreeCam(!freeCam);
// ------------------------------------------------------------------ tutorial hand (drag the character)
const hint = document.createElement('div');
hint.id = 'dragHint';
hint.innerHTML = '<div class="glow"></div>' +
  '<svg class="trail" viewBox="0 0 130 112"><path d="M6 104 Q 40 40 110 14"/><polygon points="122,8 104,6 112,22"/></svg>' +
  '<div class="ring"></div><div class="hand">👆</div><div class="label">Drag to move</div>';
document.body.append(hint);
let hintOn = !params.has('nohint');
hint.style.display = hintOn ? 'block' : 'none';
function hideHint() { hintOn = false; hint.style.display = 'none'; }
const _hv = new THREE.Vector3(), hintLabel = hint.querySelector('.label');
function placeHint() { // every frame: follow the crate's front face on screen; keep the label on screen
  if (!hintOn) return;
  _hv.set(crate.x, crate.y, crate.z + crate.hd).project(camera);
  const x = (_hv.x * 0.5 + 0.5) * innerWidth;
  hint.style.left = x + 'px';
  hint.style.top = (-_hv.y * 0.5 + 0.5) * innerHeight + 'px';
  const half = hintLabel.offsetWidth / 2, pad = 8;
  hintLabel.style.marginLeft = Math.min(Math.max(0, pad + half - x), innerWidth - pad - half - x) + 'px';
}

document.getElementById('reset').onclick = () => { layoutMode = 'default'; reset(); };
document.getElementById('filltest').onclick = () => { layoutMode = 'fillTest'; reset(); };
document.getElementById('quality').value = qName;
document.getElementById('quality').onchange = (e) => { params.set('q', e.target.value); location.search = params.toString(); };
let debugDens = false;
document.getElementById('debug').onclick = () => { debugDens = !debugDens; const u = (water.mat || water.compMat).uniforms; if (u.uDebug) u.uDebug.value = debugDens ? 1 : 0; };

// ------------------------------------------------------------------ layout
function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  flatWater.setSize(w, h); rayWater.setSize(w, h); volWater.setSize(w, h);
  if (freeCam) { camera.updateProjectionMatrix(); return; }
  // fit x∈[-2.75,2.85], y∈[-0.9,8.4] at the board plane (z≈2)
  const fitW = 5.6, fitH = 9.3, cy = 3.75, t = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const dist = Math.max(fitH / (2 * t), fitW / (2 * t * camera.aspect));
  camera.position.set(0.05, cy, 2 + dist);
  camera.lookAt(0.05, cy, 2);
  camera.near = Math.max(1, dist - 6); camera.far = dist + 12;
  camera.updateProjectionMatrix();
  // free screen space left of the tank -> dock the milestone panel there
  const edge = new THREE.Vector3(MAP.tank.x0 - 0.45, cy, 2).project(camera);
  freeLeftPx = (edge.x * 0.5 + 0.5) * w;
  panel?.layout(freeLeftPx);
}
let freeLeftPx = 0, panel = null;
addEventListener('resize', resize);
resize();
reset();

// ------------------------------------------------------------------ milestone panel
{
  const fu = flatWater.compMat.uniforms, ru = rayWater.mat.uniforms;
  const baseAbsorb = ru.uAbsorb.value.clone(); // per-channel absorption, derived from the water colour below
  // ---- water look (shared by every renderer)
  const look = { color: '#00ffe1', roughness: 0, highlight: 3, reflection: 3 };
  const applyLook = () => {
    // Beer–Lambert: the picked colour is what light looks like after 1 unit of water -> absorb = -ln(colour)
    const c = new THREE.Color(look.color); // sRGB picker -> linear
    const ch = [c.r, c.g, c.b].map((v) => Math.max(v, 0.01));
    baseAbsorb.set(-Math.log(ch[0]), -Math.log(ch[1]), -Math.log(ch[2]));
    const scatter = new THREE.Color(ch[0] * 0.2, ch[1] * 0.2, ch[2] * 0.2);
    for (const u of [ru, volWater.mat.uniforms]) {
      u.uScatter.value.copy(scatter);
      u.uRough.value = look.roughness; u.uSpecK.value = look.highlight; u.uReflK.value = look.reflection;
    }
    ru.uAbsorb.value.copy(baseAbsorb);
    fu.uShallow.value.setRGB(Math.sqrt(ch[0]), Math.sqrt(ch[1]), Math.sqrt(ch[2]));
    fu.uDeep.value.setRGB(ch[0] ** 2.5, ch[1] ** 2.5, ch[2] ** 2.5);
    fu.uRough.value = look.roughness;
    volWater.sphereMat.color.copy(c);
    volWater.sphereMat.roughness = Math.min(1, look.roughness * 1.5);
    panel?.reapply(); // re-derive each milestone's absorption from the new colour
  };
  const lookSection = {
    label: 'Water look (all)',
    desc: 'Colour of light after one unit of water (drives absorption and scattering) and surface roughness, shared by every renderer.',
    params: [
      { key: 'color', label: 'water color', color: true, value: look.color },
      { key: 'roughness', label: 'roughness', min: 0, max: 1, step: 0.01, value: look.roughness, title: '0 = glassy, 1 = frosted / matte' },
      { key: 'highlight', label: 'highlight', min: 0, max: 3, step: 0.05, value: look.highlight, title: 'sun specular strength' },
      { key: 'reflection', label: 'reflection', min: 0, max: 3, step: 0.05, value: look.reflection, title: 'environment reflection strength (× Fresnel)' },
    ],
    apply: (key, v) => { look[key] = v; applyLook(); },
  };
  const setSteps = (v) => { const m = rayWater.mat; if (m.defines.STEPS !== v) { m.defines.STEPS = v; m.needsUpdate = true; } };
  const methods = [
    {
      id: 'flat', label: '1 · Flat metaballs', renderer: flatWater,
      desc: 'Particles splatted into a screen-space density buffer, thresholded into a liquid mask and shaded as a flat refractive sheet.',
      params: [
        { key: 'threshold', label: 'threshold', min: 0.05, max: 3, step: 0.01, value: fu.uThreshold.value },
        { key: 'radius', label: 'splat radius', min: 0.5, max: 4, step: 0.05, value: 1.5, title: '× particle spacing' },
        { key: 'opacity', label: 'opacity', min: 0, max: 1, step: 0.01, value: fu.uOpacity.value },
      ],
      apply: (v) => { fu.uThreshold.value = v.threshold; fu.uOpacity.value = v.opacity; flatWater.pointsMat.uniforms.uSize.value = 2 * v.radius * Q.spacing; },
    },
    {
      id: 'thick', label: '2 · 2.5D raymarch (thickness)', renderer: rayWater,
      desc: 'World-space density becomes a per-pixel thickness that the ray marches through — real depth, but bodies taper to a centre ridge.',
      params: [
        { key: 'depth', label: 'half depth', min: 0.05, max: 3, step: 0.01, value: MAP.waterHalfDepth },
        { key: 'rim', label: 'taper range', min: 0.05, max: 6, step: 0.05, value: 1.4 },
        { key: 'fresnel', label: 'fresnel max', min: 0, max: 1, step: 0.01, value: 1 },
        { key: 'flatten', label: 'refl. flatten', min: 0, max: 1, step: 0.01, value: 0 },
        { key: 'steps', label: 'march steps', min: 4, max: 64, step: 1, value: Q.steps },
      ],
      apply: (v) => { ru.uShape.value = 1; ru.uH.value = v.depth; ru.uRim.value = v.rim; ru.uFresnelMax.value = v.fresnel; ru.uFlatten.value = v.flatten; setSteps(v.steps); },
    },
    {
      id: 'extrude', label: '3 · 2.5D raymarch (extruded)', renderer: rayWater,
      desc: 'The 2D outline becomes a distance field and is extruded with a rounded bevel — flat faces and a level top across the whole depth.',
      params: [
        { key: 'depth', label: 'half depth', min: 0.05, max: 3, step: 0.01, value: MAP.waterHalfDepth },
        { key: 'bevel', label: 'bevel', min: 0, max: 0.6, step: 0.005, value: rayWater.o.bevel },
        { key: 'drop', label: 'droplet depth', min: 0.01, max: 0.6, step: 0.005, value: rayWater.o.dropHalfDepth },
        { key: 'fresnel', label: 'fresnel max', min: 0, max: 1, step: 0.01, value: rayWater.o.fresnelMax },
        { key: 'flatten', label: 'refl. flatten', min: 0, max: 1, step: 0.01, value: rayWater.o.flatten },
        { key: 'absorb', label: 'absorption', min: 0, max: 8, step: 0.05, value: 1 },
        { key: 'ripple', label: 'ripples', min: 0, max: 0.3, step: 0.005, value: rayWater.o.ripple },
        { key: 'steps', label: 'march steps', min: 4, max: 64, step: 1, value: Q.steps },
      ],
      apply: (v) => {
        ru.uShape.value = 0; ru.uH.value = v.depth; ru.uBevel.value = v.bevel; ru.uDropH.value = v.drop;
        ru.uFresnelMax.value = v.fresnel; ru.uFlatten.value = v.flatten; ru.uAbsorb.value.copy(baseAbsorb).multiplyScalar(v.absorb); ru.uRipple.value = v.ripple; setSteps(v.steps);
      },
    },
    {
      id: 'full3d', label: '4 · Full 3D (particles)', renderer: volWater, sim: '3d',
      desc: 'A real 3D particle liquid (same solver with depth); particles are splatted into a 3D density volume on the GPU and shown as a raymarched metaball surface, voxel cubes or raw spheres.',
      params: [
        { key: 'display', label: 'display', options: ['metaball', 'voxels', 'spheres'], value: 'metaball' },
        { key: 'threshold', label: 'iso threshold', min: 0.02, max: 5, log: true, step: 0.01, value: 0.2 },
        { key: 'radius', label: 'splat radius', min: 0.5, max: 4, step: 0.05, value: 1.4, title: '× particle spacing' },
        { key: 'stepScale', label: 'march step', min: 0.15, max: 4, step: 0.05, value: 0.55, title: 'in voxels (smaller = finer, slower)' },
        { key: 'absorb', label: 'absorption', min: 0, max: 8, step: 0.05, value: 0.85 },
        { key: 'fresnel', label: 'fresnel max', min: 0, max: 1, step: 0.01, value: 0.99 },
        { key: 'sphere', label: 'sphere size', min: 0.1, max: 2, step: 0.05, value: 0.45, title: '× particle spacing (spheres mode)' },
        { key: 'cube', label: 'cube size', min: 1, max: 16, step: 1, value: 3, title: 'in density voxels (voxels mode)' },
        { key: 'normOff', label: 'normal smooth', min: 0.25, max: 8, step: 0.1, value: 1.6, title: 'gradient offset in voxels (metaball mode)' },
        { key: 'wallAware', label: 'wall contact', options: ['on', 'off'], value: 'off', title: 'wall-aware density: water meets floors, walls and glass flat, no air gaps' },
        { key: 'adaptive', label: 'density radius', options: ['on', 'off'], value: 'on' },
        { key: 'sparseRadius', label: 'sparse radius', min: 0.02, max: 2, step: 0.05, value: 0.4, title: 'radius scale of the sparsest particles (jets, spray)' },
        { key: 'denseAt', label: 'full size at', min: 0.05, max: 2, step: 0.01, value: 0.75, title: 'local density / rest density for full radius (body ≈ 0.9, surface ≈ 0.7, jet ≈ 0.4)' },
        { key: 'sparseAt', label: 'min size at', min: 0, max: 2, step: 0.01, value: 0.35, title: 'local density / rest density at or below which particles get the sparse radius' },
      ],
      apply: (v) => {
        const u = volWater.mat.uniforms;
        volWater.setMode(v.display); u.uT.value = v.threshold; volWater.setRadiusScale(v.radius); u.uStep.value = v.stepScale;
        u.uAbsorb.value.copy(baseAbsorb).multiplyScalar(v.absorb); u.uFresnelMax.value = v.fresnel; volWater.sphereScale = v.sphere * Q.s3; u.uCube.value = v.cube; u.uNormOff.value = v.normOff;
        volWater.setWallAware(v.wallAware === 'on');
        Object.assign(volWater.o, { adaptive: v.adaptive === 'on', sparseRadius: v.sparseRadius, denseAt: v.denseAt, sparseAt: Math.min(v.sparseAt, v.denseAt - 0.01) });
      },
    },
  ];
  const so = sim.o; // (2D sim at startup)
  const shared = {
    label: 'Physics (all)',
    desc: '2D particle liquid (double-density relaxation) shared by every renderer; changes apply live and survive reset.',
    params: [
      { key: 'gravityScale', label: 'gravity ×', min: 0.25, max: 5, step: 0.05, value: so.gravityScale, title: 'gravity multiplier; also scales pressure, so water just flows / drains faster (2 = default)' },
      { key: 'thickness', label: 'thickness', min: 0, max: 1, step: 0.01, value: 0.5, title: '0 = thin & splashy, 1 = thick & gloopy; sets cohesion, viscosity and wall friction together (0.5 = defaults)' },
      { key: 'viscosity', label: 'viscosity', min: 0, max: 1, step: 0.01, value: so.viscosity },
      { key: 'stiffness', label: 'stiffness', min: 5, max: 5000, log: true, step: 1, value: Math.round(so.stiffness) },
      { key: 'nearStiffness', label: 'near stiffness', min: 5, max: 10000, log: true, step: 1, value: Math.round(so.nearStiffness) },
      { key: 'collisionRadius', label: 'wall distance', min: 0.05, max: 1, step: 0.01, value: so.collisionRadius, title: 'how far particles stay from walls, in particle spacings (smaller = water hugs walls)' },
      { key: 'cohesion', label: 'cohesion', min: 0, max: 3, step: 0.01, value: so.cohesion },
      { key: 'substeps', label: 'substeps', min: 1, max: 8, step: 1, value: so.substeps },
      { key: 'pourRate', label: 'pour rate /s', min: 0, max: 300, step: 1, value: CFG.pourRate },
      { key: 'crateDamping', label: 'crate damping', min: 0, max: 60, step: 0.5, value: CFG.crateDamping },
      { key: 'crateWaveFollow', label: 'crate wave follow', min: 0, max: 3, step: 0.05, value: CFG.crateWaveFollow },
    ],
    apply: (key, v) => {
      if (key in CFG) { CFG[key] = v; return; }
      if (key === 'thickness') {
        const tp = thicknessParams(v);
        Object.assign(sim.o, tp); Object.assign(simOverrides[simMode], tp);
        panel?.setShared({ cohesion: tp.cohesion, viscosity: tp.viscosity }); // show what the macro set
        return;
      }
      sim.o[key] = v; simOverrides[simMode][key] = v;
      if (key === 'collisionRadius') sim.r = sim.s * v; // live
    },
  };
  panel = createMilestonePanel({
    methods, shared, sections: [lookSection], initial: params.get('milestone') || (params.has('flat') ? 'flat' : 'full3d'), // full 3D opens by default
    onSelect: (m) => {
      water = m.renderer;
      const want = m.sim || '2d';
      if (want !== simMode) {
        simMode = want;
        reset();
        panel?.setShared({ ...Object.fromEntries(shared.params.map((p) => [p.key, p.key in CFG ? CFG[p.key] : sim.o[p.key]])) });
      }
    },
  });
  if (params.get('waterColor')) look.color = '#' + params.get('waterColor');
  if (params.get('rough')) look.roughness = +params.get('rough');
  if (params.get('wallDist')) { shared.apply('collisionRadius', +params.get('wallDist')); panel.setShared({ collisionRadius: +params.get('wallDist') }); }
  applyLook();
  panel.layout(freeLeftPx);
  // the panel was built from the 2D sim; show the active sim's actual physics values (e.g. 3D wall distance)
  panel.setShared(Object.fromEntries(shared.params.filter((p) => !(p.key in CFG) && p.key in sim.o).map((p) => [p.key, sim.o[p.key]])));
  // ?display=voxels|spheres|metaball preselects the full-3D display mode
  const m4 = methods.find((m) => m.id === 'full3d');
  if (params.get('wall')) { m4.params.find((p) => p.key === 'wallAware').value = params.get('wall'); if (panel.active === m4) m4.apply(Object.fromEntries(m4.params.map((p) => [p.key, p.value]))); }
  if (params.get('adaptive') === 'off') { m4.params.find((p) => p.key === 'adaptive').value = 'off'; if (panel.active === m4) m4.apply(Object.fromEntries(m4.params.map((p) => [p.key, p.value]))); }
  if (params.get('display')) { m4.params[0].value = params.get('display'); if (panel.active === m4) m4.apply(Object.fromEntries(m4.params.map((p) => [p.key, p.value]))); }
}
if (params.has('orbitTest')) { setFreeCam(true); const v = (params.get('orbitTest') || '5,7,11').split(',').map(Number); camera.position.set(v[0], v[1], v[2]); orbit.update(); }

// ------------------------------------------------------------------ loop
const STEP = 1 / 60;
let acc = 0, last = performance.now(), fpsT = 0, frames = 0, simMs = 0, simAcc = 0, fps = 0;
renderer.setAnimationLoop(() => {
  const now = performance.now();
  let dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  acc += dt;
  let steps = 0;
  const t0 = performance.now();
  while (acc >= STEP && steps < 2) { sim.step(STEP); acc -= STEP; steps++; }
  if (steps === 2) acc = 0; // drop time instead of spiralling on slow devices
  simAcc += performance.now() - t0;
  if (steps) { updateGame(STEP * steps); updateCrate(STEP * steps); }
  mixer.update(dt);
  updateFx(dt);
  placeHint();
  if (freeCam) orbit.update();
  water.update(sim, now / 1000);
  water.render(scene);

  frames++; fpsT += dt;
  if (fpsT > 0.5) { fps = frames / fpsT; simMs = simAcc / frames; frames = 0; fpsT = 0; simAcc = 0; }
  hud.textContent = `${fps.toFixed(0)} fps | sim ${simMs.toFixed(2)} ms | particles ${sim.count}/${sim.max} | q=${qName}\nlevel ${game.level.toFixed(2)} / cap ${capY.toFixed(2)} | drained ${game.drained} | pour ${emitter.enabled ? CFG.pourRate + '/s' : 'off'}`;
});
window.dbg = {
  // drag tests (synthetic PointerEvents don't reach the handlers): dragTo(x, y) holds the crate there, release() lets go
  dragTo(x, y) { if (!drag) drag = { id: -1, ox: 0, oy: 0, tx: crate.x, ty: crate.y }; drag.tx = x; drag.ty = y; hideHint(); },
  release: () => releaseCrate(), crateLimits, get dragging() { return !!drag; },
  get sim() { return sim; }, crate, board, field, game: () => game, water, camera, clearCell,
  // deterministic stepping for tests (works even when rAF is throttled)
  advance(sec) {
    for (let i = 0; i < Math.round(sec * 60); i++) { sim.step(STEP); updateGame(STEP); updateCrate(STEP); mixer.update(STEP); }
    water.update(sim, performance.now() / 1000); water.render(scene);
    return { n: sim.count, level: +game.level.toFixed(3), drained: game.drained };
  },
  // clear the cells forming a path from the channel to the drain
  carvePath() {
    const d = board.drainCell, t = board.topCell.c, cells = [];
    if (board.shape === 'grid') { // orthogonal steps: straight down from the channel end, then along the bottom row
      for (let r = 5; r < board.rows; r++) cells.push([r, t]);
      for (let c = Math.min(t, d.c); c <= Math.max(t, d.c); c++) cells.push([board.rows - 1, c]);
    } else cells.push([5, t - 1], [6, d.c], [6, d.c + 1], [7, d.c]);
    for (const [r, c] of cells) { const k = board.cell(r, c); if (k && !k.open) clearCell(k); }
  },
  blast, updateFx, fx,
};
// test hooks: ?advance=S simulates S seconds up front, ?carve opens the drain path first
if (params.has('carve')) dbg.carvePath();
if (params.has('advance')) dbg.advance(+params.get('advance') || 1);
// test hook: ?probe=T1,T2,... writes wave/crate stats per time into document.title (read via headless --dump-dom)
if (params.has('probe')) {
  const out = [];
  let tPrev = +(params.get('advance') || 0);
  for (const t of params.get('probe').split(',').map(Number)) {
    dbg.advance(t - tPrev); tPrev = t;
    const tank = Array.from(colSmooth).filter((_, i) => { const x = MAP.tank.x0 + (i + 0.5) * tankW / COLS; return params.has('nocrate') || Math.abs(x - crate.x) > crate.hw + 0.25; });
    const mean = tank.reduce((a, b) => a + b, 0) / tank.length;
    const sd = Math.sqrt(tank.reduce((a, b) => a + (b - mean) ** 2, 0) / tank.length);
    out.push(`t${t}: waveSD=${sd.toFixed(3)} range=${(Math.max(...tank) - Math.min(...tank)).toFixed(2)} crateY=${crate.y.toFixed(2)} crateVy=${crate.vy.toFixed(2)}`);
  }
  document.title = out.join(' | ');
}
if (params.has('fieldDebug')) rayWater.mat.uniforms.uDebug.value = +params.get('fieldDebug') || 2;
// test hook: ?breach=S clears a ring hex (left wall, row 3) then simulates S seconds
if (params.has('breach')) { const k = board.cell(3, 2); if (k) clearCell(k); dbg.advance(+params.get('breach') || 3); }
// test hook: ?blastAt=r,c blasts that block's colour group; the group size goes into document.title
if (params.get('blastAt')) { const [r, c] = params.get('blastAt').split(',').map(Number); const n = blast(board.cell(r, c)); document.title = `blast ${r},${c}: ${n} blocks [${board.cells.filter((k) => k.open && !k.wet).map((k) => k.r + ':' + k.c).join(' ')}]`; }
// test hook: ?dragTest runs a scripted drag (push down into the water, lift to the top, release) -> document.title
if (params.has('dragTest')) {
  const inside = () => { let n = 0; for (let i = 0; i < sim.count; i++) if (Math.abs(sim.px[i] - crate.x) < crate.hw - 0.02 && Math.abs(sim.py[i] - crate.y) < crate.hh - 0.02 && (!sim.pz || Math.abs(sim.pz[i] - crate.z) < crate.hd - 0.02)) n++; return n; };
  const out = [];
  dbg.advance(1);
  const n0 = sim.count, y0 = crate.y, lv0 = game.level;
  for (let i = 0; i < 40; i++) { dbg.dragTo(-0.8, y0 - 0.9 * (i + 1) / 40); dbg.advance(1 / 60); }
  dbg.advance(0.5);
  out.push(`down: crate y ${crate.y.toFixed(2)} (from ${y0.toFixed(2)}), level ${lv0.toFixed(2)}->${game.level.toFixed(2)}, particles ${n0}->${sim.count}, inside crate ${inside()}`);
  dbg.dragTo(-0.8, 99); dbg.advance(0.5);
  const L = dbg.crateLimits();
  out.push(`top: crate y ${crate.y.toFixed(2)} (limit ${L.y1.toFixed(2)}), head ${(crate.y + crate.hh + CFG.charHeight).toFixed(2)} < ceiling ${MAP.tank.ceiling}`);
  dbg.release(); dbg.advance(4);
  out.push(`released 4 s: crate y ${crate.y.toFixed(2)}, vy ${crate.vy.toFixed(2)}, level ${game.level.toFixed(2)}, dragging ${dbg.dragging}`);
  document.title = out.join(' | ');
}
