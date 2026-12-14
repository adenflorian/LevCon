/**
 * @type {WebSocket}
 */
let websocket;
/**
 * @typedef {Window & typeof globalThis & {
 *   connectElgatoStreamDeckSocket?: (inPort: any, inUUID: any, inRegisterEvent: any, inInfo: any, inActionInfo: string) => void;
 * }} StreamDeckWindow
 */
/**
 * @type {any}
 */
let propertyInspectorUuid;
/**
 * @type {any}
 */
let actionContext;
let actionUuid;
let showOutputVolume = true;
let savedGlobalSettings = {};
const volumeCurvesInput = document.getElementById("volumeCurves");
volumeCurvesInput.addEventListener("change", persistGlobalSettings);
const volumeCurveInput = document.getElementById("volumeCurve");
volumeCurveInput.addEventListener("change", persistGlobalSettings);
const volumeLimitsInput = document.getElementById("volumeLimits");
const discordUsersInput = document.getElementById("discordUsers");
discordUsersInput.addEventListener("change", persistGlobalSettings);
const DEFAULT_DISCORD_USERS = ["unicom"];
volumeLimitsInput.addEventListener("change", persistGlobalSettings);
const preventZeroVolumeInput = document.getElementById("preventZeroVolume");
const zeroVolumeOverridesInput = document.getElementById("zeroVolumeOverrides");
preventZeroVolumeInput.addEventListener("change", persistGlobalSettings);
zeroVolumeOverridesInput.addEventListener("change", persistGlobalSettings);

/**
 * @type {{ stepSizeNumber: HTMLInputElement; stepSizeRange: HTMLInputElement; priorityMatchers: HTMLTextAreaElement; blacklistMatchers: HTMLTextAreaElement; }}
 */
const elements = {
  stepSizeNumber: /** @type {HTMLInputElement} */ (
    document.getElementById("stepSizeNumber")
  ),
  stepSizeRange: /** @type {HTMLInputElement} */ (
    document.getElementById("stepSizeRange")
  ),
  priorityMatchers: /** @type {HTMLTextAreaElement} */ (
    document.getElementById("priorityMatchers")
  ),
  blacklistMatchers: /** @type {HTMLTextAreaElement} */ (
    document.getElementById("blacklistMatchers")
  ),
};

const DEFAULT_BLACKLIST_MATCHERS = ["system sounds"];

/** @type {StreamDeckWindow} */ (window).connectElgatoStreamDeckSocket = (
  /** @type {any} */ inPort,
  /** @type {any} */ inUUID,
  /** @type {any} */ inRegisterEvent,
  /** @type {any} */ inInfo,
  /** @type {string} */ inActionInfo,
) => {
  propertyInspectorUuid = inUUID;
  const actionInfo = JSON.parse(inActionInfo);
  actionContext = actionInfo.context;
  actionUuid = actionInfo.action;
  applyActionSettings(actionInfo.payload?.settings ?? {});

  websocket = new WebSocket(`ws://127.0.0.1:${inPort}`);
  websocket.addEventListener("open", () => {
    send({ event: inRegisterEvent, uuid: propertyInspectorUuid });
    send({ event: "getSettings", context: actionContext });
    send({ event: "getGlobalSettings", context: propertyInspectorUuid });
  });

  websocket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    switch (message.event) {
      case "didReceiveSettings":
        applyActionSettings(message.payload.settings ?? {});
        break;
      case "didReceiveGlobalSettings":
        applyGlobalSettings(message.payload.settings ?? {});
        break;
    }
  });
};

bindMirroredInputs(
  elements.stepSizeRange,
  elements.stepSizeNumber,
  1,
  25,
  persistGlobalSettings,
);
elements.priorityMatchers.addEventListener("input", () => {
  persistGlobalSettings();
});
elements.blacklistMatchers.addEventListener("input", () => {
  persistGlobalSettings();
});

/**
 * @param {Record<string, never>} settings
 */
function applyActionSettings(settings) {}

/**
 * @param {{ stepSize: any; priorityMatchers: any[]; blacklistMatchers: any[]; showOutputVolume?: boolean; }} settings
 */
function applyGlobalSettings(settings) {
  savedGlobalSettings = settings;
  preventZeroVolumeInput.checked = settings.preventZeroVolume === true;
  zeroVolumeOverridesInput.value = (Array.isArray(settings.zeroVolumeOverrides) ? settings.zeroVolumeOverrides : [])
    .filter(rule => typeof rule?.matcher === "string" && rule.matcher.trim() && typeof rule.preventZero === "boolean")
    .map(rule => `${rule.matcher}, ${rule.preventZero ? "on" : "off"}`).join("\n");
  volumeCurveInput.value = settings.volumeCurve === "logarithmic" ? "logarithmic" : "linear";
  volumeCurvesInput.value = (Array.isArray(settings.volumeCurves) ? settings.volumeCurves : [])
    .filter(rule => typeof rule?.matcher === "string" && rule.matcher.trim())
    .map(rule => rule.matcher + ", " + (rule.curve === "logarithmic" ? "logarithmic" : "linear"))
    .join("\n");
  volumeLimitsInput.value = (Array.isArray(settings.volumeLimits) ? settings.volumeLimits : [])
    .filter(rule => typeof rule?.matcher === "string" && rule.matcher.trim())
    .map(rule => `${rule.matcher}, ${rule.min}, ${rule.max}`)
    .join("\n");
  showOutputVolume =
    typeof settings.showOutputVolume === "boolean"
      ? settings.showOutputVolume
      : true;
  setMirroredValue(
    elements.stepSizeRange,
    elements.stepSizeNumber,
    clampNumber(settings.stepSize, 1, 25, 2),
  );
  elements.priorityMatchers.value = Array.isArray(settings.priorityMatchers)
    ? settings.priorityMatchers.join("\n")
    : "";
  elements.blacklistMatchers.value = Array.isArray(settings.blacklistMatchers)
    ? settings.blacklistMatchers.join("\n")
    : DEFAULT_BLACKLIST_MATCHERS.join("\n");
  discordUsersInput.value = (Array.isArray(settings.discordUsers) ? settings.discordUsers : DEFAULT_DISCORD_USERS).join("\n");
}

