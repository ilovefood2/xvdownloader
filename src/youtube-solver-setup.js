"use strict";

// EJS 0.9 exposes its bundled dependencies through a CommonJS-shaped loader.
const solverModules = globalThis.lib.lib;
globalThis.require = (name) => {
  if (!Object.hasOwn(solverModules, name)) {
    throw new Error("Unsupported YouTube solver module: " + name);
  }
  return solverModules[name];
};

// The solver prepends an environment shim to the player that assigns
// `globalThis.location = new URL(…youtube.com…)`. Under Node/Deno that just
// defines a global, but here `globalThis` is the sandbox frame's window, so the
// assignment *navigates the frame away*: the first solve still answers, then the
// sandbox unloads with its MessagePort and every later YouTube download waits
// on a dead channel. Redirect that write to an inert property. The core binds
// `meriyah` when its script loads, so this wrapper must be installed first.
if (solverModules.meriyah && typeof solverModules.meriyah.parse === "function") {
  const parse = solverModules.meriyah.parse;
  solverModules.meriyah = {
    ...solverModules.meriyah,
    parse(code, options) {
      if (typeof code === "string") {
        code = code.replace(/\bglobalThis\.location\s*=/g, "globalThis.__xvdSolverLocation =");
      }
      return parse.call(this, code, options);
    },
  };
}
