import * as THREE from "three";
import { OrbitControls } from "./vendor/three/OrbitControls.js";

const POSITION_COLORS = [[115, 217, 227], [236, 64, 71]];
const ROTATION_COLORS = [[68, 1, 84], [59, 82, 139], [33, 145, 140], [94, 201, 98], [253, 231, 37]];
const FRUSTUM_VERTICES = [[0, 0, 0], [-.6, -.4, 1], [.6, -.4, 1], [.6, .4, 1], [-.6, .4, 1]];
const FRUSTUM_EDGES = [[0, 1], [0, 2], [0, 3], [0, 4], [1, 2], [2, 3], [3, 4], [4, 1]];

function ramp(value, maximum, colors) {
  const t = Math.min(1, Math.max(0, value / maximum)) * (colors.length - 1);
  const i = Math.min(colors.length - 2, Math.floor(t));
  const fraction = t - i;
  return colors[i].map((channel, c) => (channel + (colors[i + 1][c] - channel) * fraction) / 255);
}

function frustum(query, scale) {
  const r = query.rotation, center = query.center;
  const points = FRUSTUM_VERTICES.map(v => [0, 1, 2].map(row =>
    center[row] + scale * (r[row * 3] * v[0] + r[row * 3 + 1] * v[1] + r[row * 3 + 2] * v[2])
  ));
  return FRUSTUM_EDGES.flatMap(edge => edge.flatMap(i => points[i]));
}

function disposeGroup(group) {
  group.traverse(object => {
    object.geometry?.dispose();
    if (Array.isArray(object.material)) object.material.forEach(material => material.dispose());
    else object.material?.dispose();
  });
}

