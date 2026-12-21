// First-visit guidance for the one-time image-model download (~89 MB).
// Decide whether to start the download by itself or ask first, and estimate how long it will take.
// Network Information API is Chromium-only; elsewhere we fall back to "is this a phone?".

export function connectionInfo() {
  const c = navigator.connection || {};
  const mobile = navigator.userAgentData?.mobile ?? matchMedia("(pointer: coarse)").matches;
  return { type: c.type || null, effectiveType: c.effectiveType || null, downlinkMbps: c.downlink || null,
    saveData: Boolean(c.saveData), mobile };
}

// Ask first when the download may cost the user money or a long wait.
export function shouldAsk(info) {
  if (info.saveData) return true;
  if (info.type === "cellular") return true;
  if (["slow-2g", "2g", "3g"].includes(info.effectiveType)) return true;
  if (info.type === "wifi" || info.type === "ethernet") return false;
  return info.mobile; // unknown connection on a phone: ask
}

// Rough download time. navigator.connection.downlink is capped at 10 Mbps by browsers, so it is a floor.
export function estimateSeconds(bytes, info) {
  const mbps = info.downlinkMbps || (info.mobile ? 5 : 20);
  return Math.round((bytes * 8) / (mbps * 1e6));
}

export function humanTime(s) {
  if (s < 60) return "under a minute";
  const m = Math.ceil(s / 60); // round up: better to over- than under-promise
  return `up to ${m} minutes`;
}

export const MB = (b) => `${Math.round(b / 1e6)} MB`;
