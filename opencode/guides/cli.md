# Guide: command-line tool

The harness gives the Build part to the agents that build and the Check part to the agents that check, so both work to the same standard.

## Build

- --help lists every command and option, one line each, with one example; exit code 0 on success and non-zero on failure; errors go to stderr and say what to fix.
- If it uses credentials: read them from the environment or a config file; never print or log them.
- A command that deletes or overwrites the user's data asks first and takes --yes to skip the question; when its input is not a terminal it stops with an error naming --yes instead of waiting. Write files so a failure half way leaves the old file intact.
- New code: modules with one job each and clear interfaces between them, tuning values and settings in one place, no hidden shared state, so the next feature touches few files. Do not restructure code that already works unless the operator explicitly asks for it.
- Tests you write: one test file per module or feature, each setting up what it needs, so one file runs alone with the test runner's own filter. While fixing, rerun only that file; run the whole suite before you call it done.

## Check

Run it in the shell as its user would, starting from its README or --help.

- Commands do what their help says, with the documented options; exit 0 on success and non-zero on failure (check $LASTEXITCODE); errors go to stderr.
- Bad input: missing arguments, wrong types, and files that do not exist or cannot be read fail with a message that says what to fix, not a stack trace.
- Data: it changes only what it says it will; a failure half way (for example, point it at a read-only target) leaves nothing broken or lost; a command that deletes or overwrites asks first or has --yes, and does not hang when run from a script.
- Secrets: credentials are never printed, logged, or written into files it creates.
- Output: labelled for a person, no raw object dumps, and machine-readable where the spec asks for JSON or similar.
