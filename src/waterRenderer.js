// Screen-space liquid renderer for Fluid2D particles (three.js).
// 1) scene -> sceneRT (color + depth)
// 2) particles -> densityRT (half res, additive soft splats: R = density, G = density*speed)
// 3) fullscreen composite: threshold density -> liquid mask, refraction of the scene, surface rim,
//    foam from speed; depth test against the water plane keeps objects in front of the water visible.
import * as THREE from 'three';

export class WaterRenderer {
  constructor(renderer, camera, opts = {}) {
    this.renderer = renderer;
    this.camera = camera;
    this.o = Object.assign(
      {
        maxParticles: 1500,
        radius: 0.12, // world radius of a particle splat
        planeZ: 0,
        resolutionScale: 0.5, // density buffer scale
        threshold: 0.6,
        shallow: new THREE.Color(0.42, 0.75, 1.0),
        deep: new THREE.Color(0.03, 0.16, 0.4),
        opacity: 0.9,
        noiseTex: null,
      },
      opts
    );
    const N = this.o.maxParticles;
    const gl = renderer.getContext();
    const floatOK = renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float');
    this.densType = floatOK ? THREE.HalfFloatType : THREE.UnsignedByteType;
    this.intensity = floatOK ? 1.0 : 0.25;

    // --- particle splats
    this.pos = new Float32Array(N * 3);
    this.vel = new Float32Array(N * 2);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aVel', new THREE.BufferAttribute(this.vel, 2).setUsage(THREE.DynamicDrawUsage));
    g.setDrawRange(0, 0);
    this.pointsMat = new THREE.ShaderMaterial({
      uniforms: { uSize: { value: this.o.radius * 2 }, uScale: { value: 1 }, uIntensity: { value: this.intensity } },
      vertexShader: /* glsl */ `
        attribute vec2 aVel; uniform float uSize, uScale; varying float vSpeed, vStretch; varying vec2 vDir;
        void main(){ vec4 mv = modelViewMatrix * vec4(position,1.0); gl_Position = projectionMatrix * mv;
          vSpeed = length(aVel);
          // elongate fast particles along their motion so a falling jet reads as a continuous stream
          vStretch = clamp(1.0 + vSpeed * 0.22, 1.0, 2.4);
          vDir = vSpeed > 1e-3 ? vec2(aVel.x, -aVel.y) / vSpeed : vec2(1.0, 0.0);
          gl_PointSize = uSize * uScale * vStretch / -mv.z; }`,
      fragmentShader: /* glsl */ `
        uniform float uIntensity; varying float vSpeed, vStretch; varying vec2 vDir;
        void main(){ vec2 c = gl_PointCoord*2.0-1.0;
          float a = dot(c, vDir), p = dot(c, vec2(-vDir.y, vDir.x)) * vStretch;
          float r2 = a*a + p*p; if(r2>1.0) discard;
          float f = 1.0-r2; f = f*f*uIntensity; gl_FragColor = vec4(f, f*vSpeed, 0.0, 1.0); }`,
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    this.points = new THREE.Points(g, this.pointsMat);
    this.points.frustumCulled = false;
    this.pointScene = new THREE.Scene();
    this.pointScene.add(this.points);

    // --- composite
    this.quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.compMat = new THREE.ShaderMaterial({
      uniforms: {
        tScene: { value: null }, tDepth: { value: null }, tDens: { value: null }, tNoise: { value: this.o.noiseTex },
        uTexel: { value: new THREE.Vector2() }, uAspect: { value: 1 }, uTime: { value: 0 },
        uThreshold: { value: this.o.threshold }, uIntensity: { value: this.intensity },
        uNear: { value: camera.near }, uFar: { value: camera.far }, uPlaneZ: { value: this.o.planeZ }, uInvProj: { value: new THREE.Matrix4() }, uCamToWorld: { value: new THREE.Matrix4() },
        uShallow: { value: this.o.shallow }, uDeep: { value: this.o.deep }, uOpacity: { value: this.o.opacity },
        uDebug: { value: 0 }, uRough: { value: 0.12 },
      },
      vertexShader: /* glsl */ `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy,0.0,1.0); }`,
      fragmentShader: /* glsl */ `
        #include <packing>
        uniform sampler2D tScene, tDepth, tDens, tNoise;
        uniform vec2 uTexel; uniform float uAspect, uTime, uThreshold, uIntensity, uNear, uFar, uPlaneZ, uOpacity, uDebug, uRough;
        uniform mat4 uInvProj, uCamToWorld;
        uniform vec3 uShallow, uDeep;
        varying vec2 vUv;
        float viewDepth(vec2 uv){ return -perspectiveDepthToViewZ(texture2D(tDepth, uv).x, uNear, uFar); }
        // view depth of the water plane (world z = uPlaneZ) along this pixel's ray; works for any camera pose
        float waterDepth(vec2 uv){
          vec4 v = uInvProj * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
          vec3 dirV = normalize(v.xyz / v.w);
          vec3 dirW = mat3(uCamToWorld) * dirV;
          vec3 camW = uCamToWorld[3].xyz;
          if (abs(dirW.z) < 1e-5) return 1e9;
          float t = (uPlaneZ - camW.z) / dirW.z;
          return t <= 0.0 ? 1e9 : -t * dirV.z;
        }
        float dens(vec2 uv){ return texture2D(tDens, uv).r / uIntensity; }
        void main(){
          vec3 base = texture2D(tScene, vUv).rgb;
          vec4 dn = texture2D(tDens, vUv); float d = dn.r / uIntensity;
          if (uDebug > 0.5) { gl_FragColor = vec4(mix(base, vec3(d*0.3, dn.g/uIntensity*0.05, 0.0), 0.8), 1.0); return; }
          float wd = waterDepth(vUv);
          bool inFront = viewDepth(vUv) < wd - 0.02;
          if (inFront || d < uThreshold * 0.4) { gl_FragColor = vec4(base, 1.0);
            #include <colorspace_fragment>
            return; }
          vec2 e = uTexel * 1.5;
          float dR = dens(vUv + vec2(e.x,0.0)), dL = dens(vUv - vec2(e.x,0.0));
          float dU = dens(vUv + vec2(0.0,e.y)), dD = dens(vUv - vec2(0.0,e.y));
          d = (2.0 * d + dR + dL + dU + dD) / 6.0; // smooth out the particle lattice
          vec2 grad = vec2(dR - dL, dU - dD);
          float gl = length(grad);
          float m = smoothstep(uThreshold - 0.08, uThreshold + 0.08, d);
          // band right at the liquid boundary (rim / meniscus); the body stays clean
          float edge = m * (1.0 - smoothstep(uThreshold + 0.05, uThreshold + 0.7, d));
          float body = smoothstep(uThreshold, uThreshold + 1.8, d);
          vec2 nUv = vUv * vec2(uAspect, 1.0) * 2.5;
          vec2 ns = texture2D(tNoise, nUv + vec2(uTime*0.02, uTime*0.035)).rg + texture2D(tNoise, nUv*1.7 - vec2(uTime*0.03, uTime*0.01)).rg - 1.0;
          vec2 off = -grad * 0.01 * edge + ns * (0.008 + uRough * 0.03); // rougher = more frosted distortion
          vec2 ruv = vUv + off;
          vec3 refr = viewDepth(ruv) < wd - 0.02 ? base : texture2D(tScene, ruv).rgb;
          vec3 col = mix(refr * uShallow, uDeep, 0.2 + 0.5 * body);
          // top-surface rim: density falls off upwards
          float up = clamp(-grad.y / max(gl, 1e-4), 0.0, 1.0);
          col += edge * (0.25 + 0.75 * up) * vec3(0.75, 0.92, 1.0) * 0.85;
          // soft caustic shimmer
          col += pow(max(ns.x + ns.y, 0.0), 3.0) * 0.18 * vec3(0.6, 0.85, 1.0);
          // foam where fast
          float spd = dn.g / max(dn.r, 1e-4);
          float foam = smoothstep(2.0, 5.0, spd) * (0.4 + 0.6 * edge);
          col = mix(col, vec3(0.93, 0.98, 1.0), foam * 0.7);
          gl_FragColor = vec4(mix(base, col, m * uOpacity), 1.0);
          #include <colorspace_fragment>
        }`,
      depthTest: false,
      depthWrite: false,
    });
    const tri = new THREE.BufferGeometry();
    tri.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    tri.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
    this.quad = new THREE.Mesh(tri, this.compMat);
    this.quad.frustumCulled = false;
    this.compScene = new THREE.Scene();
    this.compScene.add(this.quad);
    this.setSize(1, 1);
  }

  setSize(w, h) {
    const pr = this.renderer.getPixelRatio(), W = Math.max(1, Math.floor(w * pr)), H = Math.max(1, Math.floor(h * pr));
    this.sceneRT?.dispose(); this.densRT?.dispose();
    const depth = new THREE.DepthTexture(W, H);
    depth.type = THREE.UnsignedIntType;
    this.sceneRT = new THREE.WebGLRenderTarget(W, H, { depthTexture: depth, depthBuffer: true });
    this.sceneRT.texture.colorSpace = THREE.SRGBColorSpace;
    const s = this.o.resolutionScale, dw = Math.max(1, Math.floor(W * s)), dh = Math.max(1, Math.floor(H * s));
    this.densRT = new THREE.WebGLRenderTarget(dw, dh, { type: this.densType, depthBuffer: false });
    this.densRT.texture.minFilter = this.densRT.texture.magFilter = THREE.LinearFilter;
    const u = this.compMat.uniforms;
    u.tScene.value = this.sceneRT.texture; u.tDepth.value = depth; u.tDens.value = this.densRT.texture;
    u.uTexel.value.set(1 / dw, 1 / dh); u.uAspect.value = w / h;
    const fov = THREE.MathUtils.degToRad(this.camera.fov);
    this.pointsMat.uniforms.uScale.value = dh / (2 * Math.tan(fov / 2));
  }

  update(sim, time) {
    const n = sim.count, p = this.pos, v = this.vel, z = this.o.planeZ;
    for (let i = 0; i < n; i++) {
      p[3 * i] = sim.px[i]; p[3 * i + 1] = sim.py[i]; p[3 * i + 2] = z;
      v[2 * i] = sim.vx[i]; v[2 * i + 1] = sim.vy[i];
    }
    const g = this.points.geometry;
    g.setDrawRange(0, n);
    g.attributes.position.needsUpdate = true; g.attributes.position.clearUpdateRanges?.(); g.attributes.position.addUpdateRange?.(0, n * 3);
    g.attributes.aVel.needsUpdate = true; g.attributes.aVel.clearUpdateRanges?.(); g.attributes.aVel.addUpdateRange?.(0, n * 2);
    const u = this.compMat.uniforms;
    u.uTime.value = time;
    this.camera.updateMatrixWorld();
    u.uInvProj.value.copy(this.camera.projectionMatrixInverse);
    u.uCamToWorld.value.copy(this.camera.matrixWorld);
    u.uPlaneZ.value = z;
    u.uNear.value = this.camera.near; u.uFar.value = this.camera.far;
  }

  render(scene) {
    const r = this.renderer, cam = this.camera;
    r.setRenderTarget(this.sceneRT);
    r.render(scene, cam);
    r.setRenderTarget(this.densRT);
    const cc = r.getClearColor(new THREE.Color()), ca = r.getClearAlpha();
    r.setClearColor(0x000000, 0);
    r.clear(true, false, false);
    r.render(this.pointScene, cam);
    r.setClearColor(cc, ca);
    r.setRenderTarget(null);
    r.render(this.compScene, this.quadCam);
  }
}
