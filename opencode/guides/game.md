# Guide: game

Read by the worker (Build) and the judge (Check), so both work to the same standard.

## Build (worker)

- Input: decide once, in one place, what each input does and how the game's directions and coordinates map to what the player sees, and use that everywhere input, game state and drawing meet. Check the whole chain in a test that uses the game's real view (its camera or screen transform), not a formula you re-derive: apply an input, step the game, and assert where things end up on screen.
- Time: in a real-time game every movement, timer and effect scales by the frame time, with large frame gaps clamped, so it plays the same at 60 and 144 frames per second.
- Tune for the player: set pace and difficulty from what a player would experience (how long a round takes, how fast things move on screen, how much time there is to react), not only from tests passing.
- Keep the loop whole: start, play, win, lose and restart work at the end of every milestone.
- Budget: reuse what you can, and create nothing inside the frame loop.
- Maintainable and extensible: split the code into modules with one job each and clear interfaces between them, keep tuning values and settings in one place, and avoid hidden shared state, so the next feature touches few files and each part can be tested on its own.
- Tests: write them so each part can run on its own (it sets up what it needs, and the test command takes a part's name), so a fix reruns only the failing part; run the whole suite once before you call it done.

## Check (judge)

Play it the way a player would, with the real keys, mouse or touch, and watch the screen.

- Input first: try each input on its own and look: see it on the screen (a screenshot before and after), not a value read from the game's state. What happens on screen matches what the input says (its label, the help screen, the spec): a direction moves things that way as the player sees it, a click acts on what is under the pointer, a key shown on screen does what it is shown doing. A script written from the code shares the code's mistakes, so check each input by eye before you automate anything.
- Feel: responses arrive when the player acts, at a pace the player can follow; no sudden jumps, a view that loses what the player controls, or things that pass through each other when they should not.
- The loop: start, play a full round, win, lose, restart. Scores, timers, turns and lives count what the rules say; anything the game saves survives a reload.
- Challenge: the game asks something of the player. If it can be won without trying, or lost without the player doing anything wrong, report it.
- Look: what the spec asks for is on screen and readable at the default window size; nothing flickers, vanishes, or draws over something it should not.
- Speed: a real-time game keeps its frame rate in the busiest moment, not only on the start screen.
