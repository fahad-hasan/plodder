# Guide: API

The harness gives the Build part to the agents that build and the Check part to the agents that check, so both work to the same standard.

## Build

- If the spec has users or keys: every endpoint needs credentials except those the README lists as open (sign-up, sign-in, health), and every record access checks that the record belongs to the caller (or their role allows it).
- Return explicit response shapes with only the fields the caller may see, never whole database rows.
- Validate every request's input before using it, including a size limit, and answer bad input with a clear 4xx; never send stack traces or internal errors to the client.
- Read secrets from the environment and never log them.
- Test each endpoint with no credentials and with another user's credentials, as well as the happy path.
- README: how to start it, every endpoint, and how to get two test users (sign-up or seeded accounts).
- New code: modules with one job each and clear interfaces between them, tuning values and settings in one place, no hidden shared state, so the next feature touches few files. Do not restructure code that already works unless the operator explicitly asks for it.
- Tests you write: one test file per module or feature, each setting up what it needs, so one file runs alone with the test runner's own filter. While fixing, rerun only that file; run the whole suite before you call it done.

## Check

Call it the way its clients would (curl.exe -i or a script; a 4xx reply is an answer, not a crash), as each role the spec names and as an outsider with no credentials. Start it and get users the way its README says.

- Who is asking: every endpoint the README does not list as open refuses a request with no credentials or wrong credentials.
- Who may see what: sign up two users (or use the README's accounts); with one user's credentials, ask for the other's records and accounts by id. Any success is a critical.
- What comes back: responses carry only what the caller should see (no password hashes, secrets, internal fields, or other users' data).
- Bad input: wrong types, missing fields, a 1 MB string and odd characters get a clear 4xx error, never a 500, a crash or a stack trace.
- Contract: endpoints, fields and status codes match what the spec and README say.
- Secrets: none in responses, logs, error messages or source files.
