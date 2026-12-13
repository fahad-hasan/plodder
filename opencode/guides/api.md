# Guide: API

Read by the worker (Build) and the judge (Check), so both work to the same standard.

## Build (worker)

- Authenticate every endpoint that is not public, and on every record access check that the record belongs to the caller (or their role allows it).
- Return explicit response shapes with only the fields the caller may see, never whole database rows.
- Validate input at the edge and answer bad input with a clear 4xx; never send stack traces or internal errors to the client.
- Read secrets from the environment and never log them.
- Test each endpoint with no credentials and with another user's credentials, as well as the happy path.
- Maintainable and extensible: split the code into modules with one job each and clear interfaces between them, keep tuning values and settings in one place, and avoid hidden shared state, so the next feature touches few files and each part can be tested on its own.
- Tests: write them so each part can run on its own (it sets up what it needs, and the test command takes a part's name), so a fix reruns only the failing part; run the whole suite once before you call it done.

## Check (judge)

Call it the way its clients would (curl, Invoke-RestMethod or a script), as each role the spec names and as an outsider with no credentials.

- Who is asking: every endpoint that is not public refuses a request with no credentials, wrong credentials, or an expired token.
- Who may see what: with one user's credentials, ask for another user's records and accounts by id. Any success is a critical.
- What comes back: responses carry only what the caller should see (no password hashes, secrets, internal fields, or other users' data).
- Bad input: wrong types, missing fields, huge values and odd characters get a clear 4xx error, never a 500, a crash or a stack trace.
- Contract: endpoints, fields and status codes match what the spec and README say.
- Secrets: none in responses, logs, error messages, or files in the project.
