# Requirements and tasks

Use the answers below (where nobody answered, your recommendation stands).

1. **Requirements** R1, R2, ...: each says what the user can do or see, concretely enough to test. Cover every must
   feature, the should features a user of this request would miss, and the pitfalls that apply. Fit the request's
   size: for a "small" or "simple" product or a script, other shoulds become assumptions or out of scope. Name numbers where they matter (limits, sizes, timings, counts).
   Pick the check that can prove it: `unit` (a test of a function), `ui` (a script drives the running product:
   keys, clicks, requests, commands), `screenshot` (a picture someone looks at, for looks only), `build` (the
   product builds and starts), `manual` (only when nothing else can check it). Prefer unit and ui.
   **Quality.** For a polished product, turn the brief's quality bar into requirements: what it must look like,
   naming the concrete elements (checked by `screenshot`), and performance with a number where it matters (for
   example a response time or a frame rate, checked by a `ui` script that measures it). Put the brief's build techniques into the goals
   of the tasks that need them, so the worker knows how, not only what.
2. **Assumptions**: every default you picked, including the answers nobody gave. **Out of scope**: the wont list.
   **Risks**: what is most likely to go wrong in this build.
3. **Contracts**: when one task makes something another task uses (a function signature, a data shape, a state
   object, a file format, an event), write it down with exact names and fields, the task that owns it and the tasks
   that use it. Users must depend on the owner. This is how separate workers agree without seeing each other's code.
4. **Tasks**: follow the task rules from your instructions. Every task lists the requirement ids it `covers`; every
   must requirement is covered. Put the wiring of the whole product in a late task whose test checks the parts
   working together (the product runs and its main flow works), and give it the contracts it relies on.
   A task's goal names every concrete behaviour from its requirements, so its test can check each one.
5. **Changes to existing code.** Read the files involved before writing requirements. A bug fix: one fix and one
   regression test per bug, nothing more. Fix the cause and make the value true: a value shown in seconds must really
   be seconds; never tune a number so it merely looks plausible. A refactor that must keep behaviour: task t1 pins today's behaviour with
   characterization tests (record outputs for fixed inputs, such as a function's result for a fixed list of inputs, or
   a file the program writes for a fixed input) before any code moves, and every later task depends on it; list every value to move by
   reading the code, not from memory.
