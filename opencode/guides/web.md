# Guide: web app

Read by the worker (Build) and the judge (Check), so both work to the same standard.

## Build (worker)

- Check permission on the server, on every request that reads or changes data; hiding a button in the page is not a check.
- Validate input on the server, show user text as text (escaped), and use parameterised queries.
- Keep secrets on the server (environment variables), never in client code or committed files.
- Sessions: secure, http-only cookies; signing out ends the session on the server.
- Every flow has a clear next step, and errors say what went wrong and how to fix it.
- Maintainable and extensible: split the code into modules with one job each and clear interfaces between them, keep tuning values and settings in one place, and avoid hidden shared state, so the next feature touches few files and each part can be tested on its own.
- Tests: write them so each part can run on its own (it sets up what it needs, and the test command takes a part's name), so a fix reruns only the failing part; run the whole suite once before you call it done.

## Check (judge)

Use it in the browser as each kind of user the spec names (a visitor, a signed-in user, an admin), and also as someone trying to get what they should not.

- Flows: every main task can be finished from start to end, and no step can be skipped by editing the URL, going back, or calling the page's API directly.
- Data between users: sign in as two users. Neither can see, change or delete the other's data by changing an id in a URL or a request.
- Input: the server rejects bad, missing and oversized input; text a user typed is shown as text, never run as script or HTML.
- Leaks: no keys, tokens, or other users' data in the page source, network responses, console, logs or error pages.
- Sessions: signing out ends access; protected pages and API calls fail when not signed in.
- Usability: a new user can tell what to do next; errors say what went wrong and how to fix it; it works at phone width if the spec mentions phones.
