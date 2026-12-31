import { validateCustomConfig } from './custom-config.mjs';

export function connectNodes(config, from, to) {
  const next = structuredClone(config),
    target = next.nodes.find((n) => n.id === to);
  if (!target || from === to || !next.nodes.some((n) => n.id === from))
    throw Error('请选择两个不同节点的输出和输入端口');
  if (!target.dependsOn.includes(from)) target.dependsOn.push(from);
  return validateCustomConfig(next);
}
export function disconnectNodes(config, from, to) {
  const next = structuredClone(config);
  next.nodes.find((n) => n.id === to).dependsOn = next.nodes
    .find((n) => n.id === to)
    .dependsOn.filter((id) => id !== from);
  return validateCustomConfig(next);
}
export function autoLayout(config) {
  const next = structuredClone(config),
    done = new Set();
  let column = 0;
  while (done.size < next.nodes.length) {
    const ready = next.nodes.filter((n) => !done.has(n.id) && n.dependsOn.every((id) => done.has(id)));
    if (!ready.length) break;
    ready.forEach((n, i) => (n.position = { x: 55 + column * 290, y: 65 + i * 180 }));
    ready.forEach((n) => done.add(n.id));
    column++;
  }
  return next;
}

export function renderGraphCanvas(
  host,
  config,
  {
    editable,
    onChange,
    onSelect,
    selectedNode,
    view = { scale: 1, x: 0, y: 0 },
    status = () => 'waiting',
    message = () => {},
  }
) {
  const doc = host.ownerDocument || document;
  const plan = autoLayout(config);
  for (const n of plan.nodes) {
    const original = config.nodes.find((x) => x.id === n.id);
    if (original.position) n.position = { ...original.position };
  }
  const shell = doc.createElement('div');
  shell.className = 'graph-shell';
  const toolbar = doc.createElement('div');
  toolbar.className = 'graph-toolbar';
  const button = (text, fn) => {
    const b = doc.createElement('button');
    b.textContent = text;
    b.onclick = fn;
    return b;
  };
  let selected = null,
    source = null,
    drag = null,
    preview = null;
  const tip = doc.createElement('span');
  tip.className = 'graph-tip';
  tip.textContent = editable
    ? '拖动空白处平移，拖动标题调整位置，右侧输出连到左侧输入。'
    : '运行记录：画布只读，可点击节点查看产物。';
  const remove = button('删除选中连线', () => {
    if (!selected) return;
    try {
      onChange(disconnectNodes(plan, selected.from, selected.to));
    } catch (e) {
      message(e.message);
    }
  });
  remove.disabled = !editable;
  const arrange = button('自动布局', () => onChange(autoLayout(plan)));
  arrange.disabled = !editable;
  if (editable) toolbar.append(arrange, remove);
  const viewport = doc.createElement('div');
  viewport.className = 'graph-viewport';
  const surface = doc.createElement('div');
  surface.className = 'graph-surface';
  viewport.append(surface);
  shell.append(toolbar, viewport);
  host.append(shell);
  const svg = (tag) => doc.createElementNS('http://www.w3.org/2000/svg', tag),
    lines = svg('svg');
  surface.append(lines);
  const cards = new Map();
  let pan = null;
  const clamp = (value) => Math.min(1.8, Math.max(0.18, value));
  function remember() {
    if (viewport.isConnected === false) return;
    view.x = viewport.scrollLeft || 0;
    view.y = viewport.scrollTop || 0;
  }
  const width = Math.max(...plan.nodes.map((n) => n.position.x + 275));
  const height = Math.max(...plan.nodes.map((n) => n.position.y + 185));
  surface.style.minWidth = Math.max(1700, width) + 'px';
  surface.style.minHeight = Math.max(1000, height) + 'px';
  const zoomBy = (factor) => {
    const old = view.scale;
    view.scale = clamp(old * factor);
    const x = viewport.clientWidth / 2,
      y = viewport.clientHeight / 2;
    const l = ((viewport.scrollLeft + x) * view.scale) / old - x,
      t = ((viewport.scrollTop + y) * view.scale) / old - y;
    applyZoom(l, t);
  };
  function applyZoom(x, y) {
    surface.style.zoom = view.scale;
    viewport.scrollLeft = x;
    viewport.scrollTop = y;
    scaleLabel.textContent = Math.round(view.scale * 100) + '%';
    remember();
  }
  function fit() {
    view.scale = clamp(
      Math.min(1, (viewport.clientWidth - 16) / width, (viewport.clientHeight - 16) / height)
    );
    applyZoom(0, 0);
  }
  const scaleLabel = button('100%', () => zoomBy(1 / view.scale));
  scaleLabel.title = '恢复原始比例';
  const zoomIn = button('＋', () => zoomBy(1.2)),
    zoomOut = button('−', () => zoomBy(1 / 1.2));
  zoomIn.title = '放大画布';
  zoomOut.title = '缩小画布';
  toolbar.append(zoomOut, scaleLabel, zoomIn, button('适应窗口', fit), tip);
  viewport.onscroll = remember;
  viewport.onkeydown = (e) => {
    if (e.key === 'Escape') {
      source = null;
      selected = null;
      preview?.remove();
      draw();
    }
  };
  viewport.onwheel = (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoomBy(e.deltaY > 0 ? 1 / 1.1 : 1.1);
  };
  if (!view.initialized && viewport.clientWidth) {
    view.initialized = true;
    fit();
  } else applyZoom(view.x, view.y);
  viewport.onpointerdown = (e) => {
    if (drag || ![surface, viewport, lines].includes(e.target)) return;
    source = null;
    preview?.remove();
    preview = null;
    pan = { x: e.clientX, y: e.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
    viewport.setPointerCapture?.(e.pointerId);
  };
  function point(e) {
    const rect = viewport.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left + viewport.scrollLeft) / view.scale,
      y: (e.clientY - rect.top + viewport.scrollTop) / view.scale,
    };
  }

  const path = (from, to) => {
    const a = plan.nodes.find((n) => n.id === from).position,
      b = plan.nodes.find((n) => n.id === to).position;
    const x = a.x + 220,
      y = a.y + 55,
      tx = b.x,
      ty = b.y + 55,
      curve = Math.max(70, Math.abs(tx - x) / 2);
    return `M ${x} ${y} C ${x + curve} ${y}, ${tx - curve} ${ty}, ${tx} ${ty}`;
  };
  // Keep a review loop outside the normal dependency path, even in a single row.
  function returnPath(node) {
    const target = plan.nodes.find((n) => n.id === node.retryTarget);
    const from = node.position,
      to = target.position;
    const above = from.y <= to.y && Math.min(from.y, to.y) > 45;
    const y1 = from.y + (above ? 0 : cards.get(node.id)?.offsetHeight || 94);
    const y2 = to.y + (above ? 0 : cards.get(target.id)?.offsetHeight || 94);
    const bend = above ? Math.max(0, Math.min(y1, y2) - 57) : Math.max(y1, y2) + 60;
    const x1 = from.x + 110,
      x2 = to.x + 110;
    return `M ${x1} ${y1} C ${x1} ${bend}, ${x2} ${bend}, ${x2} ${y2}`;
  }
  function draw() {
    lines.replaceChildren();
    const defs = svg('defs'),
      marker = svg('marker'),
      arrow = svg('path');
    marker.setAttribute('id', 'workflow-arrow');
    marker.setAttribute('viewBox', '0 0 10 10');
    marker.setAttribute('refX', '10');
    marker.setAttribute('refY', '5');
    marker.setAttribute('markerWidth', '6');
    marker.setAttribute('markerHeight', '6');
    marker.setAttribute('orient', 'auto');
    arrow.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
    arrow.setAttribute('fill', '#638b9c');
    marker.append(arrow);
    defs.append(marker);
    const returnMarker = svg('marker'),
      returnArrow = svg('path');
    for (const [key, value] of Object.entries({
      id: 'review-arrow',
      viewBox: '0 0 10 10',
      refX: 10,
      refY: 5,
      markerWidth: 5,
      markerHeight: 5,
      orient: 'auto',
    }))
      returnMarker.setAttribute(key, String(value));
    returnArrow.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
    returnArrow.setAttribute('fill', '#be8b40');
    returnMarker.append(returnArrow);
    defs.append(returnMarker);
    lines.append(defs);
    for (const n of plan.nodes) {
      for (const from of n.dependsOn) {
        const edge = svg('path');
        edge.setAttribute('d', path(from, n.id));
        edge.setAttribute('marker-end', 'url(#workflow-arrow)');
        edge.setAttribute(
          'class',
          'graph-edge' + (selected?.from === from && selected?.to === n.id ? ' selected' : '')
        );
        edge.onclick = () => {
          if (!editable) return;
          source = null;
          selected = { from, to: n.id };
          tip.textContent = `已选择 ${from} → ${n.id}，点击“删除选中连线”解除依赖。`;
          draw();
        };
        const hit = svg('path');
        hit.setAttribute('d', path(from, n.id));
        hit.setAttribute('fill', 'none');
        hit.setAttribute('stroke', 'transparent');
        hit.setAttribute('stroke-width', '18');
        hit.setAttribute('pointer-events', 'stroke');
        hit.style.cursor = 'pointer';
        hit.onclick = edge.onclick;
        lines.append(hit, edge);
      }
      if (n.type === 'review') {
        const edge = svg('path');
        edge.setAttribute('d', returnPath(n));
        edge.setAttribute('marker-end', 'url(#review-arrow)');
        edge.setAttribute('class', 'graph-edge return');
        lines.append(edge);
      }
    }
  }
  function connect(to) {
    if (!editable || !source) return;
    try {
      onChange(connectNodes(plan, source, to));
      source = null;
    } catch (e) {
      message(e.message);
      source = null;
    }
  }
  for (const n of plan.nodes) {
    const card = doc.createElement('div');
    card.className = 'graph-card ' + status(n.id) + (selectedNode === n.id ? ' selected' : '');
    card.style.left = n.position.x + 'px';
    card.style.top = n.position.y + 'px';
    card.dataset.node = n.id;
    const handle = doc.createElement('div');
    handle.className = 'graph-handle';
    handle.textContent = n.name;
    handle.title = n.name;
    handle.onpointerdown = (e) => {
      if (!editable) {
        onSelect(n.id);
        return;
      }
      e.preventDefault();
      drag = { id: n.id, x: e.clientX, y: e.clientY, start: { ...n.position } };
      viewport.setPointerCapture?.(e.pointerId);
    };
    const body = doc.createElement('div');
    body.className = 'graph-body';
    body.textContent =
      n.role +
      ' · ' +
      {
        done: '已完成',
        running: '执行中',
        failed: '失败',
        waiting: '等待执行',
        limit: '审查未通过，已达上限',
        cancelled: '已停止',
        interrupted: '已中断',
      }[status(n.id)];
    body.onclick = () => onSelect(n.id);
    const input = button('', () => connect(n.id));
    input.className = 'graph-port input';
    input.title = '输入：' + n.name;
    input.dataset.input = n.id;
    input.disabled = !editable;
    input.onpointerup = () => connect(n.id);
    const output = button('', () => {
      source = n.id;
      tip.textContent = '请选择目标节点的左侧输入圆点';
    });
    output.className = 'graph-port output';
    output.title = '输出：' + n.name;
    output.disabled = !editable;
    output.onpointerdown = (e) => {
      if (!editable) return;
      e.preventDefault();
      e.stopPropagation();
      viewport.setPointerCapture?.(e.pointerId);
      source = n.id;
      tip.textContent = '将连线拖至目标节点左侧圆点';
    };
    card.append(handle, body, input, output);
    surface.append(card);
    cards.set(n.id, card);
  }
  viewport.onpointermove = (e) => {
    if (pan) {
      viewport.scrollLeft = pan.left + pan.x - e.clientX;
      viewport.scrollTop = pan.top + pan.y - e.clientY;
      remember();
      return;
    }
    if (!drag) {
      if (source) {
        draw();
        const a = plan.nodes.find((n) => n.id === source).position,
          { x: tx, y: ty } = point(e);
        preview = svg('path');
        preview.setAttribute(
          'd',
          `M ${a.x + 220} ${a.y + 55} C ${a.x + 290} ${a.y + 55}, ${tx - 70} ${ty}, ${tx} ${ty}`
        );
        preview.setAttribute('class', 'graph-edge selected');
        preview.style.pointerEvents = 'none';
        lines.append(preview);
      }
      return;
    }
    const n = plan.nodes.find((x) => x.id === drag.id);
    n.position = {
      x: Math.max(10, Math.min(3200, drag.start.x + (e.clientX - drag.x) / view.scale)),
      y: Math.max(10, Math.min(2200, drag.start.y + (e.clientY - drag.y) / view.scale)),
    };
    const card = cards.get(n.id);
    card.style.left = n.position.x + 'px';
    card.style.top = n.position.y + 'px';
    draw();
  };
  viewport.onpointerup = (e) => {
    if (pan) {
      pan = null;
      remember();
      return;
    }
    if (drag) {
      const move = drag;
      drag = null;
      const pos = plan.nodes.find((n) => n.id === move.id).position;
      if (Math.hypot(pos.x - move.start.x, pos.y - move.start.y) < 3) {
        onSelect(move.id);
        return;
      }
      onChange(validateCustomConfig(plan));
    } else if (source) {
      const target = doc.elementFromPoint?.(e.clientX, e.clientY)?.closest?.('[data-input]');
      if (target) connect(target.dataset.input);
      else {
        const { x, y } = point(e);
        const hit = plan.nodes.find((n) => Math.hypot(n.position.x - x, n.position.y + 55 - y) < 24);
        if (hit) connect(hit.id);
      }
      preview?.remove();
      preview = null;
    }
  };
  viewport.onpointercancel = () => {
    drag = null;
    pan = null;
    source = null;
    preview?.remove();
    preview = null;
  };
  draw();
}