/**
 * @param {HTMLInputElement} rangeInput
 * @param {HTMLInputElement} numberInput
 * @param {number} min
 * @param {number} max
 * @param {() => void} onChange
 */
function bindMirroredInputs(rangeInput, numberInput, min, max, onChange) {
  rangeInput.addEventListener("input", () => {
    setMirroredValue(
      rangeInput,
      numberInput,
      clampNumber(rangeInput.value, min, max, min),
    );
    onChange();
  });

  numberInput.addEventListener("change", () => {
    setMirroredValue(
      rangeInput,
      numberInput,
      clampNumber(numberInput.value, min, max, min),
    );
    onChange();
  });
}

/**
 * @param {any} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 */
function clampNumber(value, min, max, fallback) {
  const parsed = Number.parseInt(`${value}`, 10);
  if (Number.isNaN(parsed)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, parsed));
}

function currentActionSettings() {
  return {};
}

function currentGlobalSettings() {
  return {
    ...savedGlobalSettings,
    volumeCurve: volumeCurveInput.value,
    volumeCurves: parseVolumeCurves(),
    volumeLimits: parseVolumeLimits(),
    preventZeroVolume: preventZeroVolumeInput.checked,
    zeroVolumeOverrides: readZeroVolumeOverrides().map(([matcher, mode]) => ({ matcher, preventZero: mode === "on" })),
    stepSize: clampNumber(elements.stepSizeNumber.value, 1, 25, 2),
    priorityMatchers: parsePriorityMatchers(elements.priorityMatchers.value),
    blacklistMatchers: parsePriorityMatchers(elements.blacklistMatchers.value),
    showOutputVolume,
    discordUsers: parsePriorityMatchers(discordUsersInput.value),
  };
}

/**
 * @param {any} value
 */
function parsePriorityMatchers(value) {
  return `${value}`
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function persistActionSettings() {
  const settings = currentActionSettings();
  send({ event: "setSettings", context: actionContext, payload: settings });
  return settings;
}

function persistGlobalSettings() {
  const validOverrides = readZeroVolumeOverrides().every(parts =>
    parts.length === 2 && parts[0] && ["on", "off"].includes(parts[1]));
  zeroVolumeOverridesInput.setCustomValidity(validOverrides ? "" : "Use app, on or app, off.");
  zeroVolumeOverridesInput.reportValidity();
  if (!validOverrides) return;
  if (!validateVolumeCurves() || !validateVolumeLimits()) return;
  const settings = currentGlobalSettings();
  send({
    event: "setGlobalSettings",
    context: propertyInspectorUuid,
    payload: settings,
  });
  return settings;
}

function persistSettings() {
  return persistActionSettings();
}

/**
 * @param {{ event: any; uuid?: any; context?: any; payload?: {  } | { stepSize: any; priorityMatchers: string[]; blacklistMatchers: string[]; showOutputVolume?: boolean; }; }} payload
 */
function send(payload) {
  if (!websocket || websocket.readyState !== WebSocket.OPEN) {
    return;
  }

  websocket.send(JSON.stringify(payload));
}

/**
 * @param {HTMLInputElement} rangeInput
 * @param {HTMLInputElement} numberInput
 * @param {any} value
 */
function setMirroredValue(rangeInput, numberInput, value) {
  rangeInput.value = `${value}`;
  numberInput.value = `${value}`;
}

function parseVolumeLimits() {
  return volumeLimitsInput.value.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const [matcher, min, max] = line.split(',').map(part => part.trim());
    return { matcher, min: Number(min), max: Number(max) };
  });
}
function validateVolumeLimits() {
  const valid = volumeLimitsInput.value.split(/\r?\n/).filter(line => line.trim()).every(line => {
    const parts = line.split(',').map(part => part.trim());
    return parts.length === 3 && parts.every(Boolean) && Number.isInteger(Number(parts[1])) && Number.isInteger(Number(parts[2])) && Number(parts[1]) >= 0 && Number(parts[2]) <= 100 && Number(parts[1]) <= Number(parts[2]);
  });
  volumeLimitsInput.setCustomValidity(valid ? '' : 'Use app, minimum, maximum with whole percentages from 0 to 100 and minimum <= maximum.');
  volumeLimitsInput.reportValidity();
  return valid;
}

function readZeroVolumeOverrides() {
  return zeroVolumeOverridesInput.value.split(/\r?\n/).filter(line => line.trim())
    .map(line => line.split(",").map(part => part.trim()));
}

function parseVolumeCurves() {
  return volumeCurvesInput.value.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const [matcher, curve] = line.split(',').map(part => part.trim());
    return { matcher, curve };
  });
}
function validateVolumeCurves() {
  const valid = volumeCurvesInput.value.split(/\r?\n/).filter(line => line.trim()).every(line => {
    const parts = line.split(',').map(part => part.trim());
    return parts.length === 2 && parts[0] && ['linear', 'logarithmic'].includes(parts[1]);
  });
  volumeCurvesInput.setCustomValidity(valid ? '' : 'Use app, linear or app, logarithmic.');
  volumeCurvesInput.reportValidity();
  return valid;
}
