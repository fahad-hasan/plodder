# Domain brief: browser 3D arcade racing game (TypeScript + three.js)

## Core loop
The player drives a car around a closed circuit: accelerate, steer through corners, stay on the road, cross checkpoint gates, complete N laps as fast as possible, beat a stored best lap time. Between laps: countdown, HUD readouts (speed, lap, best lap), powerup pickups (nitro/slow-mo/shield-like boosts), wall/obstacle collisions that cost speed. Everything runs at a fixed physics tick (e.g. 1/120 s) inside a requestAnimationFrame render loop, frame-rate independent.

## Features
**Essential:** closed-loop track (centerline, gates, walls/barriers, kerbs); car physics (throttle/brake/reverse, speed-limited, frame-rate independent); steering with ramp-in/ramp-out and speed-sensitive lock; chase camera placed behind along -forward looking at the car; lap counting with checkpoint ordering; best-lap persistence (localStorage); HUD; collision response that costs speed without breaking control; countdown and finish screens.
**Common:** powerups/pickups; speed-based FOV kick; body bank/lean in turns; wheel roll animation; fog + sky + shadows; obstacle hazards; nitro boost with raised top speed; keyboard input (WASD/arrows).
**Nice to have:** gamepad support; multiple camera modes (hood/orbit); AI opponents; minimap; audio; drift/skid marks; replay.

## Common pitfalls
- **Steering sign vs. heading convention.** With forward = (sin(heading), cos(heading)), driver-left is d(forward)/d(heading), so heading INCREASING is a LEFT turn; converting a direction (dx, dz) to a heading is atan2(dx, dz), NOT atan2(dz, dx). Mixing conventions makes Left turn Right on screen, or spawns the car facing a wall. The convention must be documented once and every consumer (input mapping, mesh rotation.y, camera placement, movement along heading, spawn) checked against it.
- **Steering feels wrong if it snaps.** Keyboard steering must ramp in over ~100-400 ms (attack rate constant ~3-5/s exponential approach) and return to center at least as fast; a digital key that jumps to full lock makes every corner a series of taps. Full lock should be near-max (~0.8-1.0 rad equivalent) near standstill and taper to ~0.25-0.3 rad at top speed, or the car spins at speed.
- **Frame-rate dependence.** Any integration of heading += speed * steer / WHEELBASE * dt that is not dt-scaled, or camera lerp not done as 1 - exp(-rate*dt), makes behavior change with fps and produces NaNs on tab-switch spikes. dt must be clamped.
- **Wrong visual lean.** Body roll should lean the car OUTWARD in a turn (like real weight transfer); a banked-inward or zero-lean car reads as broken. Sign of roll must match the corrected steer convention; roll should scale with speed so a parked car does not tilt.
- **Camera fights the car.** Camera lag (exponential follow, rate ~3-6/s) tuned with handling, not after; camera must sit behind along -forward at fixed distance/height (~10-12 back, ~6 up), lookAt the car, never jitter or NaN.
- **Speed feel numbers.** Top speed ~40-60 world units/s reached from standstill in ~5-8 s of full throttle; braking notably stronger than acceleration; reverse a fraction of top speed. Too slow = bored player, too fast + full-lock steering = uncontrolably.
- **Untestable rendering logic.** Physics and camera math must be node-safe pure modules (no renderer/canvas imports in game/ or render math), or the steering bug has nothing to bite on.

## Quality bar
Users expect: the car turns exactly where the keys say from the camera view, first try; smooth steering at 60 and 144 fps; car spawns facing down-track; stable 60 fps; no NaN/explosions after tab-switch; HUD readable; best lap persists. A single inverted-input bug makes the game feel broken and unshippable.

## How it is built well
- Single source of truth for tuning (CONFIG); pure game modules (physics, laps, collision, flow) separated from three.js view modules; views driven from state each frame.
- Fixed-timestep physics accumulator with clamped max dt; exponential-decay lerps for camera/steer.
- three.js: PerspectiveCamera + chase cam as math-only class; directional light with modest shadow map (1024), fog to hide draw distance; flat-shaded low-poly primitives for a finished stylized look; one body subgroup for bank roll so wheels stay planted.
- Regression testing: vitest unit tests for physics invariants (bounds, ramp timing 100-400 ms, monotonic ramp, frame-rate equivalence 1/60 vs 1/600, fuzz for finiteness), plus player-perspective tests that assert screen-space behavior (e.g. dot(carForward, camera world +X) < 0 for a left turn) using a real THREE.PerspectiveCamera and the chase cam class, node-safe.

## How each feature is checked
- Physics: unit tests on stepCar (speed bounds, top-speed time, brake/reverse, steer ramp/release, dt equivalence, fuzz finiteness).
- Camera: unit tests on fovForSpeed and ChaseCam placement/decay; player-perspective dot-product assertions for turn direction.
- Track: spawn pose tests (car faces along track direction at spawn), gate crossing order via lap tests.
- Views: mesh update tests (position/rotation from state) where node-safe; build (tsc/vite) must pass.
- Whole game: npm test suite + npm run build green; laps/pickups/collisions/HUD covered by existing suites that must stay passing.
