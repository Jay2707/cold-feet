// The 3D crowd. Every person is one customer from the file that the model never learned from.
// Cold rises from their feet as risk goes up. The views mix them, sort them, mark who left,
// and play out a campaign in which the people it does not keep walk away.
import * as THREE from "./vendor/three.module.min.js";

const COLOUR = { ground: 0x8fd3ff, seat: 0xffffff, contacted: 0xffdc1f, left: 0x0a0f1f, cold: 0x1a34ff, shadow: 0x1d5c96 };
const PEOPLE = [0xff4f7b, 0xff6f92, 0xf5406e, 0xff86a3];
const PITCH = 1, ROW = 1.3, GAP = 1.5, BANDS = 10;
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const ease = t => t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2;

export function crowd({ canvas, calm, labels, onHover, onDone }) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setClearColor(COLOUR.ground);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(26, 1, 1, 900);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x9ec9ff, 2.2));
  const sun = new THREE.DirectionalLight(0xffffff, 1.9);
  sun.position.set(-40, 70, 45);
  scene.add(sun);

  let people = [], byRank = [], leavers = [], height = new Float32Array(0), tiles, bodies, shadows;
  let cols = 1, lines = 40, perBand = 4, halfW = 1, halfD = 1, born = 0, raining = false;

  /** Seat 0 is front left, nearest the viewer. `split` opens the gaps between the ten risk groups. */
  const slotX = slot => ((slot % cols) + 0.5) * PITCH - halfW;
  const slotZ = (slot, split) => {
    const row = Math.floor(slot / cols);
    return lines * ROW / 2 - (row + 0.5) * ROW + ((BANDS - 1) / 2 - Math.floor(row / perBand)) * GAP * split;
  };

  const square = new THREE.Shape(), r = 0.16, e = 0.41;
  square.moveTo(-e + r, -e); square.lineTo(e - r, -e); square.quadraticCurveTo(e, -e, e, -e + r); square.lineTo(e, e - r); square.quadraticCurveTo(e, e, e - r, e);
  square.lineTo(-e + r, e); square.quadraticCurveTo(-e, e, -e, e - r); square.lineTo(-e, -e + r); square.quadraticCurveTo(-e, -e, -e + r, -e);
  const tileShape = new THREE.ExtrudeGeometry(square, { depth: 0.5, bevelEnabled: false, curveSegments: 4 }).rotateX(-Math.PI / 2).translate(0, -0.5, 0), tileSkin = new THREE.MeshLambertMaterial();

  // One smooth outline, spun into a body with a round head.
  const outline = [[0, 0], [0.29, 0], [0.31, 0.05], [0.29, 0.34], [0.22, 0.56], [0.1, 0.66], [0.07, 0.69]];
  for (let a = -0.95; a <= 1.5; a += 0.28) outline.push([Math.cos(a) * 0.21, 0.88 + Math.sin(a) * 0.21]);
  outline.push([0, 1.09]);
  const bodyShape = new THREE.LatheGeometry(outline.map(p => new THREE.Vector2(...p)), 14), bodySkin = new THREE.MeshLambertMaterial();
  // Paint each body cold up to its own level, with a soft edge.
  bodySkin.onBeforeCompile = shader => {
    shader.uniforms.cold = { value: new THREE.Color(COLOUR.cold) };
    shader.vertexShader = "attribute float level; varying float vCold;\n" + shader.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\n vCold = level <= 0. ? 0. : 1. - smoothstep(level * 1.2 - .1, level * 1.2 + .02, position.y);");
    shader.fragmentShader = "uniform vec3 cold; varying float vCold;\n" + shader.fragmentShader.replace("#include <color_fragment>", "#include <color_fragment>\n diffuseColor.rgb = mix(diffuseColor.rgb, cold, vCold);");
  };

  const blot = document.createElement("canvas").getContext("2d");
  blot.canvas.width = blot.canvas.height = 64;
  const soft = blot.createRadialGradient(32, 32, 4, 32, 32, 32);
  soft.addColorStop(0, "#fff"); soft.addColorStop(1, "#fff0");
  blot.fillStyle = soft; blot.fillRect(0, 0, 64, 64);
  const shadowShape = new THREE.PlaneGeometry(1.15, 0.95).rotateX(-Math.PI / 2).translate(0.13, 0, -0.08),
    shadowSkin = new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(blot.canvas), color: COLOUR.shadow, transparent: true, opacity: 0.45, depthWrite: false });

  const instanced = (geometry, material, old) => {
    if (old) { scene.remove(old); old.dispose(); }
    const mesh = new THREE.InstancedMesh(geometry, material, people.length);
    mesh.frustumCulled = false;
    scene.add(mesh);
    return mesh;
  };

  /** Fill the floor. seats: [risk × 10,000, left, name]. With `rain`, people drop in; otherwise they are simply there. */
  function load(seats, rain) {
    // Rows come in tens of bands, so every risk group is a clean block.
    lines = [40, 30, 20, 10].find(n => seats.length >= n * n * 0.8) ?? 10;
    cols = Math.max(4, Math.floor(seats.length / lines));
    perBand = lines / BANDS; halfW = cols * PITCH / 2; halfD = (lines * ROW + (BANDS - 1) * GAP) / 2;
    people = seats.slice(0, cols * lines).map(([risk, left, name], random) => ({ risk, left, name, random, x: 0, y: 0, z: 0, m: 0, lift: 0, wait: Math.random() * 1300, beat: Math.random() * 7, tone: PEOPLE[random % 4] }));
    byRank = [...people].sort((a, b) => b.risk - a.risk);
    byRank.forEach((p, slot) => { p.ranked = slot; });
    leavers = people.filter(p => p.left);
    // The riskiest few in a hundred are cold all the way up, so files with little churn still read clearly.
    const coldest = Math.max(1, byRank[Math.floor(people.length / 50)].risk), level = new Float32Array(people.length);
    people.forEach((p, i) => { level[i] = p.risk > 0 ? 0.08 + 0.92 * Math.min(1, p.risk / coldest) : 0; });
    tiles = instanced(tileShape, tileSkin, tiles);
    bodies = instanced(bodyShape, bodySkin, bodies);
    shadows = instanced(shadowShape, shadowSkin, shadows);
    bodyShape.setAttribute("level", new THREE.InstancedBufferAttribute(level, 1));
    height = new Float32Array(people.length);
    run = null; hovered = null; painted = ""; split = reveal = 0; act = 0; contact = Math.round(people.length * 0.1);
    born = performance.now(); raining = rain && !calm;
  }

  const place = (mesh, i, x, y, z, s = 1) => {
    const m = mesh.instanceMatrix.array, o = i * 16;
    m[o] = m[o + 5] = m[o + 10] = s; m[o + 12] = x; m[o + 13] = y; m[o + 14] = z; m[o + 15] = 1;
  };

  /* ---------- State ---------- */

  let act = 0, split = 0, reveal = 0, run = null, visible = true, hovered = null, spin = 0, turned = 0, drag = null;
  let contact = 0, by = "ranked", movedAt = -1e9, painted = "";
  const isContacted = p => act === 3 && p[by] < contact;

  const tint = new THREE.Color(), other = new THREE.Color();
  /** Recolour only when something changed. */
  function recolour() {
    const key = [act === 3, contact, by, reveal.toFixed(2), run?.begin].join();
    if (key === painted) return;
    painted = key;
    byRank.forEach((p, slot) => tiles.setColorAt(slot, tint.setHex(isContacted(p) ? COLOUR.contacted : COLOUR.seat)));
    people.forEach((p, i) => {
      tint.setHex(p.tone);
      if (p.left && !p.kept) tint.lerp(other.setHex(COLOUR.left), reveal);
      bodies.setColorAt(i, tint);
    });
    // Someone who left is dark all over, so their cold level is hidden as the dark comes in.
    const level = bodyShape.getAttribute("level");
    people.forEach((p, i) => { p.level ??= level.array[i]; level.array[i] = p.left ? (p.kept ? 0 : p.level * (1 - reveal)) : p.level; });
    level.needsUpdate = true;
    tiles.instanceColor.needsUpdate = bodies.instanceColor.needsUpdate = true;
  }

  function endRun() {
    for (const p of people) { p.path = null; p.kept = false; }
    run = null; painted = "";
  }

  /** Down the row, out past the last seat, and gone. */
  function route(p) {
    const way = p.x < 0 ? -1 : 1, z = p.z + ROW / 2;
    const path = [{ x: p.x, z: p.z }, { x: p.x, z }, { x: way * (halfW + 1), z }, { x: way * (halfW + 16 + Math.random() * 8), z: z + (Math.random() - 0.3) * 14 }];
    let length = 0;
    return path.map((q, i) => ({ ...q, at: length += i && Math.hypot(q.x - path[i - 1].x, q.z - path[i - 1].z) }));
  }

  /* ---------- Camera ---------- */

  let aspect = 1, wide = true;
  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    renderer.setPixelRatio(Math.min(devicePixelRatio, 1.75));
    renderer.setSize(w, h, false);
    camera.aspect = aspect = w / h;
    wide = canvas.clientWidth > 900; // the words sit over the left of a wide canvas, so the crowd moves right
  }
  // Turn and height of the view in degrees, how far, and which part of the crowd to look at (z, x).
  const SHOTS = [[36, 24, 0.72, 0.1, -0.1], [26, 40, 0.98, 0.02, 0], [22, 38, 0.98, 0.02, 0], [-24, 40, 1, 0.02, 0]];
  const view = [70, 55, 1.4, 0, 0];

  function aim([turn, tilt, distance, look, lookX]) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    camera.setViewOffset(w, h, wide ? -w * 0.2 : 0, h * 0.02, w, h);
    const az = (turn * (wide ? 1 : 0.7) + turned * 57.3) * Math.PI / 180, el = tilt * Math.PI / 180, tan = Math.tan(13 * Math.PI / 180);
    const across = 2 * (halfW * Math.abs(Math.cos(az)) + halfD * Math.abs(Math.sin(az))), deep = 2 * (halfW * Math.abs(Math.sin(az)) + halfD * Math.abs(Math.cos(az))) * Math.sin(el);
    const far = 1.12 * distance * Math.max(across / (2 * tan * aspect * (wide ? 0.585 : 0.96)), deep / (2 * tan * (wide ? 0.86 : 0.84)));
    const z = look * halfD * 2, x = lookX * halfW * 2;
    camera.position.set(x + Math.sin(az) * Math.cos(el) * far, Math.sin(el) * far, z + Math.cos(az) * Math.cos(el) * far);
    camera.lookAt(x, 0, z);
  }

  /* ---------- Frame ---------- */

  const spot = new THREE.Vector3();
  function pin(label, x, z) {
    spot.set(x, 0, z).project(camera);
    label.style.transform = `translate(${(spot.x + 1) / 2 * canvas.clientWidth}px, ${(1 - spot.y) / 2 * canvas.clientHeight}px) translate(-50%, -50%)`;
  }

  let last = born;
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    if (!visible) return;
    const t = now / 1000, slow = k => calm ? 1 : 1 - Math.exp(-dt * k);

    if (!people.length) { renderer.render(scene, camera); return; }
    const shot = SHOTS[act];
    view.forEach((v, i) => { view[i] += (shot[i] - v) * slow(now - born < 2500 && raining ? 1.6 : 2.6); });
    if (!drag) spin *= 1 - slow(0.25);
    turned += (spin + (calm ? 0 : Math.sin(t * 0.25) * 0.03) - turned) * slow(8);
    aim(view);

    split += ((act >= 1 ? 1 : 0) - split) * slow(3);
    reveal += ((act >= 2 ? 1 : 0) - reveal) * slow(4);
    recolour();

    // Seats: contacted ones rise, abandoned ones sink.
    byRank.forEach((p, slot) => {
      const goal = p.path ? -0.25 : isContacted(p) ? 0.55 : 0;
      height[slot] += (goal - height[slot]) * slow(5 + (slot % 7) * 0.6);
      place(tiles, slot, slotX(slot), height[slot], slotZ(slot, split));
    });

    // People: dropping in, standing, being moved, or walking away.
    if (raining && now - born > 2800) raining = false;
    let gone = 0;
    people.forEach((p, i) => {
      const target = act >= 1 ? 1 : 0;
      if (calm) p.m = target;
      else if (now - movedAt > p.wait * 0.45) p.m = clamp(p.m + Math.sign(target - p.m) * dt / 1.3);
      const g = ease(p.m);
      let base = height[p.ranked] * g, air = Math.sin(p.m * Math.PI) * (3 + p.beat), s = 1;
      if (p.path && run) {
        const walked = calm ? 1e9 : Math.max(0, now - run.begin - p.wait * 1.5) / 1000 * 15, end = p.path.at(-1).at;
        if (walked >= end) { gone++; s = 0; }
        else {
          const j = Math.max(1, p.path.findIndex(q => q.at >= walked)), a = p.path[j - 1], b = p.path[j], f = clamp((walked - a.at) / (b.at - a.at || 1));
          p.x = a.x + (b.x - a.x) * f; p.z = a.z + (b.z - a.z) * f;
          s = clamp((end - walked) / 7);
          air = Math.abs(Math.sin(walked * 1.3)) * 0.3;
          base = walked ? 0 : base;
        }
      } else {
        p.x = slotX(p.random) + (slotX(p.ranked) - slotX(p.random)) * g;
        p.z = slotZ(p.random, split) + (slotZ(p.ranked, split) - slotZ(p.random, split)) * g;
        if (raining) {
          const u = (now - born - 200 - p.wait) / 700;
          air = u < 1 ? 60 * (1 - Math.max(0, u) ** 2) : Math.abs(Math.sin((u - 1) * 5)) * Math.exp((1 - u) * 4) * 2;
          s = u > 0 ? 1 : 0;
        } else if (!calm) air += p.kept ? Math.abs(Math.sin(t * 5 + p.beat)) * 0.7 : Math.max(0, Math.sin(t * 1.1 + p.beat)) * 0.05;
      }
      p.lift += ((p === hovered ? 1 : 0) - p.lift) * slow(12);
      p.y = base + air + p.lift;
      place(bodies, i, p.x, p.y, p.z, s * (p.left ? 1 + reveal * 0.2 : 1));
      place(shadows, i, p.x, base + 0.02, p.z, s / (1 + (air + p.lift) * 0.12));
    });
    tiles.instanceMatrix.needsUpdate = bodies.instanceMatrix.needsUpdate = shadows.instanceMatrix.needsUpdate = true;

    if (run && !run.done && gone === leavers.length - run.kept) {
      run.done = true;
      onDone({ by, kept: run.kept, leavers: leavers.length, total: people.length });
    }
    pin(labels.front, 0, halfD + 3);
    pin(labels.back, 0, -halfD - 3);
    renderer.render(scene, camera);
  }

  /* ---------- Input ---------- */

  canvas.addEventListener("pointerdown", event => { drag = { x: event.clientX, spin }; hovered = null; onHover(event); });
  addEventListener("pointerup", () => { drag = null; });
  addEventListener("pointercancel", () => { drag = null; });
  canvas.addEventListener("pointermove", event => {
    if (drag) { spin = clamp(drag.spin - (event.clientX - drag.x) * 0.006, -1.3, 1.3); return; }
    if (event.pointerType === "touch" || run) return;
    const box = canvas.getBoundingClientRect(), x = event.clientX - box.left, y = event.clientY - box.top;
    let near = 16; hovered = null;
    for (const p of people) {
      spot.set(p.x, p.y + 0.6, p.z).project(camera);
      const d = Math.hypot((spot.x + 1) / 2 * box.width - x, (1 - spot.y) / 2 * box.height - y);
      if (d < near) { near = d; hovered = p; }
    }
    onHover(event, hovered);
  });
  canvas.addEventListener("pointerleave", event => { hovered = null; onHover(event); });
  new ResizeObserver(resize).observe(canvas);
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; }).observe(canvas);
  resize();
  requestAnimationFrame(frame);

  return {
    load,
    /** 0 mixed, 1 sorted by risk, 2 who left, 3 campaign. */
    view(next) {
      if (next === act) return;
      if ((next >= 1) !== (act >= 1)) movedAt = performance.now();
      if (run) endRun();
      raining = false;
      act = next;
    },
    get total() { return people.length; },
    get leavers() { return leavers.length; },
    /** How many leavers a campaign of this size would contact, chosen by "ranked" or "random". */
    reached: (share, key) => leavers.filter(p => p[key] < Math.round(people.length * share)).length,
    choose(share, key) {
      if (run) endRun();
      contact = Math.round(people.length * share);
      by = key;
    },
    start(save) {
      endRun();
      hovered = null;
      run = { begin: performance.now(), kept: 0, done: false };
      for (const p of leavers) {
        p.kept = isContacted(p) && Math.random() < save;
        if (p.kept) run.kept++; else p.path = route(p);
      }
    },
  };
}
