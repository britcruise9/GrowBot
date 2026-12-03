// sim/view.mjs: draws sim robots with three.js. Shapes come from the compiled MuJoCo model (box sizes, the tray's
// hull), poses from MjData every frame. Z is up, as in MuJoCo. Drag to turn the camera, wheel or pinch to zoom.

import * as THREE from './vendor/three-0.170.0/three.module.min.js';

var GEOM_PLANE = 0, GEOM_BOX = 6, GEOM_MESH = 7;

export function View(canvas) {
  this.canvas = canvas;
  this.r = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
  this.r.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  this.scene = new THREE.Scene();
  this.scene.background = new THREE.Color(0x05070d);
  this.cam = new THREE.PerspectiveCamera(40, 1, 0.01, 20);
  this.cam.up.set(0, 0, 1);
  this.scene.add(new THREE.HemisphereLight(0xe8f6ff, 0x1a2230, 1.6));
  var sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(0.6, -0.8, 2);
  this.scene.add(sun);
  var grid = new THREE.GridHelper(6, 120, 0x2a3a4d, 0x182230);   // 5 cm squares
  grid.rotation.x = Math.PI / 2;
  this.scene.add(grid);
  this.robots = [];
  this.az = -0.9; this.el = 0.45; this.dist = 0.75; this.target = new THREE.Vector3(0, 0, 0.04);
  this.controls();
  this.resize();
  var self = this;
  window.addEventListener('resize', function () { self.resize(); });
}

View.prototype.resize = function () {
  var w = this.canvas.clientWidth || 300, h = this.canvas.clientHeight || 225;
  this.r.setSize(w, h, false);
  this.cam.aspect = w / h;
  this.cam.updateProjectionMatrix();
};

// The page must still scroll over the view: on touch, an up-down swipe scrolls the page (touch-action pan-y) and a
// sideways drag turns the camera; with a mouse, dragging turns and tilts. Zoom: pinch, or Ctrl (or a trackpad pinch)
// with the wheel. A plain wheel scrolls the page.
View.prototype.controls = function () {
  var self = this, c = this.canvas, pts = {}, pinch = 0;
  c.style.touchAction = 'pan-y';
  c.addEventListener('pointerdown', function (e) { pts[e.pointerId] = [e.clientX, e.clientY]; });
  c.addEventListener('pointermove', function (e) {
    if (!pts[e.pointerId]) return;
    var ids = Object.keys(pts), p = pts[e.pointerId];
    if (ids.length === 1) {
      self.az -= (e.clientX - p[0]) * 0.01;
      if (e.pointerType === 'mouse') self.el = Math.max(0.05, Math.min(1.45, self.el + (e.clientY - p[1]) * 0.01));
    }
    pts[e.pointerId] = [e.clientX, e.clientY];
    if (ids.length === 2) {
      var a = pts[ids[0]], b = pts[ids[1]], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (pinch && d) self.zoom(pinch / d);
      pinch = d;
    }
  });
  function up(e) { delete pts[e.pointerId]; pinch = 0; }
  c.addEventListener('pointerup', up); c.addEventListener('pointercancel', up); c.addEventListener('pointerleave', up);
  c.addEventListener('wheel', function (e) {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault(); self.zoom(Math.exp(e.deltaY * 0.01));
  }, { passive: false });
};
View.prototype.zoom = function (f) { this.dist = Math.max(0.25, Math.min(3, this.dist * f)); };

function geometry(m, g) {
  var t = m.geom_type[g], s = m.geom_size;
  if (t === GEOM_BOX) return new THREE.BoxGeometry(2 * s[g * 3], 2 * s[g * 3 + 1], 2 * s[g * 3 + 2]);
  if (t === GEOM_MESH) {
    var id = m.geom_dataid[g], va = m.mesh_vertadr[id], vn = m.mesh_vertnum[id], fa = m.mesh_faceadr[id], fn = m.mesh_facenum[id];
    var pos = new Float32Array(fn * 9), V = m.mesh_vert, F = m.mesh_face;
    for (var i = 0; i < fn; i++) for (var k = 0; k < 3; k++) {
      var v = va + F[(fa + i) * 3 + k];
      if (v - va >= vn) return null;
      pos[i * 9 + k * 3] = V[v * 3]; pos[i * 9 + k * 3 + 1] = V[v * 3 + 1]; pos[i * 9 + k * 3 + 2] = V[v * 3 + 2];
    }
    var bg = new THREE.BufferGeometry();
    bg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    bg.computeVertexNormals();
    return bg;
  }
  return null;   // the floor plane and anything else: not drawn (the grid is the floor)
}

