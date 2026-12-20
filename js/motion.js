// apps/perpsim-mobile/js/motion.js
// 永续模拟 · PerpSim Apple 级统一动效与手势原语层（零依赖、纯合成层、可打断、背景 inert、完整手势回滚、尊重减弱动态效果）
(function (root) {
  'use strict';

  const closeTimers = new WeakMap();
  const openRafs = new WeakMap();
  const returnFocusMap = new WeakMap();
  const gestureResetMap = new WeakMap();
  const flashStateMap = new WeakMap();

  function prefersReduced() {
    try {
      return typeof root.matchMedia === 'function'
        && root.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }

  function clearSheetPending(el) {
    const t = closeTimers.get(el);
    if (t) { clearTimeout(t); closeTimers.delete(el); }
    const r = openRafs.get(el);
    if (r) { cancelAnimationFrame(r); openRafs.delete(el); }
  }

  function setAppShellInert(isInert) {
    const shell = document.getElementById('app');
    if (!shell) return;
    if (isInert) shell.setAttribute('inert', '');
    else shell.removeAttribute('inert');
  }

  // ---- 1. 可打断抽屉开合（首次打开强制提交闭合帧防跳过过渡、背景 inert、保留原始焦点） ----
  function openSheet(sheetEl, backdropEl, onOpened) {
    if (!sheetEl) return;
    clearSheetPending(sheetEl);
    if (backdropEl) clearSheetPending(backdropEl);
    gestureResetMap.get(sheetEl)?.();

    // 若中途打断退场重开，保留最初的 returnFocus 触发源
    if (!returnFocusMap.has(sheetEl) && document.activeElement && !sheetEl.contains(document.activeElement)) {
      returnFocusMap.set(sheetEl, document.activeElement);
    }

    sheetEl.removeAttribute('inert');
    if (!sheetEl.hasAttribute('tabindex')) sheetEl.setAttribute('tabindex', '-1');
    sheetEl.classList.remove('hidden', 'is-closing');
    sheetEl.style.transition = '';
    sheetEl.style.transform = '';
    sheetEl.dataset.dragging = 'false';

    if (backdropEl) {
      backdropEl.classList.remove('hidden', 'is-closing');
      backdropEl.style.transition = '';
      backdropEl.style.opacity = '';
    }

    setAppShellInert(true);

    const focusDialog = () => {
      try { sheetEl.focus({ preventScroll: true }); } catch {}
    };

    if (prefersReduced()) {
      sheetEl.dataset.open = 'true';
      if (backdropEl) backdropEl.dataset.open = 'true';
      focusDialog();
      onOpened?.();
      return;
    }

    // 先强制浏览器提交闭合态布局，再切 data-open="true" 保证首次打开绝不跳帧
    sheetEl.dataset.open = 'false';
    if (backdropEl && backdropEl.dataset.open !== 'true') backdropEl.dataset.open = 'false';
    void sheetEl.offsetHeight;

    const raf = requestAnimationFrame(() => {
      openRafs.delete(sheetEl);
      if (sheetEl.classList.contains('is-closing')) return;
      sheetEl.dataset.open = 'true';
      if (backdropEl) backdropEl.dataset.open = 'true';
      focusDialog();
      onOpened?.();
    });
    openRafs.set(sheetEl, raf);
  }

  function closeSheet(sheetEl, backdropEl, opts = {}) {
    if (!sheetEl) return;
    clearSheetPending(sheetEl);
    if (backdropEl) clearSheetPending(backdropEl);
    gestureResetMap.get(sheetEl)?.();

    const releaseShellIfNoneOpen = () => {
      if (opts.keepBackdrop === true) return;
      const anyOpen = !!document.querySelector('.sheet[data-open="true"]');
      if (!anyOpen) setAppShellInert(false);
    };

    const restoreFocus = () => {
      releaseShellIfNoneOpen();
      if (opts.restoreFocus === false) return;
      const prev = returnFocusMap.get(sheetEl);
      returnFocusMap.delete(sheetEl);
      if (prev && prev.isConnected && typeof prev.focus === 'function'
        && (!document.activeElement || document.activeElement === document.body || sheetEl.contains(document.activeElement))) {
        try { prev.focus({ preventScroll: true }); } catch {}
      }
    };

    const wasClosed = sheetEl.dataset.open !== 'true' && sheetEl.classList.contains('hidden');
    sheetEl.dataset.dragging = 'false';
    sheetEl.dataset.open = 'false';
    sheetEl.setAttribute('inert', '');
    // 抽屉进入退场动画即立刻解除主壳体 inert，防止快手用户在 210ms 退场过渡内点导航栏/按钮被吞点击
    releaseShellIfNoneOpen();

    if (backdropEl && opts.keepBackdrop !== true) {
      backdropEl.dataset.open = 'false';
      backdropEl.style.transition = '';
      backdropEl.style.opacity = '';
    }

    const dur = opts.duration ?? 210;
    if (wasClosed || prefersReduced() || opts.immediate) {
      sheetEl.classList.remove('is-closing');
      sheetEl.classList.add('hidden');
      sheetEl.style.transition = '';
      sheetEl.style.transform = '';
      if (backdropEl && opts.keepBackdrop !== true) {
        backdropEl.classList.remove('is-closing');
        backdropEl.classList.add('hidden');
      }
      restoreFocus();
      opts.onClosed?.();
      return;
    }

    sheetEl.classList.add('is-closing');
    if (opts.customTransition) sheetEl.style.transition = opts.customTransition;
    sheetEl.style.transform = '';
    if (backdropEl && opts.keepBackdrop !== true) backdropEl.classList.add('is-closing');

    const finish = () => {
      clearSheetPending(sheetEl);
      sheetEl.classList.remove('is-closing');
      sheetEl.classList.add('hidden');
      sheetEl.style.transition = '';
      sheetEl.style.transform = '';
      if (backdropEl && opts.keepBackdrop !== true && backdropEl.dataset.open !== 'true') {
        backdropEl.classList.remove('is-closing');
        backdropEl.classList.add('hidden');
      }
      restoreFocus();
      opts.onClosed?.();
    };

    closeTimers.set(sheetEl, setTimeout(finish, dur + 30));
  }

  // ---- 2. 1:1 跟手抽屉下拉关闭手势（仅把手/头部接管，取消必回弹，关闭/重开自动清状态，忽略多指次指针） ----
  function bindSheetGesture(sheetEl, backdropEl, onDismiss) {
    if (!sheetEl || sheetEl.dataset.gestureBound === '1') return;
    sheetEl.dataset.gestureBound = '1';

    let tracking = false;
    let pointerId = null;
    let startY = 0;
    let lastY = 0;
    let sheetH = 400;
    let samples = [];

    const isWideCentered = () => root.innerWidth >= 768;
    const setTranslate = (dy) => {
      const tx = isWideCentered() ? '-50%' : '0px';
      sheetEl.style.transform = `translate3d(${tx}, ${dy.toFixed(1)}px, 0)`;
    };

    const snapBack = (animate = true) => {
      sheetEl.dataset.dragging = 'false';
      sheetEl.style.transition = (!animate || prefersReduced()) ? 'none' : 'transform 240ms var(--ease-spring)';
      sheetEl.style.transform = '';
      if (backdropEl) {
        backdropEl.style.transition = (!animate || prefersReduced()) ? 'none' : 'opacity 200ms var(--ease-out)';
        backdropEl.style.opacity = '';
      }
      setTimeout(() => {
        if (sheetEl.dataset.dragging !== 'true') {
          sheetEl.style.transition = '';
          if (backdropEl) backdropEl.style.transition = '';
        }
      }, animate ? 260 : 20);
    };

    const resetGesture = () => {
      tracking = false;
      pointerId = null;
      lastY = 0;
      samples = [];
      sheetEl.dataset.dragging = 'false';
    };
    gestureResetMap.set(sheetEl, resetGesture);

    const onStart = (e) => {
      if (tracking) return; // 拒绝第二指抢占活跃手势
      if (sheetEl.dataset.open !== 'true') return;
      if (e.button != null && e.button !== 0) return;
      const target = e.target;
      // 仅在把手与标题头区域接管拖拽，让 .sheet-body 100% 归原生滚动所有（杜绝滚动转 pointercancel 误关抽屉）
      const inDragZone = !!(target.closest('.sheet-handle') || target.closest('.sheet-head'));
      if (!inDragZone || target.closest('button, input, a')) return;

      tracking = true;
      pointerId = e.pointerId;
      startY = e.clientY;
      lastY = 0;
      sheetH = Math.max(240, sheetEl.getBoundingClientRect().height || 400);
      samples = [{ y: e.clientY, t: performance.now() }];

      sheetEl.dataset.dragging = 'true';
      sheetEl.style.transition = 'none';
      if (backdropEl) backdropEl.style.transition = 'none';
    };

    const onMove = (e) => {
      if (!tracking || e.pointerId !== pointerId) return;
      if (sheetEl.dataset.open !== 'true') {
        resetGesture();
        return;
      }
      const dyRaw = e.clientY - startY;
      if (e.cancelable) e.preventDefault();

      const now = performance.now();
      samples.push({ y: e.clientY, t: now });
      while (samples.length > 6 && now - samples[0].t > 80) samples.shift();

      let offset;
      if (dyRaw >= 0) {
        offset = dyRaw;
      } else {
        const abs = -dyRaw;
        offset = -(abs * 0.22) / (1 + abs / 140);
      }
      lastY = offset;
      setTranslate(offset);

      if (backdropEl) {
        const ratio = dyRaw > 0 ? Math.max(0, 1 - dyRaw / (sheetH * 1.15)) : 1;
        backdropEl.style.opacity = ratio.toFixed(3);
      }
    };

    const onUp = (e) => {
      if (!tracking || e.pointerId !== pointerId) return;
      tracking = false;
      pointerId = null;

      if (sheetEl.dataset.open !== 'true') {
        resetGesture();
        return;
      }

      sheetEl.dataset.dragging = 'false';
      const first = samples[0];
      const last = samples[samples.length - 1];
      const dt = Math.max(1, (last?.t || 0) - (first?.t || 0));
      const vy = ((last?.y || 0) - (first?.y || 0)) / dt;

      const dismissThreshold = Math.min(sheetH * 0.30, 130);
      if (lastY > dismissThreshold || (lastY > 24 && vy > 0.55)) {
        const rem = Math.max(40, sheetH - lastY);
        const ms = Math.round(Math.min(240, Math.max(130, rem / Math.max(vy, 1.2))));
        if (typeof onDismiss === 'function') {
          onDismiss({ duration: ms, customTransition: `transform ${ms}ms var(--ease-out)` });
        }
      } else {
        snapBack(true);
      }
    };

    const onCancel = (e) => {
      if (!tracking || (pointerId != null && e.pointerId !== pointerId)) return;
      resetGesture();
      if (sheetEl.dataset.open === 'true') snapBack(true);
    };

    sheetEl.addEventListener('pointerdown', onStart, { passive: true });
    root.addEventListener('pointermove', onMove, { passive: false });
    root.addEventListener('pointerup', onUp, { passive: true });
    root.addEventListener('pointercancel', onCancel, { passive: true });
  }

  // ---- 3. 分段控制器滑动胶囊 (.seg-thumb) ----
  function syncSegThumb(container, activeSelector = '.active', instant = false) {
    if (!container) return;
    let thumb = container.querySelector(':scope > .seg-thumb');
    if (!thumb) {
      thumb = document.createElement('span');
      thumb.className = 'seg-thumb';
      thumb.setAttribute('aria-hidden', 'true');
      container.insertBefore(thumb, container.firstChild);
    }
    const act = container.querySelector(activeSelector);
    if (!act) {
      thumb.style.opacity = '0';
      return;
    }
    const x = act.offsetLeft;
    const w = act.offsetWidth;
    if (!(w > 0)) return;

    const noAnim = instant || prefersReduced() || thumb.dataset.ready !== '1';
    if (noAnim) thumb.style.transition = 'none';
    thumb.style.width = `${w}px`;
    thumb.style.transform = `translate3d(${x}px, 0, 0)`;
    thumb.style.opacity = '1';
    thumb.dataset.ready = '1';
    if (noAnim) {
      requestAnimationFrame(() => { thumb.style.transition = ''; });
    }
  }

  // ---- 4. 数值跳动方向轻闪（Web Animations API，零强制回流 + 节流防动画对象堆积） ----
  function flashNum(el, nextVal, prevVal) {
    if (!el || prefersReduced()) return;
    const a = Number(nextVal);
    const b = Number(prevVal);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) return;
    if (typeof el.animate !== 'function') return;
    const now = performance.now();
    const prev = flashStateMap.get(el);
    if (prev && now - prev.ts < 220) return;
    if (prev?.anim) {
      try { prev.anim.cancel(); } catch {}
    }
    const isUp = a > b;
    try {
      const anim = el.animate([
        { backgroundColor: isUp ? 'rgba(16, 185, 129, 0.22)' : 'rgba(244, 63, 94, 0.22)' },
        { backgroundColor: 'transparent' },
      ], { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
      const entry = { anim, ts: now };
      flashStateMap.set(el, entry);
      anim.onfinish = () => { if (entry.anim === anim) entry.anim = null; };
      anim.oncancel = () => { if (entry.anim === anim) entry.anim = null; };
    } catch {}
  }

  // ---- 5. 错误轻抖 & 轻量弹跳 ----
  function shake(el) {
    if (!el || prefersReduced() || typeof el.animate !== 'function') return;
    try {
      el.animate([
        { transform: 'translate3d(0,0,0)' },
        { transform: 'translate3d(-5px,0,0)' },
        { transform: 'translate3d(5px,0,0)' },
        { transform: 'translate3d(-3px,0,0)' },
        { transform: 'translate3d(3px,0,0)' },
        { transform: 'translate3d(0,0,0)' },
      ], { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
    } catch {}
  }

  function popEl(el, scale = 1.24) {
    if (!el || prefersReduced() || typeof el.animate !== 'function') return;
    try {
      el.animate([
        { transform: 'scale(1)' },
        { transform: `scale(${scale})` },
        { transform: 'scale(1)' },
      ], { duration: 240, easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)' });
    } catch {}
  }

  // ---- 6. 虚拟键盘视口高度同步 (--vvh) ----
  function initViewportSync() {
    const update = () => {
      const h = root.visualViewport?.height || root.innerHeight;
      if (h > 0) document.documentElement.style.setProperty('--vvh', `${Math.round(h)}px`);
    };
    update();
    root.visualViewport?.addEventListener('resize', update);
    root.addEventListener('resize', update);
  }

  const api = {
    prefersReduced,
    openSheet,
    closeSheet,
    bindSheetGesture,
    syncSegThumb,
    flashNum,
    shake,
    popEl,
    initViewportSync,
  };

  root.PerpMotion = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
