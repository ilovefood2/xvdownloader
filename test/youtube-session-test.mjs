import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import fs from "node:fs";
import vm from "node:vm";

const helperSource = fs.readFileSync(new URL("../src/youtube-main-helper.js", import.meta.url), "utf8");
const backgroundSource = fs.readFileSync(new URL("../src/background.js", import.meta.url), "utf8");
const videoId = "wajzY3xuYV8";
const mobileContext = { client: { clientName: "MWEB", clientVersion: "test", visitorData: "anonymous" } };
const sessionContext = { client: { visitorData: "signed-in" }, user: { onBehalfOfUser: "page-1" } };
const playable = {
  playabilityStatus: { status: "OK" },
  streamingData: { formats: [{ url: "https://media.example.test/video.mp4", mimeType: "video/mp4", audioQuality: "medium" }] },
};

async function requestSession({ loggedIn = true, cookie = "SAPISID=fixture-cookie", status = 200, clientName = "MWEB" } = {}) {
  let listener;
  let finish;
  const result = new Promise((resolve) => { finish = resolve; });
  const requests = [];
  const config = {
    LOGGED_IN: loggedIn,
    INNERTUBE_CONTEXT: sessionContext,
    INNERTUBE_API_KEY: "public-key",
    SESSION_INDEX: 1,
  };
  const window = {
    location: { origin: "https://www.youtube.com" },
    ytcfg: { get: (key) => config[key] },
    addEventListener: (_type, callback) => { listener = callback; },
    postMessage: finish,
  };
  vm.runInNewContext(helperSource, {
    window, document: { cookie }, crypto: webcrypto, TextEncoder, structuredClone,
    AbortSignal, Uint8Array, Date: { now: () => 1700000000000 },
    fetch: async (url, options) => {
      requests.push({ url, options });
      return { ok: status === 200, status, json: async () => playable };
    },
  });
  listener({ source: window, data: {
    channel: "XVD_YOUTUBE_PAGE_HELPER", type: "request", action: "player", requestId: "test",
    playerRequest: { videoId, context: { client: { ...mobileContext.client, clientName } } },
  } });
  return { result: await result, requests };
}

const signedIn = await requestSession();
assert.equal(signedIn.result.type, "result");
assert.equal(signedIn.requests.length, 1);
const { url, options } = signedIn.requests[0];
assert.equal(url, "/youtubei/v1/player?prettyPrint=false&key=public-key");
assert.equal(options.credentials, "include");
assert.equal(options.headers["X-Goog-AuthUser"], "1");
assert.equal(options.headers["X-Goog-PageId"], "page-1");
assert.equal(options.headers["X-Goog-Visitor-Id"], "signed-in");
const hash = createHash("sha1").update("1700000000 fixture-cookie https://www.youtube.com").digest("hex");
assert.equal(options.headers.Authorization, `SAPISIDHASH 1700000000_${hash}`);
assert.equal(JSON.parse(options.body).context.client.clientName, "MWEB");
assert.equal(JSON.parse(options.body).context.client.visitorData, "signed-in");
assert.doesNotMatch(JSON.stringify(signedIn.result), /fixture-cookie|SAPISIDHASH/);
assert.equal((await requestSession({ cookie: "__Secure-3PAPISID=fixture-cookie" })).result.type, "result");

for (const [input, error] of [
  [{ loggedIn: false }, /Sign in to YouTube in this tab/],
  [{ cookie: "other=value" }, /session expired/],
  [{ clientName: "WEB" }, /Invalid YouTube session player request/],
]) {
  const rejected = await requestSession(input);
  assert.match(rejected.result.error, error);
  assert.equal(rejected.requests.length, 0);
}
assert.match((await requestSession({ status: 403 })).result.error, /signed-in player HTTP 403/);

async function resolve(anonymousStatus, sessionResponse = { ok: true, playerResponse: playable, context: sessionContext }) {
  const messages = [];
  const stages = [];
  const config = {
    INNERTUBE_CONTEXT: mobileContext,
    INNERTUBE_API_KEY: "public-key",
    INNERTUBE_CONTEXT_CLIENT_NAME: 2,
    INNERTUBE_CONTEXT_CLIENT_VERSION: "test",
    jsUrl: "/s/player/fixture/base.js",
  };
  const chrome = {
    declarativeNetRequest: { updateSessionRules: async () => {} },
    downloads: { onChanged: { addListener() {} } },
    runtime: { onMessage: { addListener() {} } },
    tabs: { sendMessage: async (tabId, message, options) => {
      messages.push({ tabId, message, options });
      return message.action === "player" ? sessionResponse : { ok: true, poToken: "fixture-token" };
    } },
  };
  const sandbox = vm.createContext({
    chrome, URL, URLSearchParams, AbortSignal, console,
    fetch: async (url, options) => {
      assert.equal(options.credentials, "omit");
      if (url.includes("/watch?")) return { ok: true, text: async () => `ytcfg.set(${JSON.stringify(config)});` };
      if (url.endsWith("base.js")) return { ok: true, text: async () => "signatureTimestamp:20000" };
      return { ok: true, json: async () => anonymousStatus === "OK" ? playable : {
        playabilityStatus: { status: anonymousStatus, reason: "Sign in to confirm you are not a bot" },
      } };
    },
  });
  vm.runInContext(backgroundSource, sandbox);
  try {
    return { media: await sandbox.resolveYouTubeMedia(videoId, 7, 3, (stage) => stages.push(stage)), messages, stages };
  } catch (error) {
    return { error: error.message, messages, stages };
  }
}

const retried = await resolve("LOGIN_REQUIRED");
assert.ok(retried.media?.url);
assert.deepEqual(retried.stages, ["Loading player...", "Using signed-in session...", "Getting token..."]);
assert.equal(retried.messages[0].message.action, "player");
assert.equal(retried.messages[0].tabId, 7);
assert.equal(retried.messages[0].options.frameId, 3);
assert.equal(retried.messages[1].message.contentBinding, "signed-in");
assert.equal(retried.messages[1].options.frameId, 3);
const anonymous = await resolve("OK");
assert.ok(anonymous.media?.url);
assert.equal(anonymous.messages.length, 1);
assert.equal(anonymous.messages[0].message.contentBinding, "anonymous");
assert.equal((await resolve("UNPLAYABLE")).messages.length, 0);
assert.equal((await resolve("LOGIN_REQUIRED", { ok: false, error: "Session expired" })).error, "Session expired");
assert.match((await resolve("LOGIN_REQUIRED", {
  ok: true, context: sessionContext,
  playerResponse: { playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Still requires sign-in" } },
})).error, /Still requires sign-in/);

console.log("YouTube signed-in player retry, account context, and session rejection: ok");
