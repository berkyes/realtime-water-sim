// 2.5D raymarched water for a 2D particle sim (three.js / WebGL2).
//
// 1) Particles are splatted into a WORLD-SPACE density texture covering the sim bounds (camera independent).
//    Its mip chain is a free low-pass: a coarse mip tells "body of water" from "droplet / thin stream".
// 2) A small pass turns density into a 2D signed distance to the water outline, phi ≈ (D - T) / |∇D|
//    (+ inside, world units), plus the body/spray factor.
// 3) The water is that 2D outline EXTRUDED along z with a rounded bevel (rounded-box extrusion SDF):
//    flat front/back faces, a flat free surface across the whole depth, rounded only along the edges.
//    Bodies are extruded to the tank depth; droplets and jets only to about their own radius, so they stay round.
// 4) A fullscreen pass marches each view ray (SDF-guided, never stepping past the scene depth buffer),
//    takes the normal from the 3D SDF gradient and shades: refraction, Beer–Lambert absorption over the
//    distance travelled in water, capped Fresnel env reflection, sun specular, foam from particle speed.
// Cost: splat pass + one pass over the ~220x376 field + one fullscreen pass (~1 texture read per march step).
import * as THREE from 'three';

export class WaterRenderer3D {
  constructor(renderer, camera, opts = {}) {
    this.renderer = renderer;
    this.camera = camera;
    const o = (this.o = Object.assign(
      {
        maxParticles: 1500,
        spacing: 0.11,
        bounds: { x0: -2.7, y0: -1.2, x1: 2.8, y1: 8.2 },
        texelSize: 0.025, // world units per density texel
        zCenter: 0.9, // slab centre (world z)
        halfDepth: 0.85, // H: half thickness of bulk water
        threshold: 0.6,
        steps: 16,
        envMap: null,
        noiseTex: null,
        absorb: new THREE.Vector3(1.5, 0.55, 0.28), // per unit length
        scatter: new THREE.Color(0.02, 0.12, 0.22),
        sunDir: new THREE.Vector3(0.0, 0.45, 0.9).normalize(),
        bevel: 0.08, // radius of the rounded edge where the front/back faces meet the outline
        dropHalfDepth: 0.09, // droplets / thin jets are extruded only this deep (stay round, not tubes)
        flatten: 0.35, // 0 = reflections follow the true shape, 1 = reflect as a flat pane
        fresnelMax: 0.3,
        ripple: 0.015, // strength of the animated micro-ripple normals on flat faces (glints)
        reflTint: new THREE.Color(0.55, 0.7, 0.85),
      },
      opts
    ));
    const b = o.bounds;
    this.bw = b.x1 - b.x0; this.bh = b.y1 - b.y0;
    const tw = Math.ceil(this.bw / o.texelSize), th = Math.ceil(this.bh / o.texelSize);
    const floatOK = renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float');
    this.intensity = floatOK ? 1.0 : 0.25;
    this.densRT = new THREE.WebGLRenderTarget(tw, th, {
      type: floatOK ? THREE.HalfFloatType : THREE.UnsignedByteType,
      depthBuffer: false,
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this.maxLod = Math.floor(Math.log2(Math.max(tw, th)));

    // ---- splat pass (orthographic, world space)
    const N = o.maxParticles;
    this.pos = new Float32Array(N * 3);
    this.vel = new Float32Array(N * 2);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aVel', new THREE.BufferAttribute(this.vel, 2).setUsage(THREE.DynamicDrawUsage));
    g.setDrawRange(0, 0);
    const R = o.spacing * 1.5; // splat radius
    this.splatR = R;
    this.splatMat = new THREE.ShaderMaterial({
      uniforms: { uDiam: { value: 2 * R * (tw / this.bw) }, uIntensity: { value: this.intensity } },
      vertexShader: /* glsl */ `
        attribute vec2 aVel; uniform float uDiam; varying float vSpeed, vStretch; varying vec2 vDir;
        void main(){ gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          vSpeed = length(aVel);
          vStretch = clamp(1.0 + vSpeed * 0.22, 1.0, 2.4); // elongate fast particles -> continuous jets
          vDir = vSpeed > 1e-3 ? vec2(aVel.x, -aVel.y) / vSpeed : vec2(1.0, 0.0);
          gl_PointSize = uDiam * vStretch; }`,
      fragmentShader: /* glsl */ `
        uniform float uIntensity; varying float vSpeed, vStretch; varying vec2 vDir;
        void main(){ vec2 c = gl_PointCoord * 2.0 - 1.0;
          float a = dot(c, vDir), p = dot(c, vec2(-vDir.y, vDir.x)) * vStretch;
          float r2 = a*a + p*p; if (r2 > 1.0) discard;
          float f = 1.0 - r2; f = f * f * uIntensity;
          gl_FragColor = vec4(f, f * vSpeed, 0.0, 1.0); }`,
      blending: THREE.AdditiveBlending, transparent: true, depthTest: false, depthWrite: false,
    });
    this.points = new THREE.Points(g, this.splatMat);
    this.points.frustumCulled = false;
    this.splatScene = new THREE.Scene();
    this.splatScene.add(this.points);
    // Fillers: the 2D sim can't put particles where a floating body is, which would leave a hole through
    // the whole slab depth. A filler splats bulk density over the body's submerged footprint so the 3D
    // water wraps around it (the body itself is then seen through the water via the depth buffer).
    this.fillMat = new THREE.ShaderMaterial({
      uniforms: { uVal: { value: 2.4 * this.intensity } },
      vertexShader: /* glsl */ `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: /* glsl */ `uniform float uVal; varying vec2 vUv;
        void main(){ float e = smoothstep(0.0, 0.06, vUv.x) * smoothstep(0.0, 0.06, 1.0 - vUv.x); gl_FragColor = vec4(uVal * e, 0.0, 0.0, 1.0); }`,
      blending: THREE.AdditiveBlending, transparent: true, depthTest: false, depthWrite: false,
    });
    this.fillers = [];
    this.splatCam = new THREE.OrthographicCamera(b.x0, b.x1, b.y1, b.y0, -10, 10);
    this.splatCam.position.z = 5;

    // ---- density -> 2D distance-to-edge field (R, encoded) + body factor (G)
    const T = o.threshold;
    const PHI_MAX = 0.5;
    this.quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const fsVert = /* glsl */ `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
    this.sdfRT = new THREE.WebGLRenderTarget(tw, th, {
      type: floatOK ? THREE.HalfFloatType : THREE.UnsignedByteType,
      depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    });
    this.sdfMat = new THREE.ShaderMaterial({
      uniforms: {
        tDens: { value: this.densRT.texture }, uTexel: { value: new THREE.Vector2(1 / tw, 1 / th) },
        uBSize: { value: new THREE.Vector2(this.bw, this.bh) }, uT: { value: T }, uI: { value: this.intensity },
        uBulkLod: { value: Math.min(3.3, this.maxLod) }, uPhiMax: { value: PHI_MAX },
      },
      vertexShader: fsVert,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDens; uniform vec2 uTexel, uBSize; uniform float uT, uI, uBulkLod, uPhiMax; varying vec2 vUv;
        float D(vec2 uv){ return textureLod(tDens, uv, 0.0).r / uI; }
        void main(){
          vec2 e = uTexel * 1.5;
          float d = D(vUv);
          vec2 g = vec2(D(vUv + vec2(e.x, 0.0)) - D(vUv - vec2(e.x, 0.0)), D(vUv + vec2(0.0, e.y)) - D(vUv - vec2(0.0, e.y)))
                   / (2.0 * e * uBSize);
          float gl = length(g);
          // first-order distance to the outline; the slope floor (4/unit, a body edge is ~10/unit) keeps phi
          // continuous where the density is nearly flat — without it phi jumped to ±max and the outline
          // snapped to the texel grid (stair-step edges)
          float phi = clamp((d - uT) / max(gl, 4.0), -uPhiMax, uPhiMax);
          // Solid interior: inside the body the raw density dips between particles (they rest ~1.3x apart),
          // which made phi dip toward 0 -> bevelled dimples that wobble with particle jitter ('bubbly' look).
          // Where the smoothed density (mip 1) is clearly above threshold, treat it as deep interior.
          float dBlur = textureLod(tDens, vUv, 1.0).r / uI;
          phi = max(phi, smoothstep(uT + 0.25, uT + 0.85, dBlur) * smoothstep(uT + 0.15, uT + 0.45, d) * uPhiMax);
          // body factor: is this part of a large body of water or a droplet / thin jet? Measured a short step
          // INWARD from here, so a big body keeps full depth right up to its outline (no tapering toward a
          // centre ridge), while a jet/droplet — where the inward step lands in air — stays round.
          // inward direction from a SMOOTHED density (mip 2): the raw gradient points randomly between particles
          // inside the body, which made the sampled body factor — and so the extrusion depth — jitter per
          // particle and dimple the front face (the 'bubbly' honeycomb).
          vec2 e2 = uTexel * 4.0;
          vec2 gB = vec2(textureLod(tDens, vUv + vec2(e2.x, 0.0), 2.0).r - textureLod(tDens, vUv - vec2(e2.x, 0.0), 2.0).r,
                         textureLod(tDens, vUv + vec2(0.0, e2.y), 2.0).r - textureLod(tDens, vUv - vec2(0.0, e2.y), 2.0).r);
          float gBl = length(gB);
          vec2 inward = gBl > 1e-4 ? gB / gBl : vec2(0.0);
          float bHere = textureLod(tDens, vUv, uBulkLod).r / uI;
          float bIn = textureLod(tDens, vUv + inward * (0.22 / uBSize), uBulkLod).r / uI;
          // ...but only if this spot is itself reasonably wet: an edge of a real body still has ~half the bulk
          // density, a spray droplet beside the body has far less (stops spray being promoted to full depth)
          // thresholds sit well below the body's average density (~1.6–1.8) so a body saturates to full depth
          float body = smoothstep(0.6, 1.25, min(max(bHere, bIn), bHere * 2.0));
          gl_FragColor = vec4(phi / uPhiMax * 0.5 + 0.5, body, 0.0, 1.0);
        }`,
      depthTest: false, depthWrite: false,
    });
    {
      const tri = new THREE.BufferGeometry();
      tri.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
      tri.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
      const m = new THREE.Mesh(tri, this.sdfMat);
      m.frustumCulled = false;
      this.sdfScene = new THREE.Scene();
      this.sdfScene.add(m);
    }

    // ---- raymarch composite
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        tScene: { value: null }, tDepth: { value: null }, tDens: { value: this.densRT.texture }, tSdf: { value: this.sdfRT.texture },
        tEnv: { value: o.envMap }, tNoise: { value: o.noiseTex },
        uInvProj: { value: new THREE.Matrix4() }, uCamToWorld: { value: new THREE.Matrix4() }, uViewProj: { value: new THREE.Matrix4() },
        uNear: { value: 1 }, uFar: { value: 100 }, uTime: { value: 0 }, uRes: { value: new THREE.Vector2() },
        uB0: { value: new THREE.Vector2(b.x0, b.y0) }, uBSize: { value: new THREE.Vector2(this.bw, this.bh) },
        uTexel: { value: new THREE.Vector2(1 / tw, 1 / th) },
        uZc: { value: o.zCenter }, uH: { value: o.halfDepth }, uT: { value: T }, uI: { value: this.intensity },
        uPhiMax: { value: PHI_MAX }, uBevel: { value: o.bevel }, uDropH: { value: o.dropHalfDepth },
        // milestone 2 (thickness-from-density shape) — kept as a mode for comparison
        uRipple: { value: o.ripple }, uPixAng: { value: 0.001 },
        uRough: { value: 0.12 }, uSpecK: { value: 0.6 }, uReflK: { value: 1 }, // water look (roughness / highlight / reflection)
        uShape: { value: 0 }, uRim: { value: 1.4 }, uAlpha: { value: (0.474 * R) / Math.sqrt(1 - T) }, uBulkLod: { value: Math.min(3.3, this.maxLod) },
        uAbsorb: { value: o.absorb }, uScatter: { value: o.scatter }, uSun: { value: o.sunDir },
        uDebug: { value: 0 },
        uFlatten: { value: o.flatten }, uFresnelMax: { value: o.fresnelMax }, uReflTint: { value: o.reflTint },
      },
      defines: { STEPS: o.steps },
      vertexShader: fsVert,
      fragmentShader: /* glsl */ `
        #include <packing>
        uniform sampler2D tScene, tDepth, tDens, tSdf, tEnv, tNoise;
        uniform mat4 uInvProj, uCamToWorld, uViewProj;
        uniform float uPixAng, uRough, uSpecK, uReflK;
        uniform float uNear, uFar, uTime, uZc, uH, uT, uI, uPhiMax, uBevel, uDropH, uDebug, uFlatten, uFresnelMax, uShape, uRim, uAlpha, uBulkLod, uRipple;
        uniform vec3 uReflTint;
        uniform vec2 uRes, uB0, uBSize, uTexel;
        uniform vec3 uAbsorb, uScatter, uSun;
        varying vec2 vUv;

        vec2 toUv(vec2 p){ return (p - uB0) / uBSize; }
        float dens(vec2 uv){ return texture2D(tDens, uv).r / uI; }

        // Milestone 2 shape: half thickness straight from density (bodies taper to a ridge at the slab centre)
        float thickDensity(vec2 uv){
          float d = dens(uv), s = max(d - uT, 0.0);
          if (s <= 0.0) return 0.0;
          float bulk = textureLod(tDens, uv, uBulkLod).r / uI;
          float hDrop = uAlpha * sqrt(s);
          float hBulk = uH * sqrt(clamp(s / max(uRim, 1e-3), 0.0, 1.0));
          return min(uH, mix(hDrop, hBulk, smoothstep(0.7, 1.9, bulk)));
        }
        // Rounded extrusion of the 2D water outline (negative inside). Hl = local half depth.
        float sdf3(vec3 p, out float Hl){
          if (uShape > 0.5) { Hl = thickDensity(toUv(p.xy)); return abs(p.z - uZc) - Hl; }
          vec2 s = texture2D(tSdf, toUv(p.xy)).rg;
          float phi = (s.r * 2.0 - 1.0) * uPhiMax;
          Hl = mix(uDropH, uH, s.g);
          float rr = min(uBevel, Hl * 0.9);
          vec2 w = vec2(rr - phi, abs(p.z - uZc) - (Hl - rr));
          return min(max(w.x, w.y), 0.0) + length(max(w, 0.0)) - rr;
        }
        float sdf3(vec3 p){ float h; return sdf3(p, h); }

        vec2 envUv(vec3 d){ return vec2(atan(d.z, d.x) * 0.1591549 + 0.5, asin(clamp(d.y, -1.0, 1.0)) * 0.3183099 + 0.5); }
        vec2 project(vec3 p){ vec4 c = uViewProj * vec4(p, 1.0); return c.xy / c.w * 0.5 + 0.5; }
        float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
        // roughness: frosted refraction (jittered taps around the refracted sample) ...
        vec3 sceneBlur(vec2 uv, float r){
          vec3 c = texture2D(tScene, uv).rgb;
          if (r < 1e-4) return c;
          float a = ign(gl_FragCoord.xy) * 6.2832;
          for (int i = 0; i < 6; i++) { float t = a + float(i) * 1.0472; c += texture2D(tScene, clamp(uv + vec2(cos(t), sin(t)) * r * (0.4 + 0.1 * float(i)), vec2(0.001), vec2(0.999))).rgb; }
          return c / 7.0;
        }
        // ... and blurred environment reflection (jittered directions around the mirror direction)
        vec3 envBlur(vec3 d, float r){
          vec3 c = min(texture2D(tEnv, envUv(d)).rgb, vec3(1.2));
          if (r < 1e-3) return c;
          float a = ign(gl_FragCoord.yx) * 6.2832;
          vec3 t1 = normalize(cross(d, abs(d.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0))), t2 = cross(d, t1);
          for (int i = 0; i < 4; i++) { float t = a + float(i) * 1.5708; c += min(texture2D(tEnv, envUv(normalize(d + (t1 * cos(t) + t2 * sin(t)) * r))).rgb, vec3(1.2)); }
          return c / 5.0;
        }

        void main(){
          vec3 base = texture2D(tScene, vUv).rgb;
          vec4 v = uInvProj * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
          vec3 dirV = normalize(v.xyz / v.w);
          vec3 rd = normalize(mat3(uCamToWorld) * dirV);
          vec3 ro = uCamToWorld[3].xyz;
          float sceneT = -perspectiveDepthToViewZ(texture2D(tDepth, vUv).x, uNear, uFar) / max(-dirV.z, 1e-4);

          // clip ray to the slab box
          vec3 bmin = vec3(uB0, uZc - uH), bmax = vec3(uB0 + uBSize, uZc + uH);
          vec3 inv = 1.0 / rd;
          vec3 ta = (bmin - ro) * inv, tb = (bmax - ro) * inv;
          vec3 tmn = min(ta, tb), tmx = max(ta, tb);
          float t0 = max(max(tmn.x, tmn.y), max(tmn.z, 0.0));
          float t1 = min(min(tmx.x, tmx.y), min(tmx.z, sceneT));
          if (t1 <= t0) { gl_FragColor = vec4(base, 1.0);
            #include <colorspace_fragment>
            return; }

          // cheap early out: no water anywhere near this ray's footprint
          vec3 pa = ro + rd * t0, pb = ro + rd * t1;
          float probe = max(max(textureLod(tDens, toUv(pa.xy), 2.0).r, textureLod(tDens, toUv(pb.xy), 2.0).r),
                            textureLod(tDens, toUv(0.5 * (pa.xy + pb.xy)), 2.0).r) / uI;
          if (probe < uT * 0.15) { gl_FragColor = vec4(base, 1.0);
            #include <colorspace_fragment>
            return; }
          if (uDebug > 1.5 && uDebug < 2.5) { // field debug: R = distance-to-edge (0..phiMax), G = body factor, B = raw density/3
            vec2 uvq = toUv(0.5 * (pa.xy + pb.xy)); vec2 sd = texture2D(tSdf, uvq).rg;
            gl_FragColor = vec4(clamp((sd.r * 2.0 - 1.0), 0.0, 1.0), sd.g, dens(uvq) / 3.0, 1.0); return; }
          if (uDebug > 0.5 && uDebug < 1.5) { gl_FragColor = vec4(mix(base, vec3(probe * 0.3, 0.0, 0.0), 0.7), 1.0); return; }

          // SDF-guided march: steps shrink near the surface, never exceed the uniform step (robust to the
          // approximate distance), then bisection on the sign.
          float dtMax = (t1 - t0) / float(STEPS);
          float t = t0 + dtMax * 0.25 * ign(gl_FragCoord.xy), tPrev = t0, tHit = -1.0, dHit = 0.0;
          float dMin = 1e9, tMin = t0, cover = 1.0;
          for (int i = 0; i < STEPS * 2; i++) {
            float d = sdf3(ro + rd * t);
            if (d < 0.002) { tHit = t; dHit = d; break; }
            float pix = t * uPixAng;
            if (d / pix < dMin) { dMin = d / pix; tMin = t; }
            tPrev = t;
            t += clamp(d * 0.9, 0.004, dtMax);
            if (t > t1) break;
          }
          if (tHit < 0.0) {
            // anti-aliasing: a ray that passed within ~1 pixel of the surface gets partial coverage
            if (dMin >= 1.0) { gl_FragColor = vec4(base, 1.0);
              #include <colorspace_fragment>
              return; }
            cover = 1.0 - dMin; tHit = tMin; dHit = 0.0;
          }
          if (dHit < 0.0) {
            float lo = tPrev, hi = tHit;
            for (int i = 0; i < 4; i++) { float m = 0.5 * (lo + hi); if (sdf3(ro + rd * m) < 0.0) hi = m; else lo = m; }
            tHit = hi;
          }
          vec3 ph = ro + rd * tHit;
          vec2 uvh = toUv(ph.xy);
          float Hl; sdf3(ph, Hl);

          // normal = gradient of the 3D SDF
          float ex = uTexel.x * uBSize.x * 1.5, ey = uTexel.y * uBSize.y * 1.5, ez = 0.01;
          vec3 n = normalize(vec3(
            sdf3(ph + vec3(ex, 0.0, 0.0)) - sdf3(ph - vec3(ex, 0.0, 0.0)),
            sdf3(ph + vec3(0.0, ey, 0.0)) - sdf3(ph - vec3(0.0, ey, 0.0)),
            (sdf3(ph + vec3(0.0, 0.0, ez)) - sdf3(ph - vec3(0.0, 0.0, ez))) * (ex / ez)));
          float sz = sign(ph.z - uZc); if (sz == 0.0) sz = 1.0;
          // animated micro-ripples on the flat faces
          vec2 nuv = ph.xy * 0.18;
          vec2 rip = texture2D(tNoise, nuv + vec2(uTime * 0.03, uTime * 0.05)).rg + texture2D(tNoise, nuv * 1.9 - vec2(uTime * 0.04, uTime * 0.02)).rg - 1.0;
          n = normalize(n + vec3(rip * uRipple, 0.0) * abs(n.z));
          if (uDebug > 2.5) n = vec3(0.0, 0.0, sz); // debug: flat normal

          // distance travelled inside the water: to the opposite face or the scene, whichever is first
          float tExit = abs(rd.z) > 1e-4 ? (uZc - sz * Hl - ph.z) / rd.z : 1e3;
          if (tExit <= 0.0) tExit = 2.0 * Hl;
          float L = clamp(min(tExit, sceneT - tHit), 0.0, 2.0 * uH + 0.5);

          // refraction — sample the scene where the bent ray lands
          vec3 rr = refract(rd, n, 1.0 / 1.33);
          vec3 q = ph + rr * min(L, 0.8);
          vec2 ruv = clamp(project(q), vec2(0.001), vec2(0.999));
          vec3 refr = sceneBlur(ruv, uRough * uRough * 0.035);
          vec3 trans = exp(-uAbsorb * L);
          vec3 col = refr * trans + uScatter * (1.0 - trans.g);

          // reflection (capped Fresnel; normal slightly pulled to the face so bevels don't ring)
          vec3 ns = normalize(mix(n, vec3(0.0, 0.0, sz), uFlatten * abs(n.z)));
          float cosS = clamp(dot(-rd, ns), 0.0, 1.0);
          float F = min(0.02 + 0.98 * pow(1.0 - cosS, 5.0), uFresnelMax) * uReflK;
          vec3 refl = envBlur(reflect(rd, ns), uRough * 0.6) * uReflTint;
          col = mix(col, refl, clamp(F, 0.0, 1.0));
          // rougher = wider, dimmer highlight
          float spec = pow(max(dot(reflect(rd, ns), uSun), 0.0), 2.0 / (uRough * uRough + 0.002));
          col += spec * vec3(1.0, 0.97, 0.9) * uSpecK * (1.0 - 0.7 * uRough);

          // foam only for genuinely fast flow (jet impact, drain rush), strongest near the free surface
          vec4 dd = texture2D(tDens, uvh);
          float spd = dd.g / max(dd.r, 1e-4);
          float surf = 1.0 - smoothstep(uT, uT + 0.8, dd.r / uI);
          float foam = smoothstep(4.0, 8.0, spd) * (0.15 + 0.85 * surf);
          col = mix(col, vec3(0.9, 0.96, 1.0), foam * 0.3);

          gl_FragColor = vec4(mix(base, col, cover), 1.0);
          #include <colorspace_fragment>
        }`,
      depthTest: false,
      depthWrite: false,
    });
    const tri = new THREE.BufferGeometry();
    tri.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    tri.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
    this.quad = new THREE.Mesh(tri, this.mat);
    this.quad.frustumCulled = false;
    this.compScene = new THREE.Scene();
    this.compScene.add(this.quad);
    this.setSize(1, 1);
  }

  setSize(w, h) {
    const pr = this.renderer.getPixelRatio(), W = Math.max(1, Math.floor(w * pr)), H = Math.max(1, Math.floor(h * pr));
    this.sceneRT?.dispose();
    const depth = new THREE.DepthTexture(W, H);
    depth.type = THREE.UnsignedIntType;
    this.sceneRT = new THREE.WebGLRenderTarget(W, H, { depthTexture: depth, depthBuffer: true });
    this.sceneRT.texture.colorSpace = THREE.SRGBColorSpace;
    const u = this.mat.uniforms;
    u.tScene.value = this.sceneRT.texture;
    u.tDepth.value = depth;
    u.uRes.value.set(W, H);
    u.uPixAng.value = (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2)) / H; // world size of a pixel per unit distance
  }

  // Set filler rectangle i (world units). Pass null to hide it.
  setFiller(i, rect) {
    let m = this.fillers[i];
    if (!m) { m = this.fillers[i] = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.fillMat); m.frustumCulled = false; this.splatScene.add(m); }
    if (!rect || rect.y1 <= rect.y0 || rect.x1 <= rect.x0) { m.visible = false; return; }
    m.visible = true;
    m.position.set((rect.x0 + rect.x1) / 2, (rect.y0 + rect.y1) / 2, 0);
    m.scale.set(rect.x1 - rect.x0, rect.y1 - rect.y0, 1);
    m.rotation.z = rect.angle || 0;
  }

  update(sim, time) {
    const n = sim.count, p = this.pos, v = this.vel;
    for (let i = 0; i < n; i++) {
      p[3 * i] = sim.px[i]; p[3 * i + 1] = sim.py[i]; p[3 * i + 2] = 0;
      v[2 * i] = sim.vx[i]; v[2 * i + 1] = sim.vy[i];
    }
    const g = this.points.geometry;
    g.setDrawRange(0, n);
    for (const [name, k] of [['position', 3], ['aVel', 2]]) {
      const a = g.attributes[name];
      a.needsUpdate = true; a.clearUpdateRanges?.(); a.addUpdateRange?.(0, n * k);
    }
    const cam = this.camera, u = this.mat.uniforms;
    cam.updateMatrixWorld();
    u.uInvProj.value.copy(cam.projectionMatrixInverse);
    u.uCamToWorld.value.copy(cam.matrixWorld);
    u.uViewProj.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    u.uNear.value = cam.near; u.uFar.value = cam.far;
    u.uTime.value = time;
  }

  render(scene) {
    const r = this.renderer;
    r.setRenderTarget(this.sceneRT);
    r.render(scene, this.camera);
    const cc = r.getClearColor(new THREE.Color()), ca = r.getClearAlpha();
    r.setClearColor(0x000000, 0);
    r.setRenderTarget(this.densRT);
    r.clear(true, false, false);
    r.render(this.splatScene, this.splatCam); // mipmaps regenerate automatically
    r.setRenderTarget(this.sdfRT);
    r.render(this.sdfScene, this.quadCam); // density -> distance-to-edge (+ body/spray factor)
    r.setClearColor(cc, ca);
    r.setRenderTarget(null);
    r.render(this.compScene, this.quadCam);
  }
}
