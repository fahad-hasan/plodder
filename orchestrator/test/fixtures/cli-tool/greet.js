// A tiny CLI for the acceptance tests: greets a name, or prints usage and exits 2.
const name = process.argv[2];
if (!name) { console.error("usage: node greet.js <name>"); process.exit(2); }
console.log(`Hello, ${name}!`);
