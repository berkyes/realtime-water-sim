// Full-3D water renderer for Fluid3D (three.js / WebGL2), three display modes:
//  'metaball' — particles are splatted on the GPU into a 3D density texture (one draw per z-slice, points
//               carry a 3D (1-r²/R²)² kernel), then a fullscreen pass raymarches the isosurface density = T
//               (bisection refine, normal = -∇density, refraction / absorption / Fresnel / foam shading).
//  'voxels'   — the same density volume traversed with a voxel DDA: occupied cells render as water cubes.
//  'spheres'  — every particle drawn as an instanced sphere (no field at all).
import * as THREE from 'three';

// fraction of a ball on the free side of a plane at signed distance x (in ball radii)
function covF(x) { x = x < -1 ? -1 : x > 1 ? 1 : x; return 0.5 + (3 * x - x * x * x) * 0.25; }

export class WaterVolume3D {
  constructor(renderer, camera, scene, opts = {}) {
    this.renderer = renderer;
    this.camera = camera;
    this.scene = scene;
    const o = (this.o = Object.assign(
      {
        maxParticles: 4000,
        spacing: 0.2,
        bounds: { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 },
        zMin: 0.05, zMax: 1.75,
        voxel: 0.06,
        threshold: 0.2,
        radiusScale: 1.4, // splat radius in particle spacings
        stepScale: 0.55, // march step in voxels
        envMap: null,
        absorb: new THREE.Vector3(1.5, 0.55, 0.28),
        scatter: new THREE.Color(0.02, 0.12, 0.22),
        sunDir: new THREE.Vector3(0.0, 0.45, 0.9).normalize(),
        fresnelMax: 0.99,
        // density-adaptive radius: particles in sparse areas (jets, spray) shrink, dense bodies keep full size
        adaptive: true,
        sparseRadius: 0.4, // radius scale for the sparsest particles
        denseAt: 0.75, // local density / rest density at which a particle gets its full radius
        sparseAt: 0.35, // ... and at/below which it gets sparseRadius
        // wall-aware density: near a wall only part of a particle's kernel lies in the water, so density is
        // divided by that coverage (as if the water continued into the wall) and clipped at the wall surface
        // -> the liquid meets floors / walls / the tank glass flat, with no air gap and no per-particle scallops
        wallAware: false,
        reflTint: new THREE.Color(0.55, 0.7, 0.85),
      },
      opts
    ));
    this.mode = 'metaball';
    const b = o.bounds, pad = o.spacing * o.radiusScale + o.voxel;
    this.box = { x0: b.x0, y0: b.y0, z0: o.zMin - pad, x1: b.x1, y1: b.y1, z1: o.zMax + pad };
    const B = this.box;
    this.dims = [Math.ceil((B.x1 - B.x0) / o.voxel), Math.ceil((B.y1 - B.y0) / o.voxel), Math.ceil((B.z1 - B.z0) / o.voxel)];
    const [W, H, D] = this.dims;
    const floatOK = renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float');
    this.intensity = floatOK ? 1 : 0.25;
    this.volRT = new THREE.WebGL3DRenderTarget(W, H, D, { type: floatOK ? THREE.HalfFloatType : THREE.UnsignedByteType, depthBuffer: false });
    this.volRT.texture.minFilter = this.volRT.texture.magFilter = THREE.LinearFilter;
    this.volRT.texture.wrapR = this.volRT.texture.wrapS = this.volRT.texture.wrapT = THREE.ClampToEdgeWrapping;

    // ---- particle buffers (shared by splat points and spheres)
    const N = o.maxParticles;
    this.pos = new Float32Array(N * 3);
    this.spd = new Float32Array(N);
    this.rad = new Float32Array(N).fill(1); // per-particle radius scale (smoothed over frames)
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aSpeed', new THREE.BufferAttribute(this.spd, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aRad', new THREE.BufferAttribute(this.rad, 1).setUsage(THREE.DynamicDrawUsage));
    g.setDrawRange(0, 0);
    this.splatMat = new THREE.ShaderMaterial({
      uniforms: { uSliceZ: { value: 0 }, uR: { value: o.spacing * o.radiusScale }, uPxPerUnit: { value: W / (B.x1 - B.x0) }, uIntensity: { value: this.intensity } },
      vertexShader: /* glsl */ `
        attribute float aSpeed, aRad; uniform float uSliceZ, uR, uPxPerUnit; varying float vDz, vSpeed;
        void main(){
          float R = uR * aRad; // per-particle radius (density adaptive)
          vDz = (position.z - uSliceZ) / R; vSpeed = aSpeed;
          if (abs(vDz) >= 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; } // not in this slice
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position.xy, 0.0, 1.0);
          gl_PointSize = 2.0 * R * uPxPerUnit;
        }`,
      fragmentShader: /* glsl */ `
        uniform float uIntensity; varying float vDz, vSpeed;
        void main(){ vec2 c = gl_PointCoord * 2.0 - 1.0; float r2 = dot(c, c) + vDz * vDz; if (r2 >= 1.0) discard;
          float f = 1.0 - r2; f = f * f * uIntensity; gl_FragColor = vec4(f, f * vSpeed, 0.0, 1.0); }`,
      blending: THREE.AdditiveBlending, transparent: true, depthTest: false, depthWrite: false,
    });
    this.points = new THREE.Points(g, this.splatMat);
    this.points.frustumCulled = false;
    this.splatScene = new THREE.Scene();
    this.splatScene.add(this.points);
    this.splatCam = new THREE.OrthographicCamera(B.x0, B.x1, B.y1, B.y0, -10, 10);
    this.splatCam.position.z = 5;

