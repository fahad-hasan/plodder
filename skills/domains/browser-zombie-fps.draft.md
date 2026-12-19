# Browser zombie FPS

**Main job:** put the player in a small indoor first-person space, have waves of zombies chase and infect them, and let them fight through escalating pressure to a final boss. The player should feel tense, cornered-then-triumphant in a short play session (roughly 5–15 minutes).

## Features
- **Essential:** first-person mouse-look and WASD movement that feels native (pointer lock, smooth camera); shooting with clear hit feedback (muzzle flash, zombie hit/death reaction); indoor multi-room environment the player can navigate; zombies that spawn and run toward the player; infection that damages the player when zombies reach them; visible health bar; defined lose condition (health zero after repeated infections); a boss zombie that is visibly tougher and ends the game when killed; win state after the boss dies; shooting, ambient and zombie sounds; a start screen (also needed because browsers require a click to capture the mouse) and a restart-after-death flow.
- **Common:** escalating waves (more/faster zombies over time); reload with limited ammo plus ammo pickups; health pickups; pause/resume that safely re-captures the mouse; simple score or timer at the end screen; damage feedback (screen flash, sound) when the player is infected.
- **Nice to have:** multiple weapons; zombie variety (fast/weak vs slow/tanky); minimap or objective hints; kill/score tracking across runs.

## When it goes wrong, users notice
- Mouse look that stutters, snaps, or silently dies after pressing Escape (browsers block immediate re-lock — the game must recover with a click and tell the player).
- Zombies that get stuck on walls/doors or never reach the player, or that spawn inside the player's face.
- No feedback when a hit lands or when the player is damaged, making infection feel unfair or invisible.
- Performance drops when many zombies are alive (browser games commonly die here without pooling/culling).
- Boss that is just a big normal zombie, or a fight with no visible health/progress so killing it feels arbitrary.
- Sounds that fire out of sync, overlap into noise, or fail to start until the first click.

## Quality bar
Runs smoothly with a full swarm on screen; every shot and every infection has immediate audio-visual feedback; controls are responsive from the first second after clicking play; the death and victory screens are clear and restart works every time; the whole experience is completable start-to-boss in one sitting without instructions beyond a short on-screen control guide.
