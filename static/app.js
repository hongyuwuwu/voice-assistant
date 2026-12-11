(() => {
  "use strict";

  const INPUT_SAMPLE_RATE = 16000;
  const OUTPUT_SAMPLE_RATE = 24000;
  const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;

  const ui = {
    status: document.getElementById("status"),
    hint: document.getElementById("hint"),
    start: document.getElementById("startButton"),
    stop: document.getElementById("stopButton"),
    interrupt: document.getElementById("interruptButton"),
    clear: document.getElementById("clearButton"),
    transcript: document.getElementById("transcript"),
    empty: document.getElementById("emptyState"),
    composer: document.getElementById("composer"),
    text: document.getElementById("textInput"),
    send: document.getElementById("sendButton"),
  };

  const state = {
    socket: null,
    manuallyClosing: false,
    sessionReady: false,
    audioContext: null,
    player: null,
    stream: null,
    sourceNode: null,
    captureNode: null,
    silentGain: null,
    microphoneStarting: false,
    microphoneStarted: false,
    suppressAudio: false,
    currentAssistantMessage: null,
    currentAssistantHasDelta: false,
  };

  function setStatus(text, mode = "idle") {
    ui.status.textContent = text;
    ui.status.dataset.state = mode;
  }

  function setHint(text, isError = false) {
    ui.hint.textContent = text;
    ui.hint.classList.toggle("error", isError);
  }

  function updateControls() {
    const open = Boolean(state.socket && state.socket.readyState === WebSocket.OPEN);
    const connecting = Boolean(state.socket && state.socket.readyState === WebSocket.CONNECTING);
    ui.start.disabled = open || connecting;
    ui.stop.disabled = !open && !connecting;
    ui.send.disabled = !open || !state.sessionReady;
    if (!open) ui.interrupt.disabled = true;
  }

  function removeEmptyState() {
    if (ui.empty) ui.empty.remove();
    ui.empty = null;
  }

  function addMessage(role, text = "") {
    removeEmptyState();
    const row = document.createElement("div");
    row.className = `message ${role}`;
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    if (role !== "system") {
      const label = document.createElement("span");
      label.className = "role";
      label.textContent = role === "user" ? "董事长" : "小秘";
      bubble.appendChild(label);
    }
    const content = document.createElement("span");
    content.className = "content";
    content.textContent = text;
    bubble.appendChild(content);
    row.appendChild(bubble);
    ui.transcript.appendChild(row);
    ui.transcript.scrollTop = ui.transcript.scrollHeight;
    return content;
  }

  function appendAssistantDelta(delta) {
    if (!delta) return;
    if (!state.currentAssistantMessage) {
      state.currentAssistantMessage = addMessage("assistant");
      state.currentAssistantHasDelta = false;
    }
    state.currentAssistantMessage.textContent += delta;
    state.currentAssistantHasDelta = true;
    ui.transcript.scrollTop = ui.transcript.scrollHeight;
  }

  function finishAssistantTranscript(transcript) {
    if (!transcript) return;
    if (!state.currentAssistantMessage) {
      state.currentAssistantMessage = addMessage("assistant", transcript);
    } else if (!state.currentAssistantHasDelta) {
      state.currentAssistantMessage.textContent = transcript;
    }
  }

  function resampleLinear(samples, sourceRate, targetRate) {
    if (!samples.length) return new Float32Array(0);
    if (sourceRate === targetRate) return samples;
    const ratio = sourceRate / targetRate;
    const outputLength = Math.max(1, Math.floor(samples.length / ratio));
    const output = new Float32Array(outputLength);
    for (let i = 0; i < outputLength; i += 1) {
      const position = i * ratio;
      const left = Math.floor(position);
      const right = Math.min(left + 1, samples.length - 1);
      const fraction = position - left;
      output[i] = samples[left] * (1 - fraction) + samples[right] * fraction;
    }
    return output;
  }

  function floatToPcm16(samples) {
    const buffer = new ArrayBuffer(samples.length * 2);
    const view = new DataView(buffer);
    for (let i = 0; i < samples.length; i += 1) {
      const sample = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    }
    return buffer;
  }

  function sendMicrophoneSamples(samples) {
    const socket = state.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || !state.sessionReady) return;
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) return;
    const resampled = resampleLinear(samples, state.audioContext.sampleRate, INPUT_SAMPLE_RATE);
    if (resampled.length) socket.send(floatToPcm16(resampled));
  }

  class PCMStreamPlayer {
    constructor(audioContext) {
      this.audioContext = audioContext;
      this.nextPlayTime = 0;
      this.sources = new Set();
    }

    enqueue(base64Audio) {
      if (!base64Audio || this.audioContext.state === "closed") return;
      const binary = atob(base64Audio);
      if (binary.length < 2) return;
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const view = new DataView(bytes.buffer);
      const frameCount = Math.floor(bytes.length / 2);
      const buffer = this.audioContext.createBuffer(1, frameCount, OUTPUT_SAMPLE_RATE);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < frameCount; i += 1) {
        channel[i] = view.getInt16(i * 2, true) / 32768;
      }

      const source = this.audioContext.createBufferSource();
      source.buffer = buffer;
      source.connect(this.audioContext.destination);
      const startAt = Math.max(this.audioContext.currentTime + 0.025, this.nextPlayTime);
      source.start(startAt);
      this.nextPlayTime = startAt + buffer.duration;
      this.sources.add(source);
      source.onended = () => {
        source.disconnect();
        this.sources.delete(source);
      };
    }

    clear() {
      this.nextPlayTime = 0;
      for (const source of this.sources) {
        source.onended = null;
        try { source.stop(); } catch (_) { /* 已停止的节点无需重复处理。 */ }
        source.disconnect();
      }
      this.sources.clear();
    }
  }

  async function ensureAudio() {
    if (state.audioContext && state.audioContext.state !== "closed") {
      if (state.audioContext.state === "suspended") await state.audioContext.resume();
      return;
    }
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) throw new Error("此浏览器不支持 Web Audio，仍可使用文字对话。");
    state.audioContext = new AudioContextClass();
    state.player = new PCMStreamPlayer(state.audioContext);
    if (state.audioContext.state === "suspended") await state.audioContext.resume();
  }

  async function createWorkletCapture() {
    const processorSource = [
      "class PCMCaptureProcessor extends AudioWorkletProcessor {",
      "  process(inputs) {",
      "    const channel = inputs[0] && inputs[0][0];",
      "    if (channel && channel.length) this.port.postMessage(new Float32Array(channel));",
      "    return true;",
      "  }",
      "}",
      'registerProcessor("pcm-capture-processor", PCMCaptureProcessor);',
    ].join("\n");
    const blob = new Blob([processorSource], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    try {
      await state.audioContext.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    const node = new AudioWorkletNode(state.audioContext, "pcm-capture-processor");
    node.port.onmessage = (event) => sendMicrophoneSamples(event.data);
    return node;
  }

  function createFallbackCapture() {
    const node = state.audioContext.createScriptProcessor(2048, 1, 1);
    node.onaudioprocess = (event) => {
      sendMicrophoneSamples(new Float32Array(event.inputBuffer.getChannelData(0)));
    };
    return node;
  }

  async function startMicrophone() {
    if (state.microphoneStarting || state.microphoneStarted) return;
    state.microphoneStarting = true;
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error("无法使用麦克风。请通过 localhost 或 HTTPS 打开页面。");
      }
      await ensureAudio();
      state.stream = await navigator.mediaDevices.getUserMedia({
        video: false,
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (!state.socket || state.socket.readyState !== WebSocket.OPEN) {
        stopMicrophone();
        return;
      }

      state.sourceNode = state.audioContext.createMediaStreamSource(state.stream);
      if (state.audioContext.audioWorklet && window.AudioWorkletNode) {
        try {
          state.captureNode = await createWorkletCapture();
        } catch (error) {
          console.warn("AudioWorklet 不可用，回退到 ScriptProcessor。", error);
          state.captureNode = createFallbackCapture();
        }
      } else {
        state.captureNode = createFallbackCapture();
      }
      state.silentGain = state.audioContext.createGain();
      state.silentGain.gain.value = 0;
      state.sourceNode.connect(state.captureNode);
      state.captureNode.connect(state.silentGain);
      state.silentGain.connect(state.audioContext.destination);
      state.microphoneStarted = true;
      setStatus("请开始说话", "listening");
      setHint("正在聆听。你开口时可打断播报；佩戴耳机效果更好。");
    } catch (error) {
      const message = error && error.name === "NotAllowedError"
        ? "麦克风权限被拒绝。可在浏览器地址栏重新授权，当前仍能使用文字对话。"
        : `语音采集不可用：${error.message || error}。当前仍能使用文字对话。`;
      setHint(message, true);
      setStatus("仅文字模式", "ready");
      stopMicrophone();
    } finally {
      state.microphoneStarting = false;
    }
  }

  function stopMicrophone() {
    if (state.sourceNode) {
      try { state.sourceNode.disconnect(); } catch (_) { /* 忽略已断开的节点。 */ }
    }
    if (state.captureNode) {
      try { state.captureNode.disconnect(); } catch (_) { /* 忽略已断开的节点。 */ }
      if (state.captureNode.port) state.captureNode.port.onmessage = null;
      state.captureNode.onaudioprocess = null;
    }
    if (state.silentGain) {
      try { state.silentGain.disconnect(); } catch (_) { /* 忽略已断开的节点。 */ }
    }
    if (state.stream) {
      for (const track of state.stream.getTracks()) track.stop();
    }
    state.stream = null;
    state.sourceNode = null;
    state.captureNode = null;
    state.silentGain = null;
    state.microphoneStarted = false;
  }

  async function handleServerEvent(event) {
    switch (event.type) {
      case "session.created":
        setStatus("正在配置助手", "connecting");
        break;
      case "session.updated":
        state.sessionReady = true;
        updateControls();
        setStatus("正在启用麦克风", "ready");
        await startMicrophone();
        break;
      case "input_audio_buffer.speech_started":
        state.suppressAudio = true;
        if (state.player) state.player.clear();
        state.currentAssistantMessage = null;
        ui.interrupt.disabled = true;
        setStatus("听到你说话了", "listening");
        break;
      case "input_audio_buffer.speech_stopped":
        setStatus("正在思考", "responding");
        break;
      case "conversation.item.input_audio_transcription.completed":
        if (event.transcript) addMessage("user", event.transcript);
        break;
      case "response.created":
        state.suppressAudio = false;
        state.currentAssistantMessage = null;
        state.currentAssistantHasDelta = false;
        ui.interrupt.disabled = false;
        setStatus("正在回复", "responding");
        break;
      case "response.audio_transcript.delta":
      case "response.text.delta":
        appendAssistantDelta(event.delta || "");
        break;
      case "response.audio_transcript.done":
        finishAssistantTranscript(event.transcript || "");
        break;
      case "response.text.done":
        finishAssistantTranscript(event.text || "");
        break;
      case "response.audio.delta":
        if (state.suppressAudio) break;
        if (!state.player) await ensureAudio();
        state.player.enqueue(event.delta);
        setStatus("正在播报", "responding");
        break;
      case "response.done":
        state.currentAssistantMessage = null;
        state.currentAssistantHasDelta = false;
        ui.interrupt.disabled = true;
        setStatus(state.microphoneStarted ? "请继续说话" : "文字对话中", state.microphoneStarted ? "listening" : "ready");
        break;
      case "server.error":
        setHint(event.message || "服务端发生错误。", true);
        setStatus("连接异常", "error");
        break;
      case "error":
        setHint(event.error && event.error.message ? event.error.message : "模型服务返回错误。", true);
        setStatus("模型错误", "error");
        ui.interrupt.disabled = true;
        break;
      default:
        break;
    }
  }

  async function startSession() {
    if (state.socket && [WebSocket.OPEN, WebSocket.CONNECTING].includes(state.socket.readyState)) return;
    state.manuallyClosing = false;
    state.sessionReady = false;
    state.suppressAudio = false;
    state.currentAssistantMessage = null;
    setHint("正在连接 Python 服务和 Qwen Realtime……");
    setStatus("连接中", "connecting");
    updateControls();
    ui.start.disabled = true;

    try {
      await ensureAudio();
    } catch (error) {
      setHint(error.message, true);
    }

    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${protocol}://${window.location.host}/ws`);
    state.socket = socket;
    updateControls();

    socket.onopen = () => {
      if (state.socket !== socket) return;
      setStatus("等待模型会话", "connecting");
      updateControls();
    };
    socket.onmessage = (message) => {
      if (state.socket !== socket) return;
      let event;
      try {
        event = JSON.parse(message.data);
      } catch (_) {
        setHint("收到无法解析的服务端消息。", true);
        return;
      }
      handleServerEvent(event).catch((error) => {
        console.error(error);
        setHint(`处理语音事件失败：${error.message || error}`, true);
      });
    };
    socket.onerror = () => {
      if (state.socket !== socket) return;
      setHint("WebSocket 连接失败，请确认 Python 服务正在运行。", true);
      setStatus("连接失败", "error");
    };
    socket.onclose = () => {
      if (state.socket !== socket) return;
      state.sessionReady = false;
      stopMicrophone();
      if (state.player) state.player.clear();
      if (!state.manuallyClosing) {
        setStatus("已断开", "idle");
      }
      state.socket = null;
      updateControls();
    };
  }

  function stopSession() {
    state.manuallyClosing = true;
    const socket = state.socket;
    state.socket = null;
    state.sessionReady = false;
    state.suppressAudio = true;
    stopMicrophone();
    if (state.player) state.player.clear();
    if (socket && socket.readyState <= WebSocket.OPEN) {
      socket.close(1000, "用户结束对话");
    }
    state.currentAssistantMessage = null;
    setStatus("未连接", "idle");
    setHint("点击“开始对话”并允许使用麦克风。佩戴耳机可减少回声。");
    updateControls();
  }

  ui.start.addEventListener("click", startSession);
  ui.stop.addEventListener("click", stopSession);
  ui.interrupt.addEventListener("click", () => {
    if (state.player) state.player.clear();
    state.suppressAudio = true;
    state.currentAssistantMessage = null;
    ui.interrupt.disabled = true;
    if (state.socket && state.socket.readyState === WebSocket.OPEN) {
      state.socket.send(JSON.stringify({ type: "response.cancel" }));
    }
    setStatus(state.microphoneStarted ? "请继续说话" : "文字对话中", state.microphoneStarted ? "listening" : "ready");
  });
  ui.clear.addEventListener("click", () => {
    ui.transcript.replaceChildren();
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "记录已清空，可以开始新的对话。";
    ui.transcript.appendChild(empty);
    ui.empty = empty;
    state.currentAssistantMessage = null;
  });
  ui.composer.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = ui.text.value.trim();
    if (!text || !state.socket || state.socket.readyState !== WebSocket.OPEN || !state.sessionReady) return;
    state.socket.send(JSON.stringify({ type: "text.message", text }));
    addMessage("user", text);
    ui.text.value = "";
  });
  window.addEventListener("beforeunload", () => {
    stopMicrophone();
    if (state.socket && state.socket.readyState === WebSocket.OPEN) state.socket.close();
  });
})();
