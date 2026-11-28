# Real-Time 3D Water Simulation

[![Real-Time 3D Water Simulation](docs/thumbnail.png)](https://berkyesildurak.com/experiments/water-simulation)

Interactive particle liquid with raymarched metaball rendering.

A particle-based liquid. Blasting blocks reshapes the level, so the water finds a new path.

**Demo:** [Live demo scenes](https://berkyesildurak.com/experiments/water-simulation)

## Technical notes

**Libraries:** three.js 0.169, GLSL shaders, esbuild.

**Techniques**
- SPH-style particle solver (double density relaxation) with gravity, pressure and cohesion, and a spatial hash for neighbour search.
- Collisions against a signed distance field of the level, rebuilt when blocks are blasted.
- Particles are splatted into a 3D density field, and its isosurface is raymarched as metaballs and shaded with refraction, absorption and Fresnel reflections.
