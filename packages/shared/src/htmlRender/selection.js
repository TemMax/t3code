import {
  CLEAR_SELECTION_METHOD,
  SELECTION_CONTEXT_LENGTH,
  SELECTION_MAX_TEXT_LENGTH,
  SELECTION_METHOD,
} from "./protocol.ts";

function post(message) {
  if (window.parent !== window) {
    window.parent.postMessage(message, "*");
  } else if (window.ReactNativeWebView) {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
    window.ReactNativeWebView.postMessage(JSON.stringify(message));
  }
}

function readSelection() {
  const selection = getSelection();
  const body = document.body;
  if (!selection || !selection.rangeCount || selection.isCollapsed || !body) return null;
  const text = selection.toString();
  if (!text.trim()) return null;

  let range;
  let before = "";
  let after = "";
  try {
    range = selection.getRangeAt(0);
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return /^(?:SCRIPT|STYLE|NOSCRIPT)$/.test(node.parentNode?.nodeName ?? "")
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    while ((node = walker.nextNode()) && after.length < SELECTION_CONTEXT_LENGTH) {
      const value = node.nodeValue ?? "";
      if (node === range.startContainer) before += value.slice(0, range.startOffset);
      else if (range.comparePoint(node, 0) < 0) before += value;
      if (node === range.endContainer) after += value.slice(range.endOffset);
      else if (range.comparePoint(node, 0) > 0) after += value;
    }
  } catch {
    return null;
  }

  const rects = range.getClientRects();
  const box = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
  return {
    text: text.slice(0, SELECTION_MAX_TEXT_LENGTH),
    before: before.slice(-SELECTION_CONTEXT_LENGTH),
    after: after.slice(0, SELECTION_CONTEXT_LENGTH),
    offset: before.replace(/\s+/g, " ").length,
    rect: {
      left: Math.round(box.left),
      top: Math.round(box.top),
      right: Math.round(box.right),
      bottom: Math.round(box.bottom),
    },
  };
}

// Reports the page's text selection once it settles, with the visible text around it (no script or
// style source), to an embedding page or the app's WebView so the client can offer Cite.
export function listenForSelection() {
  let lastSerialized = "null";
  let dragging = false;
  let timer = 0;

  function emit(payload) {
    const serialized = JSON.stringify(payload);
    timer = 0;
    if (serialized === lastSerialized) return;
    lastSerialized = serialized;
    post({ jsonrpc: "2.0", method: SELECTION_METHOD, params: payload });
  }

  function schedule(delay) {
    clearTimeout(timer);
    timer = setTimeout(() => emit(dragging ? null : readSelection()), delay);
  }

  function endMouseDrag(event) {
    if (event.isPrimary && event.pointerType === "mouse" && dragging) {
      dragging = false;
      schedule(0);
    }
  }

  document.addEventListener("selectionchange", () => schedule(dragging ? 0 : 150));
  window.addEventListener(
    "pointerdown",
    (event) => {
      if (event.isPrimary && event.pointerType === "mouse") {
        dragging = true;
        schedule(0);
      }
    },
    true,
  );
  window.addEventListener("pointerup", endMouseDrag, true);
  window.addEventListener("pointercancel", endMouseDrag, true);

  const onViewportChange = () => {
    if (lastSerialized !== "null") schedule(100);
  };
  window.addEventListener("scroll", onViewportChange, true);
  window.addEventListener("resize", onViewportChange);
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && lastSerialized !== "null") {
        clearTimeout(timer);
        emit(null);
      }
    },
    true,
  );
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (
      (event.source === window.parent || event.source === window) &&
      data?.jsonrpc === "2.0" &&
      data.method === CLEAR_SELECTION_METHOD
    ) {
      getSelection()?.removeAllRanges();
    }
  });
}
