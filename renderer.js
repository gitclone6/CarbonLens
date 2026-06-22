'use strict';

/* ==========================================================================
   RENDERER
   --------------------------------------------------------------------------
   Turns Layout output into DOM. Knows nothing about Firebase; only about
   {id,type,x,y,w,h,data,expanded} nodes and {id,from,to} edges.
   ========================================================================== */

const Renderer = (() => {
  const DURATION = 480;               // ms, node move + edge relayout
  const SPAWN_DURATION = 420;         // ms, new node pop-in / edge draw-on
  const EASE_CSS = 'cubic-bezier(.22,.61,.36,1)';
  const easeOutCubic = t => 1 - Math.pow(1 - t, 3);

  function escapeHtml(str) {
    return String(str == null ? '' : str).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function initials(name) {
    const words = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!words.length) return '?';
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return (words[0][0] + words[1][0]).toUpperCase();
  }

  function imgSrc(b64) {
    if (!b64) return '';
    return b64.indexOf('data:') === 0 ? b64 : 'data:image/png;base64,' + b64;
  }

  /* ---------------------------- card templates --------------------------- */

  function companyCardHtml(node) {
    const c = node.data;
    const meta = [c.sector, c.hqCountry].filter(Boolean).join(' \u00b7 ');
    return `
      <div class="card-glow"></div>
      <div class="company-row">
        <div class="company-badge">${escapeHtml(initials(c.name))}</div>
        <div class="company-info">
          <div class="node-eyebrow">Company</div>
          <div class="company-name">${escapeHtml(c.name)}</div>
          ${meta ? `<div class="company-meta">${escapeHtml(meta)}</div>` : ''}
        </div>
      </div>
      <div class="company-stats">
        <span><strong>${node.statRooms || 0}</strong> rooms</span>
        <span class="stat-dot">\u00b7</span>
        <span><strong>${node.statMachines || 0}</strong> machines</span>
      </div>`;
  }

  function roomCardHtml(node) {
    const r = node.data;
    const count = r.machines.length;
    const tag = count
      ? `${count} machine${count === 1 ? '' : 's'} linked`
      : 'No machines linked';
    const thumb = r.image
      ? `<img loading="lazy" src="${imgSrc(r.image)}" alt="${escapeHtml(r.name)}" />`
      : `<div class="thumb-empty">${escapeHtml(initials(r.name))}</div>`;
    return `
      <div class="room-thumb">${thumb}</div>
      <div class="room-body">
        <div class="room-name">${escapeHtml(r.name)}</div>
        <div class="room-tag ${count ? 'has-machines' : ''}">${escapeHtml(tag)}</div>
      </div>
      ${count ? `<div class="room-chevron">${chevronSvg()}</div>` : ''}`;
  }

  function machineCardHtml(node) {
    const m = node.data;
    const thumb = m.image
      ? `<img loading="lazy" src="${imgSrc(m.image)}" alt="${escapeHtml(m.name)}" />`
      : `<div class="thumb-empty">${escapeHtml(initials(m.name))}</div>`;
    return `
      <div class="machine-thumb">${thumb}</div>
      <div class="machine-body">
        <div class="machine-name">${escapeHtml(m.name)}</div>
        <div class="machine-tag">Machine #${Number(m.number) + 1}</div>
      </div>`;
  }

  function chevronSvg() {
    return '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>';
  }

  function cardHtml(node) {
    if (node.type === 'company') return companyCardHtml(node);
    if (node.type === 'room') return roomCardHtml(node);
    return machineCardHtml(node);
  }

  /* ------------------------------- nodes ---------------------------------- */

  function createNodeEl(node) {
    const el = document.createElement('div');
    el.className = `node node-${node.type}`;
    el.dataset.id = node.id;
    el.dataset.type = node.type;
    if (node.type === 'room') {
      el.classList.toggle('expanded', !!node.expanded);
      el.classList.toggle('has-machines', node.data.machines.length > 0);
    }
    el.style.width = node.w + 'px';
    el.style.height = node.h + 'px';
    el.style.left = node.x + 'px';
    el.style.top = node.y + 'px';
    el.innerHTML = cardHtml(node);
    return el;
  }

  function updateNodeContent(el, node) {
    if (node.type === 'room') {
      el.classList.toggle('expanded', !!node.expanded);
    }
    el.innerHTML = cardHtml(node);
  }

  function placeAt(el, x, y) {
    el.style.left = x + 'px';
    el.style.top = y + 'px';
  }

  /* ------------------------------- edges ----------------------------------- */

  function rectCenter(n, side) {
    // side: 'r' = right-middle (source), 'l' = left-middle (target)
    return side === 'r'
      ? { x: n.x + n.w, y: n.y + n.h / 2 }
      : { x: n.x, y: n.y + n.h / 2 };
  }

  function pathD(a, b) {
    const dx = Math.max(48, (b.x - a.x) * 0.5);
    return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
  }

  function edgePathFor(fromNode, toNode) {
    return pathD(rectCenter(fromNode, 'r'), rectCenter(toNode, 'l'));
  }

  function lerp(a, b, t) { return a + (b - a) * t; }
  function lerpPt(a, b, t) { return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) }; }

  function createEdgeEl(svgNS, edge, d, kind) {
    const path = document.createElementNS(svgNS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('class', `edge edge-${kind}`);
    path.dataset.id = edge.id;
    return path;
  }

  /* --------------------------- public render API ---------------------------- */

  function fullRender(ctx, layout) {
    // ctx: { viewport, edgesSvg, svgNS, onNodeReady }
    ctx.viewport.querySelectorAll('.node').forEach(n => n.remove());
    ctx.edgesSvg.querySelectorAll('.edge').forEach(n => n.remove());

    Object.values(layout.nodes).forEach(node => {
      const el = createNodeEl(node);
      ctx.viewport.appendChild(el);
      if (ctx.onNodeReady) ctx.onNodeReady(node, el);
    });

    layout.edges.forEach(edge => {
      const d = edgePathFor(layout.nodes[edge.from], layout.nodes[edge.to]);
      const kind = layout.nodes[edge.to].type;
      const path = createEdgeEl(ctx.svgNS, edge, d, kind);
      ctx.edgesSvg.appendChild(path);
    });
  }

  // Animate from an old layout to a new one: persistent nodes glide (CSS
  // transition on left/top), persistent edges are re-interpolated by hand
  // each frame (so they stay glued to gliding endpoints), brand-new nodes
  // pop in from their parent with a hand-drawn edge, removed nodes fade out.
  function morph(ctx, oldLayout, newLayout, opts) {
    opts = opts || {};
    const oldIds = new Set(Object.keys(oldLayout.nodes));
    const newIds = new Set(Object.keys(newLayout.nodes));
    const oldEdgeById = new Map(oldLayout.edges.map(e => [e.id, e]));
    const newEdgeById = new Map(newLayout.edges.map(e => [e.id, e]));

    const entering = [...newIds].filter(id => !oldIds.has(id));
    const leaving = [...oldIds].filter(id => !newIds.has(id));
    const staying = [...newIds].filter(id => oldIds.has(id));

    // --- persistent nodes: just glide via CSS transition ---
    staying.forEach(id => {
      const el = ctx.viewport.querySelector(`.node[data-id="${cssEscape(id)}"]`);
      if (!el) return;
      const n = newLayout.nodes[id];
      el.style.transition = `left ${DURATION}ms ${EASE_CSS}, top ${DURATION}ms ${EASE_CSS}`;
      if (n.type === 'room') updateNodeContent(el, n);
      placeAt(el, n.x, n.y);
    });

    // --- leaving nodes: fade + shrink toward their parent room, then remove ---
    leaving.forEach(id => {
      const el = ctx.viewport.querySelector(`.node[data-id="${cssEscape(id)}"]`);
      if (!el) return;
      const oldNode = oldLayout.nodes[id];
      const parentEdge = oldLayout.edges.find(e => e.to === id);
      const parent = parentEdge ? (newLayout.nodes[parentEdge.from] || oldLayout.nodes[parentEdge.from]) : null;
      el.style.transition = `left ${DURATION}ms ${EASE_CSS}, top ${DURATION}ms ${EASE_CSS}, opacity ${DURATION}ms ease, transform ${DURATION}ms ease`;
      el.classList.add('leaving');
      if (parent) placeAt(el, parent.x + parent.w / 2 - oldNode.w / 2, parent.y + parent.h / 2 - oldNode.h / 2);
      setTimeout(() => el.remove(), DURATION + 30);
    });

    // --- entering nodes: spawn at final position, pop in from parent scale ---
    entering.forEach(id => {
      const n = newLayout.nodes[id];
      const el = createNodeEl(n);
      const parentEdge = newLayout.edges.find(e => e.to === id);
      const parent = parentEdge ? newLayout.nodes[parentEdge.from] : null;
      el.classList.add('entering');
      ctx.viewport.appendChild(el);
      if (ctx.onNodeReady) ctx.onNodeReady(n, el);
      if (parent) {
        el.style.transformOrigin = `${parent.x + parent.w / 2 - n.x}px ${parent.y + parent.h / 2 - n.y}px`;
      }
      // force reflow then trigger the pop-in transition
      void el.offsetWidth;
      requestAnimationFrame(() => el.classList.remove('entering'));
    });

    // --- edges: persistent ones get hand-interpolated; new ones draw on;
    //     removed ones fade out ---
    const persistentEdgeIds = [...newEdgeById.keys()].filter(id => oldEdgeById.has(id));
    const enteringEdgeIds = [...newEdgeById.keys()].filter(id => !oldEdgeById.has(id));
    const leavingEdgeIds = [...oldEdgeById.keys()].filter(id => !newEdgeById.has(id));

    leavingEdgeIds.forEach(id => {
      const el = ctx.edgesSvg.querySelector(`.edge[data-id="${cssEscape(id)}"]`);
      if (!el) return;
      el.style.transition = `opacity ${DURATION}ms ease`;
      el.style.opacity = '0';
      setTimeout(() => el.remove(), DURATION + 30);
    });

    const start = performance.now();
    function frame(now) {
      const t = Math.min(1, (now - start) / DURATION);
      const e = easeOutCubic(t);
      persistentEdgeIds.forEach(id => {
        const el = ctx.edgesSvg.querySelector(`.edge[data-id="${cssEscape(id)}"]`);
        if (!el) return;
        const oe = oldEdgeById.get(id), ne = newEdgeById.get(id);
        const a = lerpPt(rectCenter(oldLayout.nodes[oe.from], 'r'), rectCenter(newLayout.nodes[ne.from], 'r'), e);
        const b = lerpPt(rectCenter(oldLayout.nodes[oe.to], 'l'), rectCenter(newLayout.nodes[ne.to], 'l'), e);
        el.setAttribute('d', pathD(a, b));
      });
      if (t < 1) {
        requestAnimationFrame(frame);
      } else if (opts.onSettled) {
        opts.onSettled();
      }
    }
    if (persistentEdgeIds.length) requestAnimationFrame(frame);
    else if (opts.onSettled) setTimeout(opts.onSettled, 0);

    // new edges: create at final 'd' (target already correct since the node
    // spawned at its final spot), draw on via stroke-dashoffset
    enteringEdgeIds.forEach(id => {
      const ne = newEdgeById.get(id);
      const d = edgePathFor(newLayout.nodes[ne.from], newLayout.nodes[ne.to]);
      const kind = newLayout.nodes[ne.to].type;
      const path = createEdgeEl(ctx.svgNS, ne, d, kind);
      ctx.edgesSvg.appendChild(path);
      const len = path.getTotalLength();
      path.style.strokeDasharray = String(len);
      path.style.strokeDashoffset = String(len);
      void path.getBoundingClientRect();
      path.style.transition = `stroke-dashoffset ${SPAWN_DURATION}ms ${EASE_CSS}`;
      requestAnimationFrame(() => { path.style.strokeDashoffset = '0'; });
    });
  }

  function cssEscape(id) {
    return String(id).replace(/[^a-zA-Z0-9_\-:]/g, '\\$&');
  }

  return {
    fullRender, morph, edgePathFor, rectCenter, pathD,
    escapeHtml, initials, imgSrc, DURATION, SPAWN_DURATION, easeOutCubic,
  };
})();
