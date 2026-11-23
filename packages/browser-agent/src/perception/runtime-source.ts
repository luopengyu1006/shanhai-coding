// 注入到页面主世界运行的感知运行时。
// 设计目标（对应方案 §4）：
//   1) 一次 CDP 往返拿到「元素 + 几何 + 行动性」，避免 AX 快照缺少几何信息；
//   2) MutationObserver 只用于 settle 判定，增量 diff 由宿主按稳定元素 id 完成；
//   3) 遮挡检测用多点 elementsFromPoint，并先判 pointer-events；
//   4) 支持 open shadow DOM，页面 CSP 不影响 CDP 注入的执行。
//
// 注意：本文件是字符串源码，不能用 TypeScript 语法；宿主侧类型见 types.ts。
export const PROBE_RUNTIME_VERSION = 3;

export const PROBE_RUNTIME_SOURCE = String.raw`
(() => {
  const VERSION = 3;
  const existing = window.__codelRuntime;
  if (existing && existing.version === VERSION) return;

  const MAX_NAME = 200;
  const MAX_COLLECT = 4000;
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox',
    'combobox', 'listbox', 'option', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'tab', 'treeitem', 'slider', 'spinbutton', 'gridcell',
    'columnheader', 'rowheader', 'listitem', 'menubutton'
  ]);
  const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
  const REGION_ROLES = new Set(['dialog', 'alertdialog', 'alert', 'status', 'region', 'main', 'navigation', 'banner', 'contentinfo', 'complementary', 'search']);

  const ids = new WeakMap();
  const byId = new Map();
  let nextId = 1;
  let lastMutationAt = Date.now();
  let mutationCount = 0;

  function idFor(el) {
    let id = ids.get(el);
    if (!id) {
      id = nextId++;
      ids.set(el, id);
    }
    return id;
  }

  const observer = new MutationObserver(() => {
    mutationCount += 1;
    lastMutationAt = Date.now();
  });
  const observeOptions = { subtree: true, childList: true, attributes: true, characterData: true };

  function observeRoot(root) {
    try { observer.observe(root, observeOptions); } catch (_) { /* detached root */ }
  }
  observeRoot(document);

  // shadow root 的变更不会被 document 上的 observer 捕获；patch attachShadow 观察新 root。
  if (!Element.prototype.__codelShadowPatched) {
    try {
      Object.defineProperty(Element.prototype, '__codelShadowPatched', { value: true, configurable: true });
      const original = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function (init) {
        const root = original.call(this, init);
        if (init && init.mode === 'open') observeRoot(root);
        return root;
      };
    } catch (_) { /* ignore */ }
  }

  function collapse(value) {
    return String(value == null ? '' : value).replace(/[\s\u00a0]+/g, ' ').trim();
  }

  function cut(value) {
    const text = collapse(value);
    return text.length > MAX_NAME ? text.slice(0, MAX_NAME - 1) + '…' : text;
  }

  function parentOf(el) {
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode ? el.getRootNode() : null;
    return root && root.host ? root.host : null;
  }

  function textOf(el) {
    return collapse(el.innerText || el.textContent || '');
  }

  function cssEscape(value) {
    if (window.CSS && CSS.escape) return CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, function (ch) {
      return '\\' + ch;
    });
  }

  function explicitRole(el) {
    const role = el.getAttribute ? el.getAttribute('role') : null;
    return role ? collapse(role).toLowerCase() : '';
  }

  function implicitRole(el) {
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : '';
    if (tag === 'button') return 'button';
    if (tag === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'summary') return 'button';
    if (tag === 'img') return 'img';
    if (tag === 'dialog') return 'dialog';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'aside') return 'complementary';
    if (HEADING_TAGS.has(tag)) return 'heading';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      if (type === 'hidden') return '';
      return 'textbox';
    }
    return '';
  }

  function roleOf(el) {
    return explicitRole(el) || implicitRole(el);
  }

  function nameOf(el) {
    const ariaLabel = el.getAttribute ? el.getAttribute('aria-label') : null;
    if (ariaLabel && collapse(ariaLabel)) return cut(ariaLabel);

    const labelledBy = el.getAttribute ? el.getAttribute('aria-labelledby') : null;
    if (labelledBy) {
      const root = el.getRootNode ? el.getRootNode() : document;
      const pieces = collapse(labelledBy).split(' ').map(function (id) {
        let node = null;
        try {
          node = root.getElementById ? root.getElementById(id) : document.getElementById(id);
        } catch (_) { node = null; }
        return node ? textOf(node) : '';
      });
      const joined = collapse(pieces.join(' '));
      if (joined) return cut(joined);
    }

    if (el.labels && el.labels.length > 0) {
      const joined = collapse(Array.prototype.map.call(el.labels, textOf).join(' '));
      if (joined) return cut(joined);
    }

    const placeholder = el.getAttribute ? el.getAttribute('placeholder') : null;
    if (placeholder && collapse(placeholder)) return cut(placeholder);
    const title = el.getAttribute ? el.getAttribute('title') : null;
    if (title && collapse(title)) return cut(title);
    const alt = el.getAttribute ? el.getAttribute('alt') : null;
    if (alt && collapse(alt)) return cut(alt);

    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if ((type === 'button' || type === 'submit' || type === 'reset') && el.value) return cut(el.value);
    }
    if (tag === 'select' && el.selectedOptions && el.selectedOptions.length > 0) {
      return cut(Array.prototype.map.call(el.selectedOptions, textOf).join(' '));
    }

    const text = textOf(el);
    if (text) return cut(text);
    return '';
  }

  function isInteractive(el) {
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'input') return (el.getAttribute('type') || 'text').toLowerCase() !== 'hidden';
    if (tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'summary') return true;
    if (tag === 'a') return el.hasAttribute('href');
    if (tag === 'option') return false;
    if (el.isContentEditable) return true;
    const role = explicitRole(el);
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    const tabindex = el.getAttribute ? el.getAttribute('tabindex') : null;
    if (tabindex !== null && Number(tabindex) >= 0) return true;
    if (el.hasAttribute && el.hasAttribute('onclick')) return true;
    return false;
  }

  function styleOf(el) {
    try { return window.getComputedStyle(el); } catch (_) { return null; }
  }

  function isRendered(el) {
    if (!el.isConnected) return false;
    let node = el;
    let opacity = 1;
    let guard = 0;
    while (node && node.nodeType === 1 && guard < 30) {
      const style = styleOf(node);
      if (style) {
        if (style.display === 'none') return false;
        if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
        if (style.contentVisibility === 'hidden') return false;
        const parsed = parseFloat(style.opacity);
        if (!Number.isNaN(parsed)) opacity *= parsed;
      }
      if (node.hasAttribute && node.hasAttribute('inert')) return false;
      node = parentOf(node);
      guard += 1;
    }
    const rect = el.getBoundingClientRect();
    return opacity > 0.01 && rect.width > 0 && rect.height > 0;
  }

  function pointerEventsBlocked(el) {
    const style = styleOf(el);
    // pointer-events 是可继承属性：computed style 已经包含祖先的 none，
    // 同时允许子元素显式 auto 重新开启命中，因此只判元素自身即可。
    return Boolean(style && style.pointerEvents === 'none');
  }

  function isDisabled(el) {
    if (el.disabled === true) return true;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
    let node = el;
    let guard = 0;
    while (node && node.nodeType === 1 && guard < 12) {
      if (node.getAttribute && node.getAttribute('aria-disabled') === 'true') return true;
      node = parentOf(node);
      guard += 1;
    }
    try {
      if (el.closest && el.closest('fieldset[disabled]')) return true;
    } catch (_) { /* ignore */ }
    return false;
  }

  function describe(el) {
    if (!el || !el.tagName) return 'unknown';
    let out = el.tagName.toLowerCase();
    if (el.id) out += '#' + el.id;
    const cls = collapse(el.getAttribute('class') || '').split(' ').slice(0, 2).filter(Boolean);
    if (cls.length > 0) out += '.' + cls.join('.');
    const role = explicitRole(el);
    if (role) out += '[role=' + role + ']';
    return out.length > 80 ? out.slice(0, 80) : out;
  }

  function deepElementsFromPoint(x, y) {
    const out = [];
    let root = document;
    for (let depth = 0; depth < 6; depth += 1) {
      let stack = [];
      try {
        stack = root.elementsFromPoint ? root.elementsFromPoint(x, y) : [];
      } catch (_) { stack = []; }
      if (!stack || stack.length === 0) break;
      for (let i = 0; i < stack.length; i += 1) {
        if (out.indexOf(stack[i]) === -1) out.push(stack[i]);
      }
      const first = stack[0];
      if (first && first.shadowRoot) {
        root = first.shadowRoot;
        continue;
      }
      break;
    }
    return out;
  }

  function related(hit, el) {
    if (!hit) return false;
    if (hit === el) return true;
    try { if (el.contains(hit)) return true; } catch (_) { /* ignore */ }
    try { if (hit.contains && hit.contains(el)) return true; } catch (_) { /* ignore */ }
    return false;
  }

  function viewportState(rect) {
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= vw || rect.top >= vh) return 'outside';
    if (rect.left >= 0 && rect.top >= 0 && rect.right <= vw && rect.bottom <= vh) return 'full';
    return 'partial';
  }

  function actionability(el, rect) {
    const view = viewportState(rect);
    if (!isRendered(el)) return { actionable: false, reason: 'not-rendered', coveredBy: null, view: view };
    if (pointerEventsBlocked(el)) {
      return { actionable: false, reason: 'pointer-events-none', coveredBy: null, view: view };
    }
    if (isDisabled(el)) return { actionable: false, reason: 'disabled', coveredBy: null, view: view };
    if (view === 'outside') return { actionable: false, reason: 'outside-viewport', coveredBy: null, view: view };

    const points = [[rect.left + rect.width / 2, rect.top + rect.height / 2]];
    if (rect.width >= 16 && rect.height >= 16) {
      points.push([rect.left + rect.width * 0.3, rect.top + rect.height * 0.3]);
      points.push([rect.left + rect.width * 0.7, rect.top + rect.height * 0.3]);
      points.push([rect.left + rect.width * 0.3, rect.top + rect.height * 0.7]);
      points.push([rect.left + rect.width * 0.7, rect.top + rect.height * 0.7]);
    }
    // 2026-11-21（outside-viewport 高频报错复盘）：elementsFromPoint 在视口外
    //   坐标上返回空栈，旧实现会把「采样点全部落在视口外」的元素误标成 covered，
    //   于是半可见元素报「被覆盖」而不是「在视口外」。先过滤掉视口外的采样点，
    //   一个可用点都没有时按视口外处理（点击路径会先自动滚动）。
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    const visiblePoints = points.filter(
      (point) => point[0] >= 0 && point[0] < vw && point[1] >= 0 && point[1] < vh,
    );
    if (visiblePoints.length === 0) {
      return { actionable: false, reason: 'outside-viewport', coveredBy: null, view: view };
    }
    let coveredBy = null;
    for (let i = 0; i < visiblePoints.length; i += 1) {
      const point = visiblePoints[i];
      const stack = deepElementsFromPoint(point[0], point[1]);
      if (stack.length === 0) continue;
      const top = stack[0];
      // 只判命中栈顶：更深的元素只是被覆盖的背景，不能作为「可点击」依据。
      if (related(top, el)) {
        return { actionable: true, reason: null, coveredBy: null, view: view };
      }
      if (!coveredBy) coveredBy = describe(top);
    }
    return { actionable: false, reason: 'covered', coveredBy: coveredBy, view: view };
  }

  function attributesOf(el) {
    const attrs = {};
    if (el.disabled === true) attrs.disabled = true;
    const ariaDisabled = el.getAttribute && el.getAttribute('aria-disabled');
    if (ariaDisabled) attrs['aria-disabled'] = ariaDisabled;
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    if (
      (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) ||
      explicitRole(el) === 'checkbox' ||
      explicitRole(el) === 'radio' ||
      explicitRole(el) === 'switch'
    ) {
      if (typeof el.checked === 'boolean') attrs.checked = el.checked;
    }
    const ariaChecked = el.getAttribute && el.getAttribute('aria-checked');
    if (ariaChecked) attrs['aria-checked'] = ariaChecked;
    const ariaExpanded = el.getAttribute && el.getAttribute('aria-expanded');
    if (ariaExpanded) attrs.expanded = ariaExpanded;
    const ariaSelected = el.getAttribute && el.getAttribute('aria-selected');
    if (ariaSelected) attrs.selected = ariaSelected;
    const ariaPressed = el.getAttribute && el.getAttribute('aria-pressed');
    if (ariaPressed) attrs.pressed = ariaPressed;
    if (el.readOnly === true) attrs.readonly = true;
    if (el.required === true) attrs.required = true;
    if (el.multiple === true) attrs.multiple = true;
    if (tag === 'input') {
      attrs.inputType = inputType;
      if (inputType === 'password') {
        attrs.hasValue = Boolean(el.value);
        attrs.valueLength = el.value ? el.value.length : 0;
        attrs.secret = true;
      } else if (typeof el.value === 'string') {
        attrs.hasValue = el.value.length > 0;
        attrs.valueLength = el.value.length;
      }
    }
    if (tag === 'textarea' && typeof el.value === 'string') {
      attrs.hasValue = el.value.length > 0;
      attrs.valueLength = el.value.length;
    }
    if (tag === 'select') {
      attrs.hasValue = el.selectedIndex >= 0;
    }
    if (el.getAttribute && el.getAttribute('aria-haspopup')) {
      attrs.hasPopup = el.getAttribute('aria-haspopup');
    }
    if (tag === 'a' && el.getAttribute) {
      const href = el.getAttribute('href');
      if (href) attrs.href = href.length > 240 ? href.slice(0, 240) : href;
    }
    return attrs;
  }

  function pathOf(el) {
    const parts = [];
    let node = el;
    let guard = 0;
    while (node && node.nodeType === 1 && guard < 6) {
      let part = node.tagName.toLowerCase();
      if (node.id) {
        part += '#' + cssEscape(node.id);
      } else if (node.getAttribute && node.getAttribute('data-testid')) {
        part += '[data-testid="' + node.getAttribute('data-testid') + '"]';
      } else if (node.parentElement) {
        const index = Array.prototype.indexOf.call(node.parentElement.children, node) + 1;
        part += ':nth-child(' + index + ')';
      }
      parts.unshift(part);
      const root = node.getRootNode ? node.getRootNode() : null;
      if (root && root.host) {
        parts.unshift('>>>');
        node = root.host;
      } else {
        node = node.parentElement;
      }
      guard += 1;
    }
    const out = parts.join(' > ');
    return out.length > 240 ? out.slice(0, 240) : out;
  }

  function rectOf(el) {
    const rect = el.getBoundingClientRect();
    return {
      x: Math.round(rect.left * 10) / 10,
      y: Math.round(rect.top * 10) / 10,
      width: Math.round(rect.width * 10) / 10,
      height: Math.round(rect.height * 10) / 10
    };
  }

  function regionName(el) {
    const ariaLabel = el.getAttribute ? el.getAttribute('aria-label') : null;
    if (ariaLabel && collapse(ariaLabel)) return cut(ariaLabel);
    const labelledBy = el.getAttribute ? el.getAttribute('aria-labelledby') : null;
    if (labelledBy) {
      const root = el.getRootNode ? el.getRootNode() : document;
      const pieces = collapse(labelledBy).split(' ').map(function (id) {
        let node = null;
        try {
          node = root.getElementById ? root.getElementById(id) : document.getElementById(id);
        } catch (_) { node = null; }
        return node ? textOf(node) : '';
      });
      const joined = collapse(pieces.join(' '));
      if (joined) return cut(joined);
    }
    let heading = null;
    try {
      heading = el.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"]');
    } catch (_) { heading = null; }
    if (heading) {
      const headingText = textOf(heading);
      if (headingText) return cut(headingText);
    }
    // region 只取第一个非空文本节点，避免把 dialog 内所有按钮文字拼进 name。
    try {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const text = collapse(node.textContent || '');
        if (text) return cut(text);
        node = walker.nextNode();
      }
    } catch (_) { /* ignore */ }
    return '';
  }

  function makeNode(el, kind) {
    const rect = el.getBoundingClientRect();
    const action = kind === 'interactive'
      ? actionability(el, rect)
      : { actionable: false, reason: 'container', coveredBy: null, view: viewportState(rect) };
    return {
      id: idFor(el),
      kind: kind,
      role: roleOf(el) || (kind === 'heading' ? 'heading' : kind === 'region' ? 'region' : 'generic'),
      name: kind === 'region' ? regionName(el) : nameOf(el),
      tag: el.tagName ? el.tagName.toLowerCase() : '',
      path: pathOf(el),
      bbox: rectOf(el),
      actionable: action.actionable,
      reason: action.reason,
      coveredBy: action.coveredBy,
      viewport: action.view,
      attrs: attributesOf(el)
    };
  }

  function collect(root, out) {
    let all = [];
    try { all = root.querySelectorAll('*'); } catch (_) { return; }
    for (let i = 0; i < all.length; i += 1) {
      if (out.length >= MAX_COLLECT) return;
      const el = all[i];
      out.push(el);
      const shadow = el.shadowRoot;
      if (shadow) {
        observeRoot(shadow);
        collect(shadow, out);
      }
    }
  }

  function probeFrames() {
    const frames = [];
    const list = document.querySelectorAll('iframe,frame');
    for (let i = 0; i < list.length; i += 1) {
      const el = list[i];
      const rect = rectOf(el);
      const src = el.getAttribute('src') || '';
      const title = el.getAttribute('title') || el.getAttribute('name') || '';
      frames.push({ src: src, name: title, bbox: rect });
    }
    return frames;
  }

  function probe() {
    byId.clear();
    const elements = [];
    collect(document, elements);

    const nodes = [];
    const seen = new Set();
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i];
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      let kind = null;
      if (isInteractive(el)) {
        kind = 'interactive';
      } else if (HEADING_TAGS.has(tag) || explicitRole(el) === 'heading') {
        kind = 'heading';
      } else {
        const role = explicitRole(el);
        if (role && REGION_ROLES.has(role)) kind = 'region';
        else if (tag === 'dialog') kind = 'region';
      }
      if (!kind) continue;
      if (!isRendered(el)) continue;
      const node = makeNode(el, kind);
      if (node.name.length === 0 && node.kind !== 'interactive') continue;
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      nodes.push(node);
      if (node.kind === 'interactive') byId.set(node.id, el);
    }

    return {
      version: VERSION,
      url: location.href,
      origin: location.origin,
      title: document.title || '',
      viewport: {
        width: window.innerWidth || 0,
        height: window.innerHeight || 0,
        scrollX: window.scrollX || 0,
        scrollY: window.scrollY || 0
      },
      nodes: nodes,
      frames: probeFrames(),
      ts: Date.now()
    };
  }

  function activeAnimations() {
    if (typeof document.getAnimations !== 'function') return 0;
    let count = 0;
    let animations = [];
    try { animations = document.getAnimations(); } catch (_) { return 0; }
    for (let i = 0; i < animations.length; i += 1) {
      const anim = animations[i];
      if (!anim || anim.playState !== 'running') continue;
      let finite = false;
      try {
        const timing = anim.effect && anim.effect.getComputedTiming ? anim.effect.getComputedTiming() : null;
        finite = Boolean(timing) && Number.isFinite(timing.endTime) && timing.endTime !== Infinity;
      } catch (_) { finite = false; }
      if (finite) count += 1;
    }
    return count;
  }

  function waitSettled(options) {
    const opts = options || {};
    const quietMs = typeof opts.quietMs === 'number' ? Math.max(0, opts.quietMs) : 120;
    const maxWaitMs = typeof opts.maxWaitMs === 'number' ? Math.max(1, opts.maxWaitMs) : 2000;
    const maxActive = typeof opts.maxActiveAnimations === 'number' ? opts.maxActiveAnimations : 3;
    const start = Date.now();
    return new Promise(function (resolve) {
      function tick() {
        const now = Date.now();
        const elapsed = now - start;
        const animations = activeAnimations();
        const idle = now - lastMutationAt;
        const animationsBlocking = animations > 0 && animations <= maxActive;
        if (idle >= quietMs && !animationsBlocking) {
          resolve({ settled: true, elapsed: elapsed, hitMaxWait: false, mutations: mutationCount });
          return;
        }
        if (elapsed >= maxWaitMs) {
          resolve({ settled: false, elapsed: elapsed, hitMaxWait: true, mutations: mutationCount, animations: animations });
          return;
        }
        setTimeout(tick, 25);
      }
      tick();
    });
  }

  function markAction() {
    lastMutationAt = Date.now();
    return mutationCount;
  }

  function getElement(id) {
    const el = byId.get(id);
    return el && el.isConnected ? el : null;
  }

  function scrollIntoView(id) {
    const el = getElement(id);
    if (!el) return null;
    try {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    } catch (_) {
      el.scrollIntoView();
    }
    return rectOf(el);
  }

  function focus(id) {
    const el = getElement(id);
    if (!el || typeof el.focus !== 'function') return false;
    try {
      el.focus({ preventScroll: true });
    } catch (_) {
      el.focus();
    }
    return true;
  }

  window.__codelRuntime = {
    version: VERSION,
    probe: probe,
    waitSettled: waitSettled,
    markAction: markAction,
    getElement: getElement,
    scrollIntoView: scrollIntoView,
    focus: focus
  };
  return window.__codelRuntime;
})();
`;
