// Tabdock live viewer. Shows frames of a remote page and, on interactable links, sends the
// viewer's mouse, keyboard, wheel and touch input back. Plain script: no framework, no build step.
(() => {
  'use strict';

  const RETRY_DELAYS_MS = [1000, 2000, 4000];
  const DOUBLE_ESCAPE_MS = 600;
  const MAX_TEXT_LENGTH = 2000;
  const MAX_TOUCH_POINTS = 10;
  const MAX_UPSCALE = 2;
  const SIZE_REPORT_DELAY_MS = 150;
  const MOVED_NOTE_MS = 6000;
  const WHEEL_LINE_PX = 33;
  const MOUSE_BUTTONS = ['left', 'middle', 'right', 'back', 'forward'];
  // Kept in the hidden text field so that a backspace on an on-screen keyboard has something to delete.
  const CAPTURE_FILLER = ' ';

  const STATUS_TEXT = { connecting: 'Connecting…', live: 'Live', lost: 'Disconnected', ended: 'Ended' };
  const END_TEXT = {
    timeout: 'This live view has expired.',
    closed: 'This live view was closed by the person who shared it.',
    target_destroyed: 'The page, or the browser it was open in, has been closed.',
    userDone: 'Thank you. The person who shared this page has been told that you are finished.',
    userFailed: 'Thank you. Your feedback was sent to the person who shared this page.',
    gone: 'This live view has ended, or its link has expired.',
  };

  const byId = (id) => document.getElementById(id);
  const stage = byId('stage');
  const screen = byId('screen');
  const capture = byId('capture');
  const notice = byId('notice');
  const card = byId('card');
  const cardButton = byId('card-button');
  const doneButton = byId('done-button');
  const failButton = byId('fail-button');
  const retryButton = byId('retry-button');
  const failDialog = byId('fail-dialog');
  const context = screen.getContext('2d', { alpha: false });

  const viewId = new URLSearchParams(location.search).get('i') || '';
  const state = {
    socket: null,
    interactive: false,
    resizable: false,
    sizeKey: '',
    sizeTimer: 0,
    movedTimer: 0,
    ended: false,
    wasLive: false,
    attempt: 0,
    retryTimer: 0,
    imageType: 'image/jpeg',
    geometry: null,
    received: 0,
    painted: 0,
    deadline: 0,
    showTimer: false,
    cardKey: '',
    hasCard: false,
    lastEscape: 0,
    composing: false,
    skipInput: false,
    pressed: 0,
    pendingMove: null,
    pendingWheel: null,
    pendingTouch: null,
    flushQueued: false,
    touchSlots: new Map(),
  };

  // ---- Status -------------------------------------------------------------------------------

  function setStatus(name, text) {
    byId('status').dataset.state = name;
    byId('status-text').textContent = text || STATUS_TEXT[name];
  }

  function showNotice(text) {
    notice.textContent = text;
    notice.hidden = text === '';
  }

  function applyMode() {
    const mode = byId('mode');
    mode.hidden = state.ended || !state.wasLive;
    mode.textContent = state.interactive ? 'Interactive' : 'View only';
    stage.dataset.interactive = String(state.interactive);
    capture.hidden = !state.interactive;
    byId('hint').hidden = !state.interactive;
    byId('keyboard-button').hidden = !(state.interactive && matchMedia('(pointer: coarse)').matches);
    const verdict = state.interactive && state.hasCard;
    doneButton.hidden = !verdict;
    failButton.hidden = !verdict;
    if (state.interactive) resetCapture();
  }

  // Says which page the picture is of. In a view that follows the person this changes when a
  // pop-up or a new tab opens, and again when it closes.
  function showPage(value, moved) {
    const page = value && typeof value === 'object' ? value : null;
    const address = page ? String(page.address || '') : '';
    const title = page ? String(page.title || '') : '';
    byId('page-address').textContent = address;
    byId('page-title').textContent = title === address ? '' : title;
    byId('page').hidden = state.ended || (address === '' && title === '');
    if (!moved) return;
    clearTimeout(state.movedTimer);
    byId('page-moved').hidden = false;
    state.movedTimer = setTimeout(() => {
      byId('page-moved').hidden = true;
    }, MOVED_NOTE_MS);
  }

  function updateTimer() {
    const timer = byId('timer');
    timer.hidden = state.ended || !state.showTimer || !state.deadline;
    if (timer.hidden) return;
    const seconds = Math.max(0, Math.ceil((state.deadline - Date.now()) / 1000));
    const pad = (value) => String(value).padStart(2, '0');
    const hours = Math.floor(seconds / 3600);
    const clock = `${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
    timer.textContent = `Expires in ${hours > 0 ? `${hours}:` : ''}${clock}`;
  }

  function finish(reason) {
    state.ended = true;
    state.interactive = false;
    clearTimeout(state.retryTimer);
    const socket = state.socket;
    state.socket = null;
    if (socket) socket.close();
    if (failDialog.open) failDialog.close();
    clearTimeout(state.sizeTimer);
    showPage(null, false);
    setStatus('ended');
    applyMode();
    updateTimer();
    retryButton.hidden = true;
    screen.hidden = true;
    byId('background-note').hidden = true;
    showNotice(END_TEXT[reason] || END_TEXT.gone);
  }

  // ---- Connection ---------------------------------------------------------------------------

  function streamUrl() {
    // Relative to this page, so a server published under a path prefix keeps working.
    const url = new URL(encodeURIComponent(viewId), location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.search = '';
    url.hash = '';
    return url.href;
  }

  function connect() {
    clearTimeout(state.retryTimer);
    retryButton.hidden = true;
    if (state.attempt === 0) setStatus('connecting');
    const socket = new WebSocket(streamUrl());
    socket.binaryType = 'arraybuffer';
    state.socket = socket;
    socket.addEventListener('message', (event) => {
      if (socket !== state.socket) return;
      if (typeof event.data === 'string') onControl(event.data);
      else showFrame(event.data);
    });
    socket.addEventListener('close', () => {
      if (socket !== state.socket) return;
      state.socket = null;
      onDisconnected();
    });
  }

  // A browser hides why a WebSocket failed, so ask the page address: it answers 404 once the view is gone.
  async function viewIsGone() {
    try {
      return (await fetch(location.href, { cache: 'no-store' })).status === 404;
    } catch {
      return false;
    }
  }

  function onDisconnected() {
    if (state.ended) return;
    state.interactive = false;
    applyMode();
    if (state.attempt >= RETRY_DELAYS_MS.length) {
      setStatus('lost');
      retryButton.hidden = false;
      if (screen.hidden) showNotice('The page could not be reached. Check your connection and try again.');
      return;
    }
    const delay = RETRY_DELAYS_MS[state.attempt];
    state.attempt += 1;
    setStatus('reconnecting', `Reconnecting… (attempt ${state.attempt} of ${RETRY_DELAYS_MS.length})`);
    state.retryTimer = setTimeout(async () => {
      if (await viewIsGone()) finish('gone');
      else if (!state.ended) connect();
    }, delay);
  }

  function onControl(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.type === 'hello') {
      state.attempt = 0;
      state.wasLive = true;
      state.interactive = message.interactable === true;
      state.resizable = state.interactive && message.resizable === true;
      state.sizeKey = '';
      state.imageType = message.imageType === 'image/png' ? 'image/png' : 'image/jpeg';
      state.showTimer = message.showTimer === true;
      state.deadline = Date.now() + (Number(message.remainingMs) || 0);
      setStatus('live');
      renderCard(message.card);
      applyMode();
      updateTimer();
      byId('background-note').hidden = message.hidden !== true;
      showPage(message.page, false);
      reportSize(0);
    } else if (message.type === 'page') {
      showPage(message, message.moved === true);
    } else if (message.type === 'geometry') {
      const width = Number(message.width);
      const height = Number(message.height);
      if (width > 0 && height > 0) state.geometry = { width, height };
    } else if (message.type === 'card') {
      renderCard(message.card);
      applyMode();
    } else if (message.type === 'visibility') {
      byId('background-note').hidden = message.hidden !== true;
    } else if (message.type === 'end') {
      finish(String(message.reason));
    }
  }

  // ---- Picture ------------------------------------------------------------------------------

  function showFrame(buffer) {
    state.received += 1;
    const order = state.received;
    const blob = new Blob([buffer], { type: state.imageType });
    if (typeof createImageBitmap === 'function') {
      createImageBitmap(blob).then(
        (bitmap) => {
          paint(bitmap, bitmap.width, bitmap.height, order);
          bitmap.close();
        },
        () => undefined,
      );
      return;
    }
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.addEventListener('load', () => {
      paint(image, image.naturalWidth, image.naturalHeight, order);
      URL.revokeObjectURL(url);
    });
    image.addEventListener('error', () => URL.revokeObjectURL(url));
    image.src = url;
  }

  // Decoding is asynchronous, so a frame can finish after a newer one; it is then skipped.
  function paint(source, width, height, order) {
    if (state.ended || order < state.painted || !width || !height) return;
    state.painted = order;
    const resized = screen.width !== width || screen.height !== height;
    if (resized) {
      screen.width = width;
      screen.height = height;
    }
    context.drawImage(source, 0, 0);
    if (screen.hidden) {
      screen.hidden = false;
      showNotice('');
      fit();
    } else if (resized) {
      fit();
    }
  }

  // The room there is for the picture. It does not depend on the picture itself.
  function stageBox() {
    const style = getComputedStyle(stage);
    return {
      width: stage.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      height: stage.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
    };
  }

  // On a resizable view the remote page takes the size of this window's picture area, so that
  // it fills a phone as well as a desktop. Sent after the size has been steady for a moment.
  function reportSize(delay) {
    clearTimeout(state.sizeTimer);
    state.sizeTimer = setTimeout(() => {
      if (!state.resizable || !state.interactive) return;
      const box = stageBox();
      const width = Math.round(box.width);
      const height = Math.round(box.height);
      const scale = Math.round((window.devicePixelRatio || 1) * 100) / 100;
      if (!(width > 0) || !(height > 0)) return;
      const key = `${width}x${height}@${scale}`;
      if (key === state.sizeKey) return;
      state.sizeKey = key;
      send({ type: 'size', width, height, scale });
    }, delay);
  }

  // Sizes the canvas to the largest box that fits the stage and keeps the shape of the page.
  function fit() {
    if (!screen.width || !screen.height) return;
    const { width, height } = stageBox();
    const natural = state.geometry ? state.geometry.width / screen.width : 1;
    const scale = Math.min(width / screen.width, height / screen.height, natural * MAX_UPSCALE);
    if (!(scale > 0)) return;
    screen.style.width = `${Math.max(1, Math.floor(screen.width * scale))}px`;
    screen.style.height = `${Math.max(1, Math.floor(screen.height * scale))}px`;
  }

  // ---- Input --------------------------------------------------------------------------------

  function send(message) {
    const socket = state.socket;
    if (state.interactive && socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  // Maps a point of this window to CSS pixels of the remote page, whatever the canvas is scaled to.
  function pagePoint(clientX, clientY) {
    const box = screen.getBoundingClientRect();
    if (!state.geometry || !box.width || !box.height) return null;
    const ratio = (value) => Math.min(1, Math.max(0, value));
    return {
      x: Math.round(ratio((clientX - box.left) / box.width) * state.geometry.width * 100) / 100,
      y: Math.round(ratio((clientY - box.top) / box.height) * state.geometry.height * 100) / 100,
    };
  }

  function modifiersOf(event) {
    return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
  }

  // Movement is sent at most once per painted frame; presses and releases go out at once, in order.
  function flush() {
    state.flushQueued = false;
    const move = state.pendingMove;
    const wheel = state.pendingWheel;
    const touch = state.pendingTouch;
    state.pendingMove = null;
    state.pendingWheel = null;
    state.pendingTouch = null;
    if (move) send({ type: 'mouse', action: 'move', ...move });
    if (wheel) send({ type: 'wheel', ...wheel });
    if (touch) send({ type: 'touch', action: 'move', points: touch });
  }

  function queueFlush() {
    if (state.flushQueued) return;
    state.flushQueued = true;
    requestAnimationFrame(flush);
  }

  function sendButton(action, event) {
    const point = pagePoint(event.clientX, event.clientY);
    const button = MOUSE_BUTTONS[event.button];
    if (!point || !button) return false;
    flush();
    send({
      type: 'mouse',
      action,
      x: point.x,
      y: point.y,
      button,
      buttons: event.buttons & 31,
      clickCount: Math.min(3, Math.max(1, event.detail || 1)),
      modifiers: modifiersOf(event),
    });
    return true;
  }

  screen.addEventListener('mousedown', (event) => {
    if (!state.interactive) return;
    event.preventDefault();
    capture.focus({ preventScroll: true });
    if (sendButton('down', event)) state.pressed += 1;
  });

  // On the window, so a drag that leaves the canvas still ends.
  window.addEventListener('mouseup', (event) => {
    if (!state.interactive || state.pressed === 0) return;
    state.pressed -= 1;
    sendButton('up', event);
  });

  window.addEventListener('mousemove', (event) => {
    if (!state.interactive || (event.target !== screen && state.pressed === 0)) return;
    const point = pagePoint(event.clientX, event.clientY);
    if (!point) return;
    state.pendingMove = { x: point.x, y: point.y, buttons: event.buttons & 31, modifiers: modifiersOf(event) };
    queueFlush();
  });

  screen.addEventListener('contextmenu', (event) => {
    if (state.interactive) event.preventDefault();
  });

  screen.addEventListener(
    'wheel',
    (event) => {
      if (!state.interactive) return;
      event.preventDefault();
      const point = pagePoint(event.clientX, event.clientY);
      if (!point) return;
      const unit = event.deltaMode === 1 ? WHEEL_LINE_PX : event.deltaMode === 2 ? stage.clientHeight : 1;
      const pending = state.pendingWheel || { deltaX: 0, deltaY: 0 };
      state.pendingWheel = {
        x: point.x,
        y: point.y,
        deltaX: pending.deltaX + event.deltaX * unit,
        deltaY: pending.deltaY + event.deltaY * unit,
        modifiers: modifiersOf(event),
      };
      queueFlush();
    },
    { passive: false },
  );

  // Touch identifiers can be any number; the stream wants small stable ones.
  function touchPoints(touches) {
    const points = [];
    for (const touch of touches) {
      let slot = state.touchSlots.get(touch.identifier);
      if (slot === undefined) {
        const used = new Set(state.touchSlots.values());
        slot = 0;
        while (used.has(slot)) slot += 1;
        if (slot >= MAX_TOUCH_POINTS) continue;
        state.touchSlots.set(touch.identifier, slot);
      }
      const point = pagePoint(touch.clientX, touch.clientY);
      if (point) points.push({ id: slot, x: point.x, y: point.y });
    }
    return points;
  }

  function onTouch(action, event) {
    if (!state.interactive) return;
    event.preventDefault();
    if (action === 'move') {
      state.pendingTouch = touchPoints(event.touches);
      queueFlush();
      return;
    }
    flush();
    if (action !== 'start') for (const touch of event.changedTouches) state.touchSlots.delete(touch.identifier);
    const points = action === 'cancel' ? [] : touchPoints(event.touches);
    if (action === 'cancel') state.touchSlots.clear();
    if (action === 'start' && points.length === 0) return;
    send({ type: 'touch', action, points });
  }

  for (const [name, action] of [
    ['touchstart', 'start'],
    ['touchmove', 'move'],
    ['touchend', 'end'],
    ['touchcancel', 'cancel'],
  ]) {
    screen.addEventListener(name, (event) => onTouch(action, event), { passive: false });
  }

  // ---- Keyboard -----------------------------------------------------------------------------

  function resetCapture() {
    capture.value = CAPTURE_FILLER;
    if (document.activeElement === capture) capture.setSelectionRange(CAPTURE_FILLER.length, CAPTURE_FILLER.length);
  }

  function sendText(text) {
    if (text) send({ type: 'text', text: text.slice(0, MAX_TEXT_LENGTH) });
  }

  function tapKey(key) {
    send({ type: 'key', action: 'down', key, code: key, modifiers: 0 });
    send({ type: 'key', action: 'up', key, code: key, modifiers: 0 });
  }

  function onKey(action, event) {
    if (!state.interactive) return;
    // Input methods and on-screen keyboards report no usable key; their text arrives as input events.
    if (event.isComposing || !event.code || event.key === 'Process' || event.key === 'Unidentified') return;
    if (action === 'down' && event.key === 'Escape' && !event.repeat) {
      const now = Date.now();
      if (now - state.lastEscape < DOUBLE_ESCAPE_MS) {
        state.lastEscape = 0;
        event.preventDefault();
        byId('title').focus();
        return;
      }
      state.lastEscape = now;
    }
    // Copy, cut and paste stay with this device; pasted text is sent as text by the paste handler.
    if ((event.ctrlKey || event.metaKey) && ['KeyC', 'KeyX', 'KeyV'].includes(event.code)) return;
    event.preventDefault();
    send({
      type: 'key',
      action,
      key: event.key,
      code: event.code,
      modifiers: modifiersOf(event),
      repeat: event.repeat === true,
    });
  }

  capture.addEventListener('keydown', (event) => onKey('down', event));
  capture.addEventListener('keyup', (event) => onKey('up', event));
  capture.addEventListener('focus', resetCapture);

  capture.addEventListener('paste', (event) => {
    event.preventDefault();
    sendText(event.clipboardData ? event.clipboardData.getData('text/plain') : '');
  });

  capture.addEventListener('compositionstart', () => {
    state.composing = true;
  });

  capture.addEventListener('compositionend', (event) => {
    state.composing = false;
    // Some browsers follow this with an input event for the same text.
    state.skipInput = true;
    setTimeout(() => {
      state.skipInput = false;
    }, 0);
    sendText(event.data);
    resetCapture();
  });

  capture.addEventListener('input', () => {
    if (state.composing) return;
    const value = capture.value;
    if (!state.skipInput) {
      if (value.length < CAPTURE_FILLER.length) tapKey('Backspace');
      else if (value.slice(CAPTURE_FILLER.length) === '\n') tapKey('Enter');
      else sendText(value.slice(CAPTURE_FILLER.length));
    }
    resetCapture();
  });

  byId('keyboard-button').addEventListener('click', () => capture.focus({ preventScroll: true }));

  // ---- Instructions and verdict ---------------------------------------------------------------

  function appendInline(parent, text) {
    let last = 0;
    for (const match of text.matchAll(/\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`/g)) {
      if (match.index > last) parent.append(text.slice(last, match.index));
      const token = match[0];
      const marker = token.startsWith('**') ? 2 : 1;
      const node = document.createElement(token.startsWith('`') ? 'code' : marker === 2 ? 'strong' : 'em');
      node.textContent = token.slice(marker, -marker);
      parent.append(node);
      last = match.index + token.length;
    }
    if (last < text.length) parent.append(text.slice(last));
  }

  // A small, safe subset of Markdown: paragraphs, headings, bullet lists, emphasis and inline code.
  // Everything is built from text nodes; anything else is shown as written.
  function appendMarkdown(parent, source) {
    for (const block of source.split(/\n{2,}/)) {
      const lines = block.split('\n');
      if (lines.every((line) => /^\s*[-*] /.test(line))) {
        const list = document.createElement('ul');
        for (const line of lines) {
          const item = document.createElement('li');
          appendInline(item, line.replace(/^\s*[-*] /, ''));
          list.append(item);
        }
        parent.append(list);
        continue;
      }
      const paragraph = document.createElement('p');
      const heading = /^#{1,6} +(.+)$/.exec(block);
      if (heading) {
        const strong = document.createElement('strong');
        strong.textContent = heading[1];
        paragraph.append(strong);
      } else {
        appendInline(paragraph, block);
      }
      parent.append(paragraph);
    }
  }

  function showCard(visible) {
    card.hidden = !visible;
    cardButton.setAttribute('aria-expanded', String(visible));
    if (visible && card.dataset.layout === 'modal') byId('card-close').focus();
    fit();
  }

  function renderCard(value) {
    const next = value && typeof value === 'object' ? value : null;
    const key = JSON.stringify(next);
    state.hasCard = next !== null;
    cardButton.hidden = next === null;
    if (next === null) {
      state.cardKey = key;
      showCard(false);
      return;
    }
    card.dataset.layout = next.layout === 'panel' ? 'panel' : 'modal';
    byId('card-title').textContent = next.title || 'Instructions';
    doneButton.textContent = String(next.doneLabel || '');
    failButton.textContent = String(next.failLabel || '');

    const requester = byId('card-requester');
    requester.hidden = !next.requesterName;
    requester.textContent = next.requesterName ? `Requested by ${next.requesterName}` : '';

    const summary = byId('card-summary');
    summary.replaceChildren();
    summary.hidden = !next.summary;
    if (next.summary && next.format === 'markdown') {
      appendMarkdown(summary, String(next.summary));
    } else if (next.summary) {
      const paragraph = document.createElement('p');
      paragraph.textContent = String(next.summary);
      summary.append(paragraph);
    }

    const steps = byId('card-steps');
    const items = Array.isArray(next.steps) ? next.steps : [];
    steps.replaceChildren();
    steps.hidden = items.length === 0;
    items.forEach((text, index) => {
      const item = document.createElement('li');
      item.textContent = String(text);
      if (index === next.currentStep) item.setAttribute('aria-current', 'step');
      else if (typeof next.currentStep === 'number' && index < next.currentStep) item.dataset.done = 'true';
      steps.append(item);
    });

    // Reconnecting brings the same card again; only new instructions are put in front of the viewer.
    if (key !== state.cardKey) showCard(true);
    state.cardKey = key;
  }

  cardButton.addEventListener('click', () => showCard(card.hidden));
  byId('card-close').addEventListener('click', () => {
    showCard(false);
    cardButton.focus();
  });
  card.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    showCard(false);
    cardButton.focus();
  });

  doneButton.addEventListener('click', () => send({ type: 'verdict', result: 'done' }));
  failButton.addEventListener('click', () => failDialog.showModal());
  byId('fail-cancel').addEventListener('click', () => failDialog.close());
  byId('fail-send').addEventListener('click', () => {
    send({
      type: 'verdict',
      result: 'failed',
      category: byId('fail-category').value || null,
      message: byId('fail-message').value.trim() || null,
    });
    failDialog.close();
  });

  // ---- Start --------------------------------------------------------------------------------

  retryButton.addEventListener('click', () => {
    state.attempt = 0;
    connect();
  });

  const onStageChanged = () => {
    fit();
    reportSize(SIZE_REPORT_DELAY_MS);
  };
  if ('ResizeObserver' in window) new ResizeObserver(onStageChanged).observe(stage);
  // Also for a rotated phone and for a zoom level, which change the pixel ratio but not always the box.
  window.addEventListener('resize', onStageChanged);
  window.addEventListener('orientationchange', onStageChanged);
  setInterval(updateTimer, 1000);

  if (viewId) connect();
  else finish('gone');
})();
