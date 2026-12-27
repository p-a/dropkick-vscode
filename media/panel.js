const vscode = acquireVsCodeApi();
const el = (id) => document.getElementById(id);
const canvas = document.querySelector("canvas"),
  ctx = canvas.getContext("2d");
const hex = (n) => "$" + n.toString(16).toUpperCase().padStart(4, "0");
function add(parent, tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  el(parent).append(node);
  return node;
}
function drawMap(m) {
  canvas.width = canvas.height = 256;
  const labels = new Map(m.labels),
    colors = new Map(m.segments);
  const color = m.blocks.map(([name, , , , virtual]) => (virtual ? "#747789" : colors.get(name)));
  const options = ["ROM / I/O", "Character ROM", "Changes", "Free only"].map((name) => {
    const label = add("controls", "label", name);
    const box = document.createElement("input");
    box.type = "checkbox";
    label.prepend(box);
    box.onchange = paint;
    return box;
  });
  const addr = add("controls", "input", "");
  addr.value = "$1000";
  addr.size = 7;
  addr.setAttribute("aria-label", "Hex address");
  addr.onchange = () => {
    const n = parseInt(addr.value.replace("$", ""), 16);
    if (n >= 0 && n <= 65535) inspect(n);
  };
  let current = 0x1000, bytes, before;
  const goTo = m.assembled !== false ? add("controls", "button", "Go to source") : undefined;
  for (let b = 0; b < 4; b++) add("banks", "div", "VIC " + b + "  " + hex(b * 16384));
  for (const [name, c] of [
    ...m.segments,
    ["Free", "#202a3a"],
    ["Overlap", "#ff4c53"],
    ["Virtual", "#747789"],
    ["Changed", "#ffe15a"],
    ["ROM", "#73609b"],
    ["I/O", "#ae6042"],
    ["Character ROM", "#407da9"],
  ]) {
    const tag = add("legend", "span", "● " + name);
    tag.style.color = c;
  }
  function paint() {
    const [rom, chars, changes, free] = options.map((o) => o.checked);
    m.owners.forEach((owner, n) => {
      let c = owner === -1 ? "#202a3a" : owner === -2 ? "#ff4c53" : color[owner];
      if (free) c = owner === -1 ? "#69cdd0" : "#151c25";
      if (rom && m.overlay[n] === 1) c = "#73609b";
      if (rom && m.overlay[n] === 2) c = "#ae6042";
      if (chars && m.overlay[n] === 3) c = "#407da9";
      if (changes && m.changed[n]) c = "#ffe15a";
      ctx.fillStyle = c;
      ctx.fillRect(n & 255, n >>> 8, 1, 1);
    });
    ctx.fillStyle = "#ffffff66";
    [64, 128, 192].forEach((y) => ctx.fillRect(0, y, 256, 1));
  }
  const byte = value => "$" + value.toString(16).toUpperCase().padStart(2, "0");
  const delta = n => byte(before[n]) + " → " + byte(bytes[n]);
  let session, bank;
  function describeOwner(n) {
    if (m.assembled === false) return "";
    const block = m.blocks[m.owners[n]];
    if (block) return block.slice(0, 4).join("  ");
    if (m.owners[n] === -1) return bytes ? "Unallocated in assembly" : "Free";
    return "Overlap";
  }
  let banks;
  function mapping(n) {
    return (n < 0xa000 || (n >= 0xc000 && n < 0xd000)) ? "RAM" :
      banks?.[n < 0xc000 ? 0 : n < 0xe000 ? 1 : 2] ?? "Unknown bank";
  }
  function inspect(n) {
    current = n;
    addr.value = hex(n);
    if (!bytes && m.assembled === false) {
      el("info").textContent = "";
      return;
    }
    const value = bytes && (before && before[n] !== bytes[n] ? delta(n) : byte(bytes[n]));
    const overlay = mapping(n);
    const hidden = bytes && bank === "cpu" && overlay !== "RAM";
    if (goTo) goTo.disabled = !!hidden;
    const memory = bytes ? (bank === "ram" ? "Physical RAM" + (overlay === "RAM" ? "" : " under " + overlay) : "CPU view · " + overlay)
      : ["RAM", "ROM", "I/O", "Character ROM (VIC)"][m.overlay[n]];
    const start = n & 0xfff0;
    const row = Array.from((bytes ?? m.bytes).slice(start, start + 16), b => byte(b).slice(1)).join(" ");
    el("info").textContent = [
      [hex(n), value, !hidden && labels.get(n), !hidden && describeOwner(n)].filter(Boolean).join("   "),
      "VIC bank " + (n >>> 14) + "   " + memory,
      hex(start) + "   " + row,
    ].join("\n");
  }
  canvas.onpointermove = canvas.onclick = (e) =>
    inspect(
      Math.min(255, Math.floor((e.offsetY * 256) / canvas.clientHeight)) * 256 +
        Math.min(255, Math.floor((e.offsetX * 256) / canvas.clientWidth)),
    );
  if (goTo) goTo.onclick = () => canvas.ondblclick();
  canvas.ondblclick = () => {
    if (!bytes || bank !== "cpu" || mapping(current) === "RAM") vscode.postMessage({ address: current });
  };
  paint();
  inspect(current);
  if (!m.live) return;
  const source = add("controls", "select", "");
  source.setAttribute("aria-label", "Memory source");
  el("controls").prepend(source);
  for (const [value, name] of [["assembly", "Assembly"], ["ram", "VICE RAM"], ["cpu", "VICE CPU"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = name;
    option.disabled = value === "assembly" && !m.assembled;
    source.append(option);
  }
  const actions = add("controls", "button", "Address actions…");
  actions.hidden = true;
  actions.onclick = () => {
    if (!actions.hidden) vscode.postMessage({ mapActions: true, session, byte: bytes[current], number: stopNumber, address: current });
  };
  canvas.oncontextmenu = e => {
    if (actions.hidden) return;
    e.preventDefault();
    canvas.onclick(e);
    actions.onclick();
  };
  const changes = el("memoryChanges");
  el("display").className = "memoryMap";
  const legend = [...el("legend").children];
  const liveLegend = ["$00", "$FF", "Changed since previous stop"].map((label, i) => {
    const tag = document.createElement("span");
    tag.className = "swatch swatch" + i;
    tag.textContent = label;
    return tag;
  });

  function useLive(live) {
    changes.className = live ? "live" : "";
    for (const box of options) box.parentElement.hidden = live;
    el("legend").replaceChildren(...(live ? liveLegend : legend));
    if (!live) {
      actions.hidden = true;
      bytes = before = undefined;
      changes.replaceChildren();
      paint();
      inspect(current);
    }
  }

  function paintLive(diff) {
    // A brighter pixel indicates a larger byte. Haloes keep isolated writes visible when scaled down.
    const frame = ctx.createImageData(256, 256);
    bytes.forEach((value, i) => {
      const offset = i * 4;
      frame.data[offset] = 15 + Math.round(value * 0.26);
      frame.data[offset + 1] = 26 + Math.round(value * 0.67);
      frame.data[offset + 2] = 43 + Math.round(value * 0.74);
      frame.data[offset + 3] = 255;
    });
    ctx.putImageData(frame, 0, 0);
    if (diff.length <= 64) {
      ctx.fillStyle = "#ffb00055";
      diff.forEach(n => ctx.fillRect((n & 255) - 2, (n >>> 8) - 2, 5, 5));
    }
    ctx.fillStyle = "#ffe15a";
    diff.forEach(n => ctx.fillRect(n & 255, n >>> 8, 1, 1));
  }

  function showChanges(diff) {
    changes.replaceChildren();
    if (!diff.length) return;
    const pick = i => inspect(diff[i]);
    if (diff.length === 1) {
      const n = diff[0];
      add("memoryChanges", "button", hex(n) + "  " + delta(n)).onclick = () => pick(0);
      return;
    }
    const back = add("memoryChanges", "button", "‹");
    back.setAttribute("aria-label", "Previous changed byte");
    const focus = add("memoryChanges", "button", "");
    const next = add("memoryChanges", "button", "›");
    next.setAttribute("aria-label", "Next changed byte");
    let i = 0;
    const select = n => {
      i = (n + diff.length) % diff.length;
      const at = diff[i];
      focus.textContent = (i + 1) + "/" + diff.length + "  " + hex(at) + "  " + delta(at);
    };
    focus.onclick = () => pick(i);
    back.onclick = () => { select(i - 1); pick(i); };
    next.onclick = () => { select(i + 1); pick(i); };
    select(0);
  }

  let stopNumber;
  function reset() {
    stopNumber = undefined;
    session = bank = undefined;
    useLive(false);
  }
  source.onchange = () => {
    reset();
    el("summary").textContent = source.value === "assembly" ? m.summary : "Waiting for a VICE stop…";
    vscode.postMessage({ memory: source.value });
  };
  return message => {
    const { state, source: mode } = message;
    if (state === "inactive") {
      reset();
      source.value = m.assembled ? "assembly" : mode;
      el("summary").textContent = m.assembled ? m.summary : "No active VICE session";
      return;
    }
    if (session !== message.session || bank !== mode) reset();
    session = message.session;
    bank = mode;
    source.value = mode;
    actions.hidden = state !== "paused";
    if (state !== "paused") {
      el("summary").textContent = (state === "running" ? "Running" : message.error) +
        (bytes ? " · showing last stop" : m.assembled ? " · showing assembly" : " · waiting for a snapshot");
      return;
    }
    if (message.number === undefined || message.number !== stopNumber || !before) before = bytes;
    banks = message.banks;
    stopNumber = message.number;
    bytes = new Uint8Array(message.bytes);
    const diff = [];
    if (before) bytes.forEach((value, n) => { if (before[n] !== value) diff.push(n); });
    const status = !before ? "First snapshot" : diff.length === 1 ? "1 byte changed" : diff.length + " bytes changed";
    el("summary").textContent = "Paused at " + hex(message.pc) + " · " + status +
      (bank === "ram" ? " · RAM under ROM and I/O" : " · CPU-visible bytes");
    useLive(true);
    paintLive(diff);
    showChanges(diff);
    inspect(current);
  };
}
let section = "VIC",
  previous = {};
function inspector(data) {
  el("controls").replaceChildren();
  const old = previous;
  previous = data.sections;
  const paint = () => {
    el("info").textContent = data.sections[section]
      .map((s, i) => s + (old[section]?.[i] && old[section][i] !== s ? "   ← " + old[section][i] : ""))
      .join("\n");
  };
  for (const name of Object.keys(data.sections))
    add("controls", "button", name).onclick = () => {
      section = name;
      paint();
    };
  paint();
  const { port, base, charset, screen, bitmap } = data.banking;
  el("legend").replaceChildren();
  for (const label of ["CPU", "VIC"]) {
    const bar = add("legend", "div", label + "  ");
    bar.style.width = "100%";
    for (let n = 0; n < 16; n++) {
      const a = n * 4096,
        chip = label === "VIC";
      const kind = chip
        ? a < base || a >= base + 16384
          ? "outside VIC bank"
          : (a & 0x7000) === 4096
            ? "character ROM"
            : "RAM"
        : n >= 14 && port & 2
          ? "KERNAL ROM"
          : n === 13 && port & 3
            ? port & 4
              ? "I/O"
              : "character ROM"
            : (n === 10 || n === 11) && (port & 3) === 3
              ? "BASIC ROM"
              : "RAM";
      const button = document.createElement("button");
      button.textContent = n.toString(16).toUpperCase();
      button.style.background =
        kind === "RAM"
          ? "#245e65"
          : kind === "outside VIC bank"
            ? "#394050"
            : kind === "I/O"
              ? "#96502c"
              : "#65447e";
      button.style.color = "white";
      button.title = hex(a) + "–" + hex(a + 4095) + " " + kind;
      button.onclick = () => {
        paint();
        el("info").textContent =
          button.title +
          (chip
            ? " · screen " + hex(screen) + " · charset " + hex(charset) + " · bitmap " + hex(bitmap)
            : "") +
          "\n" +
          el("info").textContent;
      };
      bar.append(button);
    }
  }
}
function timeline({ trace, width, lines, video: v, budget, lineRows = [], estimates = {}, labels = {} }) {
  add("controls", "button", "Export trace").onclick = () => vscode.postMessage({ exportTrace: true });
  el("display").hidden = false;
  canvas.width = 800;
  canvas.height = lines * 2 + 160;
  let t = 0,
    last = -1,
    frames = [[]],
    stack = [],
    spans = [];
  let frame = 0,
    routine = trace[0]?.[0];
  for (const [index, [pc, cost, , addr, value, op, y, x, irq]] of trace.entries()) {
    const pos = y * width + x;
    if (pos < last) frame++;
    last = pos;
    const write = addr >= 0xd000 && addr <= 0xd03f && value != null ? hex(addr) + " ← " + value : "";
    const entry = { pc, irq, write, exit: op === 64, routine };
    let used = 0;
    while (used < cost) {
      const beam = pos + used,
        f = frame + Math.floor(beam / (lines * width)),
        count = Math.min(width - (beam % width), cost - used);
      (frames[f] ??= []).push({
        ...entry,
        cost: count,
        total: cost,
        x: beam % width,
        y: Math.floor(beam / width) % lines,
      });
      used += count;
    }
    t += cost;
    if (op === 32) {
      const span = { start: t, end: 0, depth: stack.length, pc, routine };
      routine = trace[index + 1]?.[0] ?? pc;
      spans.push(span);
      stack.push(span);
    }
    if (op === 96 && stack.length) {
      const call = stack.pop();
      call.end = t;
      routine = call.routine;
    }
  }
  const pick = add("controls", "select", "");
  let prev = 0;
  frames.forEach((f, i) => {
    const total = f.reduce((a, r) => a + r.cost, 0);
    const option = document.createElement("option");
    option.textContent =
      "Frame " +
      (i + 1) +
      " · " +
      total +
      "c" +
      (i ? " · Δ " + (total - prev) : "") +
      (budget && total > budget ? " · OVER" : "");
    pick.append(option);
    prev = total;
  });
  const tip = add("banks", "div", "");
  add(
    "controls",
    "div",
    "Measured raster time · color by routine · white decoded VIC store · red possible interrupt / pink RTI · gold badlines and purple sprite DMA estimated from initial VIC state · calls below",
  );
  function paint() {
    ctx.fillStyle = "#151c25";
    ctx.fillRect(0, 0, 800, canvas.height);
    for (let y = 0; y < lines; y++) {
      if (y >= 48 && y <= 247 && v[17] & 16 && (y & 7) === (v[17] & 7)) {
        ctx.fillStyle = "#91662d";
        ctx.fillRect(0, 2 * y, 800, 2);
      }
      for (let n = 0; n < 8; n++)
        if (v[21] & (1 << n) && y >= v[n * 2 + 1] && y - v[n * 2 + 1] < (v[23] & (1 << n) ? 42 : 21)) {
          ctx.fillStyle = "#c18bf3";
          ctx.fillRect(720 + n * 10, y * 2, 9, 2);
        }
    }
    const selected = pick.selectedIndex;
    const diff = new Map(lineRows.filter((r) => r.frame === selected - 1).map((r) => [r.line, r.cycles]));
    for (const r of lineRows.filter((r) => r.frame === selected)) {
      if (selected && r.cycles !== diff.get(r.line)) {
        ctx.fillStyle = "#ff9950";
        ctx.fillRect(715, r.line * 2, 5, 2);
      }
    }
    for (const r of frames[pick.selectedIndex]) {
      ctx.fillStyle = r.irq
        ? "#ff5148"
        : r.exit
          ? "#ff82c9"
          : r.write
            ? "#ffffff"
            : "hsl(" + (r.routine % 360) + ",65%,55%)";
      ctx.fillRect((r.x * 720) / width, r.y * 2, (Math.min(width - r.x, r.cost) * 720) / width, 2);
    }
    for (const s of spans) {
      ctx.fillStyle = "hsl(" + (s.pc % 360) + ",55%,60%)";
      ctx.fillRect(
        (s.start * 800) / t,
        2 * lines + s.depth * 20,
        Math.max(1, (((s.end || t) - s.start) * 800) / t),
        18,
      );
    }
  }
  pick.onchange = paint;
  paint();
  canvas.onmousemove = canvas.onclick = (e) => {
    const x = (e.offsetX * 800) / canvas.clientWidth,
      y = (e.offsetY * canvas.height) / canvas.clientHeight;
    const line = Math.floor(y / 2),
      cycle = Math.floor((x * width) / 720);
    const hit =
      line < lines
        ? frames[pick.selectedIndex].find(
            (r) => r.y === line && cycle < width && r.x <= cycle && r.x + r.cost > cycle,
          )
        : spans.find(
            (s) =>
              s.depth === Math.floor((y - 2 * lines) / 20) &&
              s.start <= (x * t) / 800 &&
              (s.end || t) > (x * t) / 800,
          );
    tip.textContent = (line < lines ? "L" + line + " C" + cycle : "JSR") + " " + (hit ? hex(hit.pc) : "");
    if (hit && line < lines)
      tip.textContent +=
        " · " +
        (labels[hit.routine] ?? hex(hit.routine)) +
        " · measured " +
        hit.total +
        "c · CPU estimate " +
        (estimates[hit.pc] ?? "?") +
        " · " +
        hit.write +
        (hit.exit ? " RTI" : "");
    if (hit && e.type === "click") vscode.postMessage({ address: hit.pc });
  };
}
let animation, updateMemory;
const custom = [];
let character = 0,
  inkColor = 1;
function render(data) {
  clearInterval(animation);
  if (data.converted)
    add("controls", "button", "Save hires bitmap").onclick = () => vscode.postMessage({ converted: true });
  if (data.cards) {
    document.querySelector("h1").textContent = data.title;
    el("summary").textContent = data.summary;
    el("display").hidden = true;
    canvas.style.display = "none";
    el("controls").replaceChildren();
    el("legend").replaceChildren();
    const groups = [
      [
        "Project",
        [
          "switchProject",
          "selectEntryFile",
          "namedTarget",
          "selectProfile",
          "preset",
          "onboard",
          "health",
          "kit",
        ],
      ],
      [
        "Build & test",
        ["build", "runVice", "testView", "problems", "failures", "impact", "migrate", "review"],
      ],
      [
        "Inspect",
        [
          "placement",
          "zeroPage",
          "memoryMap",
          "timing",
          "liveHardware",
          "profile",
          "rewind",
          "captureTest",
          "screenDiff",
        ],
      ],
    ];
    for (const [group, keys] of groups) {
      const actions = keys.filter((k) => Object.hasOwn(data.actions, k));
      if (!actions.length) continue;
      const row = add("controls", "div", "");
      row.className = "actionRow";
      const label = document.createElement("small");
      label.textContent = group;
      row.append(label);
      for (const action of actions) {
        const button = document.createElement("button");
        button.textContent = data.actions[action];
        button.onclick = () => vscode.postMessage({ action });
        row.append(button);
      }
    }
    for (const [label, value, detail] of data.cards) {
      const card = add("legend", "section", "");
      for (const [tag, text] of [
        ["small", label],
        ["h2", value],
        ["div", detail],
      ]) {
        const node = document.createElement(tag);
        node.textContent = text;
        card.append(node);
      }
    }
    el("info").textContent = data.info;
    return;
  }

  clearInterval(animation);
  if (!data.sections && previous.CPU) {
    el("controls").replaceChildren();
    el("legend").replaceChildren();
  }
  if (data.links) {
    const filter = add("controls", "input", "");
    filter.placeholder = "Filter dependencies";
    const paint = () => {
      el("legend").replaceChildren();
      for (const [a, b] of data.links.filter((pair) => pair.some((f) => f.includes(filter.value)))) {
        const row = add("legend", "div", "");
        row.style.width = "100%";
        for (const file of [a, b]) {
          const btn = document.createElement("button");
          btn.textContent = file;
          btn.onclick = () => {
            filter.value = file;
            paint();
          };
          row.append(btn);
          if (file === a) row.append(" → ");
        }
      }
    };
    filter.oninput = paint;
    paint();
  }
  if (data.files?.length) {
    const select = add("controls", "select", "");
    for (const name of data.files) {
      const opt = document.createElement("option");
      opt.textContent = name;
      select.append(opt);
    }
    for (const save of [false, true])
      add("controls", "button", save ? "Extract…" : "Preview").onclick = () =>
        vscode.postMessage({ index: select.selectedIndex, save });
  }
  document.querySelector("h1").textContent = data.title;
  el("summary").textContent = data.summary;
  if (data.mode === "map") {
    updateMemory = drawMap(data);
    return;
  }
  if (data.hot) {
    const select = add("controls", "select", "");
    for (const text of ["Hot instructions", "Instruction history"]) addOption(text);
    function addOption(text) {
      const option = document.createElement("option");
      option.textContent = text;
      select.append(option);
    }
    const page = add("controls", "input", "");
    page.type = "number";
    page.min = 1;
    page.value = 1;
    function list() {
      const items = select.selectedIndex ? data.listing : data.hot;
      page.max = Math.ceil(items.length / 100);
      const start = (Math.max(1, Math.min(page.max, Number(page.value))) - 1) * 100;
      el("legend").replaceChildren();
      for (const row of items.slice(start, start + 100)) {
        const button = add("legend", "button", row.text);
        button.style.width = "100%";
        button.style.textAlign = "left";
        if (row.weight) button.style.borderLeft = Math.ceil(90 * row.weight) + "px solid #ce884b";
        button.onclick = () => vscode.postMessage({ address: row.addr });
      }
    }
    page.onchange = list;
    select.onchange = () => {
      page.value = 1;
      list();
    };
    list();
  }
  el("info").textContent = data.info || "";
  if (data.sections) inspector(data);
  if (data.chart) return timeline(data.chart);
  el("display").hidden = !data.frame;
  if (!data.frame) {
    canvas.style.display = "none";
    return;
  }
  canvas.style.display = "block";
  const { pixels, width, height, palette } = data.frame;
  if (data.asset) {
    el("controls").replaceChildren();
    if (data.benchmark)
      add("controls", "button", "Measure RLE").onclick = () => vscode.postMessage({ benchmark: true });
    if (data.patch)
      add("controls", "button", "Patch paused build").onclick = () => vscode.postMessage({ patch: true });
    if (data.compose) {
      for (const [title, limit, value, change] of [
        ["Character", 255, character, (n) => (character = n)],
        ["Ink", 15, inkColor, (n) => (inkColor = n)],
      ]) {
        add("controls", "span", title);
        const input = add("controls", "input", "");
        input.type = "number";
        input.min = 0;
        input.max = limit;
        input.value = value;
        input.onchange = () => change(+input.value);
      }
      add("controls", "button", "Save edited copy").onclick = () => vscode.postMessage({ saveCopy: true });
    }
    const sprites = /sprites/i.test(data.asset);
    let index = -1;
    const inks = data.asset === "Multicolor sprites" ? [0, 5, 1, 14] : [0, 1];
    let pen;
    if (data.editable) {
      pen = add("controls", "select", "");
      for (const [n, k] of inks.entries()) {
        const option = document.createElement("option");
        option.textContent = "Paint " + n + " · color " + k;
        pen.append(option);
      }
      pen.selectedIndex = 1;
      add("controls", "button", "Save edited copy…").onclick = () => vscode.postMessage({ saveCopy: true });
    }
    const count = Math.min(data.count ?? 256, Math.floor(width / 24) * Math.floor(height / 21));
    const paint = () => {
      const w = index < 0 ? width : 24,
        h = index < 0 ? height : 21;
      canvas.width = w;
      canvas.height = h;
      const img = ctx.createImageData(w, h);
      const colors = palette.map((v, n) =>
        [1, 3, 5].map((i) => parseInt((custom[n] || v).slice(i, i + 2), 16)).concat(255),
      );
      const first =
        index < 0 ? 0 : Math.floor(index / (width / 24)) * width * 21 + (index % (width / 24)) * 24;
      for (let n = 0; n < w * h; n++)
        img.data.set(colors[pixels[first + Math.floor(n / w) * width + (n % w)]], n * 4);
      ctx.putImageData(img, 0, 0);
    };
    for (const [n, value] of palette.entries()) {
      const input = add("controls", "input", "");
      input.type = "color";
      input.title = "Color " + n;
      input.value = custom[n] || value;
      input.oninput = () => {
        custom[n] = input.value;
        paint();
      };
    }
    if (sprites) {
      const limit = add("controls", "input", "");
      limit.type = "number";
      limit.title = "Frames";
      limit.min = 1;
      limit.max = count;
      limit.value = count;
      const speed = add("controls", "input", "");
      speed.type = "number";
      speed.title = "Frames per second";
      speed.value = 8;
      add("controls", "button", "Play").onclick = () => {
        clearInterval(animation);
        animation = setInterval(
          () => {
            index = (index + 1) % Math.max(1, Math.min(count, Math.floor(+limit.value) || 1));
            paint();
          },
          1000 / Math.max(1, Math.min(50, +speed.value || 1)),
        );
      };
      add("controls", "button", "Sheet").onclick = () => {
        clearInterval(animation);
        index = -1;
        paint();
      };
    }
    canvas.onclick = (e) => {
      let x = Math.floor((e.offsetX * canvas.width) / canvas.clientWidth),
        y = Math.floor((e.offsetY * canvas.height) / canvas.clientHeight);
      if (index >= 0) {
        x += (index % (width / 24)) * 24;
        y += Math.floor(index / (width / 24)) * 21;
      }
      el("info").textContent =
        "x " +
        x +
        " · y " +
        y +
        " · color " +
        pixels[y * width + x] +
        " · cell " +
        (Math.floor(y / 8) * (width / 8) + Math.floor(x / 8));
      if (data.compose)
        vscode.postMessage({
          cell: Math.floor(y / 8) * 40 + Math.floor(x / 8),
          code: character,
          color: inkColor,
        });
      if (pen && x < width && y < height) {
        const ink = pen.selectedIndex,
          px = inks.length === 4 ? x & ~1 : x;
        pixels[y * width + px] = inks[ink];
        if (inks.length === 4) pixels[y * width + px + 1] = inks[ink];
        paint();
        vscode.postMessage({ x, y, ink });
      }
      if (data.source) vscode.postMessage({ x, y, width });
    };
    paint();
    return;
  }
  canvas.width = width;
  canvas.height = height;
  canvas.style.height = "auto";
  const rgb = palette.map((c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)).concat(255));
  const img = ctx.createImageData(width, height);
  pixels.forEach((v, n) => img.data.set(rgb[v], n * 4));
  ctx.putImageData(img, 0, 0);
}
render(initial);
window.addEventListener("message", ({ data }) => {
  if (data.memory === true) updateMemory?.(data);
  else render(data);
});
if (updateMemory) vscode.postMessage({ memory: "ready" });
