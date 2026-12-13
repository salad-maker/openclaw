import { setTimeout as delay } from "node:timers/promises";

const idleDelay = {
  ok: 250,
  busy: 2_000,
  waiting_for_timer: 10_000,
  waiting_for_subscription: 10_000,
};
const initialBackoff = 1_000;
const maximumBackoff = 60_000;
const requestTimeout = 40_000;

function loadConfig(env) {
  const origin = new URL(env.DOT_RELAY_SITE_URL);
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    throw new Error("The relay requires an HTTPS Site origin.");
  }

  const siteToken = env.DOT_RELAY_SITE_TOKEN;
  const relaySecret = env.DOT_RELAY_SECRET;
  const validBearer = (value) => typeof value === "string" && /^[!-~]+$/.test(value);
  if (!validBearer(siteToken) || !validBearer(relaySecret)) {
    throw new Error("The relay credentials are missing or invalid.");
  }

  return {
    endpoint: new URL("/internal/telegram-poll", origin),
    headers: {
      "OAI-Sites-Authorization": "Bearer " + siteToken,
      Authorization: "Bearer " + relaySecret,
    },
  };
}

async function poll(config, stopSignal) {
  const signal = AbortSignal.any([stopSignal, AbortSignal.timeout(requestTimeout)]);
  try {
    const response = await fetch(config.endpoint, {
      method: "POST",
      headers: config.headers,
      redirect: "manual",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return "http_" + response.status;
    }
    const status = (await response.json())?.status;
    if (typeof status === "string" && (Object.hasOwn(idleDelay, status) || status === "telegram_unavailable")) {
      return status;
    }
    return "invalid_response";
  } catch {
    return signal.aborted ? "request_aborted" : "request_failed";
  }
}

async function run(config) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);

  let backoff = initialBackoff;
  let previousStatus;
  while (!controller.signal.aborted) {
    const status = await poll(config, controller.signal);
    if (controller.signal.aborted) break;
    if (status !== previousStatus) {
      console.info("Telegram Dot relay " + status);
      previousStatus = status;
    }
    const pause = idleDelay[status] ?? backoff;
    backoff = Object.hasOwn(idleDelay, status)
      ? initialBackoff
      : Math.min(maximumBackoff, backoff * 2);
    try {
      await delay(pause, undefined, { signal: controller.signal });
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
  }
}

let config;
try {
  config = loadConfig(process.env);
} catch {
  console.error("Set DOT_RELAY_SITE_URL, DOT_RELAY_SITE_TOKEN, and DOT_RELAY_SECRET before starting the relay.");
  process.exitCode = 1;
}
if (config) await run(config);
