# Guide: game

The harness gives the Build part to the agents that build and the Check part to the agents that check, so both work to the same standard.

## Build

- Directions: one module says what each input does and which way up, right and forward are on screen; input, movement and drawing all use it and none repeats a sign or axis.
- Test that through the game's real camera or screen transform: apply an input, step the game, and assert the on-screen position moved the way the input says (the right key gives a larger screen x).
- Time: in a real-time game everything runs on elapsed time (frame time or a fixed step), one frame's gap capped at about 0.1 s, so it plays the same at 60 and 144 frames per second.
- Tune by playing a round: a new player can react in time, and doing nothing does not win.
- Keep the loop whole: start, play, every ending the spec has, and restart work whenever you finish a milestone or task.
- Frame rate: do not allocate every frame (objects, arrays, geometry, materials, textures, page elements); make them once and reuse them.
- New code: modules with one job each and clear interfaces between them, tuning values and settings in one place, no hidden shared state, so the next feature touches few files. Do not restructure code that already works unless the operator explicitly asks for it.
- Tests you write: one test file per module or feature, each setting up what it needs, so one file runs alone with the test runner's own filter. While fixing, rerun only that file; run the whole suite before you call it done.
- Browser tests you write: launch the browser on the graphics card (`--ignore-gpu-blocklist --enable-gpu --use-angle=d3d11 --enable-unsafe-swiftshader`), not with `--use-angle=swiftshader`, which draws on the CPU and makes canvas and 3D tests several times slower.

## Check

Play it the way a player would, with the real keys, mouse or touch, and look at screenshots.

- Input first. For each input: screenshot, send that one real key, click or touch (hold a key about a second), screenshot again, read both, and say which way things moved on screen. That must match the input's label, help screen or spec: the right key moves things right as the player sees it, a click acts on what is under the pointer. Do not settle this from the game's state or code: they share the code's mistakes.
- Feel: take 3 to 5 screenshots 200 ms apart while holding an input: the controlled thing moves a little each shot, stays in view, and stops at solid things.
- The loop: start, play a round, reach each ending the spec has, restart. If you cannot reach an ending by playing, say so; that alone is not a bug. Scores, timers, turns and lives count what the rules say; anything the game saves survives a reload.
- Challenge: send no input for a round: it must not win. Play sensibly: it must not be lost in the first seconds. If either fails, report it as a major.
- Look: what the spec asks for is on screen and readable at the size it opens in; nothing flickers, vanishes, or draws over something it should not.
- Speed: count requestAnimationFrame calls for 2 s in the busiest moment and report the number.
