// tests/interceptor.js — Telegram API outbound interceptor
// Monkey-patches http/https AND global fetch to intercept POST requests to api.telegram.org
// Returns fake 200 OK responses so no real messages are sent during QA
//
// NOTE: This interceptor is a BONUS safety net. The harness primarily reads
// responses from the response_log table (Option C), which is reliable
// regardless of what HTTP client the bot library uses internally.

const http = require("http");
const https = require("https");

let originalHttpsRequest = null;
let originalHttpRequest = null;
let originalGlobalFetch = null;
let capturedResponses = [];

/**
 * Create a fake response stream that returns a Telegram-like 200 OK
 */
function createFakeResponse(callback) {
  const { PassThrough } = require("stream");
  const fakeRes = new PassThrough();
  fakeRes.statusCode = 200;
  fakeRes.headers = { "content-type": "application/json" };

  if (callback) callback(fakeRes);

  // Emit Telegram-style success response
  process.nextTick(() => {
    fakeRes.write(
      JSON.stringify({
        ok: true,
        result: {
          message_id: Math.floor(Math.random() * 999999),
          chat: { id: 0, type: "private" },
          date: Math.floor(Date.now() / 1000),
          text: "intercepted",
        },
      })
    );
    fakeRes.end();
  });

  return fakeRes;
}

/**
 * Record a captured Telegram API call
 */
function recordCapture(method, url, body) {
  let parsed = {};
  if (typeof body === "string") {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = { raw: body };
    }
  } else if (body && typeof body === "object") {
    parsed = body;
  }

  capturedResponses.push({
    timestamp: new Date().toISOString(),
    method,
    url: typeof url === "string" ? url : String(url),
    body: parsed,
  });
}

/**
 * Build a patched request function that intercepts Telegram API calls
 */
function patchedRequest(original, protocol) {
  return function (optionsOrUrl, optionsOrCallback, maybeCallback) {
    // Normalize arguments -- Node http.request has multiple signatures
    var url;
    var options;
    var callback;

    if (typeof optionsOrUrl === "string" || (typeof URL !== "undefined" && optionsOrUrl instanceof URL)) {
      url = optionsOrUrl.toString();
      if (typeof optionsOrCallback === "function") {
        callback = optionsOrCallback;
        options = {};
      } else {
        options = optionsOrCallback || {};
        callback = maybeCallback;
      }
    } else {
      options = optionsOrUrl || {};
      callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
      url = options.href ||
        (protocol + "//" + (options.hostname || options.host || "") + (options.path || ""));
    }

    // Intercept anything going to api.telegram.org
    if (url.includes("api.telegram.org")) {
      var chunks = [];

      // Create a fake ClientRequest
      var PassThrough = require("stream").PassThrough;
      var fakeReq = new PassThrough();
      fakeReq.setTimeout = function() { return fakeReq; };
      fakeReq.abort = function() {};
      fakeReq.destroy = function() { return fakeReq; };
      fakeReq.setHeader = function() {};
      fakeReq.getHeader = function() { return undefined; };
      fakeReq.removeHeader = function() {};
      fakeReq.flushHeaders = function() {};
      fakeReq.setNoDelay = function() {};
      fakeReq.setSocketKeepAlive = function() {};

      fakeReq.end = function (data) {
        if (data) chunks.push(Buffer.from(data));
        var body = Buffer.concat(chunks).toString();

        // Extract the API method from the URL
        var methodMatch = url.match(/\/bot[^/]+\/(\w+)/);
        var method = methodMatch ? methodMatch[1] : "unknown";

        recordCapture(method, url, body);

        // Return fake success to caller
        createFakeResponse(callback);
        return this;
      };

      fakeReq.write = function (data) {
        chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
        return true;
      };

      return fakeReq;
    }

    // Non-Telegram requests pass through normally
    return original.apply(this, arguments);
  };
}

/**
 * Patched global fetch that intercepts Telegram API calls (Node 18+)
 */
function patchedFetch(originalFetch) {
  return async function (input, init) {
    var url = typeof input === "string"
      ? input
      : (typeof URL !== "undefined" && input instanceof URL)
        ? input.toString()
        : (input && input.url ? input.url : "");

    if (url.includes("api.telegram.org")) {
      // Extract the API method from the URL
      var methodMatch = url.match(/\/bot[^/]+\/(\w+)/);
      var method = methodMatch ? methodMatch[1] : "unknown";

      // Try to read the body
      var bodyData = {};
      if (init && init.body) {
        try {
          if (typeof init.body === "string") {
            bodyData = JSON.parse(init.body);
          } else if (typeof URLSearchParams !== "undefined" && init.body instanceof URLSearchParams) {
            bodyData = Object.fromEntries(init.body);
          } else {
            bodyData = { raw: "[non-string body]" };
          }
        } catch (e) {
          bodyData = { raw: String(init.body).substring(0, 500) };
        }
      }

      recordCapture(method, url, bodyData);

      // Return a fake Telegram-style Response
      var fakeBody = JSON.stringify({
        ok: true,
        result: {
          message_id: Math.floor(Math.random() * 999999),
          chat: { id: 0, type: "private" },
          date: Math.floor(Date.now() / 1000),
          text: "intercepted",
        },
      });

      return new Response(fakeBody, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Non-Telegram requests pass through normally
    return originalFetch.apply(this, arguments);
  };
}

/**
 * Activate the interceptor -- patches http, https, and global fetch
 */
function setup() {
  capturedResponses = [];

  // Patch http/https
  originalHttpsRequest = https.request;
  originalHttpRequest = http.request;
  https.request = patchedRequest(originalHttpsRequest, "https:");
  http.request = patchedRequest(originalHttpRequest, "http:");

  // Patch global fetch if available (Node 18+)
  if (typeof globalThis.fetch === "function") {
    originalGlobalFetch = globalThis.fetch;
    globalThis.fetch = patchedFetch(originalGlobalFetch);
    console.log("[Interceptor] Telegram API interception ACTIVE (http + https + fetch)");
  } else {
    console.log("[Interceptor] Telegram API interception ACTIVE (http + https only, no global fetch)");
  }
}

/**
 * Deactivate the interceptor -- restores original http/https/fetch
 */
function teardown() {
  if (originalHttpsRequest) {
    https.request = originalHttpsRequest;
    originalHttpsRequest = null;
  }
  if (originalHttpRequest) {
    http.request = originalHttpRequest;
    originalHttpRequest = null;
  }
  if (originalGlobalFetch) {
    globalThis.fetch = originalGlobalFetch;
    originalGlobalFetch = null;
  }
  console.log(
    "[Interceptor] Restored. Captured " + capturedResponses.length + " outbound calls."
  );
}

/**
 * Get all captured outbound Telegram API calls
 */
function getCapturedResponses() {
  return capturedResponses.slice();
}

/**
 * Clear captured responses (useful between persona runs)
 */
function clearCaptured() {
  capturedResponses = [];
}

module.exports = { setup, teardown, getCapturedResponses, clearCaptured };
