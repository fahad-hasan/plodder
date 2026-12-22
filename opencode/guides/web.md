# Guide: web app

The harness gives the Build part to the agents that build and the Check part to the agents that check, so both work to the same standard.

## Build

Lines about accounts, sessions and stored data apply only when the product has them.

- Check permission on the server, on every request that reads or changes data; hiding a button in the page is not a check.
- Validate input on the server, show user text as text (escaped), use parameterised queries, and never show stack traces to the user.
- Keep secrets on the server (environment variables), never in client code or committed files.
- Sessions: http-only cookies (Secure when served over https); passwords stored only as a salted hash; requests that change data are refused from other sites (SameSite cookie or a token); signing out ends the session on the server.
- Every page shows its main action as a visible button or link; after a form, say what happened and where to go next; errors say what went wrong and how to fix it.
- README: how to start it, and how to get two test users (sign-up or seeded accounts).
- New code: modules with one job each and clear interfaces between them, tuning values and settings in one place, no hidden shared state, so the next feature touches few files. Do not restructure code that already works unless the operator explicitly asks for it.
- Tests you write: one test file per module or feature, each setting up what it needs, so one file runs alone with the test runner's own filter. While fixing, rerun only that file; run the whole suite before you call it done.
- Browser tests you write: launch the browser on the graphics card (`--ignore-gpu-blocklist --enable-gpu --use-angle=d3d11 --enable-unsafe-swiftshader`), not with `--use-angle=swiftshader`, which draws on the CPU and makes canvas and 3D tests several times slower.

## Check

Lines about accounts, sessions and stored data apply only when the product has them. Use it in the browser as each kind of user the spec names (for example a visitor or a signed-in user), and also as someone trying to get what they should not.

- Flows: every main task can be finished from start to end; steps that must happen in order cannot be skipped by opening a later URL or calling the API directly.
- Data between users: sign up two users (or use the README's accounts). Neither can see, change or delete the other's data by changing an id in a URL or a request. Any success is a critical.
- Input: the server rejects bad, missing and oversized input; text a user typed is shown as text, never run as script or HTML.
- Leaks: no keys, tokens, or other users' data in the page source, network responses, console, logs or error pages.
- Sessions: signing out ends access; protected pages and API calls fail when not signed in.
- Usability: a new user can tell what to do next; errors say what went wrong and how to fix it; if the spec mentions phones, nothing is cut off at 390 px wide.
