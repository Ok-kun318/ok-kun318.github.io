(() => {
  'use strict';

  const STORAGE_KEY = 'hearthrough.settings.v1';
  const DEFAULTS = {
    theme: 'system', // 'system' | 'dark' | 'light'
    gain: 100,
    inputDeviceId: '',
    outputDeviceId: '',
    voiceFocus: false,
    limiter: true,
    lowLatency: true,
    wakeLock: false,
  };

  const el = {
    themeBtn: document.getElementById('theme-btn'),
    updateBtn: document.getElementById('update-btn'),
    powerBtn: document.getElementById('power-btn'),
    powerLabel: document.getElementById('power-label'),
    meterFill: document.getElementById('meter-fill'),
    status: document.getElementById('status'),
    gain: document.getElementById('gain'),
    gainValue: document.getElementById('gain-value'),
    inputDevice: document.getElementById('input-device'),
    outputDevice: document.getElementById('output-device'),
    outputNote: document.getElementById('output-note'),
    voiceFocus: document.getElementById('voice-focus'),
    limiter: document.getElementById('limiter'),
    lowLatency: document.getElementById('low-latency'),
    wakeLock: document.getElementById('wake-lock'),
  };

  const canSetAudioContextSink =
    typeof AudioContext !== 'undefined' && typeof AudioContext.prototype.setSinkId === 'function';
  const canSetMediaSink =
    typeof HTMLMediaElement !== 'undefined' && typeof HTMLMediaElement.prototype.setSinkId === 'function';
  const canSetSink = canSetAudioContextSink || canSetMediaSink;
  const canWakeLock = 'wakeLock' in navigator && typeof navigator.wakeLock.request === 'function';

  let settings = loadSettings();
  let isRunning = false;
  let audioCtx = null;
  let mediaStream = null;
  let sourceNode = null;
  let highpassNode = null;
  let midBoostNode = null;
  let compressorNode = null;
  let gainNode = null;
  let analyserNode = null;
  let sinkDestNode = null;
  let sinkAudioEl = null;
  let meterRaf = null;
  let wakeLockSentinel = null;
  let waitingWorker = null;

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULTS };
      return { ...DEFAULTS, ...JSON.parse(raw) };
    } catch {
      return { ...DEFAULTS };
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // Ignore storage quota or private mode errors
    }
  }

  function applyTheme() {
    const root = document.documentElement;
    if (settings.theme === 'system') {
      root.removeAttribute('data-theme');
      el.themeBtn.textContent = 'A';
      el.themeBtn.title = 'テーマ: OS設定';
    } else if (settings.theme === 'dark') {
      root.setAttribute('data-theme', 'dark');
      el.themeBtn.textContent = 'D';
      el.themeBtn.title = 'テーマ: ダーク';
    } else {
      root.setAttribute('data-theme', 'light');
      el.themeBtn.textContent = 'L';
      el.themeBtn.title = 'テーマ: ライト';
    }
  }

  function cycleTheme() {
    const order = ['system', 'dark', 'light'];
    const idx = order.indexOf(settings.theme);
    settings.theme = order[(idx + 1) % order.length];
    saveSettings();
    applyTheme();
  }

  function setStatus(text) {
    el.status.textContent = text;
  }

  function syncUIFromSettings() {
    el.gain.value = String(settings.gain);
    el.gainValue.textContent = `${settings.gain}%`;
    el.voiceFocus.checked = settings.voiceFocus;
    el.limiter.checked = settings.limiter;
    el.lowLatency.checked = settings.lowLatency;
    el.wakeLock.checked = settings.wakeLock;
    el.wakeLock.disabled = !canWakeLock;

    if (!canSetSink) {
      el.outputDevice.disabled = true;
      el.outputNote.classList.remove('hidden');
    }
    applyTheme();
  }

  async function refreshDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter((d) => d.kind === 'audioinput');
      const outputs = devices.filter((d) => d.kind === 'audiooutput');

      populateSelect(el.inputDevice, inputs, settings.inputDeviceId, 'マイク');
      if (canSetSink) {
        populateSelect(el.outputDevice, outputs, settings.outputDeviceId, 'スピーカー');
      }
    } catch {
      // Ignore enumeration errors before permission
    }
  }

  function populateSelect(select, list, selectedId, fallbackLabel) {
    const previous = selectedId || select.value;
    select.innerHTML = '';

    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = 'デフォルト';
    select.appendChild(defaultOpt);

    let found = previous === '';
    list.forEach((dev, i) => {
      const opt = document.createElement('option');
      opt.value = dev.deviceId;
      opt.textContent = dev.label || `${fallbackLabel} ${i + 1}`;
      if (dev.deviceId === previous) found = true;
      select.appendChild(opt);
    });

    select.value = found ? previous : '';
  }

  function applyAudioParams() {
    if (!audioCtx) return;
    const now = audioCtx.currentTime;

    if (gainNode) {
      gainNode.gain.setTargetAtTime(settings.gain / 100, now, 0.015);
    }
    if (highpassNode) {
      highpassNode.frequency.setTargetAtTime(settings.voiceFocus ? 220 : 10, now, 0.02);
    }
    if (midBoostNode) {
      midBoostNode.gain.setTargetAtTime(settings.voiceFocus ? 6 : 0, now, 0.02);
    }
    if (compressorNode) {
      compressorNode.threshold.setTargetAtTime(settings.limiter ? -10 : 0, now, 0.02);
      compressorNode.ratio.setTargetAtTime(settings.limiter ? 20 : 1, now, 0.02);
    }
  }

  async function applyOutputSink() {
    if (!audioCtx) return;
    const sinkId = settings.outputDeviceId || '';

    if (canSetAudioContextSink) {
      try {
        await audioCtx.setSinkId(sinkId);
      } catch {
        setStatus('出力先の切り替えに失敗しました。');
      }
    } else if (canSetMediaSink && sinkAudioEl) {
      try {
        await sinkAudioEl.setSinkId(sinkId);
      } catch {
        setStatus('出力先の切り替えに失敗しました。');
      }
    }
  }

  async function acquireWakeLock() {
    if (!canWakeLock || !settings.wakeLock || !isRunning) return;
    if (wakeLockSentinel && !wakeLockSentinel.released) return;
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
    } catch {
      // Ignore wake lock rejection
    }
  }

  async function releaseWakeLock() {
    if (!wakeLockSentinel) return;
    try {
      await wakeLockSentinel.release();
    } catch {
      // Ignore release errors
    } finally {
      wakeLockSentinel = null;
    }
  }

  function startMeter() {
    if (!analyserNode) return;
    const buffer = new Uint8Array(analyserNode.fftSize);
    const tick = () => {
      if (!isRunning || !analyserNode) return;
      analyserNode.getByteTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i++) {
        const v = (buffer[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / buffer.length);
      const level = Math.min(1, rms * 3.2);
      el.meterFill.style.transform = `scaleX(${level.toFixed(3)})`;
      meterRaf = requestAnimationFrame(tick);
    };
    meterRaf = requestAnimationFrame(tick);
  }

  function stopMeter() {
    if (meterRaf) cancelAnimationFrame(meterRaf);
    meterRaf = null;
    el.meterFill.style.transform = 'scaleX(0)';
  }

  async function start() {
    setStatus('');
    const audioConstraints = {
      echoCancellation: !settings.lowLatency,
      noiseSuppression: !settings.lowLatency,
      autoGainControl: !settings.lowLatency,
    };
    if (settings.inputDeviceId) {
      audioConstraints.deviceId = { exact: settings.inputDeviceId };
    }

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
    } catch {
      setStatus('マイクの使用が許可されていません。');
      return;
    }

    audioCtx = new AudioContext({ latencyHint: settings.lowLatency ? 'interactive' : 'balanced' });
    sourceNode = audioCtx.createMediaStreamSource(mediaStream);

    highpassNode = audioCtx.createBiquadFilter();
    highpassNode.type = 'highpass';

    midBoostNode = audioCtx.createBiquadFilter();
    midBoostNode.type = 'peaking';
    midBoostNode.frequency.value = 1800;
    midBoostNode.Q.value = 1.1;

    compressorNode = audioCtx.createDynamicsCompressor();
    compressorNode.knee.value = 6;
    compressorNode.attack.value = 0.003;
    compressorNode.release.value = 0.1;

    gainNode = audioCtx.createGain();
    analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 256;

    sourceNode.connect(highpassNode);
    highpassNode.connect(midBoostNode);
    midBoostNode.connect(compressorNode);
    compressorNode.connect(gainNode);
    gainNode.connect(analyserNode);

    if (!canSetAudioContextSink && canSetMediaSink) {
      sinkDestNode = audioCtx.createMediaStreamDestination();
      gainNode.connect(sinkDestNode);
      sinkAudioEl = new Audio();
      sinkAudioEl.srcObject = sinkDestNode.stream;
      await applyOutputSink();
      await sinkAudioEl.play();
    } else {
      gainNode.connect(audioCtx.destination);
      if (canSetAudioContextSink && settings.outputDeviceId) {
        await applyOutputSink();
      }
    }

    isRunning = true;
    applyAudioParams();
    el.powerBtn.setAttribute('aria-pressed', 'true');
    el.powerLabel.textContent = 'ON';

    await refreshDevices();
    await acquireWakeLock();
    startMeter();
  }

  async function stop() {
    isRunning = false;
    stopMeter();
    await releaseWakeLock();

    if (sinkAudioEl) {
      sinkAudioEl.pause();
      sinkAudioEl.srcObject = null;
      sinkAudioEl = null;
    }
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }
    if (audioCtx) {
      await audioCtx.close().catch(() => {});
      audioCtx = null;
    }

    sourceNode = null;
    highpassNode = null;
    midBoostNode = null;
    compressorNode = null;
    gainNode = null;
    analyserNode = null;
    sinkDestNode = null;

    el.powerBtn.setAttribute('aria-pressed', 'false');
    el.powerLabel.textContent = 'OFF';
  }

  async function restartIfRunning() {
    if (!isRunning) return;
    await stop();
    await start();
  }

  function bindEvents() {
    el.themeBtn.addEventListener('click', cycleTheme);

    el.powerBtn.addEventListener('click', async () => {
      if (isRunning) {
        await stop();
      } else {
        await start();
      }
    });

    el.gain.addEventListener('input', () => {
      settings.gain = Number(el.gain.value);
      el.gainValue.textContent = `${settings.gain}%`;
      saveSettings();
      applyAudioParams();
    });

    el.inputDevice.addEventListener('change', async () => {
      settings.inputDeviceId = el.inputDevice.value;
      saveSettings();
      await restartIfRunning();
    });

    el.outputDevice.addEventListener('change', async () => {
      settings.outputDeviceId = el.outputDevice.value;
      saveSettings();
      await applyOutputSink();
    });

    el.voiceFocus.addEventListener('change', () => {
      settings.voiceFocus = el.voiceFocus.checked;
      saveSettings();
      applyAudioParams();
    });

    el.limiter.addEventListener('change', () => {
      settings.limiter = el.limiter.checked;
      saveSettings();
      applyAudioParams();
    });

    el.lowLatency.addEventListener('change', async () => {
      settings.lowLatency = el.lowLatency.checked;
      saveSettings();
      await restartIfRunning();
    });

    el.wakeLock.addEventListener('change', async () => {
      settings.wakeLock = el.wakeLock.checked;
      saveSettings();
      if (settings.wakeLock) {
        await acquireWakeLock();
      } else {
        await releaseWakeLock();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        acquireWakeLock();
      }
    });

    navigator.mediaDevices?.addEventListener?.('devicechange', refreshDevices);

    el.updateBtn.addEventListener('click', () => {
      if (waitingWorker) {
        waitingWorker.postMessage({ type: 'SKIP_WAITING' });
      }
    });
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;

    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (refreshing) return;
      refreshing = true;
      window.location.reload();
    });

    navigator.serviceWorker.register('./sw.js', { scope: './' }).then((reg) => {
      if (reg.waiting) {
        waitingWorker = reg.waiting;
        el.updateBtn.classList.remove('hidden');
      }

      reg.addEventListener('updatefound', () => {
        const newWorker = reg.installing;
        if (!newWorker) return;
        newWorker.addEventListener('statechange', () => {
          if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
            waitingWorker = newWorker;
            el.updateBtn.classList.remove('hidden');
          }
        });
      });
    }).catch(() => {
      // Ignore registration errors on non-HTTPS origins
    });
  }

  syncUIFromSettings();
  bindEvents();
  refreshDevices();
  registerServiceWorker();
})();
