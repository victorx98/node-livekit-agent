// The Google GenAI Live SDK opens its WebSocket with `ws`, whose explicit
// createConnection option bypasses Node's environment proxy support.
// Load this only for local development via NODE_OPTIONS in .env.
const https = require("node:https");
const { env } = require("node:process");
const { HttpsProxyAgent } = require("https-proxy-agent");

const proxyUrl = env.GOOGLE_WS_PROXY_URL;
if (proxyUrl) {
  const proxyAgent = new HttpsProxyAgent(proxyUrl);
  const request = https.request;

  https.request = function requestWithGoogleProxy(options, callback) {
    if (options && typeof options === "object" &&
        options.host === "generativelanguage.googleapis.com") {
      options = { ...options, agent: proxyAgent };
      delete options.createConnection;
    }
    return request.call(this, options, callback);
  };
}