export async function mountViewer(root) {
  const el = selector => root.querySelector(selector);
  const stage = el("[data-stage]");
  const sceneButtons = [...root.querySelectorAll("[data-scene]")];
  const overlay = el("[data-overlay]"), status = el("[data-status]");
  const retry = el("[data-retry]");
  const strip = el("[data-strip]"), stripCanvas = el("[data-rotation-canvas]");
  const marker = el("[data-marker]"), details = el("[data-details]");
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  } catch {
    throw new Error("This 3D view needs WebGL 2. Please try a browser or device with WebGL enabled.");
  }
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0xffffff);
  const canvas = renderer.domElement;
  canvas.tabIndex = 0;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "Interactive point cloud and estimated camera tracks. Click a camera to show its position and rotation errors.");
  stage.prepend(canvas);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(48, 1, .01, 1000);
  let controls = new OrbitControls(camera, canvas);
  controls.enableDamping = false;
  controls.listenToKeyEvents(canvas);
  let data = null, group = null, highlight = null;
  let loadGeneration = 0, pendingRequest = null, frame = null, selectedIndex = -1;
  let currentSceneId = sceneButtons[0].dataset.scene;
  const projected = new THREE.Vector3();

  function render() {
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      renderer.render(scene, camera);
    });
  }
  controls.addEventListener("change", render);

  function queryAtStripPixel(pixel) {
    const p = Math.min(stripCanvas.width - 1, Math.max(0, Math.floor(pixel)));
    return Math.min(data.queries.length - 1, Math.floor((p + .5) * data.queries.length / stripCanvas.width));
  }

  function stripColors(metadata) {
    return metadata.queries.map(query => {
      const color = ramp(query.rotationErrorDeg, metadata.rotationColorMaxDeg, ROTATION_COLORS);
      return `rgb(${color.map(c => Math.round(c * 255)).join(",")})`;
    });
  }

  function drawStrip(preparedColors) {
    const width = Math.max(1, Math.round(strip.clientWidth * Math.min(window.devicePixelRatio || 1, 2)));
    const height = 30 * Math.min(window.devicePixelRatio || 1, 2);
    stripCanvas.width = width;
    stripCanvas.height = height;
    const ctx = stripCanvas.getContext("2d");
    ctx.clearRect(0, 0, width, height);
    if (!data) return;
    const colors = preparedColors || stripColors(data);
    for (let pixel = 0; pixel < width; pixel++) {
      ctx.fillStyle = colors[queryAtStripPixel(pixel)];
      ctx.fillRect(pixel, 0, 1, height);
    }
  }

  function resize() {
    const width = stage.clientWidth, height = stage.clientHeight;
    if (!width || !height) return;
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    drawStrip();
    render();
  }
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(stage);

  function prepareView(metadata) {
    const bounds = new THREE.Box3().setFromPoints(metadata.queries.map(query => new THREE.Vector3(...query.center)));
    const center = bounds.getCenter(new THREE.Vector3());
    const radius = Math.max(bounds.getSize(new THREE.Vector3()).length() / 2, .1);
    // Viewer orientation and framing do not modify any saved camera pose.
    const upAxis = metadata.up.reduce((best, value, i) => Math.abs(value) > Math.abs(metadata.up[best]) ? i : best, 0);
    const up = new THREE.Vector3().setComponent(upAxis, Math.sign(metadata.up[upAxis]));
    const front = new THREE.Vector3(1, .4, 1);
    front.addScaledVector(up, -front.dot(up));
    if (front.lengthSq() < .01) front.set(1, 0, 0).addScaledVector(up, -up.x);
    front.normalize();
    const cloudDiagonal = new THREE.Vector3(...metadata.bounds.max).sub(new THREE.Vector3(...metadata.bounds.min)).length();
    const verticalFov = THREE.MathUtils.degToRad(camera.fov);
    const horizontalFov = 2 * Math.atan(Math.tan(verticalFov / 2) * camera.aspect);
    const distance = radius / Math.sin(Math.min(verticalFov, horizontalFov) / 2) * 1.12;
    const direction = front.multiplyScalar(.55).addScaledVector(up, .84).normalize();
    return { center, radius, up, near: radius / 2000, far: Math.max(radius * 30, cloudDiagonal * 4),
      position: center.clone().addScaledVector(direction, distance) };
  }

  function frameScene(view) {
    camera.up.copy(view.up);
    camera.near = view.near;
    camera.far = view.far;
    camera.position.copy(view.position);
    camera.updateProjectionMatrix();
    // OrbitControls captures the camera up-axis when it is constructed.
    controls.dispose();
    controls = new OrbitControls(camera, canvas);
    controls.enableDamping = false;
    controls.listenToKeyEvents(canvas);
    controls.addEventListener("change", render);
    controls.target.copy(view.center);
    controls.minDistance = view.radius * .03;
    controls.maxDistance = view.radius * 15;
    controls.update();
    render();
  }

  function clearSelection() {
    selectedIndex = -1;
    delete root.dataset.selectedQuery;
    details.hidden = true;
    delete details.dataset.queryId;
    marker.hidden = true;
    if (highlight) {
      group?.remove(highlight);
      disposeGroup(highlight);
      highlight = null;
    }
    render();
  }

  function selectQuery(index) {
    if (!data) return;
    index = Math.max(0, Math.min(data.queries.length - 1, Math.round(index)));
    if (index === selectedIndex) return;
    selectedIndex = index;
    const query = data.queries[index];
    root.dataset.selectedQuery = String(index);
    details.hidden = false;
    details.dataset.queryId = query.id;
    marker.hidden = false;
    marker.style.left = `${100 * (index + .5) / data.queries.length}%`;
    el("[data-query-index]").textContent = `Camera ${index + 1}`;
    el("[data-position-error]").textContent = data.dataset === "Cambridge Landmarks"
      ? `${query.positionErrorM.toFixed(3)} m` : `${(query.positionErrorM * 100).toFixed(2)} cm`;
    el("[data-rotation-error]").textContent = `${query.rotationErrorDeg.toFixed(3)}°`;
    if (highlight) {
      group.remove(highlight);
      disposeGroup(highlight);
    }
    highlight = new THREE.Group();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(frustum(query, data.frustumScale * 1.15), 3));
    const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0x172b4d, depthTest: false, depthWrite: false }));
    lines.renderOrder = 5;
    highlight.add(lines);
    const point = new THREE.BufferGeometry();
    point.setAttribute("position", new THREE.Float32BufferAttribute(query.center, 3));
    const center = new THREE.Points(point, new THREE.PointsMaterial({ color: 0x172b4d, size: 8, sizeAttenuation: false, depthTest: false, depthWrite: false }));
    center.renderOrder = 6;
    highlight.add(center);
    group.add(highlight);
    render();
  }

  function cameraAt(event) {
    if (!data || !group) return -1;
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left, y = event.clientY - rect.top;
    let index = -1, distance = (event.pointerType === "touch" ? 14 : 8) ** 2, nearestDepth = Infinity;
    camera.updateMatrixWorld();
    const projectPoint = xyz => {
      projected.set(...xyz).project(camera);
      if (projected.z < -1 || projected.z > 1) return null;
      return [(projected.x + 1) * rect.width / 2, (1 - projected.y) * rect.height / 2, projected.z];
    };
    const consider = (d, depth, i) => {
      if (d < distance || (Math.abs(d - distance) < 1e-6 && depth < nearestDepth)) {
        distance = d; nearestDepth = depth; index = i;
      }
    };
    const projectSegment = (worldA, worldB) => {
      const a = new THREE.Vector3(...worldA).applyMatrix4(camera.matrixWorldInverse);
      const b = new THREE.Vector3(...worldB).applyMatrix4(camera.matrixWorldInverse);
      const depthA = -a.z, depthB = -b.z, deltaDepth = depthB - depthA;
      let low = 0, high = 1;
      if (Math.abs(deltaDepth) < 1e-12) {
        if (depthA < camera.near || depthA > camera.far) return null;
      } else {
        const tNear = (camera.near - depthA) / deltaDepth;
        const tFar = (camera.far - depthA) / deltaDepth;
        low = Math.max(0, Math.min(tNear, tFar));
        high = Math.min(1, Math.max(tNear, tFar));
        if (low > high) return null;
      }
      const delta = b.clone().sub(a);
      return [low, high].map(t => {
        const p = a.clone().addScaledVector(delta, t).applyMatrix4(camera.projectionMatrix);
        return [(p.x + 1) * rect.width / 2, (1 - p.y) * rect.height / 2, p.z];
      });
    };
    // Hit the visible frustum edges as well as the camera center, including when zoomed in.
    data.queries.forEach((query, i) => {
      const center = projectPoint(query.center);
      if (center) consider((center[0] - x) ** 2 + (center[1] - y) ** 2, center[2], i);
      const vertices = frustum(query, data.frustumScale);
      if (i === selectedIndex) vertices.push(...frustum(query, data.frustumScale * 1.15));
      for (let j = 0; j < vertices.length; j += 6) {
        const segment = projectSegment(vertices.slice(j, j + 3), vertices.slice(j + 3, j + 6));
        if (!segment) continue;
        const [a, b] = segment;
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const t = Math.min(1, Math.max(0, ((x - a[0]) * dx + (y - a[1]) * dy) / Math.max(dx * dx + dy * dy, 1e-12)));
        const d = (a[0] + t * dx - x) ** 2 + (a[1] + t * dy - y) ** 2;
        const depth = a[2] + t * (b[2] - a[2]);
        consider(d, depth, i);
      }
    });
    return index;
  }
  const activePointers = new Set();
  let pickCandidate = null;
  canvas.addEventListener("pointerdown", event => {
    activePointers.add(event.pointerId);
    pickCandidate = activePointers.size === 1 && event.isPrimary && event.button === 0
      ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
  });
  canvas.addEventListener("pointerup", event => {
    if (pickCandidate?.id === event.pointerId && activePointers.size === 1 && event.button === 0
      && Math.hypot(event.clientX - pickCandidate.x, event.clientY - pickCandidate.y) < 5) {
      const index = cameraAt(event);
      if (index >= 0) selectQuery(index);
      else clearSelection();
    }
    activePointers.delete(event.pointerId);
    pickCandidate = null;
  });
  const cancelPointer = event => { activePointers.delete(event.pointerId); pickCandidate = null; };
  canvas.addEventListener("pointercancel", cancelPointer);
  canvas.addEventListener("lostpointercapture", cancelPointer);
  canvas.addEventListener("pointermove", event => {
    if (pickCandidate?.id === event.pointerId && Math.hypot(event.clientX - pickCandidate.x, event.clientY - pickCandidate.y) >= 5) pickCandidate = null;
  });
  el("[data-clear-selection]").addEventListener("click", clearSelection);

  function buildGeometry(metadata, buffer) {
    const count = metadata.pointCount;
    if (buffer.byteLength !== count * 15) throw new Error("The point cloud is incomplete. Please retry.");
    const positions = new Float32Array(buffer, 0, count * 3);
    const bytes = new Uint8Array(buffer, count * 12, count * 3);
    const colors = new Float32Array(count * 3), color = new THREE.Color();
    for (let i = 0; i < count; i++) {
      color.setRGB(bytes[i * 3] / 255, bytes[i * 3 + 1] / 255, bytes[i * 3 + 2] / 255, THREE.SRGBColorSpace);
      color.toArray(colors, i * 3);
    }
    const result = new THREE.Group();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    result.add(new THREE.Points(geometry, new THREE.PointsMaterial({ size: 1.65, sizeAttenuation: false, vertexColors: true })));

    const lines = [], lineColors = [], centers = [], centerColors = [];
    // Poses are already c2w in the same metric frame as the display cloud.
    metadata.queries.forEach(query => {
      const vertices = frustum(query, metadata.frustumScale);
      color.setRGB(...ramp(query.positionErrorM, metadata.positionColorMaxM, POSITION_COLORS), THREE.SRGBColorSpace);
      const rgb = color.toArray();
      lines.push(...vertices);
      for (let i = 0; i < vertices.length / 3; i++) lineColors.push(...rgb);
      centers.push(...query.center);
      centerColors.push(...rgb);
    });
    const lineGeometry = new THREE.BufferGeometry();
    lineGeometry.setAttribute("position", new THREE.Float32BufferAttribute(lines, 3));
    lineGeometry.setAttribute("color", new THREE.Float32BufferAttribute(lineColors, 3));
    const trajectory = new THREE.LineSegments(lineGeometry, new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, depthWrite: false }));
    trajectory.renderOrder = 3;
    result.add(trajectory);
    const centerGeometry = new THREE.BufferGeometry();
    centerGeometry.setAttribute("position", new THREE.Float32BufferAttribute(centers, 3));
    centerGeometry.setAttribute("color", new THREE.Float32BufferAttribute(centerColors, 3));
    const cameras = new THREE.Points(centerGeometry, new THREE.PointsMaterial({ size: 4, sizeAttenuation: false, vertexColors: true, depthTest: false, depthWrite: false }));
    cameras.renderOrder = 4;
    result.add(cameras);
    return result;
  }

  async function loadScene(id) {
    currentSceneId = id;
    activePointers.clear();
    pickCandidate = null;
    const generation = ++loadGeneration;
    pendingRequest?.abort();
    if (data?.id === id) {
      overlay.hidden = retry.hidden = true;
      status.textContent = "";
      root.setAttribute("aria-busy", "false");
      root.dataset.ready = "true";
      return;
    }
    pendingRequest = new AbortController();
    const signal = pendingRequest.signal;
    root.setAttribute("aria-busy", "true");
    root.dataset.ready = "false";
    retry.hidden = true;
    overlay.hidden = true;
    status.textContent = "";
    try {
      const url = new URL(`scenes/${id}.json`, import.meta.url);
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error("Scene data could not be loaded. Please retry.");
      const metadata = await response.json();
      const vector = (value, size) => Array.isArray(value) && value.length === size && value.every(Number.isFinite);
      const positive = value => Number.isFinite(value) && value > 0;
      if (metadata.id !== id || metadata.setting !== "Dense" || metadata.cloudLayout !== "xyz-f32le-then-rgb-u8"
        || !Number.isSafeInteger(metadata.pointCount) || metadata.pointCount < 1
        || !vector(metadata.up, 3) || Math.hypot(...metadata.up) < 1e-8
        || !vector(metadata.bounds?.min, 3) || !vector(metadata.bounds?.max, 3)
        || !positive(metadata.frustumScale) || !positive(metadata.positionColorMaxM) || !positive(metadata.rotationColorMaxDeg)
        || !Array.isArray(metadata.queries) || !metadata.queries.length
        || !metadata.queries.every(query => vector(query.center, 3) && vector(query.rotation, 9)
          && Number.isFinite(query.positionErrorM) && query.positionErrorM >= 0
          && Number.isFinite(query.rotationErrorDeg) && query.rotationErrorDeg >= 0)) {
        throw new Error("The scene data format is not supported.");
      }
      const cloudResponse = await fetch(new URL(metadata.cloudFile, url), { signal });
      if (!cloudResponse.ok) throw new Error("The point cloud could not be loaded. Please retry.");
      const buffer = await cloudResponse.arrayBuffer();
      if (generation !== loadGeneration) return;
      const nextView = prepareView(metadata);
      const nextStripColors = stripColors(metadata);
      const nextGroup = buildGeometry(metadata, buffer);
      // Keep the current scene visible until its replacement is fully prepared.
      clearSelection();
      activePointers.clear();
      pickCandidate = null;
      if (group) { scene.remove(group); disposeGroup(group); }
      group = nextGroup;
      data = metadata;
      scene.add(group);
      root.dataset.scene = id;
      sceneButtons.forEach(button => button.setAttribute("aria-pressed", String(button.dataset.scene === id)));
      const outdoor = data.dataset === "Cambridge Landmarks";
      const positionMaximum = data.positionColorMaxM * (outdoor ? 1 : 100);
      el("[data-position-label]").textContent = `Position error (${outdoor ? "m" : "cm"})`;
      el("[data-position-max]").textContent = `≥${positionMaximum}`;
      el("[data-position-mid]").textContent = String(positionMaximum / 2);
      el("[data-rotation-max]").textContent = `≥${data.rotationColorMaxDeg}°`;
      el("[data-query-count]").textContent = String(data.queries.length);
      overlay.hidden = true;
      frameScene(nextView);
      drawStrip(nextStripColors);
      root.setAttribute("aria-busy", "false");
      root.dataset.ready = "true";
    } catch (error) {
      if (signal.aborted || generation !== loadGeneration) return;
      root.setAttribute("aria-busy", "false");
      root.dataset.ready = String(Boolean(data));
      overlay.hidden = false;
      status.textContent = error.message || "This scene could not be loaded.";
      retry.hidden = false;
    }
  }
  sceneButtons.forEach(button => {
    button.disabled = false;
    button.addEventListener("click", () => loadScene(button.dataset.scene));
  });
  retry.addEventListener("click", () => loadScene(currentSceneId));
  resize();
  await loadScene(currentSceneId);
}
