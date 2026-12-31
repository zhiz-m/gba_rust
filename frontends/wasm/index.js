(() => {
  "use strict";

  const KEY = {
    A: 0,
    B: 1,
    SELECT: 2,
    START: 3,
    RIGHT: 4,
    LEFT: 5,
    UP: 6,
    DOWN: 7,
    R: 8,
    L: 9,
    SPEEDUP: 10,
    SAVE_1: 11,
    SAVE_2: 12,
    SAVE_3: 13,
    SAVE_4: 14,
    SAVE_5: 15,
  };

  const elements = {
    canvas: document.getElementById("gba_rust_canvas"),
    placeholder: document.getElementById("screen_placeholder"),
    fps: document.getElementById("fps_label"),
    status: document.getElementById("status"),
    start: document.getElementById("reset_button"),
    downloadSave: document.getElementById("download_save_button"),
    fullscreen: document.getElementById("fullscreen_button"),
    shell: document.getElementById("shell"),
    saveSlot: document.getElementById("save_slot"),
    saveSlotButtons: document.getElementById("save_slot_buttons"),
  };

  const files = {
    bios: { data: null, name: null, valid: false },
    rom: { data: null, name: null, valid: false },
    save: { data: null, name: null, valid: true },
  };

  let GbaWasm = null;
  let wasmReady = false;
  let gba = null;
  let hasInit = false;
  let runGeneration = 0;
  let scheduledTimer = null;
  let audioContext = null;
  let audioOffset = 0;
  let lastFpsUpdate = 0;

  // key -> Set of input sources currently holding it. This keeps keyboard,
  // touch and gamepad input from releasing one another's buttons.
  const heldKeys = new Map();
  const pendingKeyChanges = new Map();
  // The core exports SRAM into the save slot during process_frame, one frame
  // after key_input delivers the save key. Persisting must wait for that
  // frame, otherwise localStorage receives the previous save bytes.
  let saveSlotToPersist = null;
  let savePersistCountdown = 0;

  function setStatus(message, kind = "") {
    elements.status.textContent = message;
    elements.status.className = `status${kind ? ` ${kind}` : ""}`;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function bytesToBase64(bytes) {
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  async function initialiseWasm() {
    try {
      if (typeof wasm_bindgen !== "function") {
        throw new Error("The wasm-bindgen loader did not load.");
      }

      // A Muse Space bundle can embed the .wasm binary and expose it as
      // base64. The ordinary web build leaves this undefined and lets the
      // generated loader fetch pkg/gba_rust_wasm_bg.wasm as before.
      const embedded = window.__GBA_WASM_BASE64__;
      if (typeof embedded === "string" && embedded.length > 0) {
        await wasm_bindgen({ module_or_path: base64ToBytes(embedded) });
      } else {
        await wasm_bindgen();
      }

      GbaWasm = wasm_bindgen.GbaWasm;
      if (typeof GbaWasm !== "function") {
        throw new Error("The emulator module loaded without its GbaWasm export.");
      }

      wasmReady = true;
      updateStartButton();
      setStatus("Choose a BIOS and ROM, then press Start emulator.");
    } catch (error) {
      console.error(error);
      setStatus(`Could not load the WebAssembly emulator: ${error.message || error}`, "error");
    }
  }

  function updateStartButton() {
    const ready = wasmReady && files.bios.valid && files.rom.valid;
    elements.start.disabled = !ready;
    elements.start.textContent = gba ? "Restart emulator" : "Start emulator";
  }

  function setFileCardState(kind, state, message) {
    const card = document.getElementById(`${kind}_card`);
    const status = document.getElementById(`${kind}_status`);
    card.classList.toggle("ready", state === "ready");
    card.classList.toggle("invalid", state === "invalid");
    status.textContent = message;
    status.title = message;
  }

  function validateFile(kind, file, data) {
    if (kind === "bios") {
      if (data.byteLength !== 16 * 1024) {
        return {
          valid: false,
          message: `${file.name} · ${formatBytes(data.byteLength)} · expected a 16 KB BIOS`,
        };
      }
      return { valid: true, message: `${file.name} · ${formatBytes(data.byteLength)}` };
    }

    if (kind === "rom") {
      if (data.byteLength < 192) {
        return {
          valid: false,
          message: `${file.name} · ${formatBytes(data.byteLength)} · too small to be a GBA ROM`,
        };
      }
      if (data.byteLength > 32 * 1024 * 1024) {
        return {
          valid: false,
          message: `${file.name} · ${formatBytes(data.byteLength)} · larger than the GBA's 32 MB ROM space`,
        };
      }
      return { valid: true, message: `${file.name} · ${formatBytes(data.byteLength)}` };
    }

    return { valid: true, message: `${file.name} · ${formatBytes(data.byteLength)}` };
  }

  async function loadFile(kind, file) {
    if (!file) return;

    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const result = validateFile(kind, file, data);
      files[kind] = { data, name: file.name, valid: result.valid };
      setFileCardState(kind, result.valid ? "ready" : "invalid", result.message);

      if (!result.valid) {
        setStatus(result.message, "error");
      } else if (kind === "bios") {
        setStatus(files.rom.valid ? "BIOS and ROM are ready." : "BIOS loaded. Now choose a game ROM.", "success");
      } else if (kind === "rom") {
        setStatus(files.bios.valid ? "BIOS and ROM are ready." : "ROM loaded. Now choose the GBA BIOS.", "success");
      } else {
        setStatus("Save file loaded. It will be used when the emulator starts.", "success");
      }
    } catch (error) {
      console.error(error);
      files[kind] = { data: null, name: null, valid: false };
      setFileCardState(kind, "invalid", `Could not read ${file.name}`);
      setStatus(`Could not read ${file.name}: ${error.message || error}`, "error");
    }

    updateStartButton();
  }

  function configureFileInput(kind, inputId) {
    const input = document.getElementById(inputId);
    input.addEventListener("change", () => {
      loadFile(kind, input.files && input.files[0]);
      // Allow selecting the same file again after replacing it on disk.
      input.value = "";
    });
  }

  function classifyDroppedFile(file) {
    const name = file.name.toLowerCase();
    if (name.endsWith(".gba") || name.endsWith(".rom")) return "rom";
    if (name.endsWith(".rustsav") || name.endsWith(".sav")) return "save";
    if (name.includes("bios") || file.size === 16 * 1024) return "bios";
    return null;
  }

  function configureDragAndDrop() {
    const setup = document.querySelector(".setup");
    const prevent = (event) => {
      event.preventDefault();
      event.stopPropagation();
    };

    ["dragenter", "dragover"].forEach((name) => {
      setup.addEventListener(name, (event) => {
        prevent(event);
        setup.querySelectorAll(".file-card").forEach((card) => card.classList.add("drag-over"));
      });
    });

    ["dragleave", "drop"].forEach((name) => {
      setup.addEventListener(name, (event) => {
        prevent(event);
        setup.querySelectorAll(".file-card").forEach((card) => card.classList.remove("drag-over"));
      });
    });

    setup.addEventListener("drop", (event) => {
      const dropped = [...(event.dataTransfer?.files || [])];
      if (dropped.length === 0) return;

      let recognised = 0;
      for (const file of dropped) {
        const kind = classifyDroppedFile(file);
        if (kind) {
          recognised += 1;
          loadFile(kind, file);
        }
      }
      if (recognised === 0) {
        setStatus("I couldn't tell whether that was a BIOS, ROM, or save file. Please use the file pickers.", "error");
      }
    });
  }

  function configureSaveSlots() {
    elements.saveSlotButtons.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-slot]");
      if (!button) return;
      elements.saveSlot.value = button.dataset.slot;
      elements.saveSlotButtons.querySelectorAll("button").forEach((candidate) => {
        candidate.setAttribute("aria-pressed", String(candidate === button));
      });
    });
  }

  function storageKey() {
    if (!files.rom.name) return null;
    const romName = files.rom.name.replace(/\.[^.]+$/, "");
    return `gba_save_${romName}`;
  }

  function loadSaveFromLocalStorage() {
    const key = storageKey();
    if (!key) return null;
    try {
      const encoded = window.localStorage.getItem(key);
      return encoded ? base64ToBytes(encoded) : null;
    } catch (error) {
      // Some embedded web views deny localStorage. Save download/upload still works.
      console.debug("localStorage is unavailable", error);
      return null;
    }
  }

  function persistSaveToLocalStorage() {
    const key = storageKey();
    if (!key || !gba) return false;
    try {
      window.localStorage.setItem(key, bytesToBase64(gba.get_save_state()));
      return true;
    } catch (error) {
      console.debug("Could not persist save to localStorage", error);
      return false;
    }
  }

  function setKey(key, pressed, source) {
    let sources = heldKeys.get(key);
    if (!sources) {
      sources = new Set();
      heldKeys.set(key, sources);
    }

    const wasPressed = sources.size > 0;
    if (pressed) sources.add(source);
    else sources.delete(source);
    const isPressed = sources.size > 0;

    if (wasPressed !== isPressed) {
      pendingKeyChanges.set(key, isPressed);
      if (isPressed && key >= KEY.SAVE_1 && key <= KEY.SAVE_5) {
        saveSlotToPersist = key - KEY.SAVE_1 + 1;
        savePersistCountdown = 2;
      }
    }

    document.querySelectorAll(`[data-key="${key}"]`).forEach((button) => {
      button.classList.toggle("active", isPressed);
      button.setAttribute("aria-pressed", String(isPressed));
    });
  }

  function releaseAllKeys() {
    for (const key of [...heldKeys.keys()]) {
      heldKeys.get(key).clear();
      pendingKeyChanges.set(key, false);
      document.querySelectorAll(`[data-key="${key}"]`).forEach((button) => {
        button.classList.remove("active");
        button.setAttribute("aria-pressed", "false");
      });
    }
  }

  function mapKeyboardKey(key) {
    switch (key.toLowerCase()) {
      case "z": return KEY.A;
      case "x": return KEY.B;
      case "q": return KEY.SELECT;
      case "w": return KEY.START;
      case "arrowright": return KEY.RIGHT;
      case "arrowleft": return KEY.LEFT;
      case "arrowup": return KEY.UP;
      case "arrowdown": return KEY.DOWN;
      case "s": return KEY.R;
      case "a": return KEY.L;
      case " ": return KEY.SPEEDUP;
      case "1": return KEY.SAVE_1;
      case "2": return KEY.SAVE_2;
      case "3": return KEY.SAVE_3;
      case "4": return KEY.SAVE_4;
      case "5": return KEY.SAVE_5;
      default: return null;
    }
  }

  function configureKeyboard() {
    const isFormTarget = (target) => target instanceof HTMLElement &&
      (target.matches("input, select, textarea") || target.isContentEditable);

    window.addEventListener("keydown", (event) => {
      if (isFormTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
      const key = mapKeyboardKey(event.key);
      if (key === null) return;
      event.preventDefault();
      if (!event.repeat) setKey(key, true, "keyboard");
    });

    window.addEventListener("keyup", (event) => {
      const key = mapKeyboardKey(event.key);
      if (key === null) return;
      event.preventDefault();
      setKey(key, false, "keyboard");
    });

    window.addEventListener("blur", releaseAllKeys);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) releaseAllKeys();
    });
  }

  function configureTouchControls() {
    document.querySelectorAll("[data-key]").forEach((button) => {
      const key = Number(button.dataset.key);
      button.setAttribute("aria-pressed", "false");

      button.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        button.setPointerCapture?.(event.pointerId);
        setKey(key, true, `pointer:${event.pointerId}`);
        navigator.vibrate?.(8);
      });

      const release = (event) => {
        event.preventDefault();
        setKey(key, false, `pointer:${event.pointerId}`);
      };
      button.addEventListener("pointerup", release);
      button.addEventListener("pointercancel", release);
      button.addEventListener("lostpointercapture", release);
      button.addEventListener("contextmenu", (event) => event.preventDefault());
    });
  }

  const gamepadButtonMap = new Map([
    [0, KEY.A],
    [1, KEY.B],
    [2, KEY.SELECT],
    [3, KEY.START],
    [4, KEY.L],
    [5, KEY.R],
    [6, KEY.SPEEDUP],
    [7, KEY.SPEEDUP],
    [8, KEY.SELECT],
    [9, KEY.START],
    [12, KEY.UP],
    [13, KEY.DOWN],
    [14, KEY.LEFT],
    [15, KEY.RIGHT],
  ]);
  const gamepadState = new Map();

  function setGamepadKey(key, pressed, source) {
    const stateKey = `${source}:${key}`;
    if (gamepadState.get(stateKey) === pressed) return;
    gamepadState.set(stateKey, pressed);
    setKey(key, pressed, source);
  }

  function pollGamepads() {
    if (!navigator.getGamepads) return;
    for (const gamepad of navigator.getGamepads()) {
      if (!gamepad) continue;
      const source = `gamepad:${gamepad.index}`;

      gamepad.buttons.forEach((button, index) => {
        const key = gamepadButtonMap.get(index);
        if (key !== undefined) setGamepadKey(key, button.pressed, source);
      });

      const x = gamepad.axes[0] || 0;
      const y = gamepad.axes[1] || 0;
      setGamepadKey(KEY.LEFT, x < -0.5, `${source}:axis-x`);
      setGamepadKey(KEY.RIGHT, x > 0.5, `${source}:axis-x`);
      setGamepadKey(KEY.UP, y < -0.5, `${source}:axis-y`);
      setGamepadKey(KEY.DOWN, y > 0.5, `${source}:axis-y`);
    }
  }

  function playAudio(audioData) {
    if (!audioContext || !audioData || audioData.length === 0) return;

    const frameCount = audioData.length / 2;
    const buffer = audioContext.createBuffer(2, frameCount, audioContext.sampleRate);
    for (let channel = 0; channel < 2; channel += 1) {
      const output = buffer.getChannelData(channel);
      for (let i = 0; i < frameCount; i += 1) {
        output[i] = audioData[i * 2 + channel];
      }
    }

    const source = audioContext.createBufferSource();
    source.buffer = buffer;
    source.connect(audioContext.destination);

    const earliest = audioContext.currentTime + 0.04;
    if (audioOffset < earliest) audioOffset = earliest;
    source.start(audioOffset);
    audioOffset += frameCount / audioContext.sampleRate;
  }

  function updateFps() {
    const now = performance.now();
    if (now - lastFpsUpdate < 250 || !gba) return;
    lastFpsUpdate = now;
    const fps = gba.get_fps();
    elements.fps.textContent = fps == null ? "FPS —" : `FPS ${Math.round(fps)}`;
  }

  function stopLoop() {
    runGeneration += 1;
    if (scheduledTimer !== null) {
      clearTimeout(scheduledTimer);
      scheduledTimer = null;
    }
  }

  function scheduleFrame(generation, delayMicros) {
    const delayMs = Math.max(0, Number(delayMicros / 1000n));
    scheduledTimer = setTimeout(() => runFrame(generation), delayMs);
  }

  function runFrame(generation) {
    if (generation !== runGeneration || !gba) return;

    try {
      const nowMicros = BigInt(Date.now() * 1000);
      if (!hasInit) {
        audioOffset = audioContext.currentTime + 0.05;
        gba.init(nowMicros);
        hasInit = true;
      }

      const nextDelayMicros = gba.process_frame(nowMicros);
      gba.display_picture(elements.canvas.getContext("2d"));
      playAudio(gba.get_audio_buffer());
      updateFps();

      pollGamepads();
      gba.input_frame_preprocess();

      if (saveSlotToPersist !== null && --savePersistCountdown <= 0) {
        const slot = saveSlotToPersist;
        saveSlotToPersist = null;
        if (persistSaveToLocalStorage()) {
          setStatus(`Saved to slot ${slot} in this browser.`, "success");
        } else {
          setStatus(`Save slot ${slot} updated in the emulator. Browser storage is unavailable, so download the save to keep it.`);
        }
      }

      for (const [key, pressed] of pendingKeyChanges) {
        gba.key_input(key, pressed);
      }
      pendingKeyChanges.clear();

      scheduleFrame(generation, nextDelayMicros);
    } catch (error) {
      console.error(error);
      stopLoop();
      document.body.classList.remove("running");
      elements.downloadSave.disabled = true;
      setStatus(`The emulator stopped: ${error.message || error}`, "error");
    }
  }

  async function startEmulator() {
    if (!wasmReady || !files.bios.valid || !files.rom.valid) return;

    try {
      stopLoop();
      releaseAllKeys();
      pendingKeyChanges.clear();
      saveSlotToPersist = null;
      savePersistCountdown = 0;

      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!audioContext) audioContext = new AudioContextClass();
      if (audioContext.state === "suspended") await audioContext.resume();

      const saveData = files.save.data || loadSaveFromLocalStorage();
      const saveSlot = Number(elements.saveSlot.value) - 1;
      gba = new GbaWasm(
        files.bios.data,
        files.rom.data,
        saveData,
        saveSlot,
        audioContext.sampleRate,
      );
      hasInit = false;
      document.body.classList.add("running");
      elements.placeholder.classList.add("hidden");
      elements.downloadSave.disabled = false;
      elements.fps.textContent = "FPS —";
      updateStartButton();
      setStatus(`Running ${files.rom.name}.`, "success");

      if (window.matchMedia("(max-width: 820px)").matches) {
        document.getElementById("screen_wrap").scrollIntoView({ behavior: "smooth", block: "start" });
      }

      const generation = runGeneration;
      scheduleFrame(generation, 0n);
    } catch (error) {
      console.error(error);
      gba = null;
      elements.downloadSave.disabled = true;
      updateStartButton();
      setStatus(`Could not start the emulator: ${error.message || error}`, "error");
    }
  }

  function downloadSave() {
    if (!gba) return;
    try {
      const blob = new Blob([gba.get_save_state()], { type: "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const romName = (files.rom.name || "gba").replace(/\.[^.]+$/, "");
      link.href = url;
      link.download = `${romName}-${Date.now()}.rustsav`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus("Save download started.", "success");
    } catch (error) {
      console.error(error);
      setStatus(`Could not download the save: ${error.message || error}`, "error");
    }
  }

  function configureFullscreen() {
    elements.fullscreen.addEventListener("click", async () => {
      try {
        if (document.fullscreenElement) {
          await document.exitFullscreen();
        } else if (elements.shell.requestFullscreen) {
          await elements.shell.requestFullscreen();
        } else {
          setStatus("Fullscreen is not available in this browser view.");
        }
      } catch (error) {
        console.debug("Fullscreen request failed", error);
        setStatus("Fullscreen is not available in this browser view.");
      }
    });
  }

  configureFileInput("bios", "bios_input");
  configureFileInput("rom", "rom_input");
  configureFileInput("save", "save_state_input");
  configureDragAndDrop();
  configureSaveSlots();
  configureKeyboard();
  configureTouchControls();
  configureFullscreen();
  elements.start.addEventListener("click", startEmulator);
  elements.downloadSave.addEventListener("click", downloadSave);

  initialiseWasm();
})();
