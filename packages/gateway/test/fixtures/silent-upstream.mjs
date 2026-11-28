#!/usr/bin/env node
// A server that starts and never speaks. Not hypothetical: a server waiting on
// a credential prompt, a wrong command that happens to exist, a container
// still pulling. Startup used to wait on it with no message naming it.
setInterval(() => undefined, 1000);

// It never answers, but it does leave when its stdin closes, as most servers
// do. Without this it outlived every test run: the SDK only signals the child
// a couple of seconds after closing the pipe, on an unref'd timer, so a test
// worker that exited sooner left it running forever under PID 1. The pipe also
// closes when the parent dies, so this covers a killed or timed-out worker too.
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
