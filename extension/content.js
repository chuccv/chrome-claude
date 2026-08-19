// Content script: handles keyboard shortcuts, DOM text extraction/replacement,
// and all floating UI (toast, action menu, result panel). All network calls
// are delegated to the background service worker via chrome.runtime.sendMessage.

(function () {
  const STYLE_ID = 'cc-style';
  const UNDO_WINDOW_MS = 10000;

  let lastFocused = null; // element to insert results into / undo translate on
  let undoState = null; // { el, originalText, expiresAt }
  let menuEl = null;

  // ---------- CSS ----------
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .cc-toast { position: fixed; bottom: 20px; right: 20px; z-index: 2147483647;
        background: #222; color: #fff; padding: 10px 14px; border-radius: 6px;
        font: 13px/1.4 sans-serif; display: flex; align-items: center; gap: 8px;
        box-shadow: 0 2px 8px rgba(0,0,0,.3); }
      .cc-toast-error { background: #b91c1c; }
      .cc-spinner { width: 14px; height: 14px; border: 2px solid rgba(255,255,255,.3);
        border-top-color: #fff; border-radius: 50%; animation: cc-spin .7s linear infinite; }
      @keyframes cc-spin { to { transform: rotate(360deg); } }
      .cc-menu { position: fixed; z-index: 2147483647; background: #fff; color: #111;
        border: 1px solid #ccc; border-radius: 6px; box-shadow: 0 4px 14px rgba(0,0,0,.25);
        font: 13px/1.4 sans-serif; min-width: 200px; overflow: hidden; }
      .cc-menu-item { padding: 9px 14px; cursor: pointer; }
      .cc-menu-item.cc-active { background: #2563eb; color: #fff; }
      .cc-menu-input { padding: 8px; border-top: 1px solid #eee; display: none; }
      .cc-menu-input input { width: 100%; box-sizing: border-box; padding: 6px; font: 13px sans-serif;
        color: #111; -webkit-text-fill-color: #111; background: #fff; border: 1px solid #ccc; border-radius: 4px; }
      .cc-panel { position: fixed; bottom: 20px; right: 20px; z-index: 2147483647;
        width: 380px; max-height: 60vh; background: #fff; color: #111; border: 1px solid #ccc;
        border-radius: 8px; box-shadow: 0 6px 20px rgba(0,0,0,.3); font: 13px/1.5 sans-serif;
        display: flex; flex-direction: column; resize: both; overflow: hidden; min-width: 260px; min-height: 160px; }
      .cc-panel-header { padding: 8px 12px; font-weight: 600; border-bottom: 1px solid #eee;
        display: flex; justify-content: space-between; align-items: center; }
      .cc-panel-close { cursor: pointer; color: #888; font-size: 16px; line-height: 1; }
      .cc-panel-body { padding: 10px 12px; overflow-y: auto; white-space: pre-wrap; flex: 1; }
      .cc-panel-footer { padding: 8px 12px; border-top: 1px solid #eee; display: flex; gap: 8px; }
      .cc-panel-footer button { cursor: pointer; padding: 5px 10px; border: 1px solid #ccc;
        border-radius: 4px; background: #f7f7f7; font: 12px sans-serif;
        /* Buttons do not inherit color; without this they take the host page's
           (often light) button text colour and vanish on a light panel. */
        color: #111; -webkit-text-fill-color: #111; opacity: 1; }
      .cc-panel-footer button:hover { background: #eee; }
    `;
    document.documentElement.appendChild(style);
  }

  // ---------- Toast ----------
  let toastEl = null;
  function showLoadingToast() {
    hideToast();
    toastEl = document.createElement('div');
    toastEl.className = 'cc-toast';
    toastEl.innerHTML = '<div class="cc-spinner"></div><span>Claude đang xử lý…</span>';
    document.documentElement.appendChild(toastEl);
  }
  function showErrorToast(msg) {
    hideToast();
    toastEl = document.createElement('div');
    toastEl.className = 'cc-toast cc-toast-error';
    toastEl.textContent = msg;
    document.documentElement.appendChild(toastEl);
    setTimeout(hideToast, 5000);
  }
  function showInfoToast(msg) {
    hideToast();
    toastEl = document.createElement('div');
    toastEl.className = 'cc-toast';
    toastEl.textContent = msg;
    document.documentElement.appendChild(toastEl);
    setTimeout(hideToast, 2500);
  }
  function hideToast() {
    if (toastEl && toastEl.parentNode) toastEl.parentNode.removeChild(toastEl);
    toastEl = null;
  }

  // ---------- Text extraction ----------
  function isTextInput(el) {
    if (!el) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') {
      return ['text', 'search', 'email', 'url'].includes((el.type || '').toLowerCase());
    }
    return false;
  }

  function getElementText(el) {
    if (isTextInput(el)) return el.value;
    if (el.isContentEditable) return el.innerText;
    return '';
  }

  // Extract page conversation text: whole body text, trimmed, last 12000 chars
  // (most recent messages are usually at the bottom of the page).
  function extractConversation() {
    const raw = document.body.innerText || '';
    const trimmed = raw.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if (trimmed.length <= 12000) return trimmed;
    return trimmed.slice(trimmed.length - 12000);
  }

  // ---------- Native value setter (works with React/Vue controlled inputs) ----------
  const nativeInputSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  const nativeTextareaSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;

  function setElementText(el, text) {
    if (el.tagName === 'INPUT') {
      nativeInputSetter.call(el, text);
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.tagName === 'TEXTAREA') {
      nativeTextareaSetter.call(el, text);
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, text);
    }
  }

  // ---------- Background messaging ----------
  function runAction(action, text, imageBase64) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        { type: 'RUN_ACTION', action, text, url: location.href, title: document.title, imageBase64 },
        (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          if (!response || !response.ok) {
            reject(new Error((response && response.error) || 'Unknown error'));
            return;
          }
          resolve(response.result);
        }
      );
    });
  }

  // ---------- Ctrl+Space: translate in place ----------
  async function handleTranslate() {
    const el = document.activeElement;
    const editable = isTextInput(el) || (el && el.isContentEditable);

    // Text selected on a read-only part of the page: nothing to replace, so
    // translate the selection and show it in the panel instead.
    if (!editable) {
      const sel = window.getSelection();
      const selected = sel.toString().trim();
      if (selected) {
        // Capture the rect now: the selection may be gone by the time the
        // translation comes back.
        const rect = sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : null;
        runAndShowPanel('translate', 'Dịch', selected, undefined, rect);
        return;
      }
    }

    // Second Ctrl+Space within 10s on the same element = undo.
    if (undoState && undoState.el === el && Date.now() < undoState.expiresAt) {
      setElementText(el, undoState.originalText);
      undoState = null;
      return;
    }

    const original = getElementText(el);
    if (!original || !original.trim()) {
      showInfoToast('Không có text');
      return;
    }

    showLoadingToast();
    try {
      const result = await runAction('translate', original);
      hideToast();
      setElementText(el, result);
      undoState = { el, originalText: original, expiresAt: Date.now() + UNDO_WINDOW_MS };
    } catch (err) {
      showErrorToast(err.message);
    }
  }

  // ---------- Floating result panel ----------
  // anchor: optional DOMRect (the selection) to place the panel next to.
  // Without one the panel sits in the bottom-right corner.
  function showResultPanel(title, content, anchor) {
    closePanel();
    const panel = document.createElement('div');
    panel.className = 'cc-panel';
    panel.innerHTML = `
      <div class="cc-panel-header">
        <span>${title}</span>
        <span class="cc-panel-close">&times;</span>
      </div>
      <div class="cc-panel-body"></div>
      <div class="cc-panel-footer">
        <button data-act="copy">Copy</button>
        <button data-act="insert">Chèn vào ô đang gõ</button>
      </div>
    `;
    panel.querySelector('.cc-panel-body').textContent = content;
    document.documentElement.appendChild(panel);

    if (anchor) {
      // Sit just below the selection, flipping above it when there is no room,
      // so the translation reads next to the text it came from.
      const M = 8, GAP = 8;
      const r = panel.getBoundingClientRect();
      let top = anchor.bottom + GAP;
      if (top + r.height > window.innerHeight - M) {
        const above = anchor.top - GAP - r.height;
        top = above >= M ? above : window.innerHeight - r.height - M;
      }
      const left = Math.min(Math.max(M, anchor.left), window.innerWidth - r.width - M);
      panel.style.bottom = 'auto';
      panel.style.right = 'auto';
      panel.style.left = Math.max(M, left) + 'px';
      panel.style.top = Math.max(M, top) + 'px';
    }

    panel.querySelector('.cc-panel-close').addEventListener('click', () => panel.remove());
    panel.querySelector('[data-act="copy"]').addEventListener('click', () => {
      navigator.clipboard.writeText(content).then(() => showInfoToast('Đã copy'));
    });
    panel.querySelector('[data-act="insert"]').addEventListener('click', () => {
      const target = lastFocused;
      if (target && (isTextInput(target) || target.isContentEditable)) {
        setElementText(target, content);
      } else {
        showErrorToast('Không tìm thấy ô đang gõ');
      }
    });
    window.ccPanel = panel;
  }
  function closePanel() {
    if (window.ccPanel && window.ccPanel.parentNode) window.ccPanel.remove();
  }

  // ---------- Action runner for menu items ----------
  async function runAndShowPanel(action, title, text, imageBase64, anchor) {
    showLoadingToast();
    try {
      const result = await runAction(action, text, imageBase64);
      hideToast();
      showResultPanel(title, result, anchor);
    } catch (err) {
      showErrorToast(err.message);
    }
  }

  // ---------- Ctrl+Shift+Space: action menu ----------
  function openMenu(x, y) {
    closeMenu();
    const menu = document.createElement('div');
    menu.className = 'cc-menu';
    menu.innerHTML = `
      <div class="cc-menu-item" data-idx="0">Gợi ý reply khách</div>
      <div class="cc-menu-item" data-idx="1">Phân tích vấn đề</div>
      <div class="cc-menu-item" data-idx="2">Chụp trang &amp; hỏi</div>
      <div class="cc-menu-input"><input type="text" placeholder="Câu hỏi..." /></div>
    `;
    document.documentElement.appendChild(menu);
    menuEl = menu;

    // Keep the menu fully inside the viewport: it is position:fixed, so any part
    // past innerWidth/innerHeight is simply cut off. Re-run whenever its size changes.
    function clampIntoViewport() {
      const r = menu.getBoundingClientRect();
      const M = 8; // viewport margin
      const GAP = 6; // distance from the cursor

      // Below the cursor by default; flip above it when there is no room below.
      let top = y + GAP;
      if (top + r.height > window.innerHeight - M) {
        const above = y - GAP - r.height;
        top = above >= M ? above : window.innerHeight - r.height - M;
      }
      // Same idea horizontally: prefer right of the cursor, flip left if needed.
      let left = x + GAP;
      if (left + r.width > window.innerWidth - M) {
        const leftOf = x - GAP - r.width;
        left = leftOf >= M ? leftOf : window.innerWidth - r.width - M;
      }
      menu.style.left = Math.max(M, left) + 'px';
      menu.style.top = Math.max(M, top) + 'px';
    }
    clampIntoViewport();

    let activeIdx = 0;
    const items = Array.from(menu.querySelectorAll('.cc-menu-item'));
    const inputWrap = menu.querySelector('.cc-menu-input');
    const input = inputWrap.querySelector('input');

    function highlight() {
      items.forEach((it, i) => it.classList.toggle('cc-active', i === activeIdx));
    }
    highlight();

    function selectIdx(idx) {
      if (idx === 2) {
        // "Chụp trang & hỏi" needs a question first; reveal inline input.
        inputWrap.style.display = 'block';
        clampIntoViewport(); // the menu just got taller
        input.focus();
        return;
      }
      closeMenu();
      if (idx === 0) {
        runAndShowPanel('reply', 'Gợi ý reply khách', extractConversation());
      } else if (idx === 1) {
        const sel = window.getSelection().toString();
        runAndShowPanel('analyze', 'Phân tích vấn đề', sel || extractConversation());
      }
    }

    items.forEach((it) => {
      it.addEventListener('click', () => selectIdx(Number(it.dataset.idx)));
      it.addEventListener('mouseenter', () => { activeIdx = Number(it.dataset.idx); highlight(); });
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const question = input.value.trim();
        closeMenu();
        if (question) runAndShowPanel('ask', 'Chụp trang & hỏi', question);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeMenu();
      }
    });

    menu.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        activeIdx = (activeIdx + 1) % items.length;
        highlight();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        activeIdx = (activeIdx - 1 + items.length) % items.length;
        highlight();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        selectIdx(activeIdx);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeMenu();
      }
    });

    menu.tabIndex = -1;
    menu.focus();
    document.addEventListener('mousedown', onOutsideClick, true);
  }

  function onOutsideClick(e) {
    if (menuEl && !menuEl.contains(e.target)) closeMenu();
  }
  function closeMenu() {
    if (menuEl && menuEl.parentNode) menuEl.remove();
    menuEl = null;
    document.removeEventListener('mousedown', onOutsideClick, true);
  }

  // ---------- Global listeners ----------
  document.addEventListener('focusin', (e) => {
    if (isTextInput(e.target) || e.target.isContentEditable) lastFocused = e.target;
  }, true);

  let lastMouse = { x: window.innerWidth - 220, y: window.innerHeight - 100 };
  document.addEventListener('mousemove', (e) => { lastMouse = { x: e.clientX, y: e.clientY }; }, true);

  document.addEventListener('keydown', (e) => {
    if (e.isComposing) return; // don't swallow IME (Vietnamese input) keystrokes

    if (e.ctrlKey && !e.shiftKey && e.code === 'Space') {
      e.preventDefault();
      e.stopPropagation();
      handleTranslate();
    } else if (e.ctrlKey && e.shiftKey && e.code === 'Space') {
      e.preventDefault();
      e.stopPropagation();
      openMenu(lastMouse.x, lastMouse.y);
    }
  }, true);

  injectStyle();
})();