// One robot per entry of list: {m, d, ghost}. Rebuilt whenever a new episode starts.
View.prototype.setRobots = function (list) {
  var self = this;
  this.robots.forEach(function (r) {
    r.parts.forEach(function (p) { self.scene.remove(p.mesh); p.mesh.geometry.dispose(); p.mesh.material.dispose(); });
    self.scene.remove(r.trail); r.trail.geometry.dispose(); r.trail.material.dispose();
  });
  this.robots = list.map(function (o) {
    var m = o.m, parts = [];
    for (var g = 0; g < m.ngeom; g++) {
      if (m.geom_type[g] === GEOM_PLANE) continue;
      if (m.geom_contype[g] === 0 && m.geom_conaffinity[g] === 0) continue;   // weights inside the tray
      var geo = geometry(m, g);
      if (!geo) continue;
      var c = m.geom_rgba;
      var mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(c[g * 4], c[g * 4 + 1], c[g * 4 + 2]), roughness: 0.7, flatShading: true,
        transparent: !!o.ghost, opacity: o.ghost ? 0.28 : 1, depthWrite: !o.ghost });
      var mesh = new THREE.Mesh(geo, mat);
      mesh.matrixAutoUpdate = false;
      self.scene.add(mesh);
      parts.push({ g: g, mesh: mesh });
    }
    var trail = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: o.ghost ? 0x7f93ab : 0x37e0c8 }));
    trail.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * 400), 3));
    trail.geometry.setDrawRange(0, 0);
    trail.frustumCulled = false;
    self.scene.add(trail);
    return { o: o, parts: parts, trail: trail, n: 0, off: o.offset || [0, 0] };
  });
  this.follow = null;
};

// Draws every robot at its current MjData pose. base: the body id whose path is drawn and followed.
View.prototype.draw = function (base) {
  var cx = 0, cy = 0, cz = 0, n = 0;
  this.robots.forEach(function (r) {
    var d = r.o.d;
    if (!d) return;
    var P = d.geom_xpos, M = d.geom_xmat, ox = r.off[0], oy = r.off[1];
    r.parts.forEach(function (p) {
      var g = p.g, i = g * 9, j = g * 3;
      p.mesh.matrix.set(M[i], M[i + 1], M[i + 2], P[j] + ox, M[i + 3], M[i + 4], M[i + 5], P[j + 1] + oy,
        M[i + 6], M[i + 7], M[i + 8], P[j + 2], 0, 0, 0, 1);
    });
    var x = d.xpos[base * 3] + ox, y = d.xpos[base * 3 + 1] + oy, a = r.trail.geometry.attributes.position;
    if (r.n < 400 && (r.n === 0 || Math.hypot(x - a.array[(r.n - 1) * 3], y - a.array[(r.n - 1) * 3 + 1]) > 0.003)) {
      a.array[r.n * 3] = x; a.array[r.n * 3 + 1] = y; a.array[r.n * 3 + 2] = 0.0005;
      r.n++; a.needsUpdate = true; r.trail.geometry.setDrawRange(0, r.n);
    }
    cx += x; cy += y; cz += d.xpos[base * 3 + 2]; n++;
  });
  if (n) {
    var want = new THREE.Vector3(cx / n, cy / n, Math.min(0.08, cz / n));
    this.target.lerp(want, this.follow ? 0.08 : 1);
    this.follow = true;
  }
  var t = this.target, ce = Math.cos(this.el);
  this.cam.position.set(t.x + this.dist * ce * Math.cos(this.az), t.y + this.dist * ce * Math.sin(this.az), t.z + this.dist * Math.sin(this.el));
  this.cam.lookAt(t);
  this.r.render(this.scene, this.cam);
};
