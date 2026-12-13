# Guide: command-line tool

Read by the worker (Build) and the judge (Check), so both work to the same standard.

## Build (worker)

- A clear --help, exit code 0 on success and non-zero on failure, and errors on stderr that say what to fix.
- Read credentials from the environment or a config file; never print or log them.
- Destructive operations confirm first or offer --dry-run; write files so a failure half way leaves the old file intact.
- Offer machine-readable output (for example --json) where the spec asks for it.
- Maintainable and extensible: split the code into modules with one job each and clear interfaces between them, keep tuning values and settings in one place, and avoid hidden shared state, so the next feature touches few files and each part can be tested on its own.
- Tests: write them so each part can run on its own (it sets up what it needs, and the test command takes a part's name), so a fix reruns only the failing part; run the whole suite once before you call it done.

## Check (judge)

Run it in the shell as its user would, starting from its README or --help.

- Commands do what their help says, with the documented options, and exit 0 on success and non-zero on failure.
- Bad input: missing arguments, wrong types, and files that do not exist or cannot be read fail with a message that says what to fix, not a stack trace.
- Data: it changes only what it says it will; a failure half way leaves nothing broken or lost; a dry run or confirmation exists where the spec asks.
- Secrets: credentials are never printed, logged, or written into files it creates.
- Output: readable for a person, and machine-readable where the spec asks for JSON or similar.
