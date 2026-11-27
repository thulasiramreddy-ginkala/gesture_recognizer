(() => {
  const GW = 240; // effect grid resolution
  const GH = 135;
  const N = GW * GH;
  const DURATION_MS = 4000; // full disintegrate / reassemble time
  const FLIGHT = 0.35; // share of the timeline each speck spends flying
  const PLATE_BLEND = 0.12;
  const FRAME_TIMEOUT_MS = 1500;

  const smoothstep = (a, b, x) => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };

  const rand1 = new Float32Array(N);
  const rand2 = new Float32Array(N);
  const rand3 = new Float32Array(N);
  const thresh = new Float32Array(N); // moment (0..1-FLIGHT) when each cell lets go

  (function buildCellData() {
    const BX = 26;
    const BY = 15;
    const coarse = new Float32Array((BX + 1) * (BY + 1));
    for (let i = 0; i < coarse.length; i++) coarse[i] = Math.random();

    const blotch = (x, y) => {
      const gx = (x / GW) * BX;
      const gy = (y / GH) * BY;
      const x0 = Math.floor(gx);
      const y0 = Math.floor(gy);
      const fx = smoothstep(0, 1, gx - x0);
      const fy = smoothstep(0, 1, gy - y0);
      const at = (cx, cy) => coarse[cy * (BX + 1) + cx];
      const top = at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx;
      const bottom = at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx;
      return top * (1 - fy) + bottom * fy;
    };

    for (let y = 0; y < GH; y++) {
      for (let x = 0; x < GW; x++) {
        const i = y * GW + x;
        rand1[i] = Math.random();
        rand2[i] = Math.random();
        rand3[i] = Math.random();
        // Mostly a left-to-right sweep (matches the wind), broken up by patchy noise.
        const noise = 0.65 * blotch(x, y) + 0.35 * Math.random();
        const raw = 0.5 * (x / GW) + 0.5 * noise;
        const norm = Math.min(1, Math.max(0, (raw - 0.1) / 0.8));
        thresh[i] = norm * (1 - FLIGHT);
      }
    }
  })();

  const makeCanvas = (w, h, opts) => {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    return { canvas: c, ctx: c.getContext("2d", opts) };
  };

  const tmpF = new Float32Array(N);
  function dilate(src, dst, r) {
    for (let y = 0; y < GH; y++) {
      for (let x = 0; x < GW; x++) {
        let m = 0;
        for (let k = Math.max(0, x - r); k <= Math.min(GW - 1, x + r); k++) {
          const v = src[y * GW + k];
          if (v > m) m = v;
        }
        tmpF[y * GW + x] = m;
      }
    }
    for (let y = 0; y < GH; y++) {
      for (let x = 0; x < GW; x++) {
        let m = 0;
        for (let k = Math.max(0, y - r); k <= Math.min(GH - 1, y + r); k++) {
          const v = tmpF[k * GW + x];
          if (v > m) m = v;
        }
        dst[y * GW + x] = m;
      }
    }
  }

  function createEffect(video, outputCanvas) {
    const outCtx = outputCanvas.getContext("2d");

    const videoGrid = makeCanvas(GW, GH, { willReadFrequently: true });
    const maskGrid = makeCanvas(GW, GH, { willReadFrequently: true });
    const matte = makeCanvas(GW, GH);
    const matteData = matte.ctx.createImageData(GW, GH);
    const plateMask = makeCanvas(GW, GH);
    const plateMaskData = plateMask.ctx.createImageData(GW, GH);
    const plateSmall = makeCanvas(16, 9, { willReadFrequently: true });
    let smallMask = null;

    let plate = makeCanvas(outputCanvas.width, outputCanvas.height);
    let plateTmp = makeCanvas(outputCanvas.width, outputCanvas.height);
    let holeLayer = makeCanvas(outputCanvas.width, outputCanvas.height);

    const mask = new Float32Array(N); // person = 1
    const holeMask = new Float32Array(N); // person grown by 1 cell, for edge halos
    const plateExclude = new Float32Array(N); // person grown by 4 cells, kept out of the plate
    let hasMask = false;
    let plateUpdates = 0;
    let avgColor = "#111111";

    let targetHidden = false;
    let progress = 0; // 0 = fully visible, 1 = fully gone
    let lastTick = performance.now();

    function resizeTo(w, h) {
      outputCanvas.width = w;
      outputCanvas.height = h;
      plate = makeCanvas(w, h);
      plateTmp = makeCanvas(w, h);
      holeLayer = makeCanvas(w, h);
      plateUpdates = 0;
    }

    function updatePlate() {
      const W = outputCanvas.width;
      const H = outputCanvas.height;

      const pd = plateMaskData.data;
      for (let i = 0; i < N; i++) pd[i * 4 + 3] = Math.min(255, plateExclude[i] * 255);
      plateMask.ctx.putImageData(plateMaskData, 0, 0);

      // Keep only the pixels that are definitely not the person...
      plateTmp.ctx.globalCompositeOperation = "source-over";
      plateTmp.ctx.clearRect(0, 0, W, H);
      plateTmp.ctx.drawImage(video, 0, 0, W, H);
      plateTmp.ctx.globalCompositeOperation = "destination-out";
      plateTmp.ctx.drawImage(plateMask.canvas, 0, 0, W, H);

      // ...and blend them into the long-term clean background.
      plate.ctx.globalAlpha = plateUpdates < 3 ? 0.5 : PLATE_BLEND;
      plate.ctx.drawImage(plateTmp.canvas, 0, 0);
      plate.ctx.globalAlpha = 1;
      plateUpdates++;

      // Stand-in colour for spots the person has covered since the start.
      plateSmall.ctx.clearRect(0, 0, 16, 9);
      plateSmall.ctx.drawImage(plate.canvas, 0, 0, 16, 9);
      const d = plateSmall.ctx.getImageData(0, 0, 16, 9).data;
      let r = 0;
      let g = 0;
      let b = 0;
      let wsum = 0;
      for (let i = 0; i < d.length; i += 4) {
        const a = d[i + 3];
        r += d[i] * a;
        g += d[i + 1] * a;
        b += d[i + 2] * a;
        wsum += a;
      }
      if (wsum > 0) {
        avgColor = `rgb(${(r / wsum) | 0},${(g / wsum) | 0},${(b / wsum) | 0})`;
      }
    }

    function applyMask(b64, mw, mh) {
      const bin = atob(b64);
      if (bin.length !== mw * mh) return;

      if (!smallMask || smallMask.canvas.width !== mw || smallMask.canvas.height !== mh) {
        smallMask = makeCanvas(mw, mh);
        smallMask.img = smallMask.ctx.createImageData(mw, mh);
      }
      const sd = smallMask.img.data;
      for (let i = 0; i < bin.length; i++) {
        const v = bin.charCodeAt(i);
        sd[i * 4] = v;
        sd[i * 4 + 1] = v;
        sd[i * 4 + 2] = v;
        sd[i * 4 + 3] = 255;
      }
      smallMask.ctx.putImageData(smallMask.img, 0, 0);

      maskGrid.ctx.drawImage(smallMask.canvas, 0, 0, GW, GH);
      const px = maskGrid.ctx.getImageData(0, 0, GW, GH).data;
      for (let i = 0; i < N; i++) {
        const s = smoothstep(0.3, 0.7, px[i * 4] / 255);
        mask[i] = hasMask ? mask[i] * 0.35 + s * 0.65 : s;
      }
      dilate(mask, holeMask, 1);
      dilate(mask, plateExclude, 4);
      hasMask = true;

      if (video.videoWidth) updatePlate();
    }

    function setHidden(hidden) {
      targetHidden = hidden;
    }

    function render(now) {
      const dt = now - lastTick;
      lastTick = now;

      const target = targetHidden ? 1 : 0;
      const step = dt / DURATION_MS;
      if (progress < target) progress = Math.min(target, progress + step);
      else if (progress > target) progress = Math.max(target, progress - step);

      if (video.videoWidth && outputCanvas.width !== video.videoWidth) {
        resizeTo(video.videoWidth, video.videoHeight);
      }
      const W = outputCanvas.width;
      const H = outputCanvas.height;

      outCtx.globalAlpha = 1;
      outCtx.drawImage(video, 0, 0, W, H);
      if (progress <= 0) return;

      // Segmenter not ready yet: plain fade to black.
      if (!hasMask) {
        outCtx.globalAlpha = progress;
        outCtx.fillStyle = "#111111";
        outCtx.fillRect(0, 0, W, H);
        outCtx.globalAlpha = 1;
        return;
      }

      videoGrid.ctx.drawImage(video, 0, 0, GW, GH);
      const vd = videoGrid.ctx.getImageData(0, 0, GW, GH).data;
      const invFlight = 1 / FLIGHT;

      // Cells whose time has come get replaced by the clean background.
      const md = matteData.data;
      for (let i = 0; i < N; i++) {
        let a = 0;
        const m = holeMask[i];
        if (m > 0.01) {
          const u = (progress - thresh[i]) * invFlight;
          if (u > 0) a = m * smoothstep(0, 0.06, u);
        }
        md[i * 4 + 3] = a * 255;
      }
      matte.ctx.putImageData(matteData, 0, 0);

      const h = holeLayer.ctx;
      h.globalCompositeOperation = "source-over";
      h.clearRect(0, 0, W, H);
      h.fillStyle = avgColor;
      h.fillRect(0, 0, W, H);
      h.drawImage(plate.canvas, 0, 0);
      h.globalCompositeOperation = "destination-in";
      h.drawImage(matte.canvas, 0, 0, W, H);
      outCtx.drawImage(holeLayer.canvas, 0, 0);

      // Dust: each speck's flight is a pure function of progress, so playing it
      // backwards (hand opens mid-snap) pulls the specks home and re-attaches them.
      const cw = W / GW;
      const ch = H / GH;
      for (let y = 0; y < GH; y++) {
        for (let x = 0; x < GW; x++) {
          const i = y * GW + x;
          if (mask[i] < 0.5) continue;
          const e = (progress - thresh[i]) * invFlight;
          if (e <= 0 || e >= 1) continue;

          const k = Math.pow(e, 1.3);
          const ang = -0.3 + (rand2[i] - 0.5) * 1.4;
          const dist = W * 0.2 * (0.35 + rand1[i]);
          const px =
            (x + 0.5) * cw +
            Math.cos(ang) * dist * k +
            Math.sin(e * 7 + rand3[i] * 6.283) * cw * 2 * e;
          const py =
            (y + 0.5) * ch + Math.sin(ang) * dist * k - e * e * H * 0.06 * rand3[i];
          const size = cw * (1.1 - 0.6 * e);

          const o = i * 4;
          outCtx.globalAlpha = 1 - Math.pow(e, 1.5);
          outCtx.fillStyle = `rgb(${vd[o]},${vd[o + 1]},${vd[o + 2]})`;
          outCtx.fillRect(px - size / 2, py - size / 2, size, size);
        }
      }
      outCtx.globalAlpha = 1;
    }

    return { render, applyMask, setHidden };
  }

  const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(
    navigator.mediaDevices
  );

  navigator.mediaDevices.getUserMedia = async function (constraints) {
    const rawStream = await originalGetUserMedia(constraints);

    // Only intercept streams requesting video
    if (!constraints || !constraints.video) {
      return rawStream;
    }

    const hiddenVideo = document.createElement("video");
    hiddenVideo.srcObject = rawStream;
    hiddenVideo.muted = true;
    hiddenVideo.playsInline = true;
    await hiddenVideo.play();

    // Output canvas sent to Google Meet
    const outputCanvas = document.createElement("canvas");
    outputCanvas.width = hiddenVideo.videoWidth || 1280;
    outputCanvas.height = hiddenVideo.videoHeight || 720;
    const effect = createEffect(hiddenVideo, outputCanvas);

    // Small helper canvas for fast gesture + segmentation inference (~8 FPS)
    const detectCanvas = document.createElement("canvas");
    detectCanvas.width = 384;
    detectCanvas.height = 216;
    const detectCtx = detectCanvas.getContext("2d");

    let awaitingState = false;
    let awaitingSince = 0;

    // Gesture state + person mask from the extension
    const onMessage = (event) => {
      if (event.source !== window || event.data?.type !== "MEET_CLOAK_STATE") return;
      awaitingState = false;
      if (typeof event.data.isHidden === "boolean") effect.setHidden(event.data.isHidden);
      if (event.data.mask) {
        effect.applyMask(event.data.mask, event.data.maskW, event.data.maskH);
      }
    };
    window.addEventListener("message", onMessage);

    // Render loop at 30 FPS (using setInterval so background tabs don't freeze video)
    const renderTimer = setInterval(() => effect.render(performance.now()), 1000 / 30);

    // Send frames for detection every 120ms, but never queue up behind a slow reply
    const detectTimer = setInterval(() => {
      if (hiddenVideo.readyState < 2) return;
      const now = performance.now();
      if (awaitingState && now - awaitingSince < FRAME_TIMEOUT_MS) return;

      // Match the camera's aspect ratio so hands aren't squashed.
      const detectH = Math.round((detectCanvas.width * hiddenVideo.videoHeight) / hiddenVideo.videoWidth);
      if (detectH && detectCanvas.height !== detectH) detectCanvas.height = detectH;
      detectCtx.drawImage(hiddenVideo, 0, 0, detectCanvas.width, detectCanvas.height);
      const dataUrl = detectCanvas.toDataURL("image/jpeg", 0.7);
      awaitingState = true;
      awaitingSince = now;
      window.postMessage({ type: "MEET_CLOAK_FRAME", dataUrl }, "*");
    }, 120);

    // Build virtual stream and preserve microphone audio tracks
    const virtualStream = outputCanvas.captureStream(30);
    rawStream.getAudioTracks().forEach((track) => virtualStream.addTrack(track));

    // Clean up physical webcam when Meet turns off the camera
    const virtualVideoTrack = virtualStream.getVideoTracks()[0];
    const originalStop = virtualVideoTrack.stop.bind(virtualVideoTrack);
    virtualVideoTrack.stop = () => {
      clearInterval(renderTimer);
      clearInterval(detectTimer);
      window.removeEventListener("message", onMessage);
      rawStream.getVideoTracks().forEach((t) => t.stop());
      originalStop();
    };

    return virtualStream;
  };
})();
