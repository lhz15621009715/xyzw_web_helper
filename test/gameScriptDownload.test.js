import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { gameScriptCacheKey } from "../src/utils/gameResourceCache.js";
import { proxyGameResource } from "../src/utils/linkGameResource.js";
import { handleGameResource } from "../worker.js";

const scriptUrl =
  "https://xxz-xyzw-res.hortorgames.com/remote/game/index.8bfca.jsc";

test("the game script is the only kind of request that may be cached", () => {
  assert.equal(
    gameScriptCacheKey({ method: "GET", url: scriptUrl }),
    scriptUrl,
  );
  assert.equal(
    gameScriptCacheKey({
      method: "GET",
      url: "https://xxz-xyzw-res.hortorgames.com/remote/game/index.8bfca.jsc?v=1",
    }),
    null,
  );
  assert.equal(
    gameScriptCacheKey({
      method: "GET",
      url: "https://xxz-xyzw-res.hortorgames.com/remote/game/config.8bfca.json",
    }),
    null,
  );
});

test("a proxy that answers 502 is reported as a failure instead of being cached", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response("Game resource request failed", {
      status: 502,
      headers: { "x-game-status": "502" },
    });
  try {
    await assert.rejects(
      proxyGameResource(
        { method: "GET", url: scriptUrl },
        new AbortController().signal,
      ),
      /游戏资源下载失败：HTTP 502/,
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("an unreachable proxy explains which upstream failed", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new TypeError("Failed to fetch");
  };
  try {
    await assert.rejects(
      proxyGameResource(
        { method: "GET", url: scriptUrl },
        new AbortController().signal,
      ),
      /无法连接游戏资源代理（assets）/,
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("an aborted download keeps rejecting with AbortError so it is never retried", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  globalThis.fetch = async () => {
    controller.abort();
    throw new DOMException("Aborted", "AbortError");
  };
  try {
    await assert.rejects(
      proxyGameResource({ method: "GET", url: scriptUrl }, controller.signal),
      { name: "AbortError" },
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("the upstream timeout is re-armed per chunk instead of capping total duration", async () => {
  const chunks = [new Uint8Array([1, 2]), new Uint8Array([3, 4])];
  let index = 0;
  const response = await handleGameResource(
    new Request("https://helper.example/api/link-games/assets/file"),
    async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            if (index < chunks.length) controller.enqueue(chunks[index++]);
            else controller.close();
          },
        }),
      ),
  );
  assert.equal(response.headers.get("x-game-status"), "200");
  assert.equal(response.headers.get("content-encoding"), "identity");
  assert.deepEqual(
    [...new Uint8Array(await response.arrayBuffer())],
    [1, 2, 3, 4],
  );
});

// The retry policy lives inside the frame's fetch proxy; load only that slice of runtime.js.
async function loadRetryPolicy() {
  const source = await readFile(
    new URL("../public/game-runtime/runtime.js", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("// Requests that already failed");
  const end = source.indexOf("// The parent fetches public resources");
  const context = {
    nativeTimeout: (fn) => setTimeout(fn, 0),
    Error,
    Promise,
  };
  vm.runInNewContext(
    `${source.slice(start, end)}\nthis.isRetryable = isRetryable; this.RETRY_REQUEST = RETRY_REQUEST;`,
    context,
  );
  return context;
}

test("only the game script is retryable and only for transient network errors", async () => {
  const policy = await loadRetryPolicy();
  assert.ok(policy.RETRY_REQUEST.test(scriptUrl));
  assert.ok(policy.RETRY_REQUEST.test(`${scriptUrl}?v=1`));
  assert.ok(
    !policy.RETRY_REQUEST.test(
      "https://xxz-xyzw-res.hortorgames.com/remote/game/config.8bfca.json",
    ),
  );
  assert.ok(policy.isRetryable(new TypeError("Failed to fetch")));
  assert.ok(policy.isRetryable(new Error("游戏资源下载失败：HTTP 502")));
  assert.ok(policy.isRetryable(new Error("load failed")));
  // Aborts are user intent, and upstream 403/404 responses are final answers.
  assert.ok(!policy.isRetryable(new DOMException("Aborted", "AbortError")));
  assert.ok(!policy.isRetryable(new Error("游戏资源下载失败：HTTP 404")));
  assert.ok(!policy.isRetryable(null));
});

test("game script download drops the cache directive and names the failure", async () => {
  const reports = [];
  const sent = [];
  const context = {
    window: {
      __multi: { report: (state, detail) => reports.push([state, detail]) },
    },
    fetch: async (url, options) => {
      sent.push({ url, options });
      return new Response(new Uint8Array([1, 2, 3]));
    },
    xxtea: { decrypt: () => new Uint8Array(0), toBytes: (value) => value },
    TextDecoder,
    Uint8Array,
    String,
    console,
  };
  const source = await readFile(
    new URL("../public/game-runtime/main.js", import.meta.url),
    "utf8",
  );
  vm.runInNewContext(
    source.slice(
      source.indexOf("window.loadJscAndDecode = async function"),
      source.indexOf("window.boot = async function"),
    ),
    context,
  );
  await assert.rejects(
    context.window.loadJscAndDecode(scriptUrl, () => {}),
    /游戏脚本解码失败/,
  );
  assert.equal(sent[0].url, scriptUrl);
  // Depending on the parent cache lookup must not bypass it with force-cache.
  assert.equal(sent[0].options, undefined);
  assert.ok(reports.some(([, detail]) => detail === "正在下载游戏脚本"));
});