    // ---- spheres mode
    this.sphereMat = new THREE.MeshStandardMaterial({ color: 0x2f8fd8, roughness: 0.12, metalness: 0.0, transparent: true, opacity: 0.85, envMapIntensity: 0.8 });
    this.spheres = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 1), this.sphereMat, N);
    this.spheres.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.spheres.count = 0;
    this.spheres.frustumCulled = false;
    this.spheres.visible = false;
    this.sphereScale = o.spacing * 0.45;
    scene.add(this.spheres);

    // ---- raymarch composite (metaball + voxel)
    this.quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        tScene: { value: null }, tDepth: { value: null }, tVol: { value: this.volRT.texture }, tEnv: { value: o.envMap },
        uInvProj: { value: new THREE.Matrix4() }, uCamToWorld: { value: new THREE.Matrix4() }, uViewProj: { value: new THREE.Matrix4() },
        uNear: { value: 1 }, uFar: { value: 100 },
        uB0: { value: new THREE.Vector3(B.x0, B.y0, B.z0) }, uB1: { value: new THREE.Vector3(B.x1, B.y1, B.z1) },
        uDims: { value: new THREE.Vector3(W, H, D) }, uVox: { value: o.voxel },
        uT: { value: o.threshold }, uI: { value: this.intensity }, uStep: { value: o.stepScale },
        uAbsorb: { value: o.absorb.clone() }, uScatter: { value: o.scatter }, uSun: { value: o.sunDir },
        uFresnelMax: { value: o.fresnelMax }, uReflTint: { value: o.reflTint }, uMode: { value: 0 }, uCube: { value: 3 }, uNormOff: { value: 1.6 },
        uRough: { value: 0.12 }, uSpecK: { value: 0.6 }, uReflK: { value: 1 },
        tWall: { value: null }, uWall0: { value: new THREE.Vector2() }, uWallSize: { value: new THREE.Vector2(1, 1) }, uWallRes: { value: 1 },
        uZMin: { value: o.zMin }, uZMax: { value: o.zMax }, uKR: { value: o.spacing * o.radiusScale }, uWallOn: { value: 0 },
      },
      vertexShader: /* glsl */ `out vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: /* glsl */ `
        precision highp float; precision highp sampler3D;
        #include <packing>
        uniform sampler2D tScene, tDepth, tEnv, tWall; uniform sampler3D tVol;
        uniform vec2 uWall0, uWallSize; uniform float uWallRes, uZMin, uZMax, uKR, uWallOn;
        uniform mat4 uInvProj, uCamToWorld, uViewProj;
        uniform float uNear, uFar, uVox, uT, uI, uStep, uFresnelMax, uMode, uCube, uNormOff, uRough, uSpecK, uReflK;
        uniform vec3 uB0, uB1, uDims, uAbsorb, uScatter, uSun, uReflTint;
        in vec2 vUv; out vec4 fragColor;

        vec3 toUvw(vec3 p){ return (p - uB0) / (uB1 - uB0); }
        float densRaw(vec3 p){ return texture(tVol, toUvw(p)).r / uI; }
        // fraction of a ball (radius 1) on the free side of a plane at signed distance x
        float covF(float x){ x = clamp(x, -1.0, 1.0); return 0.5 + (3.0 * x - x * x * x) * 0.25; }
        // wall-aware density: compensate the missing kernel part near walls, nothing inside walls
        float dens(vec3 p){
          float d = densRaw(p);
          if (uWallOn < 0.5) return d;
          float d2 = texture(tWall, ((p.xy - uWall0) / uWallRes + 0.5) / uWallSize).r;
          float dz0 = p.z - uZMin, dz1 = uZMax - p.z;
          if (min(d2, min(dz0, dz1)) < 0.0) return 0.0;
          float cov = covF(d2 / uKR) * covF(dz0 / uKR) * covF(dz1 / uKR);
          return d / max(cov, 0.2);
        }
        vec2 envUv(vec3 d){ return vec2(atan(d.z, d.x) * 0.1591549 + 0.5, asin(clamp(d.y, -1.0, 1.0)) * 0.3183099 + 0.5); }
        vec2 project(vec3 p){ vec4 c = uViewProj * vec4(p, 1.0); return c.xy / c.w * 0.5 + 0.5; }
        float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
        vec4 outCol(vec3 c){ return linearToOutputTexel(vec4(c, 1.0)); }
        vec3 sceneBlur(vec2 uv, float r){
          vec3 c = texture(tScene, uv).rgb;
          if (r < 1e-4) return c;
          float a = ign(gl_FragCoord.xy) * 6.2832;
          for (int i = 0; i < 6; i++) { float t = a + float(i) * 1.0472; c += texture(tScene, clamp(uv + vec2(cos(t), sin(t)) * r * (0.4 + 0.1 * float(i)), vec2(0.001), vec2(0.999))).rgb; }
          return c / 7.0;
        }
        vec3 envBlur(vec3 d, float r){
          vec3 c = min(texture(tEnv, envUv(d)).rgb, vec3(1.2));
          if (r < 1e-3) return c;
          float a = ign(gl_FragCoord.yx) * 6.2832;
          vec3 t1 = normalize(cross(d, abs(d.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0))), t2 = cross(d, t1);
          for (int i = 0; i < 4; i++) { float t = a + float(i) * 1.5708; c += min(texture(tEnv, envUv(normalize(d + (t1 * cos(t) + t2 * sin(t)) * r))).rgb, vec3(1.2)); }
          return c / 5.0;
        }

        vec3 shade(vec3 base, vec3 ro, vec3 rd, vec3 ph, vec3 n, float L, float sceneT, float tHit){
          vec3 rr = refract(rd, n, 1.0 / 1.33);
          vec2 ruv = clamp(project(ph + rr * min(L, 0.8)), vec2(0.001), vec2(0.999));
          vec3 trans = exp(-uAbsorb * L);
          vec3 col = sceneBlur(ruv, uRough * uRough * 0.035) * trans + uScatter * (1.0 - trans.g);
          float F = min(0.02 + 0.98 * pow(1.0 - clamp(dot(-rd, n), 0.0, 1.0), 5.0), uFresnelMax) * uReflK;
          col = mix(col, envBlur(reflect(rd, n), uRough * 0.6) * uReflTint, clamp(F, 0.0, 1.0));
          col += pow(max(dot(reflect(rd, n), uSun), 0.0), 2.0 / (uRough * uRough + 0.002)) * vec3(1.0, 0.97, 0.9) * uSpecK * (1.0 - 0.7 * uRough);
          vec4 dv = texture(tVol, toUvw(ph));
          float foam = smoothstep(4.0, 8.0, dv.g / max(dv.r, 1e-4));
          return mix(col, vec3(0.9, 0.96, 1.0), foam * 0.3);
        }

        void main(){
          vec3 base = texture(tScene, vUv).rgb;
          vec4 v = uInvProj * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
          vec3 dirV = normalize(v.xyz / v.w);
          vec3 rd = normalize(mat3(uCamToWorld) * dirV), ro = uCamToWorld[3].xyz;
          float sceneT = -perspectiveDepthToViewZ(texture(tDepth, vUv).x, uNear, uFar) / max(-dirV.z, 1e-4);
          vec3 inv = 1.0 / rd, ta = (uB0 - ro) * inv, tb = (uB1 - ro) * inv, tmn = min(ta, tb), tmx = max(ta, tb);
          float t0 = max(max(tmn.x, tmn.y), max(tmn.z, 0.0)), t1 = min(min(tmx.x, tmx.y), min(tmx.z, sceneT));
          if (t1 <= t0) { fragColor = outCol(base); return; }

          if (uMode < 0.5) {
            // ---- metaball isosurface
            float dt = uVox * uStep, t = t0 + dt * ign(gl_FragCoord.xy), tPrev = t0, tHit = -1.0;
            for (int i = 0; i < 400; i++) {
              if (t > t1) break;
              if (dens(ro + rd * t) > uT) { tHit = t; break; }
              tPrev = t; t += dt;
            }
            if (tHit < 0.0) { fragColor = outCol(base); return; }
            float lo = tPrev, hi = tHit;
            for (int i = 0; i < 5; i++) { float m = 0.5 * (lo + hi); if (dens(ro + rd * m) > uT) hi = m; else lo = m; }
            tHit = hi;
            vec3 ph = ro + rd * tHit, e = vec3(uVox * uNormOff, 0.0, 0.0); // wider gradient = smoother normals over particle bumps
            vec3 n = -normalize(vec3(dens(ph + e.xyy) - dens(ph - e.xyy), dens(ph + e.yxy) - dens(ph - e.yxy), dens(ph + e.yyx) - dens(ph - e.yyx)) + 1e-6);
            // thickness: keep marching (coarser) until we leave the liquid or hit the scene
            float tE = tHit, de = dt * 2.0;
            for (int i = 0; i < 48; i++) { tE += de; if (tE > t1 || dens(ro + rd * tE) < uT) break; }
            fragColor = outCol(shade(base, ro, rd, ph, n, min(tE, sceneT) - tHit, sceneT, tHit));
            return;
          }

          // ---- voxels: DDA through the density grid, occupied cell = cube
          vec3 dimsC = max(floor(uDims / uCube), vec3(1.0)); // cube grid (coarser than the density grid)
          vec3 gsz = (uB1 - uB0) / dimsC;
          vec3 p = ro + rd * (t0 + 1e-4);
          vec3 cell = clamp(floor((p - uB0) / gsz), vec3(0.0), dimsC - 1.0);
          vec3 stp = sign(rd);
          vec3 nextB = uB0 + (cell + max(stp, 0.0)) * gsz;
          vec3 tMax = t0 + (nextB - p) * inv, tDelta = abs(gsz * inv);
          vec3 nrm = -stp * vec3(equal(tmn, vec3(t0)));
          float tc = t0, tHit = -1.0;
          for (int i = 0; i < 600; i++) {
            if (tc > t1) break;
            if (dens(uB0 + (cell + 0.5) * gsz) > uT) { tHit = tc; break; }
            if (tMax.x < tMax.y && tMax.x < tMax.z) { tc = tMax.x; tMax.x += tDelta.x; cell.x += stp.x; nrm = vec3(-stp.x, 0.0, 0.0); }
            else if (tMax.y < tMax.z) { tc = tMax.y; tMax.y += tDelta.y; cell.y += stp.y; nrm = vec3(0.0, -stp.y, 0.0); }
            else { tc = tMax.z; tMax.z += tDelta.z; cell.z += stp.z; nrm = vec3(0.0, 0.0, -stp.z); }
            if (any(lessThan(cell, vec3(0.0))) || any(greaterThanEqual(cell, dimsC))) break;
          }
          if (tHit < 0.0 || length(nrm) < 0.5) { fragColor = outCol(base); return; }
          vec3 ph = ro + rd * tHit;
          // subtle cube edges
          vec3 f = fract((ph - uB0) / gsz);
          vec3 edge = min(f, 1.0 - f) * (1.0 - abs(nrm));
          float rim = 1.0 - smoothstep(0.0, 0.08, min(edge.x + step(0.5, abs(nrm.x)), min(edge.y + step(0.5, abs(nrm.y)), edge.z + step(0.5, abs(nrm.z)))));
          vec3 col = shade(base, ro, rd, ph, nrm, 3.0 * gsz.x, sceneT, tHit);
          fragColor = outCol(col + rim * 0.12);
        }`,
      depthTest: false, depthWrite: false,
    });
    const tri = new THREE.BufferGeometry();
    tri.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    tri.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
    this.quad = new THREE.Mesh(tri, this.mat);
    this.quad.frustumCulled = false;
    this.compScene = new THREE.Scene();
    this.compScene.add(this.quad);
    this._m = new THREE.Matrix4();
    this.setSize(1, 1);
  }

  setMode(mode) { this.mode = mode; this.mat.uniforms.uMode.value = mode === 'voxels' ? 1 : 0; }

  setSize(w, h) {
    const pr = this.renderer.getPixelRatio(), W = Math.max(1, Math.floor(w * pr)), H = Math.max(1, Math.floor(h * pr));
    this.sceneRT?.dispose();
    const depth = new THREE.DepthTexture(W, H);
    depth.type = THREE.UnsignedIntType;
    this.sceneRT = new THREE.WebGLRenderTarget(W, H, { depthTexture: depth, depthBuffer: true });
    this.sceneRT.texture.colorSpace = THREE.SRGBColorSpace;
    this.mat.uniforms.tScene.value = this.sceneRT.texture;
    this.mat.uniforms.tDepth.value = depth;
  }

  setRadiusScale(k) { this.splatMat.uniforms.uR.value = this.o.spacing * k; this.mat.uniforms.uKR.value = this.o.spacing * k; }

  // The level's 2D collision field (CollisionField) as a half-float texture for wall-aware density.
  setWallField(field) {
    this.wallField = field;
    const u = this.mat.uniforms;
    if (!this.wallTex || this.wallTex.image.width !== field.w || this.wallTex.image.height !== field.h) {
      this.wallTex?.dispose();
      this.wallData = new Uint16Array(field.w * field.h);
      this.wallTex = new THREE.DataTexture(this.wallData, field.w, field.h, THREE.RedFormat, THREE.HalfFloatType);
      this.wallTex.minFilter = this.wallTex.magFilter = THREE.LinearFilter;
      u.tWall.value = this.wallTex;
    }
    u.uWall0.value.set(field.x0, field.y0); u.uWallSize.value.set(field.w, field.h); u.uWallRes.value = field.res;
    this.updateWallField();
  }
  // call after the collision field was rebuilt (e.g. a hex was cleared)
  updateWallField() {
    if (!this.wallField) return;
    const src = this.wallField.d, dst = this.wallData, toHalf = THREE.DataUtils.toHalfFloat;
    for (let i = 0; i < src.length; i++) dst[i] = toHalf(src[i]);
    this.wallTex.needsUpdate = true;
  }
  setWallAware(on) { this.o.wallAware = on; this.mat.uniforms.uWallOn.value = on && this.wallField ? 1 : 0; }

  update(sim, time) {
    const n = sim.count, p = this.pos, s = this.spd, rad = this.rad, o = this.o;
    const lo = o.sparseAt, span = Math.max(1e-3, o.denseAt - o.sparseAt), rmin = o.sparseRadius, rho0 = sim.rho0 || 1;
    const wf = o.wallAware && sim.pz ? this.wallField : null;
    for (let i = 0; i < n; i++) {
      p[3 * i] = sim.px[i]; p[3 * i + 1] = sim.py[i]; p[3 * i + 2] = sim.pz ? sim.pz[i] : 0.9;
      s[i] = Math.hypot(sim.vx[i], sim.vy[i], sim.vz ? sim.vz[i] : 0);
      let target = 1;
      if (o.adaptive && sim.rho) {
        let rn = sim.rho[i] / rho0;
        if (wf) { // particles at walls see half a neighbourhood: correct before judging how 'sparse' they are
          const kr = sim.h, z = p[3 * i + 2];
          const cov = covF(wf.sample(p[3 * i], p[3 * i + 1]) / kr) * covF((z - o.zMin) / kr) * covF((o.zMax - z) / kr);
          rn /= Math.max(cov, 0.3);
        }
        let t = (rn - lo) / span;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        t = t * t * (3 - 2 * t); // smoothstep
        target = rmin + (1 - rmin) * t;
      }
      rad[i] += (target - rad[i]) * 0.35; // ease over a few frames: no radius flicker from density noise
    }
    const g = this.points.geometry;
    g.setDrawRange(0, n);
    for (const [name, k] of [['position', 3], ['aSpeed', 1], ['aRad', 1]]) {
      const a = g.attributes[name];
      a.needsUpdate = true; a.clearUpdateRanges?.(); a.addUpdateRange?.(0, n * k);
    }
    this.spheres.visible = this.mode === 'spheres';
    if (this.spheres.visible) {
      const m = this._m, sc = this.sphereScale;
      for (let i = 0; i < n; i++) { const k = sc * rad[i]; m.makeScale(k, k, k); m.setPosition(p[3 * i], p[3 * i + 1], p[3 * i + 2]); this.spheres.setMatrixAt(i, m); }
      this.spheres.count = n;
      this.spheres.instanceMatrix.needsUpdate = true;
    }
    const cam = this.camera, u = this.mat.uniforms;
    cam.updateMatrixWorld();
    u.uInvProj.value.copy(cam.projectionMatrixInverse);
    u.uCamToWorld.value.copy(cam.matrixWorld);
    u.uViewProj.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    u.uNear.value = cam.near; u.uFar.value = cam.far;
  }

  render(scene) {
    const r = this.renderer;
    if (this.mode === 'spheres') { r.setRenderTarget(null); r.render(scene, this.camera); return; }
    this.spheres.visible = false;
    r.setRenderTarget(this.sceneRT);
    r.render(scene, this.camera);
    // GPU splat: one pass per z-slice of the volume
    const cc = r.getClearColor(new THREE.Color()), ca = r.getClearAlpha();
    r.setClearColor(0x000000, 0);
    const B = this.box, D = this.dims[2], dz = (B.z1 - B.z0) / D, su = this.splatMat.uniforms.uSliceZ;
    for (let k = 0; k < D; k++) {
      su.value = B.z0 + (k + 0.5) * dz;
      r.setRenderTarget(this.volRT, k);
      r.clear(true, false, false);
      r.render(this.splatScene, this.splatCam);
    }
    r.setClearColor(cc, ca);
    r.setRenderTarget(null);
    r.render(this.compScene, this.quadCam);
  }

  dispose() { this.scene.remove(this.spheres); this.volRT.dispose(); this.sceneRT?.dispose(); }
}
