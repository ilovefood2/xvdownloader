import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const context = vm.createContext({ URL });
const load = (path) => vm.runInContext(
  fs.readFileSync(new URL(path, import.meta.url), "utf8"),
  context,
  { filename: path }
);

load("../vendor/ejs/yt.solver.lib.min.js");
load("../src/youtube-solver-setup.js");
load("../vendor/ejs/yt.solver.core.min.js");
assert.equal(typeof context.jsc.default, "function");
assert.throws(() => context.require("fs"), /Unsupported YouTube solver module/);

const ast = context.require("meriyah").parse("globalThis.location = new URL('https://www.youtube.com');");
assert.equal(ast.body[0].expression.left.property.name, "__xvdSolverLocation");

let listener;
const replies = [];
const port = { postMessage: (message) => replies.push(message), start() {} };
const parent = { postMessage() {} };
context.parent = parent;
context.window = { addEventListener: (_type, callback) => { listener = callback; } };
context.jsc = {
  default(request) {
    assert.equal(request.type, "player");
    assert.equal(request.player, "test player");
    return { responses: [{ data: {} }, { data: {} }] };
  },
};
load("../src/youtube-solver-channel-v2.js");
const channel = "XVD_YOUTUBE_SOLVER";
listener({ source: parent, data: { channel, type: "connect", requestId: "connect" }, ports: [port] });
for (const data of [
  { type: "start", chunkCount: 1 },
  { type: "chunk", index: 0, chunk: "test player" },
  { type: "run" },
]) {
  port.onmessage({ data: { channel, requestId: "test", ...data } });
}
assert.deepEqual(replies.map((reply) => reply.type), ["connected", "started", "chunk", "result"]);
assert.equal(replies.at(-1).requestId, "test");

console.log("YouTube resolver loading, navigation guard, and channel integration: ok");
