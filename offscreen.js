import {
  FilesetResolver,
  GestureRecognizer,
  ImageSegmenter,
} from "./mediapipe/vision_bundle.mjs";

let recognizer = null;
let segmenter = null;
let isHidden = false;
const FIST_THRESHOLD = 0.6;
const PALM_THRESHOLD = 0.5;
const HISTORY_LENGTH = 5;
const VOTES_REQUIRED = 3;
const history = [];
let lastTimestamp = 0;

const MASK_W = 128;
const MASK_H = 96;
const maskBytes = new Uint8Array(MASK_W * MASK_H);

// The selfie model has a single "selfie" class; confirm at runtime whether high values mean person.
let personIsHigh = null;
let orientationVotes = 0;

async function createWithFallback(create) {
  try {
    return await create("GPU");
  } catch {
    return await create("CPU");
  }
}

async function initModels() {
  const vision = await FilesetResolver.forVisionTasks(
    chrome.runtime.getURL("mediapipe/wasm")
  );

  recognizer = await createWithFallback((delegate) =>
    GestureRecognizer.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: chrome.runtime.getURL("gesture_recognizer.task"),
        delegate,
      },
      runningMode: "VIDEO",
      numHands: 1,
    })
  );

  segmenter = await createWithFallback((delegate) =>
    ImageSegmenter.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: chrome.runtime.getURL("selfie_segmenter.tflite"),
        delegate,
      },
      runningMode: "IMAGE",
      outputConfidenceMasks: true,
      outputCategoryMask: false,
    })
  );
}

initModels().catch((err) => console.error("[meet-cloak] model init failed", err));

// Majority vote over the last few frames, so one missed or low-confidence frame doesn't reset progress.
function updateGesture(result) {
  const topGesture = result.gestures?.[0]?.[0];

  let vote = null;
  if (topGesture) {
    if (topGesture.categoryName === "Closed_Fist" && topGesture.score >= FIST_THRESHOLD) {
      vote = "fist";
    } else if (topGesture.categoryName === "Open_Palm" && topGesture.score >= PALM_THRESHOLD) {
      vote = "palm";
    }
  }

  history.push(vote);
  if (history.length > HISTORY_LENGTH) history.shift();

  const fists = history.filter((v) => v === "fist").length;
  const palms = history.filter((v) => v === "palm").length;
  if (fists >= VOTES_REQUIRED) isHidden = true;
  else if (palms >= VOTES_REQUIRED) isHidden = false;
}

function boxMean(src, sw, sh, x0, y0, x1, y1) {
  let sum = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      sum += src[y * sw + x];
      n++;
    }
  }
  return n ? sum / n : 0;
}

function decideOrientation(src, sw, sh) {
  const center = boxMean(src, sw, sh, sw * 0.35 | 0, sh * 0.3 | 0, sw * 0.65 | 0, sh * 0.7 | 0);
  const border =
    (boxMean(src, sw, sh, 0, 0, sw, (sh * 0.1) | 0) +
      boxMean(src, sw, sh, 0, 0, (sw * 0.1) | 0, sh)) / 2;
  // Only vote when the frame is clearly "someone in the middle".
  if (Math.abs(center - border) < 0.3) return;
  orientationVotes += center > border ? 1 : -1;
  if (Math.abs(orientationVotes) >= 5) personIsHigh = orientationVotes > 0;
}

// Downsample the segmenter output to a small byte mask where 255 = person.
function encodeMask(segResult) {
  const mask = segResult.confidenceMasks?.[0];
  if (!mask) return null;

  const src = mask.getAsFloat32Array();
  const sw = mask.width;
  const sh = mask.height;

  if (personIsHigh === null) decideOrientation(src, sw, sh);
  const invert = personIsHigh === false;

  const bx = Math.max(1, Math.round(sw / MASK_W));
  const by = Math.max(1, Math.round(sh / MASK_H));
  for (let y = 0; y < MASK_H; y++) {
    const sy0 = Math.min(sh - by, Math.floor((y * sh) / MASK_H));
    for (let x = 0; x < MASK_W; x++) {
      const sx0 = Math.min(sw - bx, Math.floor((x * sw) / MASK_W));
      let v = boxMean(src, sw, sh, sx0, sy0, sx0 + bx, sy0 + by);
      if (invert) v = 1 - v;
      maskBytes[y * MASK_W + x] = Math.max(0, Math.min(255, Math.round(v * 255)));
    }
  }

  let bin = "";
  for (let i = 0; i < maskBytes.length; i += 0x2000) {
    bin += String.fromCharCode.apply(null, maskBytes.subarray(i, i + 0x2000));
  }
  return btoa(bin);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type !== "MEET_CLOAK_FRAME") return;

  if (!recognizer || !segmenter) {
    sendResponse({ isHidden });
    return;
  }

  // One Image per frame so overlapping frames can't clobber each other's callbacks.
  const img = new Image();
  img.onload = () => {
    let mask = null;
    try {
      lastTimestamp = Math.max(performance.now(), lastTimestamp + 1);
      updateGesture(recognizer.recognizeForVideo(img, lastTimestamp));

      const segResult = segmenter.segment(img);
      mask = encodeMask(segResult);
      segResult.close?.();
    } catch (err) {
      console.error("[meet-cloak] inference failed", err);
    }

    sendResponse({ isHidden, mask, maskW: MASK_W, maskH: MASK_H });
  };
  img.onerror = () => sendResponse({ isHidden });
  img.src = message.dataUrl;

  return true; // Keep message channel open for async sendResponse
});
